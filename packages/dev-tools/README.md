# Caltra SDK test app Sprite development preview

`up` sends the exact committed revision in a temporary Git bundle and starts the Vite test app and its server-side SDK configuration inside a private Fly Sprite. `sync` then mirrors a worktree's files onto that preview with rsync. Git credentials and ignored files are never transferred.

The command reads `SPRITES_API_TOKEN` and any application-only preview settings from the encrypted `.env.dev-tools.gitvaulty` profile. GitVaulty materializes plaintext only for the command lifetime. The Sprite URL uses Sprites organization-user authentication.

```sh
npm run sprite -- create
npm run sprite-dev
npm run sprite-dev -- up <revision>
npm run sprite-dev -- sync [worktree]
npm run sprite-dev -- sync --help
npm run sprite-dev -- status
npm run sprite-dev -- list
npm run sprite-dev -- list --all
npm run sprite-dev -- delete [name-or-id]
npm run sprite-dev -- prune --older-than 7d
```

`npm run sprite -- create` creates or reconciles only the current branch's Sprite and provisions it from committed `HEAD`. It preserves storage, reapplies the private URL policy, and does not transfer or start the application. Creation-time CPU, RAM, storage, or runtime changes require explicit deletion and recreation.

Add native tools required by development, tests, builds, or previews to `scripts/sprite/provision.sh`. Keep it idempotent, noninteractive, architecture-aware, and free of credentials. JavaScript dependencies remain lockfile-owned. Provisioning changes require `sprite-dev up`; `sync` only copies files.

Names are stable per repository and branch under the shared `local-dev-tools` token prefix, so repositories cannot collide on `main`. Sprites owns idle suspension and wake-up. The workspace survives warm suspension and cold boot; the managed Vite service is recreated automatically after a cold boot. Use `delete` or `prune` to remove retained storage.

Use `up` to create a missing branch preview or fully reconcile it: it checks out the commit, installs lockfile dependencies, builds the SDK packages, and recreates the Vite service. Use `up` after dependency, provisioning, service, or preview-setting changes.

Use `sync [worktree]` for the normal edit cycle. It needs no commit: it mirrors the worktree (default: the current directory) onto its branch preview with rsync, sending the files Git tracks and the untracked files it does not ignore, and deleting files the worktree no longer has. A per-worktree record under the worktree's Git directory, seeded by `up`, remembers what was sent. rsync reaches the Sprite through the Sprites exec API with the same `SPRITES_API_TOKEN`, so no SSH is needed. Install rsync 3.2.4 or newer locally; macOS ships openrsync, so run `brew install rsync`.

Vite polls for file changes (`CHOKIDAR_USEPOLLING`), because rsync replaces a file by renaming a new copy into place, which a native file watcher stops following. Test-app source reloads in the browser. Changes to `vite.config.ts` and `apps/test-app/server/` make Vite restart itself. The test app imports the SDK packages from their compiled `dist`, so `sync` rebuilds a changed package on the Sprite in dependency order. Changes to `@caltra/server` or the Live diagnostic schema in `@caltra/client` also restart the web service to refresh the modules cached by the Vite config. In that case, `sync` returns once Vite answers again.

Measure edit-to-visible time with `scripts/sprite/measure-reload.mts`; its header shows how to run it.
