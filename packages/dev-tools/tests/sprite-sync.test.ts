import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { SpriteSync } from "../src/sprite-sync.js";

function fakeRsync(version: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "fake-rsync-")), "rsync");
  writeFileSync(path, `#!/bin/sh\necho '${version}'\n`, { mode: 0o755 });
  return path;
}

function installedRsync(): string | undefined {
  try {
    return SpriteSync.findRsync();
  } catch {
    return undefined;
  }
}

describe("rsync discovery", () => {
  it("skips openrsync and old releases for the first new-enough rsync", () => {
    const openrsync = fakeRsync("openrsync: protocol version 29");
    const old = fakeRsync("rsync  version 3.2.3  protocol version 31");
    const current = fakeRsync("rsync  version 3.4.1  protocol version 32");
    expect(SpriteSync.findRsync(process.env, [openrsync, old, current])).toBe(current);
  });

  it("explains how to install rsync when none is new enough", () => {
    expect(() => SpriteSync.findRsync(process.env, [fakeRsync("openrsync: protocol version 29"), "/missing/rsync"]))
      .toThrow(SpriteSync.rsyncInstallHint);
  });
});

describe("rsync output", () => {
  it("reports transferred and deleted files but not directories", () => {
    expect(SpriteSync.changedPaths([
      "cd+++++++++ apps/web/src/new/",
      "<f+++++++++ apps/web/src/new/page.tsx",
      "<f.st...... apps/api/src/main.ts",
      "cL+++++++++ link -> target",
      "*deleting   apps/web/src/old.ts",
      "*deleting   apps/web/src/old/",
      "",
    ].join("\n"))).toEqual(["apps/web/src/new/page.tsx", "apps/api/src/main.ts", "link -> target", "apps/web/src/old.ts"]);
  });
});

describe("sync state", () => {
  it("keeps a separate record per worktree inside its Git directory", () => {
    const repository = mkdtempSync(join(tmpdir(), "sprite-sync-state-"));
    execFileSync("git", ["init", "--quiet"], { cwd: repository });
    expect(SpriteSync.readState(repository, "preview")).toBeUndefined();
    SpriteSync.writeState(repository, "preview", ["a file", "nested/b.ts"]);
    expect(SpriteSync.readState(repository, "preview")).toEqual(["a file", "nested/b.ts"]);
    expect(SpriteSync.readState(repository, "other-preview")).toBeUndefined();
    // The record lives under .git, so it never appears in the files sync sends.
    expect(SpriteSync.workingTreeFiles(repository)).toEqual([]);
  });
});

describe.skipIf(!installedRsync())("rsync mirroring", () => {
  it("sends only changed files, keeps the executable bit, deletes missing ones, and never sends ignored files", async () => {
    const repository = mkdtempSync(join(tmpdir(), "sprite-sync-source-"));
    const workspace = mkdtempSync(join(tmpdir(), "sprite-sync-target-"));
    execFileSync("git", ["init", "--quiet"], { cwd: repository });
    writeFileSync(join(repository, ".gitignore"), ".env.local\nnode_modules/\n");
    mkdirSync(join(repository, "src/nested"), { recursive: true });
    mkdirSync(join(repository, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(repository, "src/kept.ts"), "kept\n");
    writeFileSync(join(repository, "src/nested/changed.ts"), "before\n");
    writeFileSync(join(repository, "src/with space.ts"), "spaced\n");
    writeFileSync(join(repository, "node_modules/pkg/index.js"), "dependency\n");
    writeFileSync(join(repository, "run.sh"), "#!/bin/sh\n");
    chmodSync(join(repository, "run.sh"), 0o755);
    writeFileSync(join(repository, ".env.local"), "SECRET=1\n");
    // The fake remote shell runs the command locally the way the Sprite remote shell does: through bash.
    const remoteShell = join(mkdtempSync(join(tmpdir(), "sprite-sync-rsh-")), "rsh");
    writeFileSync(remoteShell, "#!/bin/sh\nshift\nexec /bin/bash -c \"$*\"\n", { mode: 0o755 });
    const mirror = (files: readonly string[]) => SpriteSync.runRsync({
      files, remoteCommand: installedRsync()!, remoteShell, repository, rsync: installedRsync()!, spriteName: "unused", token: "unused", workspaceDir: workspace,
    }).then((output) => SpriteSync.changedPaths(output));

    const first = SpriteSync.workingTreeFiles(repository);
    expect((await mirror(first)).sort()).toEqual([".gitignore", "run.sh", "src/kept.ts", "src/nested/changed.ts", "src/with space.ts"]);
    expect(statSync(join(workspace, "run.sh")).mode & 0o111).not.toBe(0);
    expect(existsSync(join(workspace, ".env.local"))).toBe(false);
    expect(existsSync(join(workspace, "node_modules"))).toBe(false);

    writeFileSync(join(repository, "src/nested/changed.ts"), "after\n");
    execFileSync("rm", [join(repository, "src/kept.ts")]);
    expect((await mirror([...new Set([...SpriteSync.workingTreeFiles(repository), ...first])])).sort()).toEqual(["src/kept.ts", "src/nested/changed.ts"]);
    expect(readFileSync(join(workspace, "src/nested/changed.ts"), "utf8")).toBe("after\n");
    expect(existsSync(join(workspace, "src/kept.ts"))).toBe(false);

    expect(await mirror(SpriteSync.workingTreeFiles(repository))).toEqual([]);
  });
});

describe("rsync failures", () => {
  it("reports rsync's own error when it exits before reading the file list", async () => {
    const failing = join(mkdtempSync(join(tmpdir(), "failing-rsync-")), "rsync");
    writeFileSync(failing, "#!/bin/sh\necho 'connection unexpectedly closed' >&2\nexit 12\n", { mode: 0o755 });
    const repository = mkdtempSync(join(tmpdir(), "sprite-sync-failure-"));
    // A list larger than a pipe buffer makes the write fail with EPIPE after rsync has exited.
    const files = Array.from({ length: 20_000 }, (_, index) => `src/file-${index}.ts`);
    await expect(SpriteSync.runRsync({
      files, remoteCommand: "rsync", repository, rsync: failing, spriteName: "unused", token: "unused", workspaceDir: "/unused",
    })).rejects.toThrow("rsync to the Sprite failed (exit 12): connection unexpectedly closed");
  });
});
