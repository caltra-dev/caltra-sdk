import type { CaltraSession } from "@caltra/client";
import { LoaderCircle, Plus } from "lucide-react";

interface SessionListProps {
  ready: boolean;
  loading: boolean;
  creating: boolean;
  creationFailed: boolean;
  onCreate: () => Promise<void>;
  onSelect: (session: CaltraSession) => void;
  selectedSessionId?: string;
  sessions: CaltraSession[];
}

/** Presents the saved sessions using their persisted titles when available. */
export function SessionList(props: SessionListProps) {
  return (
    <>
      <button
        aria-busy={props.creating}
        aria-disabled={!props.ready || props.creating}
        className="new-chat-button"
        onClick={() => void props.onCreate()}
        type="button"
      >
        {props.creating
          ? <LoaderCircle size={18} className="new-chat-spinner" aria-hidden="true" />
          : <Plus size={18} aria-hidden="true" />}
        New chat
      </button>
      {props.creationFailed && (
        <p className="new-chat-error" role="alert">Couldn’t start a new chat. Try again.</p>
      )}
      <nav className="session-list" aria-label="Saved chats" aria-busy={props.loading}>
        {props.sessions.map((session) => (
          <button
            className={props.selectedSessionId === session.id ? "session-item active" : "session-item"}
            aria-current={props.selectedSessionId === session.id ? "true" : undefined}
            key={session.id}
            onClick={() => props.onSelect(session)}
            type="button"
          >
            <span className="session-name">{session.title || session.agent.name}</span>
            <span className="session-meta">
              {session.status} · {new Date(session.updated_at).toLocaleDateString()}
            </span>
          </button>
        ))}
        {props.sessions.length === 0 && (
          <p className="empty-session-list" role="status">
            {props.loading ? "Loading chats…" : props.ready ? "No saved chats yet." : "Chats are unavailable."}
          </p>
        )}
      </nav>
    </>
  );
}
