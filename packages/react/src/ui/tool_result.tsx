"use client";

import { toolMedia } from "@caltra/client";
import type { ToolCallMessagePartProps } from "@assistant-ui/react";
import { useEffect, useState } from "react";
import { previewableImage } from "./attachment_content.js";
import { Image } from "./upstream/components/assistant-ui/elements/image.js";
import { ToolFallback } from "./upstream/components/assistant-ui/elements/tool-fallback.aui.js";
import { useThreadText } from "./upstream/lib/thread-i18n.js";

type Media = NonNullable<ReturnType<typeof toolMedia>>;

/** Inline tool details already supplied by a caller use the same disclosure as the lazy path. */
export function ImageTool({ toolName, status, argsText, media }: ToolCallMessagePartProps & { media: Media }) {
  const [open, setOpen] = useState(false);
  return <ToolFallback.Root open={open} onOpenChange={setOpen}>
    <ToolFallback.Trigger toolName={toolName} status={status} />
    <ToolFallback.Content>
      <ToolFallback.Error status={status} />
      <ToolFallback.Args argsText={argsText} />
      {open && <MediaResult media={media} />}
    </ToolFallback.Content>
  </ToolFallback.Root>;
}

export function ToolResult({ result }: { result: unknown }) {
  const media = toolMedia(result);
  return media?.hasImages ? <MediaResult media={media} /> : <ToolFallback.Result result={result} />;
}

/** Only render known blocks, so a malformed image never falls back to printing its encoded data. */
function MediaResult({ media: { content, metadata } }: { media: Media }) {
  const t = useThreadText();
  // Direct renderers can receive unfiltered provider data. Never print an image echoed in a caption or metadata.
  const images = content.filter(block => block.type === "image");
  const safe = (value: string) => value.length <= 16_384 && !/data:image\//i.test(value)
    && !images.some(block => typeof block.data === "string" && block.data.length > 0 && value.includes(block.data));
  const info = metadata != null ? JSON.stringify(metadata, null, 2) : undefined;
  const name = metadata && typeof metadata === "object" && "name" in metadata && typeof metadata.name === "string"
    && safe(metadata.name) ? metadata.name : t("Image content");
  return <div data-slot="caltra-tool-media" className="flex min-w-0 flex-col gap-2">
    <p className="text-muted-foreground text-xs font-medium">{t("Result:")}</p>
    {content.map((block, index) => {
      const annotations = block.annotations;
      if (annotations && typeof annotations === "object" && "audience" in annotations &&
        (!Array.isArray(annotations.audience) || !annotations.audience.includes("user"))) return null;
      if (block.type === "text" && typeof block.text === "string" && safe(block.text)) {
        return <p key={index} className="wrap-anywhere whitespace-pre-wrap">{block.text}</p>;
      }
      if (block.type === "image") return <ToolImage key={index} alt={name}
        mimeType={block.mimeType} data={block.data} />;
      return null;
    })}
    {info && safe(info) && <details>
      <summary className="text-muted-foreground cursor-pointer text-xs">{t("Image details")}</summary>
      <pre className="bg-muted/50 text-foreground/90 mt-1 rounded-md p-2.5 text-xs break-words whitespace-pre-wrap">{info}</pre>
    </details>}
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
