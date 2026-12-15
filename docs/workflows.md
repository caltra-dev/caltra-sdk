# SDK validation and publication

## Pull request checks

`validate.yml` runs the stable `validate` job when a pull request is opened,
updated, or reopened. There are no branch or path filters: docs, lockfiles,
workflows, and source changes all receive a check. Superseded runs for the same
PR are canceled. Validation installs the committed lockfile, typechecks, runs the
unit tests, and builds with Node.js 24 and npm 11.19.0. It has read-only
repository access and no publishing or runtime-secret credentials. It must finish
in under five minutes; it took about two minutes in December 2026. Browser
end-to-end tests are not part of it: they belong to the full suite.

`release-policy.yml` runs the `release-mode` job on the same events plus
`edited`, so fixing only the PR description re-runs it. It compares the PR merge
commit with the base branch tip. A PR that changes the version of a publishable
package (`packages/*/package.json` without `"private": true`), or adds one, must
declare its mode on a line of its own in the description:

```text
Release-Mode: fast
```

or `Release-Mode: full`. Any line that starts with `Release-Mode:` counts,
wherever it is in the description; a mention later in a line does not. The
check fails when no such line exists, a value is anything else (values are
lowercase), or the lines declare both modes. It also rejects a
version that does not increase. A PR without a version change needs no
declaration. Both `validate` and `release-mode` should be required checks.

## Release modes

- **fast** publishes the packed tarballs after the PR checks, then verifies that
  the registry serves them. Use it for routine releases.
- **full** first runs the full suite against the exact tarballs that will be
  published: the test app's typecheck, unit tests, production build, and
  Playwright end-to-end tests (in stub mode) with the workspace packages replaced
  by the packed tarballs, and a clean consumer install of the tarballs. A failure
  publishes nothing. Use it for risky releases, such as protocol, authentication,
  or major dependency changes, or after a run of fast releases.

  As of 2026-12-15, 21 of the 33 Playwright tests fail on `main` itself: they
  were already stale before the full suite ran them in CI, and they fail the same
  way against workspace source and against packed tarballs. Until they are fixed,
  a full release fails before publication. Fix the tests; do not skip them.

There is no default mode. `packages/dev-tools/src/release.ts` is the only parser
of `Release-Mode:` lines, and the PR check and the publication workflow share
it. It deliberately does not use Git trailer parsing: when the branch commits
carry co-author trailers, a squash merge appends GitHub's `---------` and
`Co-authored-by:` footer after the PR description, so the declaration is no
longer the final paragraph.

## Publication

`publish.yml` starts on a push to `main` that changes a `packages/*/package.json`.
No other push starts a workflow.

1. `resolve` reads every commit in the pushed range. Each commit that changes a
   publishable version must carry its own `Release-Mode:` line; squash merges
   copy the PR description into the commit message, so the PR declaration
   arrives there. A missing, unknown, or conflicting declaration fails the run before
   anything is packed. If several release commits land in one push, any `full`
   selects full mode. The run publishes the packages whose version increased over
   the push, in dependency order. A manifest edit without a version increase
   publishes nothing.
2. `pack` (`pack.yml`) builds and packs every publishable package once and
   uploads the tarballs with a manifest of their sha512 integrities.
3. `full-suite` (`full-suite.yml`) runs only in full mode, against those tarballs.
4. `publish` checks each tarball's integrity again, publishes it through npm
   trusted publishing, and then waits until a dependent install can get it: the
   install metadata lists the version with the same integrity, `latest` has
   moved, the exact-version document exists, and the downloaded tarball matches.
   It retries every 15 seconds for up to 25 minutes before failing. npm took
   10–20 minutes to serve new SDK versions on 2026-12-04 and 2026-12-09, which
   made dependent installs 404 or resolve the old version; a green run now means
   dependents can install the release. A version that is already published is
   not published again, only verified.

Only the `publish` job has `id-token: write`. Keep the existing per-package npm
trusted-publisher relationship with `publish.yml`; no publishing token is needed.
npm does not permit replacing an already published name and version, so prepare
an increasing, unpublished version for each release.

A manual run of **Publish SDK packages** selects one package and requires the
`release_mode` text input (`fast` or `full`; free text, because a choice input
would preselect a default). It runs only from `main` and publishes the package's
current version. Use it to retry a failed release or publish a direct commit
without a `Release-Mode:` line. A manual run of **Full SDK suite** packs the selected ref and
runs the full suite without publishing anything.

| Event or input | Result |
| --- | --- |
| PR creation, update, reopening | `validate` and `release-mode` check the candidate |
| PR description edit | `release-mode` re-checks the declaration |
| Push to `main` changing a publishable version | Resolve, pack, full suite in full mode, publish, verify the registry |
| Push to `main` editing `packages/*/package.json` without a version increase | `resolve` only; nothing is published |
| Any other push, including tags | Zero workflow runs |
| Manual **Publish SDK packages** | Publish the selected package in the given mode |
| Manual **Full SDK suite** | Report-only full suite on the selected ref |
| Schedule or downstream workflow chain | None configured |

The SDK has no deployable service, production-selection YAML, Terraform
infrastructure, mobile application, or backend runtime-secret synchronization.
Artifact promotion/rollback, infrastructure apply, and deployment-owned secret
delivery therefore do not apply here.

Repository contract tests in `packages/dev-tools/tests/workflows.test.ts` parse
every workflow and enforce these entry points, permissions, cancellation, job
order, and the release-mode gates. `packages/dev-tools/tests/release.test.ts`
covers the resolver and the registry verification.

## Live repository settings

Squash merges use the PR title and description as the commit message
(`squash_merge_commit_title=PR_TITLE`, `squash_merge_commit_message=PR_BODY`).
Merge commits and rebase merges carry the branch commits' messages instead, so
each release commit then needs its own `Release-Mode:` line, or the publication fails closed.

On 2026-10-21, `@caltra/assistant-ui` 0.1.0 was first published interactively, then its package-specific GitHub trusted publisher was created for `caltra-dev/caltra-sdk` and `publish.yml`. Client 0.10.0 and React 0.11.0 were published through that workflow. All three registry integrities matched the prepublication artifacts.

## Runtime capability rollout order

Deploy and verify the Caltra API/worker before activating browser consumers of client 0.10.0. The client sends `x-caltra-session-run-state`; the API must allow it in CORS as well as implement the metadata capability. On 2026-10-21, activating Piria before Caltra completed its ECS rollout temporarily prevented the chat from connecting because the old API omitted this header from `Access-Control-Allow-Headers`. A missing-field runtime fallback does not bypass browser CORS. Verify an OPTIONS request from the consumer origin before activation.
