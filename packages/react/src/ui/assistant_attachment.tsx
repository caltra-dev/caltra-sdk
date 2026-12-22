"use client";

import { makeAssistantDataUI } from "@assistant-ui/react";
import type { AssistantAttachment } from "@caltra/assistant-ui";
import { Loader2Icon } from "lucide-react";
import { useState } from "react";
import { previewableImage, useAttachmentContent } from "./attachment_content.js";
import { File } from "./upstream/components/assistant-ui/elements/file.js";
import { Image } from "./upstream/components/assistant-ui/elements/image.js";
import { useThreadText } from "./upstream/lib/thread-i18n.js";

/** Resolves private assistant outputs on demand and delegates media presentation to native Thread components. */
export const AssistantAttachmentRenderer = makeAssistantDataUI<AssistantAttachment>({
  name: "caltra-assistant-attachment",
  render: function Attachment({ data: { id, name, alt = name, media_type: mediaType } }) {
    const t = useThreadText();
    const content = useAttachmentContent(id, mediaType);
    if (!content.available) return null;
    if (previewableImage(mediaType)) return <AssistantImage alt={alt} name={name} mediaType={mediaType} content={content} />;
    return <div className="min-w-0 max-w-full space-y-1 py-1" aria-busy={content.loading || content.downloading}>
      <File.Root className="max-w-full">
        <File.Icon mimeType={mediaType} />
        <File.Name>{name}</File.Name>
        {content.url ? <File.Download data={content.url} sourceType="url" mimeType={mediaType} filename={name}
          aria-disabled={content.downloading} onClick={event => { event.preventDefault(); void content.download(name); }} /> : null}
      </File.Root>
      {content.loading ? <span role="status">{t("Loading attachment…")}</span> : null}
      {content.error ? <div role="alert">{t("Could not load attachment.")} <button type="button" onClick={content.retry}>{t("Retry")}</button></div> : null}
    </div>;
  },
});

/** Pairs the native zoom target with a separate overlaid download action and preserves image proportions. */
function AssistantImage({ alt, name, mediaType, content }: {
  alt: string; name: string; mediaType: string; content: ReturnType<typeof useAttachmentContent>;
}) {
  const t = useThreadText();
  const [decoded, setDecoded] = useState<{ url: string; failed: boolean }>();
  const url = content.url;
  const error = content.error || (decoded?.url === url && decoded?.failed);
  const loading = !error && (content.loading || Boolean(url && decoded?.url !== url));
  const heightCap = "max-h-[min(35dvh,16rem)] sm:max-h-[min(50dvh,24rem)]";

  return <div className="min-w-0 max-w-full py-1" aria-busy={content.downloading} data-slot="caltra-assistant-image">
    {loading ? <>
      <div aria-hidden className={`grid aspect-[3/2] w-full max-w-[30rem] place-items-center rounded-lg border bg-muted/50 ${heightCap}`} data-slot="caltra-image-skeleton">
        <Loader2Icon className="size-5 animate-spin text-muted-foreground motion-reduce:animate-none" />
      </div>
      <span className="sr-only" role="status">{t("Loading attachment…")}</span>
    </> : null}
    {url && !error ? <Image.Root size="full" className={loading ? "hidden" : "relative w-fit max-w-[min(100%,30rem)]"}>
      <Image.Zoom src={url} alt={alt}>
        <Image.Preview src={url} alt={alt} containerClassName="min-h-0"
          className={`h-auto w-auto max-w-full ${heightCap}`}
          onLoad={() => setDecoded({ url, failed: false })} onError={() => setDecoded({ url, failed: true })} />
      </Image.Zoom>
      {!loading ? <File.Download aria-disabled={content.downloading} data={url} filename={name} mimeType={mediaType} sourceType="url"
        className="absolute end-2 top-2 grid size-11 place-items-center rounded-full bg-black/80 p-0 text-white shadow-sm hover:bg-black hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
        onClick={event => { event.preventDefault(); void content.download(name); }} /> : null}
    </Image.Root> : null}
    {error ? <div role="alert">{t("Could not load attachment.")} <button type="button" onClick={() => {
      setDecoded(undefined);
      content.retry();
    }}>{t("Retry")}</button></div> : null}
  </div>;
}
