"use client";

import { makeAssistantDataUI } from "@assistant-ui/react";
import type { AssistantAttachment } from "@caltra/assistant-ui";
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
    const image = previewableImage(mediaType);
    return <div className="min-w-0 max-w-full space-y-1 py-1" aria-busy={content.loading || content.downloading}>
      <File.Root className="max-w-full">
        <File.Icon mimeType={mediaType} />
        <File.Name>{name}</File.Name>
        {content.url ? <File.Download data={content.url} sourceType="url" mimeType={mediaType} filename={name}
          aria-disabled={content.downloading} onClick={event => { event.preventDefault(); void content.download(name); }} /> : null}
      </File.Root>
      {/* Reserve the thumbnail's footprint while the authorized image loads to preserve the turn anchor. */}
      {image && (content.loading || content.url) ? <Image.Root size="sm" className="w-40 max-w-full">
        {content.url ? <Image.Zoom src={content.url} alt={alt}>
          <Image.Preview src={content.url} alt={alt} ratio="1:1" />
        </Image.Zoom> : <div aria-hidden className="aspect-square bg-muted/50" />}
      </Image.Root> : null}
      {content.loading ? <span role="status">{t("Loading attachment…")}</span> : null}
      {content.error ? <div role="alert">{t("Could not load attachment.")} <button type="button" onClick={content.retry}>{t("Retry")}</button></div> : null}
    </div>;
  },
});
