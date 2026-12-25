import type { BootstrapFrame, DaemonEvent, Host, Session, TargetInfo } from "./protocol";
import { emptyTranscript, reduceTranscript, runningTurn, type Transcript } from "./transcript";

export type State = {
  connection: "connecting" | "open" | "lost";
  bootstrapped: boolean;
  bootstrapSeq: number;
  lastSeq: number;
  sessions: Readonly<Record<string, Session>>;
  transcripts: Readonly<Record<string, Transcript>>;
  drafts: Readonly<Record<string, unknown>>;
  preferences: Readonly<Record<string, unknown>>;
  targets: readonly TargetInfo[];
  probing: readonly string[];
  hosts: readonly Host[];
  scratchDir: string;
  notice: string | null;
};

export type Keys = { has(key: string): boolean };
export type Unsaved = { drafts: Keys; preferences: Keys };

export const initialState: State = {
  connection: "connecting",
  bootstrapped: false,
  bootstrapSeq: 0,
  lastSeq: 0,
  sessions: {},
  transcripts: {},
  drafts: {},
  preferences: {},
  targets: [],
  probing: [],
  hosts: [],
  scratchDir: "",
  notice: null,
};

export function withValue(
  values: Readonly<Record<string, unknown>>,
  key: string,
  value: unknown,
): Readonly<Record<string, unknown>> {
  if (value === null || value === undefined) {
    const { [key]: _removed, ...rest } = values;
    return rest;
  }
  return { ...values, [key]: value };
}

export function withTarget(
  targets: readonly TargetInfo[],
  updated: TargetInfo,
): readonly TargetInfo[] {
  return [...targets.filter(({ id }) => id !== updated.id), updated].toSorted((a, b) =>
    a.id < b.id ? -1 : 1,
  );
}

function keepUnsaved(
  remote: Readonly<Record<string, unknown>>,
  local: Readonly<Record<string, unknown>>,
  unsaved: Keys,
): Readonly<Record<string, unknown>> {
  const keys = new Set([...Object.keys(remote), ...Object.keys(local)]);
  let merged = remote;
  for (const key of keys) {
    if (unsaved.has(key)) {
      merged = withValue(merged, key, local[key]);
    }
  }
  return merged;
}

export function applyBootstrap(state: State, frame: BootstrapFrame, unsaved: Unsaved): State {
  const rewound = frame.seq < state.lastSeq;
  return {
    ...state,
    connection: "open",
    bootstrapped: true,
    bootstrapSeq: frame.seq,
    lastSeq: rewound ? 0 : state.lastSeq,
    transcripts: rewound ? {} : state.transcripts,
    sessions: Object.fromEntries(frame.sessions.map((session) => [session.id, session])),
    drafts: keepUnsaved(frame.drafts, state.drafts, unsaved.drafts),
    preferences: keepUnsaved(frame.preferences, state.preferences, unsaved.preferences),
    targets: frame.targets,
    hosts: frame.hosts,
    scratchDir: frame.scratchDir,
  };
}

function changedSession(
  session: Session,
  event: DaemonEvent,
  transcript: Transcript | undefined,
): Session {
  const touched = { ...session, updatedAt: event.createdAt };
  switch (event.kind) {
    case "acp/turn.started":
      return { ...touched, status: "working" };
    case "acp/turn.completed":
      return { ...touched, status: "idle", unread: true };
    case "acp/turn.failed":
      return { ...touched, status: "failed", unread: true };
    case "acp/permission.requested":
      return { ...touched, status: "approval", unread: true };
    case "acp/permission.resolved":
      if (transcript && transcript.permissions.length > 0) {
        return session;
      }
      return { ...session, status: runningTurn(transcript) ? "working" : "idle" };
    case "acp/config.updated": {
      const { error: _error, ...config } = event.payload;
      return { ...session, config };
    }
    case "acp/usage.updated": {
      const { used, size } = event.payload;
      return { ...session, config: { ...session.config, usage: { used, size } } };
    }
    default:
      return session;
  }
}

function applyMetadata(state: State, event: DaemonEvent, unsaved: Unsaved): State {
  switch (event.kind) {
    case "session/created":
    case "session/updated": {
      const { session } = event.payload;
      const error = event.kind === "session/updated" ? event.payload.error : undefined;
      return {
        ...state,
        sessions: { ...state.sessions, [session.id]: session },
        notice: error ?? state.notice,
      };
    }
    case "draft/updated": {
      const { key, payload } = event.payload;
      return unsaved.drafts.has(key)
        ? state
        : { ...state, drafts: withValue(state.drafts, key, payload) };
    }
    case "ui/preferences.updated": {
      const { key, value } = event.payload;
      return unsaved.preferences.has(key)
        ? state
        : { ...state, preferences: withValue(state.preferences, key, value) };
    }
    case "target/updated":
      return { ...state, targets: withTarget(state.targets, event.payload) };
    default: {
      const session = state.sessions[event.sessionId];
      if (!session) {
        return state;
      }
      const changed = changedSession(session, event, state.transcripts[event.sessionId]);
      const error = event.kind === "acp/config.updated" ? event.payload.error : undefined;
      return {
        ...state,
        sessions: { ...state.sessions, [session.id]: changed },
        notice: error ?? state.notice,
      };
    }
  }
}

export function applyEvent(state: State, event: DaemonEvent, unsaved: Unsaved): State {
  if (event.seq <= state.lastSeq) {
    return state;
  }
  let next: State = { ...state, lastSeq: event.seq };
  if (event.sessionId !== "") {
    const transcript = state.transcripts[event.sessionId] ?? emptyTranscript;
    const reduced = reduceTranscript(transcript, event);
    if (reduced !== transcript) {
      next.transcripts = { ...state.transcripts, [event.sessionId]: reduced };
    }
  }
  if (event.seq > state.bootstrapSeq) {
    next = applyMetadata(next, event, unsaved);
  }
  return next;
}
