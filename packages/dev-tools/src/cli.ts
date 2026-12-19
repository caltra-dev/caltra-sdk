#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadDevToolsConfig } from "./config.js";
import {
  deletePreview,
  getPreview,
  listPreviews,
  parseOlderThan,
  prunePreviews,
  redactPreviewError,
  syncPreview,
  upPreview,
} from "./sprite-preview.js";

const usage = [
  "Usage: npm run sprite-dev -- <command> [options]",
  "",
  "Commands:",
  "  up [revision]                  Create or fully reconcile the current branch preview.",
  "  sync [worktree]                Mirror a worktree's files onto its branch preview (default: here).",
  "  status                         Show the current branch preview and deployed commit.",
  "  list [--all]                   List repository previews, or every visible Sprite.",
  "  delete [name-or-id]            Delete one repository-managed preview explicitly.",
  "  prune --older-than <duration>  Delete inactive repository previews older than a duration.",
  "",
  "Run `npm run sprite-dev -- sync --help` for what sync sends and needs.",
].join("\n");

const syncHelp = [
  "Usage: npm run sprite-dev -- sync [worktree]",
  "",
  "Mirror the worktree's files onto the preview of the worktree's branch with rsync. The worktree defaults",
  "to the current directory. Files Git tracks, and untracked files it does not ignore, are sent as they are",
  "on disk, committed or not; files removed from the worktree are deleted from the preview. Ignored files,",
  "such as local secrets and node_modules, never leave this machine. The running Rsbuild dev server reloads the",
  "test app. Changed SDK package source is rebuilt on the Sprite. Changes to the demo server, Rsbuild config,",
  "@caltra/server, or the Live diagnostic schema also restart the web service to refresh cached server modules.",
  "",
  "Sync only copies files. Run `npm run sprite-dev -- up` after dependency, provisioning, service, or",
  "preview-setting changes.",
  "",
  "Sync needs rsync 3.2.4 or newer (macOS ships openrsync: `brew install rsync`).",
  "",
  "Examples:",
  "  npm run sprite-dev -- sync",
  "  npm run sprite-dev -- sync .claude/worktrees/my-feature",
].join("\n");

export type DevToolsCommand =
  | { operation: "delete"; target?: string }
  | { operation: "help"; topic?: "sync" }
  | { all: boolean; operation: "list" }
  | { olderThan: string; operation: "prune" }
  | { operation: "status" }
  | { operation: "sync"; worktree?: string }
  | { operation: "up"; revision: string };

export function parseDevToolsCommand(argv: string[]): DevToolsCommand {
  if (argv.length === 0) return { operation: "up", revision: "HEAD" };
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return { operation: "help" };
  if (argv.length === 1 && argv[0] === "up") return { operation: "up", revision: "HEAD" };
  if (argv.length === 2 && argv[0] === "up" && argv[1]) return { operation: "up", revision: argv[1] };
  if (argv.length === 2 && argv[0] === "sync" && argv[1] === "--help") return { operation: "help", topic: "sync" };
  if (argv.length === 1 && argv[0] === "sync") return { operation: "sync" };
  if (argv.length === 2 && argv[0] === "sync" && argv[1] && !argv[1].startsWith("-")) {
    return { operation: "sync", worktree: argv[1] };
  }
  if (argv.length === 1 && argv[0] === "status") return { operation: "status" };
  if (argv.length === 1 && argv[0] === "list") return { all: false, operation: "list" };
  if (argv.length === 2 && argv[0] === "list" && argv[1] === "--all") return { all: true, operation: "list" };
  if (argv.length === 1 && argv[0] === "delete") return { operation: "delete" };
  if (argv.length === 2 && argv[0] === "delete" && argv[1]) return { operation: "delete", target: argv[1] };
  if (argv.length === 3 && argv[0] === "prune" && argv[1] === "--older-than" && argv[2]) {
    parseOlderThan(argv[2]);
    return { olderThan: argv[2], operation: "prune" };
  }
  throw new Error(usage);
}

export async function runDevToolsCli(
  argv: string[],
  environment: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): Promise<void> {
  const command = parseDevToolsCommand(argv);
  if (command.operation === "help") {
    process.stdout.write(`${command.topic === "sync" ? syncHelp : usage}\n`);
    return;
  }
  if (command.operation === "sync") {
    const worktree = resolve(cwd, command.worktree ?? ".");
    const config = loadDevToolsConfig({ cwd: worktree });
    process.stdout.write(`${JSON.stringify(await syncPreview({ config: config.sprites, cwd: worktree, environment }))}\n`);
    return;
  }
  const config = loadDevToolsConfig({ cwd });
  if (command.operation === "up") {
    process.stdout.write(`${JSON.stringify(await upPreview({ config: config.sprites, cwd, environment, revision: command.revision }))}\n`);
    return;
  }
  if (command.operation === "status") {
    process.stdout.write(`${JSON.stringify(await getPreview({ config: config.sprites, cwd, environment }))}\n`);
    return;
  }
  if (command.operation === "list") {
    process.stdout.write(`${JSON.stringify(await listPreviews({ all: command.all, config: config.sprites, environment }))}\n`);
    return;
  }
  if (command.operation === "delete") {
    process.stdout.write(`${JSON.stringify(await deletePreview({
      config: config.sprites,
      cwd,
      environment,
      ...(command.target === undefined ? {} : { target: command.target }),
    }))}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(await prunePreviews({ config: config.sprites, environment, olderThan: command.olderThan }))}\n`);
}

function currentCliPath(): string {
  return realpathSync(fileURLToPath(import.meta.url));
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === currentCliPath();
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runDevToolsCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(redactPreviewError(error, process.env));
    process.exitCode = 1;
  }).finally(() => {
    // The Sprites SDK keeps idle connections open for several seconds; exit once the result is flushed.
    process.stdout.write("", () => process.exit());
  });
}
