import { defineConfig } from "vitest/config";

export default defineConfig({
  // The packed SDK UI imports CSS and needs the Vitest transform just like the workspace build.
  test: { server: { deps: { inline: [/[\\/]@caltra[\\/]/u] } } },
});
