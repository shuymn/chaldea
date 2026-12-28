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
export type TargetInfo = Projection & { id: string; host: string };
export type CatalogTarget = { id: string; hosts: string[] };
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
  pendingHandoffFrom: string;
  pendingHandoffSession: string;
  readOnly: boolean;
  canCancel: boolean;
  description: string;
};

export type Quote = {
  sourceId: string;
  kind: string;
  title: string;
  startOffset: number;
  endOffset: number;
  excerpt: string;
  comment: string;
};
export type QuoteChip = { id: string; label: string; quote: Quote };
export type Attachment = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
};
export type AttachmentChip = { id: string; label: string; attachment: Attachment };
export type UploadChip = { id: string; label: string; uploadId: string };
export type MessageChip = QuoteChip | AttachmentChip | UploadChip;
export type PromptPart = { text: string } | { quote: Quote } | { attachment: Attachment };
export type Prompt = { parts: PromptPart[] };
export type QueueItem = {
  id: string;
  sessionId: string;
  position: number;
  prompt: Prompt;
  createdAt: string;
};
export type Handoff = {
  fromSession?: string;
  fromTarget: string;
  fromModel: string;
  toTarget: string;
  toModel: string;
  turns: number;
  summary: string;
  forked?: boolean;
};
export type QuestionOption = { id: string; label: string; description?: string };
export type Question = {
  id: string;
  header: string;
  question: string;
  type: "string" | "array" | "boolean" | "number" | "integer";
  options: QuestionOption[];
  multiSelect: boolean;
  allowCustom: boolean;
  secret: boolean;
  required: boolean;
};
export type Questionnaire = { questionId: string; message: string; questions: Question[] };
export type QuestionAnswer = { selectedIds?: string[]; customText?: string };
export type QuestionAnswers = Record<string, QuestionAnswer>;
export type QuestionOutcome = {
  outcome: "answered" | "declined" | "cancelled";
  answers?: QuestionAnswers;
};
export type Artifact = {
  artifactId: string;
  sessionId: string;
  kind: "widget" | "markdown";
  title: string;
  path: string;
  revision?: number;
};
export type Terminal = {
  id: string;
  sessionId: string;
  title: string;
  cols: number;
  rows: number;
  running: boolean;
  exitCode: number | null;
  createdAt: string;
};
export type HostSelections = { configOptions?: Record<string, Scalar>; modeId?: string };
export type Host = {
  id: string;
  name: string;
  address: string;
  scratchDir: string;
  repositoryCommand: string[];
  worktreeCommand: string[];
  defaultTarget: string;
  defaultConfig: { targets?: Record<string, HostSelections> };
  local: boolean;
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
export type PermissionOption = {
  optionId: string;
  name: string;
  kind?: string | null;
  _meta?: Record<string, unknown> | null;
};
export type PlanEntry = { content: string; status: string; priority?: string };
export type PlanContent =
  | { type: "items"; planId: string; entries: PlanEntry[] }
  | { type: "markdown"; planId: string; content: string; path?: string | null };
export type PlanUpdate = {
  sessionUpdate?: "plan" | "plan_update" | "plan_removed";
  entries?: PlanEntry[] | null;
  plan?: PlanContent;
  planId?: string;
};
type ContentBlock = { type: string; text?: string };
export type CompactionUpdate = {
  sessionUpdate: "compaction_update" | "compaction_summary_chunk";
  compactionId: string;
  status?: string;
  summary?: ContentBlock[] | null;
  error?: string | null;
  content?: ContentBlock;
};
export type ToolCounts = {
  read: number;
  search?: number;
  edit: number;
  execute: number;
  other: number;
};
export type TurnResult = {
  status?: Session["status"];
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
  "session/updated": {
    session: Session;
    error?: string;
  };
  "session/queue.updated": { items: QueueItem[]; returned?: Prompt[] };
  "acp/turn.started": { requestId: string; status?: Status; spawnedBy?: string };
  "acp/user.message": Prompt;
  "acp/handoff": Handoff;
  "acp/agent.message": TextPayload;
  "acp/agent.thought": TextPayload;
  "acp/agent.message.chunk": TextPayload;
  "acp/agent.thought.chunk": TextPayload;
  "acp/tool.call": ToolPayload;
  "acp/tool.update": ToolPayload;
  "acp/plan.updated": PlanUpdate;
  "acp/compaction.updated": CompactionUpdate;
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
  "acp/question.requested": Questionnaire;
  "acp/question.resolved": {
    questionId: string;
    outcome: QuestionOutcome;
    summary?: string;
    status?: Status;
  };
  "acp/config.updated": SessionConfig & { error?: string };
  "acp/usage.updated": Usage;
  "acp/turn.completed": TurnResult;
  "acp/turn.failed": TurnResult;
  "acp/turn.suspended": { delivered: boolean; undelivered?: Prompt };
  "acp/turn.resumed": { delivered?: boolean };
  "artifact/registered": Artifact;
  "draft/updated": { key: string; payload: unknown };
  "ui/preferences.updated": { key: string; value: unknown };
  "target/updated": TargetInfo;
  "host/updated": Host;
  "host/removed": { id: string };
  "pairing/updated": { paired: boolean };
  "terminal/created": { requestId: string; terminal: Terminal };
  "terminal/updated": { terminal: Terminal };
  "terminal/closed": { terminalId: string; sessionId: string; exitCode: number | null };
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

export type BootstrapFrame = {
  type: "bootstrap";
  seq: number;
  sessions: Session[];
  drafts: Record<string, unknown>;
  preferences: Record<string, unknown>;
  targets: TargetInfo[];
  targetCatalog: CatalogTarget[];
  hosts: Host[];
  terminals: Terminal[];
  queues: Record<string, QueueItem[]>;
  artifacts: Artifact[];
  scratchDir: string;
  defaultScratchDir: string;
  initialTranscript?: TranscriptPage;
};
export type EventFrame = { type: "event"; event: DaemonEvent };
export type EventsFrame = { type: "events"; events: DaemonEvent[] };
export type ServerFrame = BootstrapFrame | EventFrame | EventsFrame | LiveFrame;

export type FileContent = {
  path: string;
  name: string;
  size: number;
  kind: "markdown" | "code" | "image" | "binary" | "directory";
  truncated?: boolean;
  content?: string;
};

export type PairingInfo = {
  configured: boolean;
  hostName: string;
  publicUrl: string;
  accessEnabled: boolean;
  paired: boolean;
};
export type PairingOffer = Omit<PairingInfo, "configured"> & {
  pairingUrl: string;
  expiresAt: string;
};
export type Repository = { path: string; name: string };
export type Worktree = { path: string; branch: string; isMain: boolean };
export type QueryResults = {
  "discovery.repos": { repositories: Repository[] };
  "discovery.worktrees": { worktrees: Worktree[] };
  "session.transcript": TranscriptPage;
  "search.query": { sessionIds: string[] };
  "target.probe": TargetInfo;
  "session.search": {
    matches: { seq: number; turnId: string; kind: string; excerpt: string; createdAt: string }[];
  };
  "session.handoff.preview": {
    sessionId: string;
    turns: number;
    truncated: boolean;
    summary: string;
  };
  "artifact.read": Artifact & { content: string };
  "file.read": FileContent;
  "terminal.list": { terminals: Terminal[] };
  "pairing.info": PairingInfo;
  "pairing.issue": PairingOffer;
};
