# Repository guidance

## UI work

Before changing the test app or consumer-facing React integration, read the [UI convention entry point](docs/ui/README.md).

Preserve assistant-ui Thread defaults. Before replacing or overriding its default components, indicators, behavior, or styling, explain the specific change and obtain the user's explicit approval. A general request to improve or integrate the demo does not authorize these replacements; an explicit request for the specific change does.

For changes that can affect transcript scrolling, add or update a browser regression test that measures the latest user message's position relative to the viewport across submission, queueing, streaming, and completion. Check that the message stays in place after the initial scroll settles. Stable message IDs and mounted DOM nodes alone cannot detect a visible jump.

## Sprite development provisioning

- When development, tests, builds, or previews require a native package or tool that the standard Sprite runtime does not provide, add its idempotent installation to `scripts/sprite/provision.sh`. Do not rely on an undocumented, one-off installation in a particular Sprite.
- Keep provisioning noninteractive, pin downloaded binaries when compatibility requires it, support every configured Sprite architecture, and never include credentials.
- Use `npm run sprite -- create` to prepare only the current branch's machine environment. Use `npm run sprite-dev -- up HEAD` when provisioning, dependencies, services, or runtime settings changed. Use `npm run sprite-dev -- sync [worktree]` for code changes; it only copies files and never provisions the machine.
- Always use real mode for seeded Caltra SDK Live previews. Verify the Live provider and the delegated worker model on both existing and new demo chats. The real API connection alone does not guarantee a real worker. Report missing credentials or routes instead of silently using a stub or deterministic model.
