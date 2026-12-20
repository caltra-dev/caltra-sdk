import { describe, expect, it } from "vitest";

import { SpriteReload } from "../src/sprite-reload.js";

describe("Sprite reload decisions", () => {
  it("rebuilds only SDK packages whose compiled inputs changed, dependencies first", () => {
    expect(SpriteReload.packageBuilds(["apps/test-app/src/app.tsx", "packages/react/README.md", "packages/client/tests/a.test.ts"])).toEqual([]);
    expect(SpriteReload.packageBuilds(["packages/react/src/ui/thread.tsx", "packages/client/src/index.ts"]))
      .toEqual(["@caltra/client", "@caltra/react"]);
    expect(SpriteReload.packageBuilds(["packages/react/scripts/styles.ts"])).toEqual(["@caltra/react"]);
    expect(SpriteReload.packageBuilds(["packages/assistant-ui/tsconfig.json"])).toEqual(["@caltra/assistant-ui"]);
    expect(SpriteReload.packageBuilds(["tsconfig.base.json"]))
      .toEqual(["@caltra/client", "@caltra/assistant-ui", "@caltra/server", "@caltra/react"]);
  });

  it("reloads the cached diagnostic schema while leaving browser-only changes on hot reload", () => {
    expect(SpriteReload.restartsWeb(["@caltra/client", "@caltra/react"], ["packages/client/src/live.ts"])).toBe(false);
    expect(SpriteReload.restartsWeb(["@caltra/client"], ["packages/client/src/live_disconnect.ts"])).toBe(true);
    expect(SpriteReload.restartsWeb(["@caltra/server"], ["packages/server/src/index.ts"])).toBe(true);
  });

  it("skips prebuild hooks so unchanged dependencies are not rebuilt", () => {
    expect(SpriteReload.buildScript(["@caltra/client", "@caltra/react"])).toBe(
      "npm run build --workspace @caltra/client --ignore-scripts && npm run build --workspace @caltra/react --ignore-scripts",
    );
  });
});
