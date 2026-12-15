#!/usr/bin/env node
// Typed SDK release resolver. It is the only parser of `Release-Mode` trailers.
//
// The module imports only Node.js built-ins, so release workflows run it with Node's type
// stripping (`node packages/dev-tools/src/release.ts ...`) without installing dependencies.
// Keep the syntax erasable: no enums, namespaces, or parameter properties.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type ReleaseMode = "fast" | "full";

export const releaseModes: readonly ReleaseMode[] = ["fast", "full"];

/** A publishable workspace (`packages/<directory>`, not private) at one revision. */
export interface PublishablePackage {
  readonly name: string;
  readonly directory: string;
  readonly version: string;
  readonly internalDependencies: readonly string[];
}

export interface VersionTransition {
  readonly name: string;
  readonly directory: string;
  readonly from: string | undefined;
  readonly to: string;
}

/** One packed tarball in the release artifact manifest. */
export interface PackedArtifact {
  readonly name: string;
  readonly version: string;
  readonly file: string;
  readonly integrity: string;
}

export class ReleaseError extends Error {
  override readonly name = "ReleaseError";
}

const trailerKey = "release-mode";
const zeroRevision = /^0+$/u;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export function assertVersion(version: string, source: string): void {
  if (!versionPattern.test(version)) throw new ReleaseError(`${source} has an invalid version "${version}".`);
}

/** Semantic-version ordering (build metadata ignored). Throws on an invalid version. */
export function compareVersions(left: string, right: string): number {
  const parse = (version: string) => {
    const match = versionPattern.exec(version);
    if (!match) throw new ReleaseError(`Invalid package version "${version}".`);
    return { core: [match[1], match[2], match[3]].map(Number), prerelease: match[4]?.split(".") ?? [] };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return Math.sign(b.prerelease.length - a.prerelease.length);
  }
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/u.test(x);
    const yNumeric = /^\d+$/u.test(y);
    if (xNumeric && yNumeric) return Math.sign(Number(x) - Number(y));
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** Git access used by the resolver. Tests run it against real temporary repositories. */
export class GitRepository {
  readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  git(args: readonly string[], input?: string): string {
    return execFileSync("git", args, {
      cwd: this.directory,
      encoding: "utf8",
      input,
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
  }

  revision(reference: string): string {
    return this.git(["rev-parse", "--verify", `${reference}^{commit}`]).trim();
  }

  isAncestor(ancestor: string, descendant: string): boolean {
    try {
      this.git(["merge-base", "--is-ancestor", ancestor, descendant]);
      return true;
    } catch {
      return false;
    }
  }

  /** Commits reachable from `to` but not `from`, oldest first. */
  commits(from: string, to: string): string[] {
    return this.git(["rev-list", "--reverse", `${from}..${to}`]).split("\n").filter(Boolean);
  }

  firstParent(commit: string): string | undefined {
    const [, parent] = this.git(["rev-list", "--parents", "-n", "1", commit]).trim().split(" ");
    return parent;
  }

  message(commit: string): string {
    return this.git(["log", "-1", "--format=%B", commit]);
  }

  /** Trailers of a message's final paragraph, exactly as `git interpret-trailers --parse` reads them. */
  trailers(message: string): Array<{ key: string; value: string }> {
    const normalized = message.replace(/\r\n?/gu, "\n");
    return this.git(["interpret-trailers", "--parse", "--no-divider"], normalized)
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const separator = line.indexOf(":");
        return { key: line.slice(0, separator).trim(), value: line.slice(separator + 1).trim() };
      });
  }

  publishablePackages(revision: string): Map<string, PublishablePackage> {
    const packages = new Map<string, PublishablePackage>();
    const entries = this.git(["ls-tree", "--name-only", `${revision}:packages`]).split("\n").filter(Boolean);
    for (const directory of entries) {
      let source: string;
      try {
        source = this.git(["show", `${revision}:packages/${directory}/package.json`]);
      } catch {
        continue;
      }
      const manifest = JSON.parse(source) as {
        name?: unknown; version?: unknown; private?: unknown; dependencies?: Record<string, string>;
      };
      if (manifest.private === true || typeof manifest.name !== "string") continue;
      if (typeof manifest.version !== "string") {
        throw new ReleaseError(`packages/${directory}/package.json at ${revision.slice(0, 12)} has no version.`);
      }
      packages.set(manifest.name, {
        name: manifest.name,
        directory: `packages/${directory}`,
        version: manifest.version,
        internalDependencies: Object.keys(manifest.dependencies ?? {}),
      });
    }
    for (const [name, entry] of packages) {
      packages.set(name, { ...entry, internalDependencies: entry.internalDependencies.filter((dependency) => packages.has(dependency)) });
    }
    return packages;
  }
}

/**
 * Publishable version changes from `base` to `head`. A release trigger is a changed version of a
 * publishable package, or a new publishable package. Versions may only increase.
 */
export function versionTransitions(repository: GitRepository, base: string, head: string): VersionTransition[] {
  const before = repository.publishablePackages(base);
  const after = repository.publishablePackages(head);
  const transitions: VersionTransition[] = [];
  for (const entry of after.values()) {
    const previous = before.get(entry.name)?.version;
    if (previous === entry.version) continue;
    assertVersion(entry.version, entry.name);
    if (previous !== undefined && compareVersions(entry.version, previous) <= 0) {
      throw new ReleaseError(`${entry.name} version must increase: ${previous} -> ${entry.version}.`);
    }
    transitions.push({ name: entry.name, directory: entry.directory, from: previous, to: entry.version });
  }
  return orderByDependencies(transitions, after);
}

/** Orders entries so that internal dependencies are published before their dependents. */
export function orderByDependencies<T extends { readonly name: string }>(
  entries: readonly T[],
  packages: ReadonlyMap<string, PublishablePackage>,
): T[] {
  const ordered: T[] = [];
  const visiting = new Set<string>();
  const done = new Set<string>();
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const visit = (name: string) => {
    if (done.has(name)) return;
    if (visiting.has(name)) throw new ReleaseError(`Internal dependency cycle through ${name}.`);
    visiting.add(name);
    for (const dependency of packages.get(name)?.internalDependencies ?? []) visit(dependency);
    visiting.delete(name);
    done.add(name);
    const entry = byName.get(name);
    if (entry) ordered.push(entry);
  };
  for (const name of [...byName.keys()].sort()) visit(name);
  return ordered;
}

/**
 * Reads the single `Release-Mode` declaration of a PR description or commit message. Fails when it
 * is missing, unknown, or contradictory. Repeating the same value is accepted.
 */
export function declaredReleaseMode(repository: GitRepository, message: string, source: string): ReleaseMode {
  const values = repository.trailers(message)
    .filter((trailer) => trailer.key.toLowerCase() === trailerKey)
    .map((trailer) => trailer.value);
  if (values.length === 0) {
    throw new ReleaseError(
      `${source} changes a release trigger but declares no release mode. End it with a final paragraph that is only `
      + "`Release-Mode: fast` or `Release-Mode: full`, after any attribution footer.",
    );
  }
  const unknown = values.filter((value) => !releaseModes.includes(value as ReleaseMode));
  if (unknown.length > 0) {
    throw new ReleaseError(`${source} declares an unknown release mode: ${unknown.join(", ")}. Use fast or full.`);
  }
  const modes = new Set(values as ReleaseMode[]);
  if (modes.size > 1) throw new ReleaseError(`${source} declares conflicting release modes: ${[...modes].join(" and ")}.`);
  return values[0] as ReleaseMode;
}

export function parseReleaseMode(value: string | undefined, source: string): ReleaseMode {
  const mode = value?.trim();
  if (!mode || !releaseModes.includes(mode as ReleaseMode)) {
    throw new ReleaseError(`${source} must be exactly "fast" or "full"; got ${JSON.stringify(value ?? "")}. There is no default.`);
  }
  return mode as ReleaseMode;
}

export interface PullRequestResolution {
  readonly transitions: VersionTransition[];
  readonly releaseMode: ReleaseMode | undefined;
}

/** PR validation: release triggers between base and the candidate need a declaration in the PR description. */
export function resolvePullRequest(repository: GitRepository, base: string, head: string, description: string): PullRequestResolution {
  const transitions = versionTransitions(repository, base, head);
  if (transitions.length === 0) return { transitions, releaseMode: undefined };
  return { transitions, releaseMode: declaredReleaseMode(repository, description, "The pull request description") };
}

export interface PublicationResolution {
  readonly releaseMode: ReleaseMode | undefined;
  readonly packages: Array<{ name: string; version: string }>;
}

/**
 * Release-branch push: every commit in `before..after` that changes a release trigger must carry its
 * own `Release-Mode` trailer; any `full` selects full mode. Publishes only increased versions.
 */
export function resolvePush(repository: GitRepository, before: string, after: string): PublicationResolution {
  if (zeroRevision.test(before)) {
    throw new ReleaseError("The push has no previous revision. Publish explicitly with workflow_dispatch and a release_mode.");
  }
  const base = repository.revision(before);
  const head = repository.revision(after);
  if (!repository.isAncestor(base, head)) {
    throw new ReleaseError(`The push rewrote history (${base.slice(0, 12)} is not an ancestor of ${head.slice(0, 12)}).`);
  }
  const modes: ReleaseMode[] = [];
  for (const commit of repository.commits(base, head)) {
    const parent = repository.firstParent(commit);
    if (parent === undefined) throw new ReleaseError(`Commit ${commit.slice(0, 12)} has no parent.`);
    if (versionTransitions(repository, parent, commit).length === 0) continue;
    modes.push(declaredReleaseMode(repository, repository.message(commit), `Commit ${commit.slice(0, 12)}`));
  }
  const packages = versionTransitions(repository, base, head).map(({ name, to }) => ({ name, version: to }));
  if (packages.length === 0) return { releaseMode: modes.length > 0 ? combine(modes) : undefined, packages };
  return { releaseMode: combine(modes), packages };
}

function combine(modes: readonly ReleaseMode[]): ReleaseMode {
  if (modes.length === 0) throw new ReleaseError("A version increase has no release-trigger commit with a Release-Mode trailer.");
  return modes.includes("full") ? "full" : "fast";
}

/** Manual dispatch: an explicit package and mode, only from the release branch. */
export function resolveDispatch(
  repository: GitRepository,
  input: { reference: string; revision: string; directory: string; mode: string | undefined },
): PublicationResolution {
  if (input.reference !== "refs/heads/main") {
    throw new ReleaseError(`Manual publication runs only from refs/heads/main, not ${input.reference}.`);
  }
  const releaseMode = parseReleaseMode(input.mode, "The release_mode input");
  const selected = [...repository.publishablePackages(input.revision).values()]
    .find((entry) => entry.directory === `packages/${input.directory}`);
  if (!selected) throw new ReleaseError(`packages/${input.directory} is not a publishable package.`);
  assertVersion(selected.version, selected.name);
  return { releaseMode, packages: [{ name: selected.name, version: selected.version }] };
}

export function sha512Integrity(bytes: Uint8Array): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** Reads an artifact manifest and checks every tarball still has its recorded integrity. */
export function readArtifacts(manifestPath: string): PackedArtifact[] {
  const directory = resolve(manifestPath, "..");
  const artifacts = JSON.parse(readFileSync(manifestPath, "utf8")) as PackedArtifact[];
  for (const artifact of artifacts) {
    const actual = sha512Integrity(readFileSync(join(directory, artifact.file)));
    if (actual !== artifact.integrity) {
      throw new ReleaseError(`${artifact.file} changed after packing: ${actual} != ${artifact.integrity}.`);
    }
  }
  return artifacts;
}

export interface RegistryCheck {
  readonly ready: boolean;
  readonly problems: string[];
}

export type Fetcher = (url: string, init?: { headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

/**
 * Checks what a dependent install sees: the abbreviated install metadata, the exact-version
 * document, the `latest` tag, and a downloaded tarball whose integrity matches the release.
 */
export async function checkRegistry(
  fetcher: Fetcher,
  registry: string,
  artifact: { name: string; version: string; integrity: string },
): Promise<RegistryCheck> {
  const problems: string[] = [];
  const base = `${registry.replace(/\/+$/u, "")}/${artifact.name.replace("/", "%2f")}`;
  const install = await fetcher(base, { headers: { accept: "application/vnd.npm.install-v1+json" } });
  if (!install.ok) return { ready: false, problems: [`install metadata returned HTTP ${install.status}`] };
  const document = await install.json() as {
    "dist-tags"?: Record<string, string>;
    versions?: Record<string, { dist?: { integrity?: string; tarball?: string } }>;
  };
  const listed = document.versions?.[artifact.version];
  if (!listed) problems.push(`install metadata does not list ${artifact.version}`);
  else if (listed.dist?.integrity !== artifact.integrity) problems.push(`install metadata integrity is ${listed.dist?.integrity ?? "missing"}`);
  const latest = document["dist-tags"]?.latest;
  if (!artifact.version.includes("-") && latest !== undefined && compareVersions(latest, artifact.version) < 0) {
    problems.push(`latest still points to ${latest}`);
  }
  const exact = await fetcher(`${base}/${encodeURIComponent(artifact.version)}`);
  if (!exact.ok) problems.push(`exact version document returned HTTP ${exact.status}`);
  const tarball = listed?.dist?.tarball;
  if (tarball) {
    const download = await fetcher(tarball);
    if (!download.ok) problems.push(`tarball returned HTTP ${download.status}`);
    else {
      const integrity = sha512Integrity(new Uint8Array(await download.arrayBuffer()));
      if (integrity !== artifact.integrity) problems.push(`downloaded tarball integrity is ${integrity}`);
    }
  }
  return { ready: problems.length === 0, problems };
}

/** Polls until every artifact is installable from the registry, or fails after `timeoutMs`. */
export async function waitForRegistry(
  artifacts: ReadonlyArray<{ name: string; version: string; integrity: string }>,
  options: {
    fetcher: Fetcher;
    registry: string;
    timeoutMs: number;
    intervalMs: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    log?: (line: string) => void;
  },
): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const log = options.log ?? console.log;
  const deadline = now() + options.timeoutMs;
  const pending = new Map(artifacts.map((artifact) => [`${artifact.name}@${artifact.version}`, artifact]));
  for (let attempt = 1; ; attempt += 1) {
    for (const [id, artifact] of pending) {
      let check: RegistryCheck;
      try {
        check = await checkRegistry(options.fetcher, options.registry, artifact);
      } catch (error) {
        check = { ready: false, problems: [error instanceof Error ? error.message : String(error)] };
      }
      if (check.ready) {
        pending.delete(id);
        log(`${id} is installable from ${options.registry} (attempt ${attempt}).`);
      } else {
        log(`${id} not ready (attempt ${attempt}): ${check.problems.join("; ")}`);
      }
    }
    if (pending.size === 0) return;
    if (now() + options.intervalMs > deadline) {
      throw new ReleaseError(`Not installable within ${Math.round(options.timeoutMs / 1000)}s: ${[...pending.keys()].join(", ")}.`);
    }
    await sleep(options.intervalMs);
  }
}

// ---------------------------------------------------------------------------------------------
// Command line used by the GitHub workflows.

function argument(args: readonly string[], name: string): string {
  const index = args.indexOf(`--${name}`);
  const value = index >= 0 ? args[index + 1] : undefined;
  if (value === undefined) throw new ReleaseError(`Missing --${name}.`);
  return value;
}

function writeOutputs(outputs: Record<string, string>): void {
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}`);
  for (const line of lines) console.log(line);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
}

function publicationOutputs(resolution: PublicationResolution): Record<string, string> {
  return {
    publish: String(resolution.packages.length > 0),
    release_mode: resolution.releaseMode ?? "",
    packages: JSON.stringify(resolution.packages),
  };
}

function npm(args: readonly string[], cwd: string): string {
  return execFileSync("npm", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

function publishedIntegrity(name: string, version: string, cwd: string): string | undefined {
  try {
    const output = npm(["view", `${name}@${version}`, "dist.integrity", "--json"], cwd).trim();
    return output ? JSON.parse(output) as string : undefined;
  } catch {
    return undefined;
  }
}

export async function main(args: readonly string[], cwd = process.cwd()): Promise<void> {
  const [command, ...rest] = args;
  const repository = new GitRepository(cwd);
  switch (command) {
    case "pr": {
      const base = repository.revision(argument(rest, "base"));
      const head = repository.revision(argument(rest, "head"));
      const resolution = resolvePullRequest(repository, base, head, process.env.RELEASE_PR_DESCRIPTION ?? "");
      for (const transition of resolution.transitions) {
        console.log(`Release trigger: ${transition.name} ${transition.from ?? "(new)"} -> ${transition.to}`);
      }
      if (resolution.transitions.length === 0) console.log("No release trigger; no Release-Mode declaration is needed.");
      writeOutputs({ release_mode: resolution.releaseMode ?? "" });
      return;
    }
    case "push":
      writeOutputs(publicationOutputs(resolvePush(repository, argument(rest, "before"), argument(rest, "after"))));
      return;
    case "dispatch":
      writeOutputs(publicationOutputs(resolveDispatch(repository, {
        reference: argument(rest, "ref"),
        revision: repository.revision("HEAD"),
        directory: argument(rest, "package"),
        mode: process.env.RELEASE_MODE_INPUT,
      })));
      return;
    case "pack": {
      // Packs every publishable package (built beforehand) so the full suite can test them together.
      const out = resolve(cwd, argument(rest, "out"));
      mkdirSync(out, { recursive: true });
      const packages = repository.publishablePackages(repository.revision("HEAD"));
      const artifacts: PackedArtifact[] = [];
      for (const entry of orderByDependencies([...packages.values()], packages)) {
        const [packed] = JSON.parse(npm(["pack", `--workspace=${entry.name}`, "--pack-destination", out, "--json"], cwd)) as
          Array<{ filename: string; integrity: string; version: string }>;
        if (!packed || packed.version !== entry.version) throw new ReleaseError(`npm pack did not produce ${entry.name}@${entry.version}.`);
        const file = basename(packed.filename);
        const integrity = sha512Integrity(readFileSync(join(out, file)));
        if (integrity !== packed.integrity) throw new ReleaseError(`${file} integrity differs from npm pack's report.`);
        artifacts.push({ name: entry.name, version: entry.version, file, integrity });
        console.log(`Packed ${entry.name}@${entry.version} ${integrity}`);
      }
      writeFileSync(join(out, "manifest.json"), `${JSON.stringify(artifacts, null, 2)}\n`);
      return;
    }
    case "install-packed": {
      // Replaces the workspace links in node_modules with the packed tarballs' contents.
      const manifest = resolve(cwd, argument(rest, "manifest"));
      for (const artifact of readArtifacts(manifest)) {
        const target = join(cwd, "node_modules", ...artifact.name.split("/"));
        rmSync(target, { recursive: true, force: true });
        mkdirSync(target, { recursive: true });
        execFileSync("tar", ["-xzf", join(resolve(manifest, ".."), artifact.file), "--strip-components=1", "-C", target]);
        if (realpathSync(target).startsWith(join(realpathSync(cwd), "packages"))) {
          throw new ReleaseError(`${artifact.name} still resolves to workspace source.`);
        }
        console.log(`Installed packed ${artifact.name}@${artifact.version} into ${target}`);
      }
      return;
    }
    case "consumer-smoke": {
      // Installs the tarballs into a fresh project, as a dependent would, and imports the Node entries.
      const manifest = resolve(cwd, argument(rest, "manifest"));
      const consumer = resolve(cwd, argument(rest, "directory"));
      const tarballs = readArtifacts(manifest).map((artifact) => join(resolve(manifest, ".."), artifact.file));
      mkdirSync(consumer, { recursive: true });
      writeFileSync(join(consumer, "package.json"), `${JSON.stringify({ name: "release-consumer", private: true, type: "module" })}\n`);
      execFileSync("npm", ["install", "--no-audit", "--no-fund", ...tarballs], { cwd: consumer, stdio: "inherit" });
      const entries = argument(rest, "import").split(",");
      execFileSync(process.execPath, [
        "--input-type=module",
        "-e",
        `for (const entry of ${JSON.stringify(entries)}) { await import(entry); console.log("imported " + entry); }`,
      ], { cwd: consumer, stdio: "inherit" });
      return;
    }
    case "publish": {
      // Publishes the selected, already tested tarballs in dependency order, then waits until a
      // dependent install can download each exact version.
      const selected = JSON.parse(argument(rest, "packages")) as Array<{ name: string; version: string }>;
      const manifest = resolve(cwd, argument(rest, "manifest"));
      const artifacts = readArtifacts(manifest);
      const released: Array<{ name: string; version: string; integrity: string }> = [];
      for (const artifact of artifacts) {
        const wanted = selected.find((entry) => entry.name === artifact.name);
        if (!wanted) continue;
        if (wanted.version !== artifact.version) {
          throw new ReleaseError(`Resolved ${artifact.name}@${wanted.version} but packed ${artifact.version}.`);
        }
        const existing = publishedIntegrity(artifact.name, artifact.version, cwd);
        if (existing !== undefined) {
          console.log(`${artifact.name}@${artifact.version} is already published (${existing}); not publishing again.`);
          released.push({ name: artifact.name, version: artifact.version, integrity: existing });
          continue;
        }
        npm(["publish", join(resolve(manifest, ".."), artifact.file), "--access", "public"], cwd);
        console.log(`Published ${artifact.name}@${artifact.version} ${artifact.integrity}`);
        released.push(artifact);
      }
      if (released.length !== selected.length) {
        throw new ReleaseError(`The artifact manifest lacks a selected package: ${JSON.stringify(selected)}.`);
      }
      await waitForRegistry(released, {
        fetcher: fetch as unknown as Fetcher,
        registry: process.env.RELEASE_REGISTRY ?? "https://registry.npmjs.org",
        timeoutMs: Number(argument(rest, "timeout-seconds")) * 1000,
        intervalMs: Number(argument(rest, "interval-seconds")) * 1000,
      });
      return;
    }
    case "verify-registry": {
      await waitForRegistry([{ name: argument(rest, "name"), version: argument(rest, "version"), integrity: argument(rest, "integrity") }], {
        fetcher: fetch as unknown as Fetcher,
        registry: process.env.RELEASE_REGISTRY ?? "https://registry.npmjs.org",
        timeoutMs: Number(argument(rest, "timeout-seconds")) * 1000,
        intervalMs: Number(argument(rest, "interval-seconds")) * 1000,
      });
      return;
    }
    default:
      throw new ReleaseError(
        "Usage: release.ts <pr --base R --head R | push --before R --after R | dispatch --ref REF --package DIR"
        + " | pack --out DIR | install-packed --manifest FILE | consumer-smoke --manifest FILE --directory DIR --import A,B"
        + " | publish --manifest FILE --packages JSON"
        + " --timeout-seconds N --interval-seconds N | verify-registry --name N --version V --integrity I"
        + " --timeout-seconds N --interval-seconds N>",
      );
  }
}

const invoked = process.argv[1] && existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : undefined;
if (invoked === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::${message.replace(/\r?\n/gu, " ")}`);
    process.exitCode = 1;
  });
}
