import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { loadConfigDocument, z } from "meldkit";
import { describe, expect, it } from "vitest";

const directory = fileURLToPath(new URL("../../../.github/workflows/", import.meta.url));
const stepSchema = z.object({
  run: z.string().optional(),
  uses: z.string().optional(),
  if: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
}).passthrough();
const workflowSchema = z.object({
  on: z.record(z.string(), z.unknown()),
  permissions: z.record(z.string(), z.string()),
  concurrency: z.object({ group: z.string(), "cancel-in-progress": z.boolean() }).optional(),
  jobs: z.record(z.string(), z.object({
    if: z.string().optional(),
    needs: z.union([z.string(), z.array(z.string())]).optional(),
    uses: z.string().optional(),
    with: z.record(z.string(), z.string()).optional(),
    permissions: z.record(z.string(), z.string()).optional(),
    steps: z.array(stepSchema).optional(),
  }).passthrough()),
}).passthrough();
const workflows = new Map(readdirSync(directory)
  .filter((file) => /\.ya?ml$/u.test(file))
  .map((file) => [file, workflowSchema.parse(loadConfigDocument({ path: file, cwd: directory, env: {} }))]));

function workflow(file: string) {
  const loaded = workflows.get(file);
  if (!loaded) throw new Error(`${file} is missing`);
  return loaded;
}

function runs(file: string, job: string): string[] {
  return (workflow(file).jobs[job]?.steps ?? []).flatMap((step) => step.run ?? []);
}

const prConcurrency = {
  group: "${{ github.workflow }}-${{ github.event.pull_request.number }}",
  "cancel-in-progress": true,
};
const resolver = "node packages/dev-tools/src/release.ts";

describe("SDK workflow event contract", () => {
  it("limits entry points to PR checks, release-trigger pushes, explicit dispatch, and reusable calls", () => {
    expect([...workflows.keys()].sort()).toEqual(["full-suite.yml", "pack.yml", "publish.yml", "release-policy.yml", "validate.yml"]);
    expect(Object.keys(workflow("validate.yml").on)).toEqual(["pull_request"]);
    expect(Object.keys(workflow("release-policy.yml").on)).toEqual(["pull_request"]);
    expect(Object.keys(workflow("pack.yml").on)).toEqual(["workflow_call"]);
    expect(Object.keys(workflow("full-suite.yml").on)).toEqual(["workflow_call", "workflow_dispatch"]);
    // Only a publishable package manifest on main starts a push run; every other push starts none.
    expect(workflow("publish.yml").on.push).toEqual({ branches: ["main"], paths: ["packages/*/package.json"] });
    for (const [file, loaded] of workflows) {
      if (file !== "publish.yml") expect(loaded.on).not.toHaveProperty("push");
      expect(loaded.on).not.toHaveProperty("schedule");
      expect(loaded.on).not.toHaveProperty("workflow_run");
      for (const job of Object.values(loaded.jobs)) {
        for (const step of job.steps ?? []) {
          if (step.uses) expect(step.uses).toMatch(/^actions\/(checkout|setup-node|upload-artifact|download-artifact)@[a-f0-9]{40}$/u);
        }
      }
    }
  });

  it("keeps required PR validation to the fast check set with a stable status", () => {
    const validate = workflow("validate.yml");
    expect(validate.on.pull_request).toEqual({ types: ["opened", "synchronize", "reopened"] });
    expect(Object.keys(validate.jobs)).toEqual(["validate"]);
    expect(validate.concurrency).toEqual(prConcurrency);
    expect(validate.permissions).toEqual({ contents: "read" });
    expect(validate.jobs.validate).not.toHaveProperty("permissions");
    expect(validate.jobs.validate).not.toHaveProperty("environment");
    expect(validate.jobs.validate).toHaveProperty("timeout-minutes", 10);
    expect(runs("validate.yml", "validate")).toEqual([
      "npm install --global npm@11.19.0", "npm ci", "npm run typecheck", "npm test", "npm run build",
    ]);
    for (const step of validate.jobs.validate?.steps ?? []) expect(step.if).toBeUndefined();
  });

  it("checks the PR description's Release-Mode, including after description edits", () => {
    const policy = workflow("release-policy.yml");
    expect(policy.on.pull_request).toEqual({ types: ["opened", "synchronize", "reopened", "edited"] });
    expect(Object.keys(policy.jobs)).toEqual(["release-mode"]);
    expect(policy.concurrency).toEqual(prConcurrency);
    expect(policy.permissions).toEqual({ contents: "read" });
    const steps = policy.jobs["release-mode"]?.steps ?? [];
    expect(steps.flatMap((step) => step.run ?? [])).toEqual([`${resolver} pr --base HEAD^1 --head HEAD`]);
    expect(steps.at(-1)?.env).toEqual({ RELEASE_PR_DESCRIPTION: "${{ github.event.pull_request.body }}" });
  });

  it("requires an explicit release mode for manual publication", () => {
    expect(workflow("publish.yml").on.workflow_dispatch).toEqual({ inputs: {
      package: { description: "Package to publish", required: true, type: "choice", options: ["server", "client", "assistant-ui", "react"] },
      release_mode: {
        description: "Release mode, fast or full (no default; the release resolver rejects anything else)",
        required: true,
        type: "string",
      },
    } });
  });

  it("resolves, packs, runs the full suite on full releases, then publishes the tested tarballs", () => {
    const publish = workflow("publish.yml");
    expect(publish.permissions).toEqual({ contents: "read" });
    expect(publish.concurrency).toEqual({ group: "publish-sdk", "cancel-in-progress": false });
    expect(Object.keys(publish.jobs)).toEqual(["resolve", "pack", "full-suite", "publish"]);
    expect(runs("publish.yml", "resolve")).toEqual([[
      "if [ \"$GITHUB_EVENT_NAME\" = push ]; then",
      `  ${resolver} push --before "$BEFORE" --after "$GITHUB_SHA"`,
      "else",
      `  ${resolver} dispatch --ref "$GITHUB_REF" --package "$PACKAGE"`,
      "fi",
      "",
    ].join("\n")]);
    expect(publish.jobs.pack).toMatchObject({ needs: "resolve", if: "needs.resolve.outputs.publish == 'true'", uses: "./.github/workflows/pack.yml" });
    expect(publish.jobs["full-suite"]).toMatchObject({
      needs: ["resolve", "pack"],
      if: "needs.resolve.outputs.publish == 'true' && needs.resolve.outputs.release_mode == 'full'",
      uses: "./.github/workflows/full-suite.yml",
      with: { artifact: "${{ needs.pack.outputs.artifact }}" },
    });
    const job = publish.jobs.publish;
    expect(job?.needs).toEqual(["resolve", "pack", "full-suite"]);
    // Full mode publishes only after the full suite passed on these tarballs; fast mode skips it.
    expect(job?.if?.replace(/\s+/gu, " ")).toBe(
      "${{ !cancelled() && needs.resolve.outputs.publish == 'true' && needs.pack.result == 'success' "
      + "&& (needs.full-suite.result == 'success' || (needs.resolve.outputs.release_mode == 'fast' && needs.full-suite.result == 'skipped')) }}",
    );
    expect(job?.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(runs("publish.yml", "publish")).toEqual([
      "npm install --global npm@11.19.0",
      `${resolver} publish --manifest packed/manifest.json --packages "$PACKAGES" --timeout-seconds 1500 --interval-seconds 15`,
    ]);
    for (const [name, loaded] of Object.entries(publish.jobs)) {
      if (name !== "publish") expect(loaded).not.toHaveProperty("permissions");
    }
  });

  it("packs once and tests the packed tarballs, never workspace source, in the full suite", () => {
    expect(runs("pack.yml", "pack")).toEqual([
      "npm install --global npm@11.19.0", "npm ci", "npm run build", `${resolver} pack --out packed`,
    ]);
    const suite = runs("full-suite.yml", "suite");
    expect(suite.slice(0, 4)).toEqual([
      "npm install --global npm@11.19.0", "npm ci", `${resolver} install-packed --manifest packed/manifest.json`,
      "npx playwright install --with-deps chromium",
    ]);
    expect(suite).toContain("npm run test:e2e --workspace=@caltra/test-app");
    for (const [file, loaded] of workflows) {
      if (file === "publish.yml") continue;
      expect(JSON.stringify(loaded)).not.toMatch(/npm publish|id-token/u);
    }
  });
});
