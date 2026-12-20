/** Refreshes compiled SDK packages and restarts the server when synced inputs are cached in Node. */
export class SpriteReload {
  /** SDK workspaces the test app reads from `dist`, in dependency order so a dependency builds first. */
  static readonly compiledPackages = [
    { directory: "client", workspace: "@caltra/client" },
    { directory: "assistant-ui", workspace: "@caltra/assistant-ui" },
    { directory: "server", workspace: "@caltra/server" },
    { directory: "react", workspace: "@caltra/react" },
  ] as const;

  /** Workspaces whose compiled output a change to one of `paths` makes stale, in build order. */
  static packageBuilds(paths: readonly string[]): string[] {
    const sharedConfig = paths.includes("tsconfig.base.json");
    return SpriteReload.compiledPackages
      .filter(({ directory }) => sharedConfig || paths.some((path) => SpriteReload.buildInput(directory, path)))
      .map(({ workspace }) => workspace);
  }

  /** Whether the running Rsbuild process must restart to load the rebuilt workspaces. */
  static restartsWeb(builds: readonly string[], paths: readonly string[]): boolean {
    return builds.includes("@caltra/server") || paths.some((path) =>
      path === "packages/client/src/live_disconnect.ts"
      || path === "apps/test-app/rsbuild.config.ts"
      || path.startsWith("apps/test-app/server/"),
    );
  }

  /**
   * One shell command that rebuilds `workspaces` in order. `--ignore-scripts` skips each package's `prebuild`, which
   * would rebuild its dependencies even when they did not change; changed dependencies are already in the list.
   */
  static buildScript(workspaces: readonly string[]): string {
    return workspaces.map((workspace) => `npm run build --workspace ${workspace} --ignore-scripts`).join(" && ");
  }

  /** Waits until the Rsbuild dev server answers again, for example after the web service restarts. */
  static webReadyScript(port: number, timeoutSeconds = 60): string {
    return `deadline=$((SECONDS + ${timeoutSeconds}))
until curl -sf -m 2 -o /dev/null http://127.0.0.1:${port}/; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "The Rsbuild dev server did not answer within ${timeoutSeconds}s; check the web service log on the Sprite." >&2
    exit 1
  fi
  sleep 0.25
done`;
  }

  private static buildInput(directory: string, path: string): boolean {
    const prefix = `packages/${directory}/`;
    if (!path.startsWith(prefix)) return false;
    const relative = path.slice(prefix.length);
    // react's build also generates its stylesheet with scripts/styles.ts.
    return relative.startsWith("src/") || relative === "tsconfig.json" || (directory === "react" && relative.startsWith("scripts/"));
  }
}
