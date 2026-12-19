import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { APIError, type Sprite, type SpritesClient } from "@fly/sprites";
import { describe, expect, it, vi } from "vitest";

import type { DevToolsConfig } from "../src/config.js";
import { previewName, requiredSpritesToken } from "../src/sprite-environment.js";
import {
  createRevisionBundle,
  redactPreviewError,
  remoteServiceDefinitions,
  requiredSdkEnvironment,
  syncPreview,
} from "../src/sprite-preview.js";
import { SpriteReload } from "../src/sprite-reload.js";
import type { RsyncRequest } from "../src/sprite-sync.js";

const config: DevToolsConfig["sprites"] = {
  application: { webPort: 5173 },
  bundlePath: "/home/sprite/.sprite-dev/source.bundle",
  lifecycle: { idle: "platform" },
  namePrefix: "local-dev-tools",
  repositorySlug: "caltra-sdk",
  resources: { cpus: 2, ramMB: 2048, storageGB: 10 },
  runtime: "dev",
  tokenEnv: "SPRITES_API_TOKEN",
  url: { auth: "sprite", privateAccess: "org_users" },
  workspaceDir: "/home/sprite/workspace",
};

describe("Sprite SDK preview", () => {
  it("bundles only the selected commit", () => {
    const repository = mkdtempSync(join(tmpdir(), "sdk-preview-repository-"));
    const git = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    git(["init", "--initial-branch=main"]);
    git(["config", "user.email", "developer@example.test"]);
    git(["config", "user.name", "Developer"]);
    writeFileSync(join(repository, "tracked.txt"), "committed\n", "utf8");
    git(["add", "tracked.txt"]);
    git(["commit", "-m", "initial"]);
    writeFileSync(join(repository, "tracked.txt"), "dirty\n", "utf8");
    const bundle = createRevisionBundle({ repositoryRoot: repository, revision: "HEAD" });
    const checkout = mkdtempSync(join(tmpdir(), "sdk-preview-checkout-"));
    execFileSync("git", ["init"], { cwd: checkout });
    execFileSync("git", ["fetch", bundle.path, bundle.ref], { cwd: checkout });
    execFileSync("git", ["checkout", "--detach", "FETCH_HEAD"], { cwd: checkout });
    expect(readFileSync(join(checkout, "tracked.txt"), "utf8")).toBe("committed\n");
    bundle.cleanup();
  });

  it("isolates names by repository and forwards only required application settings", () => {
    expect(previewName("local-dev-tools-caltra-sdk", "Feature/Test app"))
      .toBe("local-dev-tools-caltra-sdk-feature-test-app");
    const environment = requiredSdkEnvironment({
      CALTRA_API_KEY: "key",
      CALTRA_API_URL: "https://api.example.test",
      CALTRA_TENANT_USER_EXTERNAL_ID: "test-user",
      CALTRA_WORKSPACE_ID: "workspace",
    });
    const service = remoteServiceDefinitions(config, environment, "https://preview.example.test")[0];
    expect(service?.definition.httpPort).toBe(5173);
    expect(service?.definition.env).toMatchObject({ CALTRA_API_KEY: "key" });
  });

  it("requires and redacts credentials", () => {
    expect(requiredSpritesToken({ SPRITES_API_TOKEN: " token " }, "SPRITES_API_TOKEN")).toBe("token");
    expect(requiredSdkEnvironment({})).toEqual({ CALTRA_DEMO_MODE: "stub" });
    expect(requiredSdkEnvironment({ CALTRA_API_KEY: "secret", CALTRA_DEMO_MODE: "stub" })).toEqual({ CALTRA_DEMO_MODE: "stub" });
    expect(redactPreviewError(new Error("failed key-value"), { CALTRA_API_KEY: "key-value" }))
      .toBe("failed [REDACTED]");
  });

  it("launches Rsbuild with the exact Sprite host and environment autoload disabled", () => {
    const service = remoteServiceDefinitions(config, { CALTRA_DEMO_MODE: "stub" }, "https://preview.example.test")[0];
    expect(service?.definition.cmd).toBe(`${config.workspaceDir}/node_modules/.bin/rsbuild`);
    expect(service?.definition.args).toEqual(["dev", "--no-env", "--config-loader", "jiti", "--host", "0.0.0.0", "--port", "5173"]);
    expect(service?.definition.env).toEqual({ CALTRA_DEMO_MODE: "stub", CALTRA_DEMO_ALLOWED_HOST: "preview.example.test" });
  });

  function syncRepository(prefix: string): { commit: string; repository: string } {
    const repository = mkdtempSync(join(tmpdir(), prefix));
    const git = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    git(["init", "--initial-branch=main"]);
    git(["config", "user.email", "developer@example.test"]);
    git(["config", "user.name", "Developer"]);
    writeFileSync(join(repository, "tracked.txt"), "committed\n", "utf8");
    git(["add", "tracked.txt"]);
    git(["commit", "-m", "initial"]);
    return { commit: git(["rev-parse", "HEAD"]), repository };
  }

  function syncSprite(commit?: string) {
    const execFile = vi.fn().mockResolvedValue({ exitCode: 0, stderr: "", stdout: "" });
    const stopService = vi.fn().mockResolvedValue((async function* () {})());
    const startService = vi.fn().mockResolvedValue((async function* () {})());
    const sprite = {
      createService: vi.fn(),
      deleteService: vi.fn(),
      execFile,
      filesystem: vi.fn().mockReturnValue({ readFile: vi.fn().mockResolvedValue(JSON.stringify(commit ? { commit } : {})) }),
      startService,
      stopService,
      url: "https://preview.example.test",
    } as unknown as Sprite;
    const client = { getSprite: vi.fn().mockResolvedValue(sprite) } as unknown as SpritesClient;
    return { client, execFile, sprite, startService, stopService };
  }

  const spriteName = "local-dev-tools-4be4546d-caltra-sdk-main";

  it("mirrors the worktree with rsync and deletes files it no longer has", async () => {
    const { commit, repository } = syncRepository("sdk-preview-sync-");
    const git = (args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
    mkdirSync(join(repository, "apps/test-app/src"), { recursive: true });
    writeFileSync(join(repository, ".gitignore"), ".env.local\n", "utf8");
    writeFileSync(join(repository, "apps/test-app/src/app.tsx"), "export const title = 'Old';\n", "utf8");
    writeFileSync(join(repository, "apps/test-app/src/removed.ts"), "export const removed = true;\n", "utf8");
    git(["add", "."]);
    git(["commit", "-m", "app"]);
    const deployed = git(["rev-parse", "HEAD"]);
    expect(deployed).not.toBe(commit);
    git(["rm", "--quiet", "apps/test-app/src/removed.ts"]);
    writeFileSync(join(repository, "apps/test-app/src/added.ts"), "export const added = true;\n", "utf8");
    writeFileSync(join(repository, ".env.local"), "SECRET=1\n", "utf8");
    const { client, execFile, sprite, stopService } = syncSprite(deployed);
    const requests: RsyncRequest[] = [];
    let output = "<f.st...... apps/test-app/src/app.tsx\n<f+++++++++ apps/test-app/src/added.ts\n*deleting   apps/test-app/src/removed.ts\n";
    const rsync = vi.fn(async (request: RsyncRequest) => { requests.push(request); return output; });
    const sync = () => syncPreview({ client, config, cwd: repository, environment: { SPRITES_API_TOKEN: "token" }, rsync, rsyncCommand: "rsync" });

    await expect(sync()).resolves.toEqual({
      built: [],
      changed: ["apps/test-app/src/app.tsx", "apps/test-app/src/added.ts", "apps/test-app/src/removed.ts"],
      name: spriteName,
      url: "https://preview.example.test",
    });
    // Without a recorded sync, the files of the commit `up` deployed are candidates, so the removed one is deleted.
    expect([...requests[0]!.files].sort()).toEqual([
      ".gitignore", "apps/test-app/src/added.ts", "apps/test-app/src/app.tsx", "apps/test-app/src/removed.ts", "tracked.txt",
    ]);
    expect(requests[0]).toMatchObject({ repository: realpathSync(repository), spriteName, token: "token", workspaceDir: config.workspaceDir });
    // Test-app edits reload through Rsbuild; nothing else runs on the Sprite.
    expect(execFile).not.toHaveBeenCalled();
    expect(stopService).not.toHaveBeenCalled();

    rmSync(join(repository, "apps/test-app/src/added.ts"));
    output = "*deleting   apps/test-app/src/added.ts\n";
    await sync();
    // The untracked file the previous sync sent is remembered, so deleting it locally deletes it on the Sprite.
    expect([...requests[1]!.files].sort()).toEqual([".gitignore", "apps/test-app/src/added.ts", "apps/test-app/src/app.tsx", "tracked.txt"]);
    expect(sprite.filesystem).toHaveBeenCalledTimes(1);
  });

  it("rebuilds changed SDK packages in dependency order without restarting Rsbuild", async () => {
    const { repository } = syncRepository("sdk-preview-sync-build-");
    const { client, execFile, stopService } = syncSprite();
    const rsync = vi.fn().mockResolvedValue("<f.st...... packages/react/src/index.ts\n<f.st...... packages/client/src/index.ts\n");
    const result = await syncPreview({ client, config, cwd: repository, environment: { SPRITES_API_TOKEN: "token" }, rsync, rsyncCommand: "rsync" });
    expect(result.built).toEqual(["@caltra/client", "@caltra/react"]);
    expect(execFile).toHaveBeenCalledOnce();
    expect(execFile.mock.calls[0]).toEqual(["/bin/bash", ["-c", SpriteReload.buildScript(["@caltra/client", "@caltra/react"])], expect.objectContaining({ cwd: config.workspaceDir })]);
    expect(stopService).not.toHaveBeenCalled();
  });

  it("restarts the web service after a server SDK rebuild and waits until Rsbuild answers", async () => {
    const { repository } = syncRepository("sdk-preview-sync-server-");
    const { client, execFile, startService, stopService } = syncSprite();
    const rsync = vi.fn().mockResolvedValue("<f.st...... packages/server/src/index.ts\n");
    await syncPreview({ client, config, cwd: repository, environment: { SPRITES_API_TOKEN: "token" }, rsync, rsyncCommand: "rsync" });
    expect(stopService).toHaveBeenCalledWith("web", "10s");
    expect(startService).toHaveBeenCalledWith("web", "2s");
    expect(stopService.mock.invocationCallOrder[0]).toBeLessThan(startService.mock.invocationCallOrder[0]!);
    expect(execFile.mock.calls.map(([, args]) => (args as string[])[1])).toEqual([
      SpriteReload.buildScript(["@caltra/server"]),
      SpriteReload.webReadyScript(config.application.webPort),
    ]);
  });

  it("restarts the web service for demo server or Rsbuild configuration changes", () => {
    expect(SpriteReload.restartsWeb([], ["apps/test-app/rsbuild.config.ts"])).toBe(true);
    expect(SpriteReload.restartsWeb([], ["apps/test-app/server/local_stub.ts"])).toBe(true);
    expect(SpriteReload.restartsWeb([], ["apps/test-app/src/app.tsx"])).toBe(false);
  });

  it("rejects sync when the branch Sprite does not exist", async () => {
    const { repository } = syncRepository("sdk-preview-missing-sync-");
    const client = {
      getSprite: vi.fn().mockRejectedValue(new APIError("missing", { statusCode: 404 })),
    } as unknown as SpritesClient;
    const rsync = vi.fn().mockRejectedValue(new Error("connection closed"));
    await expect(syncPreview({ client, config, cwd: repository, environment: { SPRITES_API_TOKEN: "token" }, rsync, rsyncCommand: "rsync" }))
      .rejects.toThrow("run `npm run sprite-dev -- up`");
  });
});
