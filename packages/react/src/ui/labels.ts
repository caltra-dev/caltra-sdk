/** Chat copy and accessible names. The upstream tool fallback uses its own labels. */
export interface CaltraChatLabels {
  thinking?: string; thought?: string; reasoningLoading?: string; reasoningFailed?: string;
  chat: string;
  welcomeTitle: string;
  welcomeDescription: string;
  placeholder: string;
  messageInput: string;
  send: string;
  stop?: string;
  copy: string;
  copied: string;
  scrollToBottom: string;
  loading: string;
  toolDetailsLoading?: string;
  toolDetailsFailed?: string;
  loadOlder?: string;
  olderLoading?: string;
  olderFailed?: string;
  connecting: string;
  recovering: string;
  connectionFailed: string;
  deliveryUnknown?: string;
  refreshConversation?: string;
  retry: string;
  messageFailed: string;
  assistant: string;
  user: string;
  /** Available for custom tool renderers; upstream ToolFallback retains its own labels. */
  toolRunning: string; toolCompleted: string; toolFailed: string;
  toolArguments: string; toolResult: string; toolError: string;
  /** Shown on the Live voice signal or camera preview while media cannot flow. */
  liveConnecting?: string; liveReconnecting?: string;
  /** Brief Live notification when the browser is offline. */
  liveOffline?: string;
  /** Live camera problems, shown briefly on the call bar's video button while voice continues. */
  cameraNotFound?: string; cameraDenied?: string; cameraStopped?: string; cameraFailed?: string; cameraSwitchFailed?: string;
  /** Shown in the call panel when the runtime stops accepting video and the video button goes away. */
  cameraRejected?: string;
}

export const defaultCaltraChatLabels: CaltraChatLabels = {
  thinking: "Thinking…", thought: "Thinking", reasoningLoading: "Loading thinking…", reasoningFailed: "Could not load thinking.",
  chat: "Conversation",
  welcomeTitle: "How can I help you today?",
  welcomeDescription: "",
  placeholder: "Write a message…",
  messageInput: "Message",
  send: "Send message",
  stop: "Stop generating",
  copy: "Copy",
  copied: "Copied",
  scrollToBottom: "Scroll to bottom",
  loading: "Loading conversation…",
  toolDetailsLoading: "Loading tool details…",
  toolDetailsFailed: "Could not load tool details.",
  loadOlder: "Load older messages",
  olderLoading: "Loading older messages…",
  olderFailed: "Older messages could not be loaded. Try again.",
  connecting: "Connecting…",
  recovering: "Reconnecting… Your conversation is still here.",
  deliveryUnknown: "We couldn’t confirm delivery. Check the conversation before sending again.",
  refreshConversation: "Refresh conversation",
  connectionFailed: "The conversation could not connect. Please try again.",
  retry: "Try again",
  messageFailed: "This message could not be completed.",
  assistant: "Assistant",
  user: "You",
  toolRunning: "Running…", toolCompleted: "Completed", toolFailed: "Failed",
  toolArguments: "Arguments", toolResult: "Result", toolError: "Error",
  liveConnecting: "Connecting…", liveReconnecting: "Reconnecting…",
  liveOffline: "You’re offline",
  cameraNotFound: "No camera found", cameraDenied: "Camera access blocked", cameraStopped: "Camera stopped",
  cameraFailed: "Camera couldn't start", cameraSwitchFailed: "Couldn't switch camera", cameraRejected: "This call doesn't accept video",
};
