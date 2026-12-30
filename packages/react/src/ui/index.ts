import "./styles.css";
import "../scrollbar.css";

export { CaltraChat, CaltraWelcome, CaltraHistoryLoading, CaltraMessage, CaltraComposer, CaltraConnection, CaltraTool } from "./chat.js";
export type { CaltraChatProps, CaltraChatSource, CaltraChatPresentationProps, CaltraChatLiveOptions, CaltraViewportProps, CaltraComposerInputProps, CaltraChatComponents, CaltraChatSlotProps, CaltraComposerProps, CaltraConnectionProps } from "./chat.js";
export { defaultCaltraChatLabels } from "./labels.js";
export type { CaltraChatLabels } from "./labels.js";
export type { CaltraChatStyle } from "./theme_style.js";

export { CaltraReasoning } from "./reasoning.js";
export type { CaltraReasoningDisplay, CaltraReasoningProps } from "./reasoning.js";

export { ComputerHeader, ComputerNotice, ComputerConfirmation } from "./computer_components.js";
export type { ComputerAction, ComputerHeaderProps, ComputerNoticeProps, ComputerConfirmationProps, ComputerLiveViewComponents } from "./computer_components.js";
export { ComputerLiveView } from "./computer_live_view.js";
export type { ComputerLiveViewProps, ComputerLiveViewLabels } from "./computer_live_view.js";

export { BrowserLiveView } from "./browser_live_view.js";
export type { BrowserLiveViewProps, BrowserLiveViewLabels } from "./browser_live_view.js";

export { SessionQuestionCard, type SessionQuestionCardProps } from "./session_question_card.js";
export { SessionQuestionAnswers, type SessionQuestionAnswersProps } from "./session_question_answers.js";

export { CaltraDictation } from "./dictation.js";
