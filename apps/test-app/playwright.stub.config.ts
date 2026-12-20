import { defineConfig } from "@playwright/test";

import config from "./playwright.config.js";

const port = 5183;
const baseURL = `http://127.0.0.1:${port}`;

// Playwright workers use this mode to decide whether to run tests that require the local relay.
process.env.CALTRA_DEMO_MODE = "stub";

export default defineConfig({
  ...config,
  use: { ...config.use, baseURL },
  webServer: {
    command: `npm run dev -- --port ${port}`,
    env: { CALTRA_DEMO_MODE: "stub" },
    reuseExistingServer: false,
    timeout: 30_000,
    url: baseURL,
  },
});
