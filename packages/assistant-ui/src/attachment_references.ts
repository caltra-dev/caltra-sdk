import { fromMarkdown } from "mdast-util-from-markdown";
import { visit } from "unist-util-visit";
import type { CaltraAttachment, CaltraSessionMessage } from "@caltra/client";

export type AssistantAttachment = CaltraAttachment & { alt?: string };

/** Reconciles Markdown image references against attachment metadata already authorized for this reply. */
export class AssistantAttachmentReferences {
  private readonly descriptions = new Map<string, string>();
  private readonly texts = new Map<string, string>();
  private readonly emitted = new Set<string>();

  constructor(messages: readonly CaltraSessionMessage[]) {
    const images = new Set(messages.flatMap(message => (message.attachments ?? [])
      .filter(attachment => attachment.media_type.startsWith("image/")).map(attachment => attachment.id)));
    for (const { id, text } of messages) {
      if (text.includes("attachment:")) this.texts.set(id, this.resolve(text, images));
    }
  }

  text(message: CaltraSessionMessage): string {
    return this.texts.get(message.id) ?? message.text;
  }

  take(attachments: readonly CaltraAttachment[]): AssistantAttachment[] {
    const result: AssistantAttachment[] = [];
    for (const { id, name, media_type, size_bytes } of attachments) {
      if (this.emitted.has(id)) continue;
      this.emitted.add(id);
      const alt = this.descriptions.get(id);
      result.push({ id, name, media_type, size_bytes, ...(alt ? { alt } : {}) });
    }
    return result;
  }

  private resolve(text: string, images: ReadonlySet<string>): string {
    let cursor = 0;
    let result = "";
    visit(fromMarkdown(text), "image", node => {
      if (!node.url.startsWith("attachment:")) return;
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      result += text.slice(cursor, start);
      cursor = end;
      const id = node.url.slice("attachment:".length);
      const alt = node.alt?.trim();
      if (images.has(id)) {
        if (alt && !this.descriptions.has(id)) this.descriptions.set(id, alt);
      } else if (alt) {
        // An unknown reference has no preview. Escape every Markdown punctuation character
        // so an untrusted description can only become literal text.
        result += alt.replace(/\s+/g, " ").replace(/[\u0021-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u007e]/g, "\\$&");
      }
    });
    if (cursor === 0) return text;
    result += text.slice(cursor);
    return result.trim() ? result : "";
  }
}
