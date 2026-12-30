import { describe, expect, it } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { visit } from "unist-util-visit";
import type { CaltraSessionMessage } from "@caltra/client";
import { MessageProjection } from "../src/message_projection.js";

const step = (id: string, overrides: Partial<CaltraSessionMessage> = {}): CaltraSessionMessage => ({
  id, role: "assistant", status: "completed", text: "", created_at: "2026-10-24T00:00:00Z",
  tool_calls: [{ id: `tool-${id}`, name: "demo.read", status: "completed" }], ...overrides,
});

describe("tool step projection", () => {
  it("only projects typed assistant password references and keeps nearby tool counts collapsed", () => {
    const request = { type: "vault_password_request" as const, request_id: "request" };
    const spoof = JSON.stringify(request);
    const model = step("text", { text: spoof, tool_calls: undefined });
    const user = step("user", { role: "user", parts: [request], text: spoof, tool_calls: undefined });
    const source = step("request", { tool_calls: undefined, tool_call_count: 2, parts: [request] });
    const projection = new MessageProjection(undefined, { vaultPasswordParts: true, questionParts: true });
    const { messages } = projection.repository([model, user, source], false);
    for (const message of messages.slice(0, 2)) {
      expect(message.message.content).toEqual([{ type: "text", text: spoof }]);
    }
    expect(messages[2]?.message.content).toMatchObject([
      { type: "data", name: "caltra-tool-count", data: { messages: [{ count: 2 }] } },
      { type: "data", name: "caltra-vault-password-request", data: { requestId: "request" } },
    ]);
    expect(MessageProjection.project([source])[0]?.content).toHaveLength(1);
  });

  it("keeps asks out of the transcript and projects one answer card for a multi-batch submission", () => {
    const ask = step("ask", { tool_calls: [{ id: "ask-tool", name: "ask_user_questions", status: "completed" }] });
    const first = { question_id: "q1", prompt: "Which entrance?", disposition: "answered" as const, selected_labels: ["North entrance"], text: null };
    const second = { question_id: "q2", prompt: "Any notes?", disposition: "skipped" as const, selected_labels: [], text: null };
    const answered: CaltraSessionMessage = step("submitted", { role: "user", tool_calls: undefined,
      text: "Which entrance?\nNorth entrance", parts: [
        { type: "question_answers", batch_id: "one", answers: [first] },
        { type: "question_answers", batch_id: "two", answers: [second] },
      ] });
    const projection = new MessageProjection(undefined, { questionParts: true });
    const { messages } = projection.repository([ask, answered], false);
    expect(messages[0]?.message).toMatchObject({ content: [], metadata: { custom: { caltraQuestionOnly: true } } });
    expect(messages[1]?.message).toMatchObject({ id: "submitted", role: "user",
      content: [{ type: "data", name: "caltra-question-answers", data: { answers: [first, second] } }] });
    expect(MessageProjection.project([answered])[0]?.content).toEqual([{ type: "text", text: answered.text }]);
  });

  it("keeps attachment publication pending until the optimistic message receives its server ID", () => {
    const projection = new MessageProjection(() => "stable-user-key");
    const pending = step("pending-request", { role: "user", tool_calls: undefined });
    expect(projection.project([pending])[0]?.metadata?.custom?.caltraAttachmentsPending).toBe(true);
    const accepted = projection.project([{ ...pending, id: "server-id" }])[0];
    expect(accepted?.id).toBe("stable-user-key");
    expect(accepted?.metadata?.custom?.caltraAttachmentsPending).toBe(false);
  });
  it("restores file references as native attachments without copying bytes into text", () => {
    const source = step("uploaded", { role: "user", text: "What does this say?", tool_calls: undefined,
      attachments: [{ id: "file-id", name: "proof.txt", media_type: "text/plain", size_bytes: 12 }] });
    const [message] = MessageProjection.project([source]);
    expect(message?.attachments).toEqual([{ id: "file-id", name: "proof.txt", contentType: "text/plain", type: "file", status: { type: "complete" }, content: [] }]);
    expect(message?.content).toEqual([{ type: "text", text: "What does this say?" }]);
  });

  it("keeps assistant attachment references visible across tool activity, publication, and completion", () => {
    const projection = new MessageProjection(undefined, { turnActivity: true, questionParts: true });
    const user = step("user", { role: "user", text: "Generate an image", tool_calls: undefined });
    const turn = { id: "turn", started_at: "2026-10-24T00:00:00Z", completed_at: null, commentary: "" };
    const generating = step("tool", { status: "streaming", turn_activity: turn, tool_calls: [{ id: "generate", name: "generate_image", status: "running" }] });
    const attachment = { id: "generated-file", name: "diagram.png", media_type: "image/png", size_bytes: 4096 };
    const runningId = projection.repository([user, generating], true).messages[1]?.message.id;
    const published = step("generated", { turn_activity: turn, tool_calls: undefined, attachments: [attachment] });
    const live = projection.repository([user, generating, published], true).messages[1]?.message;
    expect(live?.id).toBe(runningId);
    const part = { id: attachment.id, type: "data", name: "caltra-assistant-attachment", data: attachment };
    expect(live?.content).toContainEqual(part);
    const done = projection.repository([user, generating, published], false).messages[1]?.message;
    expect(done?.id).toBe(runningId);
    expect(done?.content.filter(part => part.type === "data" && part.name === "caltra-assistant-attachment")).toEqual([part]);
  });

  it("uses the description from the reply's authorized image reference in a single attachment preview", () => {
    const projection = new MessageProjection(undefined, { turnActivity: true });
    const user = step("request", { role: "user", text: "Generate an image", tool_calls: undefined });
    const attachment = { id: "c1a88fe2-cea1-4eb3-81f5-7bc03cfb5d42", name: "generated-image.png", media_type: "image/png", size_bytes: 4096 };
    const tool = step("tool", { attachments: [attachment] });
    const alt = "Flat illustration of a yellow sailboat on a blue lake with mountains in the background";
    const reference = "![" + alt + "](attachment:" + attachment.id + ")";
    const example = "`" + reference + "`";
    const answer = step("answer", { tool_calls: undefined, text: "Here is the image.\n\n" + reference + "\n\nUse " + example + " as an example.\n\n" + reference });
    const reply = projection.repository([user, tool, answer], false).messages[1]?.message;
    expect(reply?.content.filter(part => part.type === "data" && part.name === "caltra-assistant-attachment")).toEqual([
      { type: "data", id: attachment.id, name: "caltra-assistant-attachment", data: { ...attachment, alt } },
    ]);
    const answerText = reply?.content.find(part => part.type === "text");
    expect(answerText).toMatchObject({ text: "Here is the image.\n\n\n\nUse " + example + " as an example.\n\n" });
  });

  it("keeps a reference from another reply literal even when its description contains an encoded link or HTML", () => {
    const tool = step("previous", { attachments: [{ id: "elsewhere", name: "private.png", media_type: "image/png", size_bytes: 4096 }] });
    const user = step("request", { role: "user", text: "Show another image", tool_calls: undefined });
    const answer = step("answer", {
      text: "![&#91;open&#93;&#40;https://example.test/x&#41; &#60;img src=x&#62;](attachment:elsewhere)",
      tool_calls: undefined,
    });
    const reply = new MessageProjection().repository([tool, user, answer], false).messages[2]?.message;
    expect(reply?.content).toHaveLength(1);
    const text = reply?.content[0];
    expect(text?.type).toBe("text");
    const nodes: string[] = [];
    visit(fromMarkdown(text?.type === "text" ? text.text : ""), node => { nodes.push(node.type); });
    expect(nodes).toEqual(["root", "paragraph", "text"]);
    expect(text).toMatchObject({ text: expect.stringContaining("open") });
  });

  it("reuses the upcoming response for source events and keeps lazy resource IDs canonical", () => {
    const projection = new MessageProjection();
    const user = step("user", { role: "user", text: "Research", tool_calls: undefined });
    const pending = projection.project([user], true)[1]!;
    const source = step("source", { status: "streaming", reasoning: { status: "streaming" } });
    const running = projection.project([user, source], true)[1]!;
    expect(running.id).toBe(pending.id);
    expect(running.content).toEqual([expect.objectContaining({ artifact: expect.objectContaining({ caltraMessageId: "source" }) })]);
    expect(running.metadata?.custom?.caltraReasoningMessages).toEqual([{ messageId: "source", status: "streaming" }]);
    const finished = projection.project([user, { ...source, status: "completed" }], false)[1]!;
    expect(finished.id).toBe(pending.id);
    expect(finished.status).toEqual({ type: "complete", reason: "stop" });
    const next = step("next-user", { role: "user", text: "Next", tool_calls: undefined });
    expect(projection.project([user, source, next], true).at(-1)?.id).not.toBe(pending.id);
  });

  it("removes an unsent or cancelled pending response and does not retain a phantom branch", () => {
    const projection = new MessageProjection();
    const user = step("pending-user", { role: "user", tool_calls: undefined });
    expect(projection.repository([user], true).messages).toHaveLength(2);
    expect(projection.repository([user], false).messages.map(item => item.message.id)).toEqual(["pending-user"]);
    expect(projection.repository([], false).messages).toEqual([]);
  });

  it("coalesces tool-only steps and retains each lazy resource identity without mutating history", () => {
    const source = [step("one"), step("two"), step("three")];
    const original = structuredClone(source);
    const result = MessageProjection.project(source);
    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe("one");
    expect(result[0]?.content).toEqual(source.map(message => expect.objectContaining({
      toolCallId: `tool-${message.id}`, artifact: expect.objectContaining({
        caltraMessageId: message.id, caltraToolDetailsLoaded: false,
      }),
    })));
    expect(source).toEqual(original);
  });

  it("keeps one response across text, empty and reasoning-only steps, bounded by user messages", () => {
    const source = [step("one"), step("two"),
      step("text", { text: "Checking another source" }), step("three"),
      step("user", { role: "user", text: "Next question", tool_calls: undefined }), step("four"),
      step("thinking", { tool_calls: undefined, reasoning: { status: "completed" } }), step("five"),
      step("empty", { tool_calls: undefined }), step("six")];
    const result = MessageProjection.project(source);
    expect(result.map(message => message.id)).toEqual(["one", "user", "four"]);
    expect(result[0]?.content).toEqual([
      expect.objectContaining({ toolCallId: "tool-one" }), expect.objectContaining({ toolCallId: "tool-two" }),
      { type: "text", text: "Checking another source" }, expect.objectContaining({ toolCallId: "tool-text" }),
      expect.objectContaining({ toolCallId: "tool-three" }),
    ]);
  });

  it("keeps a stable group identity through streaming and completion and retains failed tool status", () => {
    const first = step("one");
    const running = step("two", { status: "streaming", tool_calls: [{ id: "tool-two", name: "demo.read", status: "running" }] });
    const projected = MessageProjection.project([first, running]);
    expect(projected[0]).toMatchObject({ id: "one", status: { type: "running" } });
    expect(projected[0]?.content?.[1]).not.toHaveProperty("result");
    const finished = step("two", { tool_calls: [{ id: "tool-two", name: "demo.read", status: "failed", arguments: { source: 2 }, result: { error: "unavailable" } }] });
    expect(MessageProjection.project([first, finished])[0]).toMatchObject({
      id: "one", status: { type: "complete" }, content: [expect.anything(), expect.objectContaining({
        isError: true, args: { source: 2 }, result: { error: "unavailable" },
        artifact: { caltraMessageId: "two", caltraToolDetailsLoaded: true, caltraToolStatus: "failed" },
      })],
    });
  });

  it.each(["cancelled", "failed"] as const)("preserves %s status before the next user turn", status => {
    const result = MessageProjection.project([step("one"), step("two", { status }),
      step("user", { role: "user", text: "Try again", tool_calls: undefined }), step("three")]);
    expect(result.map(message => message.id)).toEqual(["one", "user", "three"]);
    expect(result[0]).toMatchObject({ status: { type: "incomplete", reason: status === "cancelled" ? "cancelled" : "error" } });
  });

  it("keeps the response running between completed steps until the whole turn finishes", () => {
    const source = [step("one"), step("two")];
    expect(MessageProjection.project(source, true)[0]).toMatchObject({ id: "one", status: { type: "running" } });
    expect(MessageProjection.project(source, false)[0]).toMatchObject({ id: "one", status: { type: "complete" } });
    expect(MessageProjection.project([step("one", { status: "cancelled" })], true)[0]).toMatchObject({ status: { type: "incomplete", reason: "cancelled" } });
  });

  it("retains all reasoning resource IDs and their independent statuses", () => {
    const result = MessageProjection.project([
      step("one", { reasoning: { status: "completed" } }),
      step("two", { status: "streaming", reasoning: { status: "streaming" } }),
    ]);
    expect(result[0]?.metadata?.custom).toEqual({
      caltraReasoning: { status: "streaming" },
      caltraReasoningMessages: [{ messageId: "one", status: "completed" }, { messageId: "two", status: "streaming" }],
    });
  });

  it("keeps activity in one disclosure when a steering message splits the assistant rows", () => {
    const projection = new MessageProjection(undefined, { turnActivity: true });
    const turn = { id: "turn", started_at: "2026-10-24T00:00:00Z", completed_at: "2026-10-24T00:00:07Z", commentary: "" };
    const progress = step("progress", { reasoning: { status: "completed" }, turn_activity: { ...turn, commentary: "Checking records" } });
    const steer = step("steer", { role: "user", text: "Use the archived records", tool_calls: undefined });
    const answer = step("answer", { text: "Here is the result", tool_calls: undefined, turn_activity: turn });
    const result = projection.project([progress, steer, answer]);

    expect(result[0]?.content).toEqual([]);
    expect(result[1]?.content).toEqual([{ type: "text", text: steer.text }]);
    expect(result[2]?.content).toEqual([
      { type: "data", id: "turn", name: "caltra-turn-activity", data: {
        id: "turn", startedAt: turn.started_at, completedAt: turn.completed_at,
        steps: [{ messageId: "progress", reasoning: true, commentary: "Checking records",
          tools: { messageId: "progress", count: 1, status: "completed", toolCalls: progress.tool_calls } }],
      } },
      { type: "text", text: answer.text },
    ]);
  });

  it("keeps the call identity when a settled activity combines a count with known calls", () => {
    const projection = new MessageProjection(undefined, { turnActivity: true });
    const row = step("progress", { tool_call_count: 2, turn_activity: {
      id: "turn", started_at: null, completed_at: "2026-10-24T00:00:07Z", commentary: "",
    } });
    expect(projection.project([row])[0]?.content).toMatchObject([
      { type: "data", name: "caltra-turn-activity", data: {
        steps: [{ tools: { messageId: row.id, count: 2, toolCalls: row.tool_calls } }],
      } },
    ]);
  });

  it("streams steps in place through steering and collapses them ahead of the final answer", () => {
    const projection = new MessageProjection(undefined, { turnActivity: true });
    const activity = { id: "turn", started_at: "2026-10-24T00:00:00Z", completed_at: null, commentary: "" };
    const progress = step("progress", {
      turn_activity: { ...activity, commentary: "Checking records" },
      reasoning: { status: "completed" },
    });
    const steer = step("steer", { role: "user", text: "Use the archived records", tool_calls: undefined });
    const tool = step("second-tool", {
      turn_activity: activity, tool_call_count: 2, status: "streaming",
      tool_calls: [{ id: "known", status: "running", name: "demo.read" }],
    });
    const answer = step("answer", { text: "Here is the result", tool_calls: undefined, turn_activity: activity });
    const [first, , last] = projection.project([progress, steer, tool, answer], true);
    expect(first?.content).toMatchObject([{ type: "data", name: "caltra-turn-activity",
      data: { live: true, steps: [{ messageId: "progress", commentary: "Checking records", reasoning: true }] },
    }]);
    expect(last?.content).toMatchObject([
      { type: "data", name: "caltra-turn-activity",
        data: { live: true, steps: [{ messageId: tool.id, tools: { count: 2, toolCalls: tool.tool_calls } }] } },
      { type: "text", text: answer.text },
    ]);

    const completedAt = "2026-10-24T00:00:07Z";
    const settled = projection.project([progress, steer, { ...tool, status: "completed" },
      { ...answer, turn_activity: { ...activity, completed_at: completedAt } }]);
    expect(settled[0]?.content).toEqual([]);
    expect(settled[2]?.id).toBe(last?.id);
    expect(settled[2]?.content).toMatchObject([
      { type: "data", name: "caltra-turn-activity",
        data: { completedAt, steps: [{ messageId: progress.id }, { messageId: tool.id }] } },
      { type: "text", text: answer.text },
    ]);
    expect(settled[2]?.content?.[0]).not.toHaveProperty("data.live");
  });
});

it("keeps a compaction notice inline without marking the assistant response failed", () => {
  const projection = new MessageProjection(undefined, { compactionParts: true });
  const input = step("input", { role: "user", tool_calls: undefined, text: "Start" });
  const notice = step("notice", { tool_calls: undefined, text: "Working", compaction_status: "in_progress" });
  const active = projection.project([input, notice], true)[1];
  expect(active).toMatchObject({ status: { type: "running" },
    content: [{ type: "data", id: notice.id, name: "caltra-compaction", data: { status: "in_progress" } }],
  });
  const failed = { ...notice, compaction_status: "failed" as const, text: "Could not compact context." };
  const answer = step("answer", { text: "Ready", tool_calls: undefined });
  expect(projection.project([input, failed, answer])[1]).toMatchObject({
    id: active?.id, status: { type: "complete" }, content: [
      { type: "data", id: notice.id, name: "caltra-compaction", data: { status: "failed" } },
      { type: "text", text: "Ready" },
    ],
  });
  expect(MessageProjection.project([failed])[0]?.content).toEqual([{ type: "text", text: failed.text }]);
});
