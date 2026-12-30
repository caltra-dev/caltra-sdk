// @vitest-environment jsdom
import { expect, it } from "vitest";
import * as root from "../src/index.js";
import * as ui from "../src/ui/index.js";

// The root entry is the headless runtime and must not pull in styled components (and their CSS);
// styled UI, including both live viewers, ships from the "./ui" entry.
it("exports both live views only from the styled ui entry", () => {
  expect(Object.keys(root)).not.toContain("BrowserLiveView");
  expect(Object.keys(root)).not.toContain("CaltraChat");
  expect(Object.keys(root)).not.toContain("ComputerLiveView");
  expect(typeof ui.ComputerLiveView).toBe("function");
  expect(typeof ui.BrowserLiveView).toBe("function");
  expect(typeof ui.CaltraChat).toBe("function");
});
