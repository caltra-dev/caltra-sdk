import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type RsyncRequest = {
  /** Paths to mirror; a listed path missing locally is deleted on the Sprite. */
  files: readonly string[];
  repository: string;
  remoteCommand: string;
  /** Command rsync uses to reach the Sprite; defaults to the Sprites exec remote shell. */
  remoteShell?: string;
  rsync: string;
  spriteName: string;
  token: string;
  workspaceDir: string;
};

export type RsyncRunner = (request: RsyncRequest) => Promise<string>;

/**
 * Mirrors a worktree onto its branch Sprite with rsync. The file list is what Git tracks plus untracked files Git
 * does not ignore, so local secrets and installed dependencies never leave the machine. A per-worktree record of the
 * files last sent lets a later sync delete files the worktree no longer has, including untracked ones.
 */
export class SpriteSync {
  /**
   * rsync 3.2.4 escapes remote arguments for the remote shell by default, which the Sprite remote shell relies on,
   * and provides `--delete-missing-args` and `--from0`. macOS ships openrsync, which supports neither.
   */
  private static readonly minimumRsync = [3, 2, 4] as const;
  private static readonly rsyncCandidates = ["rsync", "/opt/homebrew/bin/rsync", "/usr/local/bin/rsync"];
  private static readonly remoteShell = fileURLToPath(new URL("./sprite-rsh.js", import.meta.url));

  static readonly rsyncInstallHint = "`sync` needs rsync 3.2.4 or newer; macOS ships openrsync, which cannot delete files or read a "
    + "NUL-separated file list. Install rsync with `brew install rsync` on macOS, or your package manager on Linux, then rerun the command.";

  /** Returns the first rsync on PATH or in the usual Homebrew locations that is new enough, or explains how to get one. */
  static findRsync(environment: NodeJS.ProcessEnv = process.env, candidates: readonly string[] = SpriteSync.rsyncCandidates): string {
    for (const candidate of candidates) {
      const version = SpriteSync.rsyncVersion(candidate, environment);
      if (version && SpriteSync.atLeast(version, SpriteSync.minimumRsync)) return candidate;
    }
    throw new Error(SpriteSync.rsyncInstallHint);
  }

  /** Tracked files plus untracked files Git does not ignore: what the preview should mirror. Ignored files never leave. */
  static workingTreeFiles(repository: string): string[] {
    return SpriteSync.nulList(SpriteSync.git(repository, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]));
  }

  /** Files in a commit, used as the previously synced set right after `up` checks that commit out. */
  static commitFiles(repository: string, commit: string): string[] {
    return SpriteSync.nulList(SpriteSync.git(repository, ["ls-tree", "-r", "-z", "--name-only", commit]));
  }

  /** The files the last sync or `up` left on the Sprite, or `undefined` when this worktree has not recorded them. */
  static readState(repository: string, spriteName: string): string[] | undefined {
    try {
      return SpriteSync.nulList(readFileSync(SpriteSync.statePath(repository, spriteName), "utf8"));
    } catch {
      return undefined;
    }
  }

  static writeState(repository: string, spriteName: string, files: readonly string[]): void {
    const path = SpriteSync.statePath(repository, spriteName);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, files.map((file) => `${file}\0`).join(""));
  }

  /**
   * Paths rsync transferred or deleted, from `--out-format='%i %n'`. Directory entries are dropped; content checks
   * keep unchanged files out of the output.
   */
  static changedPaths(itemized: string): string[] {
    const paths: string[] = [];
    for (const line of itemized.split("\n")) {
      const deleted = /^\*deleting\s+(.+)$/u.exec(line);
      if (deleted) {
        if (!deleted[1]!.endsWith("/")) paths.push(deleted[1]!);
        continue;
      }
      const item = /^[<>ch.][fL]\S* (.+)$/u.exec(line);
      if (item) paths.push(item[1]!);
    }
    return paths;
  }

  /** Mirrors `files` from the worktree onto the Sprite workspace and returns rsync's itemized output. */
  static readonly runRsync: RsyncRunner = (request) => new Promise((resolvePromise, reject) => {
    const child = spawn(request.rsync, [
      "--links", "--executability", "--checksum",
      "--from0", "--files-from=-", "--delete-missing-args",
      "--out-format=%i %n",
      `--rsync-path=${request.remoteCommand}`,
      "-e", request.remoteShell ?? `'${process.execPath}' '${SpriteSync.remoteShell}'`,
      `${request.repository}/`, `sprite:${request.workspaceDir}/`,
    ], {
      cwd: request.repository,
      env: { ...process.env, SPRITE_NAME: request.spriteName, SPRITES_API_TOKEN: request.token },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    // rsync stops reading the file list when it fails early, e.g. when the Sprite connection drops. The close handler
    // then reports rsync's own error, which an unhandled EPIPE here would replace with a crash.
    child.stdin.on("error", () => undefined);
    child.on("close", (code) => {
      if (code === 0) resolvePromise(stdout);
      else reject(new Error(`rsync to the Sprite failed (exit ${code}): ${stderr.trim().slice(-2_000)}`));
    });
    child.stdin.end(request.files.map((file) => `${file}\0`).join(""));
  });

  private static rsyncVersion(command: string, environment: NodeJS.ProcessEnv): number[] | undefined {
    try {
      const output = execFileSync(command, ["--version"], { encoding: "utf8", env: environment, stdio: ["ignore", "pipe", "ignore"] });
      const match = /^rsync\s+version\s+v?(\d+)\.(\d+)\.(\d+)/mu.exec(output);
      return match ? match.slice(1).map(Number) : undefined;
    } catch {
      return undefined;
    }
  }

  private static atLeast(version: readonly number[], minimum: readonly number[]): boolean {
    for (const [index, required] of minimum.entries()) {
      const actual = version[index] ?? 0;
      if (actual !== required) return actual > required;
    }
    return true;
  }

  private static git(repository: string, args: string[]): string {
    return execFileSync("git", args, { cwd: repository, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  }

  private static nulList(output: string): string[] {
    return output.split("\0").filter(Boolean);
  }

  private static statePath(repository: string, spriteName: string): string {
    // `--git-path` resolves inside the worktree's own Git directory, so each worktree tracks its own Sprite.
    return resolve(repository, SpriteSync.git(repository, ["rev-parse", "--git-path", `sprite-dev/synced-${spriteName}`]).trim());
  }
}
