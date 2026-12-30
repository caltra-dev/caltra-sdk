// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToolResult } from "../src/ui/tool_result.js";

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => "blob:raster");
  URL.revokeObjectURL = vi.fn();
});
afterEach(cleanup);

it("preserves provider order and excludes private blocks and replicated payloads", async () => {
  const data = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
  const image = { type: "image", mimeType: "image/gif", data };
  const result = { status: "completed", result: { content: [
    { type: "text", text: "Overview" }, image, { type: "text", text: "Detail" }, image,
    { ...image, annotations: { audience: ["assistant"] } },
    { type: "text", text: "Private", annotations: { audience: ["assistant"] } },
    { type: "text", text: data },
  ], structuredContent: { echo: data } } };
  const { container } = render(<ToolResult result={result} />);
  await waitFor(() => expect(screen.getAllByAltText("Image content")).toHaveLength(2));
  expect(Array.from(container.querySelectorAll("img,p")).map(node => node.textContent)).toEqual([
    "Result:", "Overview", "", "Detail", "",
  ]);
  expect(container.textContent).not.toContain(data);
  expect(container.textContent).not.toContain("Private");
});

it.each([
  ["image/svg+xml", "PHN2Zy8+"], ["image/png", "https://example.test/remote.png"],
  ["image/png", "data:image/png;base64,evil"], ["image/png", "invalid*"],
  ["image/png", "a".repeat(7 * 1024 * 1024)],
])("rejects unsafe or invalid %s without printing its payload", async (mimeType, data) => {
  const { container } = render(<ToolResult result={{ content: [{ type: "image", data, mimeType }] }} />);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(container.textContent).not.toContain(data);
  expect(container.querySelector("img")).toBeNull();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it("preserves ordinary tool results and text-only provider JSON", () => {
  render(<ToolResult result={{ content: [{ type: "text", text: "Saved" }], ok: true }} />);
  expect(screen.getByText(/"ok": true/)).toBeTruthy();
  expect(screen.getByText(/Saved/)).toBeTruthy();
});
