export type Status = "idle" | "working" | "approval" | "input" | "failed";
export type Lifecycle = "active" | "settled" | "archived";
export type Scalar = string | boolean;

export type SelectChoice = { value: string; name: string; description?: string | null };
export type SelectGroup = { group: string; name: string; options: SelectChoice[] };
export type ConfigOption = {
  id: string;
  name?: string;
  category?: string | null;
  type?: string;
  currentValue?: Scalar;
  options?: (SelectChoice | SelectGroup)[];
};
export type Mode = { id: string; name?: string };
export type Modes = { currentModeId: string; availableModes: Mode[] | null };
export type Usage = { used: number; size: number };
export type Projection = { configOptions: ConfigOption[] | null; modes: Modes | null };
export type TargetInfo = Projection & { id: string };
export type SessionConfig = Projection & {
  selections: Record<string, Scalar> | null;
  selectedModeId: string;
  usage: Usage | null;
};

export type Session = {
  id: string;
  parentId: string;
  kind: "main" | "side" | "subagent";
  title: string;
  titleLocked: boolean;
  host: string;
  target: string;
  acpSessionId: string;
  cwd: string;
  additionalDirectories: string[];
  branch: string;
  status: Status;
  lifecycle: Lifecycle;
  unread: boolean;
  config: SessionConfig;
  createdAt: string;
  updatedAt: string;
};

export type DiffContent = {
  type: "diff";
  path?: string;
  oldText?: string | null;
  newText?: string;
};
export type ToolContent =
  | { type: "content"; content?: { type: string; text?: string } }
  | DiffContent
  | { type: "terminal"; terminalId?: string };
export type ToolLocation = { path: string; line?: number | null };
export type ToolPayload = {
  toolCallId: string;
  name?: string | null;
  title?: string | null;
  kind?: string | null;
  status?: string | null;
  locations?: ToolLocation[] | null;
  rawInput?: Record<string, unknown> | null;
  rawOutput?: unknown;
  content?: ToolContent[] | null;
  _meta?: Record<string, unknown> | null;
};
export type PermissionOption = { optionId: string; name: string; kind?: string | null };
export type PlanEntry = { content: string; status: string; priority?: string };
export type ToolCounts = {
  read: number;
  search?: number;
  edit: number;
  execute: number;
  other: number;
};
export type TurnResult = {
  durationMs?: number;
  tools?: ToolCounts;
  lastToolTitle?: string;
  stopReason?: string;
  error?: string;
};
type TextPayload = {
  segmentId?: string;
  messageId?: string | null;
  startedAt?: string;
  content?: { type: string; text?: string } | null;
};

type EventPayloads = {
  "session/created": { requestId: string; session: Session };
  "session/updated": { session: Session; error?: string; contextReset?: boolean };
  "acp/turn.started": { requestId: string };
  "acp/user.message": { text: string };
  "acp/agent.message": TextPayload;
  "acp/agent.thought": TextPayload;
  "acp/agent.message.chunk": TextPayload;
  "acp/agent.thought.chunk": TextPayload;
  "acp/tool.call": ToolPayload;
  "acp/tool.update": ToolPayload;
  "acp/plan.updated": { entries?: PlanEntry[] | null };
  "acp/notice": {
    severity?: "info" | "warning" | "error";
    title: string;
    description?: string | null;
  };
  "acp/permission.requested": {
    permissionId: string;
    toolCall: ToolPayload;
    options: PermissionOption[];
  };
  "acp/permission.resolved": { permissionId: string; status?: Status };
  "acp/config.updated": SessionConfig & { error?: string };
  "acp/usage.updated": Usage;
  "acp/turn.completed": TurnResult;
  "acp/turn.failed": TurnResult;
  "artifact/created": unknown;
  "draft/updated": { key: string; payload: unknown };
  "ui/preferences.updated": { key: string; value: unknown };
  "target/updated": TargetInfo;
};

export type DaemonEvent = {
  [Kind in keyof EventPayloads]: {
    seq: number;
    sessionId: string;
    turnId: string;
    kind: Kind;
    inHandoff: boolean;
    payload: EventPayloads[Kind];
    createdAt: string;
  };
}[keyof EventPayloads];

type LiveKind = "acp/agent.message.chunk" | "acp/agent.thought.chunk" | "acp/tool.update";
export type LiveFrame = {
  [Kind in LiveKind]: {
    type: "live";
    sessionId: string;
    turnId: string;
    kind: Kind;
    offset?: number;
    payload: EventPayloads[Kind];
    createdAt: string;
  };
}[LiveKind];
export type TranscriptPage = {
  sessionId: string;
  seq: number;
  events: DaemonEvent[];
  live: LiveFrame[];
  hasEarlier: boolean;
  beforeSeq: number;
};

export type Host = { id: string; name: string };
export type BootstrapFrame = {
  type: "bootstrap";
  seq: number;
  sessions: Session[];
  drafts: Record<string, unknown>;
  preferences: Record<string, unknown>;
  targets: TargetInfo[];
  hosts: Host[];
  scratchDir: string;
  initialTranscript?: TranscriptPage;
};
export type EventFrame = { type: "event"; event: DaemonEvent };
export type EventsFrame = { type: "events"; events: DaemonEvent[] };
export type QueryResultFrame = {
  type: "query.result";
  requestId: string;
  kind: string;
  data: unknown;
  error?: string;
};
export type ServerFrame = BootstrapFrame | EventFrame | EventsFrame | LiveFrame | QueryResultFrame;

export type Repository = { path: string; name: string };
export type Worktree = { path: string; branch: string; isMain: boolean };
export type QueryResults = {
  "discovery.repos": { repositories: Repository[] };
  "discovery.worktrees": { worktrees: Worktree[] };
  "session.transcript": TranscriptPage;
  "search.query": { sessionIds: string[] };
  "target.probe": TargetInfo;
};
