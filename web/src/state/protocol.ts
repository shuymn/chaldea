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

export type ToolContent = {
  type: string;
  content?: { type: string; text?: string };
  path?: string;
};
export type ToolPayload = {
  toolCallId: string;
  title?: string | null;
  kind?: string | null;
  status?: string | null;
  content?: ToolContent[] | null;
};
export type ToolCounts = { read: number; edit: number; execute: number; other: number };
export type TurnResult = {
  durationMs?: number;
  tools?: ToolCounts;
  lastToolTitle?: string;
  stopReason?: string;
  error?: string;
};
type ChunkPayload = { content?: { type: string; text?: string } | null };

type EventPayloads = {
  "session/created": { requestId: string; session: Session };
  "session/updated": { session: Session; error?: string; contextReset?: boolean };
  "acp/turn.started": { requestId: string };
  "acp/user.message": { text: string };
  "acp/agent.message.chunk": ChunkPayload;
  "acp/agent.thought.chunk": ChunkPayload;
  "acp/tool.call": ToolPayload;
  "acp/tool.update": ToolPayload;
  "acp/permission.requested": { permissionId: string };
  "acp/permission.resolved": { permissionId: string };
  "acp/config.updated": SessionConfig & { error?: string };
  "acp/usage.updated": Usage;
  "acp/turn.completed": TurnResult;
  "acp/turn.failed": TurnResult;
  "artifact/created": unknown;
  "draft/updated": { key: string; payload: unknown };
  "ui/preferences.updated": { key: string; value: unknown };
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
};
export type EventFrame = { type: "event"; event: DaemonEvent };
export type QueryResultFrame = {
  type: "query.result";
  requestId: string;
  kind: string;
  data: unknown;
  error?: string;
};
export type ServerFrame = BootstrapFrame | EventFrame | QueryResultFrame;

export type Repository = { path: string; name: string };
export type Worktree = { path: string; branch: string; isMain: boolean };
export type QueryResults = {
  "discovery.repos": { repositories: Repository[] };
  "discovery.worktrees": { worktrees: Worktree[] };
  "search.query": { sessionIds: string[] };
  "target.probe": TargetInfo;
};
