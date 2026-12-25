import type {
  BootstrapFrame,
  DaemonEvent,
  Host,
  LiveFrame,
  Session,
  TargetInfo,
  TranscriptPage,
} from "./protocol";
import {
  emptyTranscript,
  hydrateTranscript,
  prependTranscript,
  reduceTranscript,
  type Transcript,
  type Update,
} from "./transcript";

export type State = {
  connection: "connecting" | "open" | "lost";
  bootstrapped: boolean;
  bootstrapSeq: number;
  lastSeq: number;
  sessions: Readonly<Record<string, Session>>;
  transcripts: Readonly<Record<string, Transcript>>;
  arrivals: Readonly<Record<string, readonly Update[]>>;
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
  arrivals: {},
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
  const fresh = state.lastSeq === 0 || frame.seq < state.lastSeq;
  const page = frame.initialTranscript;
  const transcripts = fresh ? {} : state.transcripts;
  return {
    ...state,
    connection: "open",
    bootstrapped: true,
    bootstrapSeq: frame.seq,
    lastSeq: fresh ? frame.seq : state.lastSeq,
    transcripts: page
      ? { ...transcripts, [page.sessionId]: hydrateTranscript(page, []) }
      : transcripts,
    sessions: Object.fromEntries(frame.sessions.map((session) => [session.id, session])),
    drafts: keepUnsaved(frame.drafts, state.drafts, unsaved.drafts),
    preferences: keepUnsaved(frame.preferences, state.preferences, unsaved.preferences),
    targets: frame.targets,
    hosts: frame.hosts,
    scratchDir: frame.scratchDir,
  };
}

function changedSession(session: Session, event: DaemonEvent): Session {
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
      return {
        ...session,
        status: event.payload.status ?? (event.turnId === "" ? "idle" : "working"),
      };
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
      const changed = changedSession(session, event);
      const error = event.kind === "acp/config.updated" ? event.payload.error : undefined;
      return {
        ...state,
        sessions: { ...state.sessions, [session.id]: changed },
        notice: error ?? state.notice,
      };
    }
  }
}

function applyUpdate(state: State, update: Update): State {
  const { sessionId } = update;
  const transcript =
    update.kind === "session/created"
      ? { ...emptyTranscript, loaded: true }
      : state.transcripts[sessionId];
  if (!transcript?.loaded) {
    const arrived = state.arrivals[sessionId];
    return arrived
      ? { ...state, arrivals: { ...state.arrivals, [sessionId]: [...arrived, update] } }
      : state;
  }
  if ("seq" in update && update.seq <= transcript.seq) {
    return state;
  }
  const reduced = reduceTranscript(transcript, update);
  return reduced === state.transcripts[sessionId]
    ? state
    : { ...state, transcripts: { ...state.transcripts, [sessionId]: reduced } };
}

export function applyLive(state: State, frame: LiveFrame): State {
  return applyUpdate(state, frame);
}

export function awaitTranscript(state: State, sessionId: string): State {
  return { ...state, arrivals: { ...state.arrivals, [sessionId]: [] } };
}

export function abandonTranscript(state: State, sessionId: string): State {
  const { [sessionId]: _abandoned, ...arrivals } = state.arrivals;
  return { ...state, arrivals };
}

export function applyTranscript(state: State, page: TranscriptPage): State {
  const { sessionId } = page;
  const settled = abandonTranscript(state, sessionId);
  if (state.transcripts[sessionId]?.loaded) {
    return settled;
  }
  const transcript = hydrateTranscript(page, state.arrivals[sessionId] ?? []);
  return { ...settled, transcripts: { ...state.transcripts, [sessionId]: transcript } };
}

export function applyEarlier(state: State, before: number, page: TranscriptPage): State {
  const transcript = state.transcripts[page.sessionId];
  return transcript?.loaded && transcript.beforeSeq === before
    ? {
        ...state,
        transcripts: {
          ...state.transcripts,
          [page.sessionId]: prependTranscript(transcript, page),
        },
      }
    : state;
}

export function applyEvent(state: State, event: DaemonEvent, unsaved: Unsaved): State {
  if (event.seq <= state.lastSeq) {
    return state;
  }
  let next: State = { ...state, lastSeq: event.seq };
  if (event.sessionId !== "") {
    next = applyUpdate(next, event);
  }
  if (event.seq > state.bootstrapSeq) {
    next = applyMetadata(next, event, unsaved);
  }
  return next;
}
