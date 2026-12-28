import type {
  Artifact,
  BootstrapFrame,
  CatalogTarget,
  DaemonEvent,
  Host,
  LiveFrame,
  QueueItem,
  Session,
  TargetInfo,
  Terminal,
  TranscriptPage,
} from "./protocol";
import { followedBy, messageOf, readMessage, sessionDraftKey } from "./message";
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
  targetCatalog: readonly CatalogTarget[];
  hostTargets: Readonly<Record<string, readonly TargetInfo[]>>;
  probing: readonly string[];
  probeErrors: Readonly<Record<string, Readonly<Record<string, string>>>>;
  hosts: readonly Host[];
  terminals: Readonly<Record<string, Terminal>>;
  terminalActivity: Readonly<Record<string, number>>;
  queues: Readonly<Record<string, readonly QueueItem[]>>;
  artifacts: Readonly<Record<string, Artifact>>;
  pairing: { changes: number; paired: boolean | null };
  scratchDir: string;
  defaultScratchDir: string;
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
  targetCatalog: [],
  hostTargets: {},
  probing: [],
  probeErrors: {},
  hosts: [],
  terminals: {},
  terminalActivity: {},
  queues: {},
  artifacts: {},
  pairing: { changes: 0, paired: null },
  scratchDir: "",
  defaultScratchDir: "",
  notice: null,
};

function without<T>(values: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  const { [key]: _removed, ...rest } = values;
  return rest;
}

export function withValue(
  values: Readonly<Record<string, unknown>>,
  key: string,
  value: unknown,
): Readonly<Record<string, unknown>> {
  return value === null || value === undefined ? without(values, key) : { ...values, [key]: value };
}

function order(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

function withHost(hosts: readonly Host[], updated: Host): readonly Host[] {
  return [...hosts.filter(({ id }) => id !== updated.id), updated].toSorted(
    (a, b) => Number(b.local) - Number(a.local) || order(a.name, b.name) || order(a.id, b.id),
  );
}

function withTarget(targets: readonly TargetInfo[], updated: TargetInfo): readonly TargetInfo[] {
  return [...targets.filter(({ id }) => id !== updated.id), updated].toSorted((a, b) =>
    a.id < b.id ? -1 : 1,
  );
}

export function applyTarget(state: State, info: TargetInfo): State {
  const { host } = info;
  return host === ""
    ? { ...state, targets: withTarget(state.targets, info) }
    : {
        ...state,
        hostTargets: {
          ...state.hostTargets,
          [host]: withTarget(state.hostTargets[host] ?? [], info),
        },
      };
}

export function targetKey(host: string, target: string): string {
  return JSON.stringify([host, target]);
}

export function withProbeError(
  state: State,
  host: string,
  target: string,
  error: string | null,
): State {
  const errors = without(state.probeErrors[host] ?? {}, target);
  return {
    ...state,
    probeErrors: {
      ...state.probeErrors,
      [host]: error === null ? errors : { ...errors, [target]: error },
    },
  };
}

export function targetInfo(state: State, host: string, target: string): TargetInfo | undefined {
  const targets = host === "" ? state.targets : state.hostTargets[host];
  return targets?.find(({ id }) => id === target);
}

export function enabledTargets(state: Pick<State, "targetCatalog">, host: string): string[] {
  return state.targetCatalog
    .filter(({ hosts }) => hosts.length === 0 || hosts.includes(host))
    .map(({ id }) => id);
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
    targetCatalog: frame.targetCatalog,
    hosts: frame.hosts,
    terminals: Object.fromEntries(frame.terminals.map((terminal) => [terminal.id, terminal])),
    queues: frame.queues,
    artifacts: Object.fromEntries(
      frame.artifacts.map((artifact) => [artifact.artifactId, artifact]),
    ),
    pairing: { ...state.pairing, paired: null },
    scratchDir: frame.scratchDir,
    defaultScratchDir: frame.defaultScratchDir,
  };
}

function changedSession(session: Session, event: DaemonEvent): Session {
  const touched = { ...session, updatedAt: event.createdAt };
  switch (event.kind) {
    case "acp/turn.started":
      return { ...touched, status: event.payload.status ?? "working" };
    case "acp/turn.completed":
      return { ...touched, status: event.payload.status ?? "idle", unread: true };
    case "acp/turn.failed":
      return { ...touched, status: "failed", unread: true };
    case "acp/turn.suspended":
    case "acp/turn.resumed":
      return { ...touched, status: "working" };
    case "acp/permission.requested":
      return { ...touched, status: "approval", unread: true };
    case "acp/question.requested":
      return { ...touched, status: "input", unread: true };
    case "acp/question.resolved":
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
      return applyTarget(state, event.payload);
    case "host/updated": {
      const { local, scratchDir } = event.payload;
      return {
        ...state,
        hosts: withHost(state.hosts, event.payload),
        scratchDir: local ? scratchDir || state.defaultScratchDir : state.scratchDir,
      };
    }
    case "host/removed": {
      const { id } = event.payload;
      return {
        ...state,
        hosts: state.hosts.filter((host) => host.id !== id),
        hostTargets: without(state.hostTargets, id),
        probeErrors: without(state.probeErrors, id),
      };
    }
    case "pairing/updated":
      return {
        ...state,
        pairing: { changes: state.pairing.changes + 1, paired: event.payload.paired },
      };
    case "terminal/created":
    case "terminal/updated": {
      const { terminal } = event.payload;
      return event.kind === "terminal/created" || state.terminals[terminal.id]
        ? { ...state, terminals: { ...state.terminals, [terminal.id]: terminal } }
        : state;
    }
    case "terminal/closed":
      return { ...state, terminals: without(state.terminals, event.payload.terminalId) };
    case "session/queue.updated": {
      const { items, returned = [] } = event.payload;
      const queues = without(state.queues, event.sessionId);
      const key = sessionDraftKey(event.sessionId);
      const draft = [
        ...returned.map((prompt, index) => messageOf(prompt, `returned-${event.seq}-${index}`)),
        readMessage(state.drafts[key]),
      ].reduce(followedBy);
      return {
        ...state,
        drafts: returned.length === 0 ? state.drafts : withValue(state.drafts, key, draft),
        queues: items.length === 0 ? queues : { ...queues, [event.sessionId]: items },
      };
    }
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
  if (event.kind === "artifact/registered") {
    const artifact = { ...event.payload, sessionId: event.sessionId };
    const { artifactId } = artifact;
    next = {
      ...next,
      artifacts: { ...without(next.artifacts, artifactId), [artifactId]: artifact },
    };
  }
  if (event.seq > state.bootstrapSeq) {
    next = applyMetadata(next, event, unsaved);
  }
  return next;
}
