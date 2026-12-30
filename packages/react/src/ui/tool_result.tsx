"use client";

import { toolMedia, type CaltraToolCall } from "@caltra/client";
import type { ToolCallMessagePartProps } from "@assistant-ui/react";
import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { previewableImage } from "./attachment_content.js";
import { Image } from "./upstream/components/assistant-ui/elements/image.js";
import { ToolFallback } from "./upstream/components/assistant-ui/elements/tool-fallback.aui.js";
import { useThreadText } from "./upstream/lib/thread-i18n.js";

type Block = Record<string, unknown>;
const envelopeKeys = new Set(["content", "structuredContent", "isError", "_meta"]);

/** A tool may return an MCP call result directly, or inside a completed action. */
export function mcpContent(result: unknown): Block[] | undefined {
  if (!result || typeof result !== "object") return;
  const envelope = "status" in result && result.status === "completed" && "result" in result ? result.result : result;
  if (!envelope || typeof envelope !== "object" || !("content" in envelope) || !Array.isArray(envelope.content)) return;
  const blocks: unknown[] = envelope.content;
  const typed = blocks.filter((block): block is Block =>
    !!block && typeof block === "object" && "type" in block && typeof block.type === "string");
  // A business record may also have a content field. Never send image bytes to the JSON renderer.
  if (!typed.some(block => block.type === "image") &&
    (!Object.keys(envelope).every(key => envelopeKeys.has(key))
      || (!("structuredContent" in envelope) && (!typed.length || typed.length !== blocks.length)))) return;
  return typed;
}

/** Render the disclosure using the native parts, never serializing MCP arguments into the card. */
export function McpTool({ toolName, status, blocks }: ToolCallMessagePartProps & { blocks: Block[] }) {
  const [open, setOpen] = useState(false);
  return <ToolFallback.Root open={open} onOpenChange={setOpen}>
    <ToolFallback.Trigger toolName={toolName} status={status} />
    <ToolFallback.Content>
      <ToolFallback.Error status={status} />
      {open && <ContentBlocks blocks={blocks} />}
    </ToolFallback.Content>
  </ToolFallback.Root>;
}

export function ToolResult({ result, call }: { result: unknown; call?: CaltraToolCall }) {
  const blocks = mcpContent(result);
  if (blocks) return <ContentBlocks blocks={blocks} />;
  // An inaccessible legacy attachment can leave just the private file ID and name.
  if (call && toolMedia(result, call)) return null;
  return <>
    {call && <ToolFallback.Args argsText={JSON.stringify(call.arguments)} />}
    <ToolFallback.Result result={result} />
  </>;
}

/** Audience restrictions also apply to captions, including accessible names and zoom dialogs. */
function ContentBlocks({ blocks }: { blocks: Block[] }) {
  const t = useThreadText();
  const images = blocks.filter(block => block.type === "image");
  const visible = blocks.filter(block => {
    const annotations = block.annotations;
    if (annotations && typeof annotations === "object" && "audience" in annotations &&
      (!Array.isArray(annotations.audience) || !annotations.audience.includes("user"))) return false;
    if (block.type === "image") return true;
    if (block.type !== "text" || typeof block.text !== "string" || !block.text.trim()) return false;
    const text = block.text;
    return !/data:image\//i.test(text) && !images.some(image =>
      typeof image.data === "string" && image.data.length > 0 && text.includes(image.data));
  });
  if (!visible.length) return null;
  return <div data-slot="caltra-tool-media" className="flex min-w-0 flex-col gap-2">
    {visible.map((block, index) => {
      if (block.type === "text" && typeof block.text === "string") {
        // A filename supplied as the caption should read like a label, even without Markdown emphasis.
        if (visible[index + 1]?.type === "image" && /^[^\r\n*_`<>[\]]{1,240}\.(?:png|jpe?g|gif|webp)$/i.test(block.text)) {
          return <p key={index} className="wrap-anywhere font-semibold">{block.text}</p>;
        }
        return <div key={index} className="caltra-activity-markdown wrap-anywhere overflow-x-auto">
          <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml disallowedElements={["img"]}>{block.text}</ReactMarkdown>
        </div>;
      }
      const caption = visible[index - 1]?.text;
      const alt = typeof caption === "string" && caption.length <= 256 ? caption : t("Image content");
      return <ToolImage key={index} alt={alt} mimeType={block.mimeType} data={block.data} />;
    })}
  </div>;
}

/** Decode only bounded inline raster results. Revoke the preview when details close or change. */
function ToolImage({ mimeType, data, alt }: { mimeType: unknown; data: unknown; alt: string }) {
  const t = useThreadText();
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    setUrl(undefined);
    try {
      if (typeof mimeType !== "string" || !previewableImage(mimeType)
        || typeof data !== "string" || !data || data.length > 4 * Math.ceil(5 * 1024 * 1024 / 3)) {
        setFailed(true);
        return;
      }
      const binary = atob(data);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
      if (!bytes.length || bytes.length > 5 * 1024 * 1024) {
        setFailed(true);
        return;
      }
      const source = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
      setUrl(source);
      return () => URL.revokeObjectURL(source);
    } catch {
      setFailed(true);
    }
  }, [data, mimeType]);
  if (failed) return <p role="alert">{t("Could not load attachment.")}</p>;
  if (!url) return <span role="status">{t("Loading attachment…")}</span>;
  return <Image.Root size="full" className="w-fit max-w-full">
    <Image.Zoom src={url} alt={alt}>
      <Image.Preview src={url} alt={alt} containerClassName="min-h-0"
        className="h-auto w-auto max-w-full max-h-[min(50dvh,24rem)]" onError={() => setFailed(true)} />
    </Image.Zoom>
  </Image.Root>;
}
