export { ClerkAuthProvider, type ClerkAuthOptions } from "./clerk_auth_provider.js";
export type { CaltraAuthProvider } from "./auth_provider_interface.js";
export { CaltraClient } from "./client.js";
export { CaltraSessionsClient } from "./sessions.js";
export { CaltraApiError, CaltraMessageNotSentError } from "./error.js";
export { CaltraSessionEventConnection } from "./event_connection.js";
export type {
  CaltraAttachment,
  CaltraPhotoLocation,
  CaltraJsonValue,
  CaltraMessageContext,
  CaltraMessageInput,
  CaltraApiProblem,
  CaltraAuthorizationCodeProvider,
  CaltraClientOptions,
  CaltraMessageCompletedEvent,
  CaltraMessageDeltaEvent,
  CaltraMessageStartedEvent,
  CaltraMessageSubmission,
  CaltraPage,
  CaltraPageInput,
  CaltraSession,
  CaltraSessionEvent,
  CaltraSessionHistoryInput,
  CaltraSessionMessage,
  CaltraTurnActivity,
  CaltraTurnActivityDetails,
  CaltraToolCall,
  CaltraToolStartedEvent,
  CaltraSessionLookup,
  CaltraTokenConfiguration,
} from "./types.js";

export { CaltraAgentsClient, CaltraAgentSessionsClient } from "./agents.js";

export { CaltraSessionRuntime, toolMedia } from "./session_runtime.js";
export type { CaltraConnectionState, CaltraSessionSnapshot, CaltraSessionRuntimeOptions, CaltraSessionTransport } from "./session_runtime.js";

export { CaltraReasoningRuntime } from "./reasoning_runtime.js";
export type { CaltraReasoningState } from "./reasoning_runtime.js";
export type { CaltraReasoningSnapshot, CaltraReasoningEvent, CaltraReasoningMetadataEvent } from "./types.js";

export type { CaltraModelSelection, CaltraModelChoice } from "./types.js";

export { CaltraLive } from "./live.js";
export { CaltraLiveDisconnectSchema, type CaltraLiveDisconnect } from "./live_disconnect.js";
export type { CaltraLiveDiagnosticReport } from "./live_diagnostics.js";
export type { CaltraLiveStartupReport } from "./live_startup.js";
export type { CaltraLiveSnapshot, CaltraLiveOwner, CaltraLiveResponse, CaltraLiveStartOptions, CaltraLiveVideoError } from "./live.js";
export type { CaltraLivePhotoCaptureSnapshot, CaltraLivePhotoCaptureResult } from "./live_photo_capture.js";

export { CaltraBrowserProfilesClient } from "./browser_profiles.js";
export { CaltraDesktopsClient, type CaltraDesktopStatus, type CaltraDesktopLease, type CaltraDesktopControl, type CaltraDesktopScreenshot } from "./desktops.js";
export { generateVaultPassword } from "./vault_password.js";
export { CaltraVaultsClient } from "./vaults.js";
export type {
  CaltraVault, CaltraVaultList, CaltraVaultCreateInput, CaltraVaultItem, CaltraVaultItemDetail,
  CaltraVaultItemCreateInput, CaltraVaultItemUpdateInput, CaltraVaultMember, CaltraVaultMemberCandidate,
  CaltraVaultMemberRole, CaltraVaultMemberGrant, CaltraVaultPasswordHistoryEntry,
} from "./vaults.js";
export { CaltraWebCredentialsClient } from "./web_credentials.js";
export type {
  CaltraBrowserProfile,
  CaltraBrowserProfileActiveSession,
  CaltraBrowserProfileControl,
  CaltraBrowserProfileCreateInput,
  CaltraBrowserProfileLiveView,
  CaltraBrowserProfileRole,
  CaltraMember,
  CaltraWebCredential,
  CaltraWebCredentialCreateInput,
} from "./types.js";

export type { CaltraVaultPasswordRequestPart, CaltraVaultPasswordRequest, CaltraVaultPasswordReceipt, CaltraVaultPasswordReply } from "./vault_password_requests.js";
export type { CaltraOpenSessionQuestions, CaltraQuestionAnswersPart, CaltraSessionQuestion, CaltraSessionQuestionBatch, CaltraSessionQuestionAnswer, CaltraSessionQuestionHistory } from "./session_questions.js";

export type { CaltraToolConnection, CaltraToolSummaryEvent, CaltraToolDetailEvent } from "./tool_events.js";

export type { CaltraToolMessage } from "./tool_runtime.js";
