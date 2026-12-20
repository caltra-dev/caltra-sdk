#!/usr/bin/env node
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

import { SpritesClient } from "@fly/sprites";

type Probe = {
  apply: (source: string, marker: string) => string;
  file: string;
  method?: "GET" | "POST";
  name: string;
  path: string;
  browserBundle?: boolean;
};
type Mode = "sync" | "sync-core";
type Result = { commandSeconds: number; mode: Mode; probe: string; round: number; step: "apply" | "revert"; visibleSeconds: number };

/**
 * Measures how long an edit takes from the edit until it is visible at the branch Sprite preview URL, applied and
 * reverted, over several rounds. Probes: a browser module bundled by Rsbuild, the local API stub, and an SDK package
 * the test app reads from its compiled `dist` (rebuilt by `sync`). Run after `up`:
 *
 *   npm run build -w dev-tools && npx gitvaulty run -f .env.dev-tools -- \
 *     node scripts/run-with-env.mjs .env.dev-tools -- node scripts/sprite/measure-reload.mts [--rounds 2] [sync-core|sync ...]
 *
 * `sync-core` runs the built dev-tools CLI `sync` with the already loaded environment; `sync` runs
 * `npm run sprite-dev -- sync`, including its GitVaulty and build wrapper. The tracked tree must be clean, and every
 * probe file is restored even when a measurement fails.
 */
class ReloadMeasurement {
  private static probes(): Probe[] {
    return [
      {
        apply: (source, marker) => `${source}\nconsole.debug("${marker}");\n`,
        file: "apps/test-app/src/preview_fetch.ts",
        name: "test-app",
        path: "/",
        browserBundle: true,
      },
      {
        apply: (source, marker) => {
          const anchor = 'json({ authorization_code: "local-stub-code",';
          if (!source.includes(anchor)) throw new Error("The stub authorization route changed; update the server probe.");
          return source.replace(anchor, `json({ probe: "${marker}", authorization_code: "local-stub-code",`);
        },
        file: "apps/test-app/server/local_stub.ts",
        method: "POST",
        name: "rsbuild-server",
        path: "/demo/stub/api/client-authorization",
      },
      {
        apply: (source, marker) => `${source}\nconsole.debug("${marker}");\n`,
        file: "packages/react/src/ui/index.ts",
        name: "sdk-react",
        path: "/",
        browserBundle: true,
      },
    ];
  }

  private readonly results: Result[] = [];
  private readonly token: string;
  private readonly url: string;

  // Node runs this file by stripping types, which does not support constructor parameter properties.
  private constructor(token: string, url: string) {
    this.token = token;
    this.url = url;
  }

  static async main(argv: string[], environment: NodeJS.ProcessEnv): Promise<void> {
    const token = environment.SPRITES_API_TOKEN?.trim();
    if (!token) throw new Error("SPRITES_API_TOKEN is required; run through the GitVaulty wrapper shown in this file.");
    const roundsIndex = argv.indexOf("--rounds");
    const rounds = roundsIndex >= 0 ? Number(argv[roundsIndex + 1]) : 2;
    const modes = argv.filter((_, index) => roundsIndex < 0 || (index !== roundsIndex && index !== roundsIndex + 1));
    for (const mode of modes) if (mode !== "sync" && mode !== "sync-core") throw new Error(`Unknown mode: ${mode}`);
    if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error("--rounds must be a positive integer.");
    if (ReloadMeasurement.run("git", ["status", "--porcelain", "--untracked-files=no"]).trim()) {
      throw new Error("Commit or discard tracked changes before measuring.");
    }
    const status = JSON.parse(ReloadMeasurement.run("node", ["packages/dev-tools/dist/cli.js", "status"]).trim().split("\n").at(-1)!) as { commit: string; name: string };
    const sprite = await new SpritesClient(token).getSprite(status.name);
    if (!sprite.url) throw new Error("Sprites did not return a preview URL.");
    const probes = ReloadMeasurement.probes();
    const measurement = new ReloadMeasurement(token, sprite.url);
    for (let round = 1; round <= rounds; round += 1) {
      for (const mode of (modes.length > 0 ? modes : ["sync"]) as Mode[]) await measurement.measure(probes, mode, round);
    }
    process.stdout.write(`${JSON.stringify({ commit: status.commit, results: measurement.results, url: sprite.url }, null, 2)}\n`);
  }

  private static run(command: string, args: string[], options: SpawnSyncOptions = {}): string {
    const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, ...options });
    if (result.status !== 0) {
      throw new Error(`${command} ${args.join(" ")} failed (exit ${result.status}): ${String(result.stderr || result.stdout).slice(-2_000)}`);
    }
    return String(result.stdout);
  }

  private async measure(probes: Probe[], mode: Mode, round: number): Promise<void> {
    for (const probe of probes) {
      const original = readFileSync(probe.file, "utf8");
      const marker = `reload-probe-${Date.now()}`;
      try {
        for (const [step, contents, present] of [["apply", probe.apply(original, marker), true], ["revert", original, false]] as const) {
          const started = Date.now();
          writeFileSync(probe.file, contents);
          if (mode === "sync-core") ReloadMeasurement.run("node", ["packages/dev-tools/dist/cli.js", "sync"]);
          else ReloadMeasurement.run("npm", ["run", "sprite-dev", "--", "sync"]);
          const delivered = Date.now();
          const visible = await this.waitFor(probe, marker, present);
          this.results.push({ commandSeconds: (delivered - started) / 1_000, mode, probe: probe.name, round, step, visibleSeconds: (visible - started) / 1_000 });
          process.stderr.write(`${JSON.stringify(this.results.at(-1))}\n`);
        }
      } finally {
        if (readFileSync(probe.file, "utf8") !== original) writeFileSync(probe.file, original);
      }
    }
  }

  /** Polls the private preview URL until the body does (or no longer does) contain the marker. */
  private async waitFor(probe: Probe, marker: string, present: boolean, deadlineSeconds = 300): Promise<number> {
    const deadline = Date.now() + deadlineSeconds * 1_000;
    let lastStatus: number | undefined;
    while (Date.now() < deadline) {
      let response: Response | undefined;
      try {
        response = await fetch(`${this.url}${probe.path}`, {
          headers: { Authorization: `Bearer ${this.token}` },
          method: probe.method ?? "GET",
          redirect: "manual",
        });
      } catch {
        // Rsbuild is briefly unreachable while it restarts.
      }
      if (response) {
        lastStatus = response.status;
        if (response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400)) {
          throw new Error(`The preview URL rejected token access (HTTP ${response.status}).`);
        }
        if (response.ok) {
          const html = await response.text();
          const body = probe.browserBundle ? await this.browserBundle(html) : html;
          if (body !== undefined && body.includes(marker) === present) return Date.now();
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`${probe.path} did not ${present ? "show" : "drop"} ${marker} within ${deadlineSeconds}s (last HTTP ${lastStatus}).`);
  }

  private async browserBundle(html: string): Promise<string | undefined> {
    const origin = new URL(this.url).origin;
    const entries = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gu)]
      .map(([, path]) => new URL(path!, this.url))
      .filter((asset) => asset.origin === origin);
    if (entries.length === 0) return undefined;
    try {
      const scripts = await Promise.all(entries.map(async (asset) => {
        const response = await fetch(asset, { headers: { Authorization: `Bearer ${this.token}` }, redirect: "manual" });
        if (!response.ok) throw new Error("Bundle temporarily unavailable.");
        return response.text();
      }));
      return scripts.join("\n");
    } catch {
      return undefined;
    }
  }
}

await ReloadMeasurement.main(process.argv.slice(2), process.env);
