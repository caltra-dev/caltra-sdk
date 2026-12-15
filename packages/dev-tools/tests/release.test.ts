import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  checkRegistry,
  compareVersions,
  type Fetcher,
  GitRepository,
  resolveDispatch,
  resolvePullRequest,
  resolvePush,
  sha512Integrity,
  waitForRegistry,
} from "../src/release.js";

class Fixture {
  readonly directory = mkdtempSync(join(tmpdir(), "release-resolver-"));
  readonly repository = new GitRepository(this.directory);

  constructor() {
    this.git("init", "--quiet", "--initial-branch=main");
    this.git("config", "user.email", "test@example.com");
    this.git("config", "user.name", "Test");
    this.manifest("client", { name: "@caltra/client", version: "1.0.0" });
    this.manifest("react", { name: "@caltra/react", version: "2.0.0", dependencies: { "@caltra/client": "1.0.0", react: "^19" } });
    this.manifest("dev-tools", { name: "dev-tools", version: "0.1.0", private: true });
    this.commit("Initial");
  }

  git(...args: string[]): string {
    return execFileSync("git", args, { cwd: this.directory, encoding: "utf8" }).trim();
  }

  manifest(directory: string, manifest: Record<string, unknown>): void {
    mkdirSync(join(this.directory, "packages", directory), { recursive: true });
    writeFileSync(join(this.directory, "packages", directory, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }

  bump(directory: string, name: string, version: string, extra: Record<string, unknown> = {}): void {
    this.manifest(directory, { name, version, ...extra });
  }

  commit(message: string): string {
    this.git("add", "-A");
    this.git("commit", "--quiet", "--allow-empty", "-m", message);
    return this.git("rev-parse", "HEAD");
  }
}

const footer = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";

describe("version ordering", () => {
  it("orders releases, prereleases, and rejects invalid versions", () => {
    expect(compareVersions("1.2.10", "1.2.9")).toBe(1);
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0-rc.10", "1.0.0-rc.9")).toBe(1);
    expect(compareVersions("1.0.0-alpha", "1.0.0-1")).toBe(1);
    expect(compareVersions("1.0.0+build", "1.0.0")).toBe(0);
    expect(() => compareVersions("1.0", "1.0.0")).toThrow(/Invalid package version/u);
  });
});

describe("pull request release-mode declaration", () => {
  it("needs no declaration without a publishable version change", () => {
    const fixture = new Fixture();
    const base = fixture.git("rev-parse", "HEAD");
    fixture.manifest("dev-tools", { name: "dev-tools", version: "0.2.0", private: true });
    fixture.bump("client", "@caltra/client", "1.0.0", { description: "manifest edit without a bump" });
    const head = fixture.commit("Edit manifests");
    expect(resolvePullRequest(fixture.repository, base, head, "")).toEqual({ transitions: [], releaseMode: undefined });
  });

  it("reads a Release-Mode line after the attribution footer, with CRLF bodies", () => {
    const fixture = new Fixture();
    const base = fixture.git("rev-parse", "HEAD");
    fixture.bump("client", "@caltra/client", "1.1.0");
    const head = fixture.commit("Bump client");
    const description = `Summary\r\n\r\n${footer}\r\n\r\nRelease-Mode: full\r\n`;
    expect(resolvePullRequest(fixture.repository, base, head, description)).toEqual({
      transitions: [{ name: "@caltra/client", directory: "packages/client", from: "1.0.0", to: "1.1.0" }],
      releaseMode: "full",
    });
    expect(resolvePullRequest(fixture.repository, base, head, `Summary\n\nRelease-Mode: fast\nRelease-Mode: fast`).releaseMode).toBe("fast");
  });

  it.each([
    // The shape caltra-dev/caltra#93 squash-merged with: GitHub appends its co-author footer after the PR body.
    ["followed by GitHub's squash footer", `Summary\n\nRelease-Mode: fast\n\n---------\n\nCo-authored-by: Claude <noreply@anthropic.com>`, "fast"],
    ["in the middle of the description", "Summary\n\nRelease-Mode: full\n\nMore text\n\n- a list item", "full"],
    ["inside the footer paragraph", `Summary\n\n${footer}\nRelease-Mode: fast`, "fast"],
    ["the first line", "Release-Mode: fast\nSummary", "fast"],
  ])("reads the declaration when it is %s", (_case, description, mode) => {
    const fixture = new Fixture();
    const base = fixture.git("rev-parse", "HEAD");
    fixture.bump("client", "@caltra/client", "1.0.1");
    const head = fixture.commit("Bump client");
    expect(resolvePullRequest(fixture.repository, base, head, description).releaseMode).toBe(mode);
  });

  it.each([
    ["missing", "Summary only", /declares no release mode/u],
    ["only mentioned mid-line", "Summary\n\nThis PR uses Release-Mode: fast for the client.\n\n`Release-Mode: full`", /declares no release mode/u],
    ["indented", "Summary\n\n  Release-Mode: fast", /declares no release mode/u],
    ["unknown", "Summary\n\nRelease-Mode: quick", /unknown release mode: quick/u],
    ["unknown casing", "Summary\n\nRelease-Mode: Fast", /unknown release mode: Fast/u],
    ["contradictory", "Summary\n\nRelease-Mode: fast\nRelease-Mode: full", /conflicting release modes/u],
    ["contradictory across paragraphs", "Release-Mode: full\n\nSummary\n\nRelease-Mode: fast\n\n---------\n\nCo-authored-by: A <a@example.com>", /conflicting release modes/u],
  ])("fails closed when the declaration is %s", (_case, description, error) => {
    const fixture = new Fixture();
    const base = fixture.git("rev-parse", "HEAD");
    fixture.bump("client", "@caltra/client", "1.0.1");
    const head = fixture.commit("Bump client");
    expect(() => resolvePullRequest(fixture.repository, base, head, description)).toThrow(error);
  });

  it("treats a new publishable package as a trigger and rejects version decreases", () => {
    const fixture = new Fixture();
    const base = fixture.git("rev-parse", "HEAD");
    fixture.manifest("server", { name: "@caltra/server", version: "0.1.0" });
    const added = fixture.commit("Add server");
    expect(resolvePullRequest(fixture.repository, base, added, "x\n\nRelease-Mode: fast").transitions)
      .toEqual([{ name: "@caltra/server", directory: "packages/server", from: undefined, to: "0.1.0" }]);
    fixture.bump("client", "@caltra/client", "0.9.0");
    const lowered = fixture.commit("Lower client");
    expect(() => resolvePullRequest(fixture.repository, base, lowered, "x\n\nRelease-Mode: fast"))
      .toThrow(/@caltra\/client version must increase: 1.0.0 -> 0.9.0/u);
  });
});

describe("release-branch push resolution", () => {
  it("publishes increased versions in dependency order with the declared mode", () => {
    const fixture = new Fixture();
    const before = fixture.git("rev-parse", "HEAD");
    fixture.bump("react", "@caltra/react", "2.1.0", { dependencies: { "@caltra/client": "1.1.0" } });
    fixture.bump("client", "@caltra/client", "1.1.0");
    const after = fixture.commit(`Release client and react\n\nBody\n\n${footer}\n\nRelease-Mode: fast`);
    expect(resolvePush(fixture.repository, before, after)).toEqual({
      releaseMode: "fast",
      packages: [{ name: "@caltra/client", version: "1.1.0" }, { name: "@caltra/react", version: "2.1.0" }],
    });
  });

  it("selects full when any release commit in the push declares full", () => {
    const fixture = new Fixture();
    const before = fixture.git("rev-parse", "HEAD");
    fixture.bump("client", "@caltra/client", "1.1.0");
    fixture.commit("Release client\n\nRelease-Mode: full");
    fixture.git("commit", "--quiet", "--allow-empty", "-m", "Docs only");
    fixture.bump("client", "@caltra/client", "1.2.0");
    const after = fixture.commit("Release client again\n\nRelease-Mode: fast");
    expect(resolvePush(fixture.repository, before, after)).toEqual({
      releaseMode: "full",
      packages: [{ name: "@caltra/client", version: "1.2.0" }],
    });
  });

  it("reads a squash-merge commit whose GitHub co-author footer follows the declaration", () => {
    const fixture = new Fixture();
    const before = fixture.git("rev-parse", "HEAD");
    fixture.bump("client", "@caltra/client", "1.1.0");
    const after = fixture.commit("Release client (#93)\n\nSummary\n\nRelease-Mode: fast\n\n---------\n\nCo-authored-by: Claude <noreply@anthropic.com>");
    expect(resolvePush(fixture.repository, before, after)).toEqual({
      releaseMode: "fast",
      packages: [{ name: "@caltra/client", version: "1.1.0" }],
    });
  });

  it("fails before publication when any release commit lacks a valid declaration", () => {
    const fixture = new Fixture();
    const before = fixture.git("rev-parse", "HEAD");
    fixture.bump("client", "@caltra/client", "1.1.0");
    fixture.commit("Release client\n\nRelease-Mode: full");
    fixture.bump("react", "@caltra/react", "2.0.1");
    const after = fixture.commit("Release react without a declaration");
    expect(() => resolvePush(fixture.repository, before, after)).toThrow(/Commit [0-9a-f]{12} changes a release trigger but declares no release mode/u);
  });

  it("publishes nothing for a manifest edit without a version increase", () => {
    const fixture = new Fixture();
    const before = fixture.git("rev-parse", "HEAD");
    fixture.bump("client", "@caltra/client", "1.0.0", { description: "metadata" });
    const after = fixture.commit("Edit client metadata");
    expect(resolvePush(fixture.repository, before, after)).toEqual({ releaseMode: undefined, packages: [] });
  });

  it("fails closed without a previous revision or after a history rewrite", () => {
    const fixture = new Fixture();
    const first = fixture.git("rev-parse", "HEAD");
    expect(() => resolvePush(fixture.repository, "0".repeat(40), first)).toThrow(/no previous revision/u);
    fixture.git("checkout", "--quiet", "--orphan", "other");
    const unrelated = fixture.commit("Unrelated root");
    expect(() => resolvePush(fixture.repository, first, unrelated)).toThrow(/rewrote history/u);
  });
});

describe("manual dispatch", () => {
  it("requires an explicit mode and the release branch", () => {
    const fixture = new Fixture();
    const revision = fixture.git("rev-parse", "HEAD");
    const input = { reference: "refs/heads/main", revision, directory: "react" };
    expect(resolveDispatch(fixture.repository, { ...input, mode: "full" }))
      .toEqual({ releaseMode: "full", packages: [{ name: "@caltra/react", version: "2.0.0" }] });
    expect(() => resolveDispatch(fixture.repository, { ...input, mode: undefined })).toThrow(/There is no default/u);
    expect(() => resolveDispatch(fixture.repository, { ...input, mode: " " })).toThrow(/exactly "fast" or "full"/u);
    expect(() => resolveDispatch(fixture.repository, { ...input, mode: "FULL" })).toThrow(/exactly "fast" or "full"/u);
    expect(() => resolveDispatch(fixture.repository, { ...input, mode: "fast", reference: "refs/heads/feature" }))
      .toThrow(/only from refs\/heads\/main/u);
    expect(() => resolveDispatch(fixture.repository, { ...input, mode: "fast", directory: "dev-tools" }))
      .toThrow(/not a publishable package/u);
  });
});

describe("registry verification", () => {
  const tarball = new TextEncoder().encode("tarball bytes");
  const integrity = sha512Integrity(tarball);
  const artifact = { name: "@caltra/client", version: "1.1.0", integrity };

  function registry(state: { metadata: number; latest: string; listed: boolean; exact: number; tarball: Uint8Array<ArrayBuffer> }): Fetcher {
    return async (url, init) => {
      const response = (status: number, body: unknown, bytes = new Uint8Array()) => ({
        ok: status === 200,
        status,
        json: async () => body,
        arrayBuffer: async () => bytes.slice().buffer,
      });
      if (url === "https://registry.example/@caltra%2fclient") {
        expect(init?.headers?.accept).toBe("application/vnd.npm.install-v1+json");
        return response(state.metadata, {
          "dist-tags": { latest: state.latest },
          versions: state.listed ? { "1.1.0": { dist: { integrity, tarball: "https://registry.example/client-1.1.0.tgz" } } } : {},
        });
      }
      if (url === "https://registry.example/@caltra%2fclient/1.1.0") return response(state.exact, {});
      if (url === "https://registry.example/client-1.1.0.tgz") return response(200, undefined, state.tarball);
      throw new Error(`unexpected ${url}`);
    };
  }

  it("accepts only a listed, latest, downloadable version with the released integrity", async () => {
    const ready = { metadata: 200, latest: "1.1.0", listed: true, exact: 200, tarball };
    expect(await checkRegistry(registry(ready), "https://registry.example", artifact)).toEqual({ ready: true, problems: [] });
    expect((await checkRegistry(registry({ ...ready, metadata: 404 }), "https://registry.example", artifact)).problems)
      .toEqual(["install metadata returned HTTP 404"]);
    expect((await checkRegistry(registry({ ...ready, latest: "1.0.0", listed: false, exact: 404 }), "https://registry.example", artifact)).problems)
      .toEqual(["install metadata does not list 1.1.0", "latest still points to 1.0.0", "exact version document returned HTTP 404"]);
    expect((await checkRegistry(registry({ ...ready, tarball: new Uint8Array([1]) }), "https://registry.example", artifact)).problems)
      .toEqual([`downloaded tarball integrity is ${sha512Integrity(new Uint8Array([1]))}`]);
  });

  it("retries until the registry catches up, within a bound", async () => {
    let clock = 0;
    let calls = 0;
    const lagging = { metadata: 404, latest: "1.0.0", listed: false, exact: 404, tarball };
    const fetcher: Fetcher = async (url, init) => {
      if (url.endsWith("%2fclient")) calls += 1;
      const settled = calls >= 3 ? { ...lagging, metadata: 200, latest: "1.1.0", listed: true, exact: 200 } : lagging;
      return registry(settled)(url, init);
    };
    const options = { registry: "https://registry.example", intervalMs: 10_000, now: () => clock, sleep: async (ms: number) => { clock += ms; }, log: () => {} };
    await waitForRegistry([artifact], { ...options, fetcher, timeoutMs: 60_000 });
    expect(calls).toBe(3);

    clock = 0;
    await expect(waitForRegistry([artifact], { ...options, fetcher: registry(lagging), timeoutMs: 30_000 }))
      .rejects.toThrow(/Not installable within 30s: @caltra\/client@1.1.0/u);
    expect(clock).toBe(30_000);
  });
});
