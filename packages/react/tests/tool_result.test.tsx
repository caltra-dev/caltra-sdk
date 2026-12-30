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
  await waitFor(() => expect(screen.getAllByRole("img", { hidden: true })).toHaveLength(2));
  expect(Array.from(container.querySelectorAll("img,p")).map(node => node.textContent)).toEqual([
    "Overview", "", "Detail", "",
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

it("formats text without rendering raw HTML, tracked images or metadata", () => {
  const result = { content: [{ type: "text", text: "**caltra-chart.png**\n\n- caption\n- [report](https://example.test/report)\n\n![pixel](https://example.test/image.png) <img src='https://example.test/a'>" }],
    structuredContent: { name: "Invisible.jpg", attachment_id: "test-id" }, _meta: { private: "Secret" } };
  const { container } = render(<ToolResult result={result} />);
  expect(screen.getByText("caltra-chart.png").tagName).toBe("STRONG");
  expect(screen.getByRole("link", { name: "report" }).getAttribute("href")).toBe("https://example.test/report");
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(container.querySelector("img,pre,details")).toBeNull();
  expect(container.innerHTML).not.toMatch(/Secret|Invisible|attachment_id|test-id|pixel|image.png/);
});

it.each([
  { content: [], structuredContent: { attachment_id: "secret" } },
  { content: [{ type: "text", text: "secret", annotations: { audience: ["assistant"] } }] },
  { content: [{ type: "audio", mimeType: "audio/wav", data: "secret" }] },
  { content: [{ type: "resource", resource: { blob: "secret" } }] },
  { content: [{ type: "video", data: "secret" }] },
])("omits empty and unsupported blocks without printing their payloads", result => {
  const { container } = render(<ToolResult result={result} />);
  expect(container.textContent).toBe("");
  expect(container.querySelector("img,pre,details")).toBeNull();
});

it("uses the public text caption for alt and never reads an assistant-only block or hidden metadata as a caption", async () => {
  const result = { content: [
    { type: "text", text: "caltra-chart.png" },
    { type: "text", text: "private-name.png", annotations: { audience: ["assistant"] } },
    { type: "image", mimeType: "image/gif", data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" },
  ], structuredContent: { attachment_id: "hidden-id", name: "private-filename.png" } };
  const { container } = render(<ToolResult result={result} />);
  expect(await screen.findByAltText("caltra-chart.png")).toBeTruthy();
  expect(screen.getByText("caltra-chart.png").classList.contains("font-semibold")).toBe(true);
  expect(container.innerHTML).not.toMatch(/hidden-id|private-|attachment_id|structuredContent|R0lGODlh/);
});
