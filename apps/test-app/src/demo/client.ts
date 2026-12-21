import { demoQuestionMessageId, demoQuestionSessionId, DemoQuestions } from "./questions.js";
import { CaltraClient, CaltraSessionEventConnection, type CaltraSession, type CaltraSessionMessage, type CaltraSessionEvent, type CaltraSessionHistoryInput, type CaltraReasoningSnapshot, type CaltraModelSelection, type CaltraModelChoice } from "@caltra/client";

export const demoSessionId = "70000000-0000-4000-8000-000000000001";
export const demoReasoningModelId = "90000000-0000-4000-8000-000000000002";
export const demoFastModelId = "90000000-0000-4000-8000-000000000001";
const modelChoices: CaltraModelChoice[] = [
  { platform_model_id: demoFastModelId, model_name: "Demo Fast", reasoning_level: null, is_default: true },
  ...[null, "low", "high"].map(reasoning_level => ({ platform_model_id: demoReasoningModelId, model_name: "Demo Reasoning", reasoning_level, is_default: false })),
];
const turnId = "70000000-0000-4000-8000-000000000002";
const createdAt = "2026-10-21T12:00:00.000Z";
const compactionText = {
  in_progress: "Compacting conversation context…",
  completed: "Conversation context compacted.",
  failed: "Could not compact conversation context.",
};

/** In-memory demonstration only. No credentials, API calls, or shared mutable data. */
export class DemoClient extends CaltraClient {
  readonly submittedSelections: (CaltraModelSelection | undefined)[] = [];
  override async getSessionModelChoices(_sessionId: string) { return { choices: structuredClone(modelChoices) }; }
  private streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private reasoningStreams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private generation = 0;
  private running = false;
  private pendingInput = false;
  private failEarlier = false;
  messages: CaltraSessionMessage[] = Array.from({ length: 60 }, (_, index) => ({
    id: `80000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    created_at: createdAt, role: index % 2 ? "assistant" : "user", status: "completed",
    ...(index === 57 || index === 59 ? { tool_calls: [{ id: `saved-tool-${index}`, name: index === 57 ? "demo.echo" : "demo.fail",
      status: index === 57 ? "completed" as const : "failed" as const, arguments: { text: "Loaded on expansion" },
      result: index === 57 ? { text: "Lazy details loaded" } : { status: "failed", message: "Intentional sample failure" } }] } : {}),
    ...(index === 59 ? { reasoning: { status: "completed" as const } } : {}),
    text: `Saved message ${index + 1}\n\nThis is deterministic sample history. Scroll up to read it while new steps arrive. Your reading position should remain unchanged.`,
  }));

  private reasoningSnapshots = new Map<string, CaltraReasoningSnapshot>([[this.messages[59]!.id, {
    message_id: this.messages[59]!.id, stream_id: null, sequence: 0, status: "completed",
    parts: [{ position: 0, status: "completed", text: "Simulated reasoning summary: inspect the sample input, check the tool result, and prepare a concise answer." }],
  }]]);
  override async getSessionReasoning(_sessionId: string, messageId: string) {
    const snapshot = this.reasoningSnapshots.get(messageId);
    if (!snapshot) throw new Error("Sample reasoning not found.");
    return structuredClone(snapshot);
  }

  readonly questions?: DemoQuestions;

  constructor(private readonly sessionId = demoSessionId) {
    super({ authorizationCodeProvider: async () => "unused-demo-code", fetch: async () => { throw new Error("The demo never uses the network."); } });
    if (sessionId === demoQuestionSessionId) {
      this.questions = new DemoQuestions();
      this.messages = [
        { id: "70000000-0000-4000-8000-000000000015", created_at: createdAt, role: "user", status: "completed", text: "Help me finish this installation record." },
        { id: demoQuestionMessageId, created_at: createdAt, role: "assistant", status: "completed", text: "I found the installation report. I need a few details to continue.",
          tool_calls: [{ id: this.questions.batch.tool_call_id, name: "ask_user_questions", status: "completed" }] },
      ];
    }
  }
  override async getSessionById(id: string): Promise<CaltraSession> {
    return { id, is_running: this.running, has_pending_input: this.pendingInput,
      auto_name: false, title: this.sessionId === demoSessionId ? "Sample history" : this.questions ? "Session questions" : null, title_source: "manual", title_updated_at: null,
      agentIdentity: null, agent: { id: this.sessionId, name: this.questions ? "Session questions" : "Demo" }, created_at: createdAt,
      updated_at: createdAt, external_id: null, status: "active" };
  }
  override async listSessionMessages(_sessionId: string, input: CaltraSessionHistoryInput = {}, includeCompactionStatus = true) {
    if (input.cursor) {
      await new Promise(resolve => setTimeout(resolve, 500));
      if (this.failEarlier) {
        this.failEarlier = false;
        throw new Error("Simulated earlier-history failure.");
      }
    }
    const messages = includeCompactionStatus ? this.messages : this.messages.filter(message => !message.compaction_status);
    const end = input.cursor ? Number(input.cursor) : messages.length;
    const start = Math.max(0, end - Math.min(input.limit ?? 20, 20));
    const data = structuredClone(messages.slice(start, end)).map(({ tool_calls, ...message }) => {
      if (!tool_calls) return message;
      if (input.tools === "count") {
        const count = tool_calls.filter(tool => tool.name !== "ask_user_questions").length;
        return { ...message, tool_call_count: count, ...(count < tool_calls.length ? { has_question_tool: true } : {}) };
      }
      return { ...message, tool_calls: tool_calls.map(({ id, name, status }) => ({ id, name, status })) };
    });
    return { data, next_cursor: start ? String(start) : null };
  }
  private streamCompaction(shouldFail: boolean) {
    const generation = ++this.generation;
    const notice: CaltraSessionMessage = {
      id: crypto.randomUUID(), created_at: createdAt, role: "assistant", status: "completed",
      text: compactionText.in_progress, compaction_status: "in_progress",
    };
    this.messages.push(notice);
    this.running = true;
    this.emit({ event: "session.updated", id: crypto.randomUUID(), data: { session_id: this.sessionId } });
    this.later(() => {
      if (generation !== this.generation) return;
      notice.compaction_status = shouldFail ? "failed" : "completed";
      notice.text = compactionText[notice.compaction_status];
      if (!shouldFail) this.messages.push({
        id: crypto.randomUUID(), created_at: createdAt, role: "assistant", status: "completed",
        text: "Ready to continue.",
      });
      this.running = false;
      this.emit({ event: "session.updated", id: crypto.randomUUID(), data: { session_id: this.sessionId } });
    }, 4500);
  }
  override async listSessionToolSummaries(_sessionId: string, messageIds: readonly string[]) {
    const ids = new Set(messageIds);
    return { data: this.messages.filter(message => ids.has(message.id) && message.tool_calls?.length)
      .map(message => ({ message_id: message.id, tool_calls: message.tool_calls!.map(({ id, name, status }) => ({ id, name, status })) })) };
  }
  failNextHistoryLoad() { this.failEarlier = true; }
  override async getSessionToolDetails(_sessionId: string, messageId: string, toolCallId: string) {
    await new Promise(resolve => setTimeout(resolve, 350));
    const tool = this.messages.find(message => message.id === messageId)?.tool_calls?.find(call => call.id === toolCallId);
    if (!tool) throw new Error("Sample tool not found.");
    return { ...structuredClone(tool), arguments: tool.arguments ?? {} };
  }
  override async openSessionEvents(_id: string, options: { signal?: AbortSignal } = {}) {
    return new CaltraSessionEventConnection(this.eventResponse(options));
  }
  eventResponse(options: { signal?: AbortSignal; reasoning?: boolean } = {}) {
    const streams = options.reasoning ? this.reasoningStreams : this.streams;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const heartbeat = new TextEncoder().encode(": heartbeat\n\n");
    const timer = setInterval(() => controller.enqueue(heartbeat), 15_000);
    const cleanup = () => {
      clearInterval(timer);
      streams.delete(controller);
      options.signal?.removeEventListener("abort", abort);
    };
    const abort = () => { cleanup(); controller.close(); };
    const stream = new ReadableStream<Uint8Array>({
      start: value => { controller = value; streams.add(value); },
      cancel: cleanup,
    });
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  }
  private emit(event: CaltraSessionEvent, reasoningOnly = false) {
    const bytes = new TextEncoder().encode(`id: ${event.id}\nevent: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
    for (const controller of reasoningOnly ? this.reasoningStreams : this.streams) controller.enqueue(bytes);
  }
  private later(fn: () => void, delay: number) {
    const timer = setTimeout(() => { this.timers.delete(timer); fn(); }, delay);
    this.timers.add(timer);
  }
  streamSteps(toolsOnly = false, count = toolsOnly ? 4 : 8) {
    const generation = ++this.generation;
    this.running = true;
    this.emit({ event: "session.updated", id: crypto.randomUUID(), data: { session_id: this.sessionId } });
    for (let index = 0; index < count; index++) this.later(() => {
      if (generation !== this.generation) return;
      const messageId = crypto.randomUUID();
      const data = { session_id: this.sessionId, turn_id: turnId, message_id: messageId };
      this.messages.push({ id: messageId, created_at: createdAt, role: "assistant", status: "streaming", text: "" });
      this.emit({ event: "message.started", id: `${messageId}:start`, data });
      this.later(() => {
        if (generation !== this.generation) return;
        const message = this.messages.find(value => value.id === messageId)!;
        if (toolsOnly ? index < 3 : index % 2) {
          message.tool_calls = [{ id: messageId, name: "demo.read", arguments: {}, status: "running" }];
          this.emit({ event: "tool.started", id: `${messageId}:tool`, data: { ...data, tool_call_id: messageId, tool_name: "demo.read" } });
        } else {
          message.text = toolsOnly ? "Three tool steps complete." : `Incoming step ${index + 1}: reading position preserved.`;
          this.emit({ event: "message.delta", id: `${messageId}:text`, data: { ...data, delta: message.text } });
        }
      }, 150);
      this.later(() => {
        if (generation !== this.generation) return;
        const message = this.messages.find(value => value.id === messageId)!;
        message.status = "completed";
        for (const tool of message.tool_calls ?? []) { tool.status = "completed"; tool.result = { ok: true }; }
        this.emit({ event: "message.completed", id: `${messageId}:end`, data });
        if (index === count - 1) {
          this.running = false;
          this.emit({ event: "session.updated", id: crypto.randomUUID(), data: { session_id: this.sessionId } });
        }
      }, count === 1 ? 1600 : 550);
    }, 300 + index * 1000);
  }
  private streamThinking(effort: string | null = null, withActivity = false) {
    const generation = ++this.generation;
    const messageId = crypto.randomUUID();
    const data = { session_id: this.sessionId, turn_id: withActivity ? crypto.randomUUID() : turnId, message_id: messageId };
    const message: CaltraSessionMessage = { id: messageId, created_at: createdAt, role: "assistant", status: "streaming", text: "", reasoning: { status: "streaming" } };
    if (withActivity) {
      message.turn_activity = { id: data.turn_id, started_at: new Date().toISOString(), completed_at: null, commentary: "" };
    }
    const snapshot: CaltraReasoningSnapshot = { message_id: messageId, stream_id: crypto.randomUUID(), sequence: -1, status: "streaming", parts: [{ position: 0, text: "", status: "streaming" }] };
    this.messages.push(message);
    this.reasoningSnapshots.set(messageId, snapshot);
    this.running = true;
    this.emit({ event: "session.updated", id: crypto.randomUUID(), data: { session_id: this.sessionId } });
    this.emit({ event: "message.started", id: crypto.randomUUID(), data: withActivity ? { ...data, turn_activity: true } : data });
    this.emit({ event: "reasoning.updated", id: crypto.randomUUID(), data: { ...data, status: "streaming" } });
    const chunks = withActivity
      ? ["**Checking the total**", "\n\nThere are four groups ", "of six items each.", " Multiplication gives the total."]
      : [`Simulated reasoning summary${effort ? ` (${effort} effort)` : ""}: `, "inspect the sample input, ", "check the available details, ", "and prepare a concise answer."];
    chunks.forEach((delta, sequence) => this.later(() => {
      if (generation !== this.generation) return;
      snapshot.sequence = sequence;
      snapshot.parts[0]!.text += delta;
      this.emit({ event: "reasoning.delta", id: crypto.randomUUID(), data: { ...data, stream_id: snapshot.stream_id!, sequence, position: 0, kind: "content_delta", delta } }, true);
    }, 800 + sequence * 900));
    this.later(() => {
      if (generation !== this.generation) return;
      snapshot.status = "completed";
      snapshot.parts[0]!.status = "completed";
      message.reasoning = { status: "completed" };
      this.emit({ event: "reasoning.updated", id: crypto.randomUUID(), data: { ...data, status: "completed" } });
      if (message.turn_activity) {
        message.turn_activity.commentary = "I’ll verify the total with the calculator.";
        this.emit({ event: "message.delta", id: crypto.randomUUID(), data: { ...data, phase: "commentary", delta: message.turn_activity.commentary } });
        this.streamCalculator(message, snapshot);
        return;
      }
      message.text = "Thinking demo complete.";
      message.status = "completed";
      this.running = false;
      this.emit({ event: "message.delta", id: crypto.randomUUID(), data: { ...data, delta: message.text } });
      const completed: CaltraSessionEvent = { event: "message.completed", id: crypto.randomUUID(), data };
      this.emit(completed);
      this.emit(completed, true);
      this.emit({ event: "session.updated", id: crypto.randomUUID(), data: { session_id: this.sessionId } });
    }, 4500);
  }
  private streamCalculator(message: CaltraSessionMessage, snapshot: CaltraReasoningSnapshot) {
    const generation = this.generation;
    const tool = { id: crypto.randomUUID(), name: "demo.calculate", arguments: { operation: "multiply", left: 4, right: 6 } };
    const data = { session_id: this.sessionId, turn_id: message.turn_activity!.id, message_id: message.id };
    this.later(() => {
      if (generation !== this.generation) return;
      message.tool_calls = [{ ...tool, status: "running" }];
      this.emit({ event: "tool.started", id: crypto.randomUUID(), data: { ...data, tool_call_id: tool.id, tool_name: tool.name } });
    }, 1000);
    this.later(() => {
      if (generation !== this.generation) return;
      message.tool_calls = [{ ...tool, status: "completed", result: { result: 24 } }];
      message.status = "completed";
      const completed: CaltraSessionEvent = { event: "message.completed", id: crypto.randomUUID(), data };
      this.emit(completed);
      this.emit(completed, true);
      this.finishActivity(message, snapshot);
    }, 3500);
  }
  // Use a separate assistant step so the live activity spans the tool-to-answer transition.
  private finishActivity(work: CaltraSessionMessage, snapshot: CaltraReasoningSnapshot) {
    const generation = this.generation;
    const activity = work.turn_activity!;
    const data = { session_id: this.sessionId, turn_id: activity.id, message_id: crypto.randomUUID() };
    const answer: CaltraSessionMessage = { id: data.message_id, role: "assistant", created_at: new Date().toISOString(),
      status: "streaming", text: "The total is 24 items.", turn_activity: { ...activity, commentary: "" } };
    this.messages.push(answer);
    this.emit({ event: "message.started", id: crypto.randomUUID(), data: { ...data, turn_activity: true } });
    this.emit({ event: "message.delta", id: crypto.randomUUID(), data: { ...data, delta: answer.text } });
    this.later(() => {
      if (generation !== this.generation) return;
      const completedAt = new Date().toISOString();
      activity.completed_at = completedAt;
      activity.details = { reasoning: snapshot.parts.map(({ position, text }) => ({ position, text })),
        tools: work.tool_calls!.map(({ id, name, status }) => ({ id, name, status })) };
      answer.turn_activity!.completed_at = completedAt;
      answer.status = "completed";
      this.running = false;
      this.emit({ event: "message.completed", id: crypto.randomUUID(), data });
      this.emit({ event: "session.updated", id: crypto.randomUUID(), data: { session_id: this.sessionId } });
    }, 1500);
  }
  override async sendMessage(_id: string, input: { text: string; modelSelection?: CaltraModelSelection }) {
    const selection = input.modelSelection;
    if (selection && this.running) throw new Error("Wait for the current reply before submitting a model selection.");
    if (selection && !modelChoices.some(choice => choice.platform_model_id === selection.platformModelId && choice.reasoning_level === selection.reasoningLevel)) throw new Error("This model and reasoning combination is unavailable.");
    this.submittedSelections.push(selection ? { ...selection } : undefined);
    const id = crypto.randomUUID();
    this.messages.push({ id, created_at: createdAt, role: "user", status: "completed", text: input.text });
    // The queue accepts the message before the worker creates a cancellable turn.
    // Keep this gap observable without slowing down ordinary demo conversations.
    this.pendingInput = input.text === "/queued" || input.text === "/activity";
    if (this.pendingInput) {
      const generation = ++this.generation;
      this.later(() => {
        if (generation !== this.generation) return;
        this.pendingInput = false;
        if (input.text === "/activity") this.streamThinking(null, true);
        else this.streamSteps(false, 1);
      }, 2000);
      return { message_id: id };
    }
    if (input.text === "/tools") this.streamSteps(true);
    else if (input.text === "/compact" || input.text === "/compact fail") this.streamCompaction(input.text === "/compact fail");
    else if (input.text.startsWith("/think") || selection?.platformModelId === demoReasoningModelId) this.streamThinking(selection?.reasoningLevel);
    else this.streamSteps();
    return { message_id: id, turn_id: turnId };
  }
  override async cancelSession() {
    this.disposeTimers();
    return { turn_id: turnId };
  }
  disposeTimers() {
    this.generation++;
    this.pendingInput = false;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.running = false;
    for (const message of this.messages) {
      if (message.compaction_status !== "in_progress") continue;
      message.compaction_status = "failed";
      message.text = compactionText.failed;
    }
    for (const message of this.messages) if (message.status === "streaming") {
      message.status = "cancelled";
      for (const tool of message.tool_calls ?? []) if (tool.status === "running") tool.status = "cancelled";
      if (message.reasoning) {
        message.reasoning.status = "completed";
        const snapshot = this.reasoningSnapshots.get(message.id)!;
        snapshot.status = "cancelled";
        for (const part of snapshot.parts) part.status = "completed";
        const data = { session_id: this.sessionId, turn_id: message.turn_activity?.id ?? turnId, message_id: message.id };
        this.emit({ event: "reasoning.updated", id: crypto.randomUUID(), data: { ...data, status: "completed" } });
        this.emit({ event: "message.completed", id: crypto.randomUUID(), data }, true);
      }
    }
    this.emit({ event: "session.updated", id: crypto.randomUUID(), data: { session_id: this.sessionId } });
  }
}
