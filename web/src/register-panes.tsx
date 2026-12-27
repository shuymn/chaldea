import { ChartColumn, FileText, Layers, MessagesSquare, Terminal, Workflow } from "lucide-react";

import { useDaemonState } from "./client/context";
import { CanvasSurface, MarkdownPane } from "./components/ArtifactPane";
import { ArtifactsPane } from "./components/ArtifactsPane";
import { ChatPane } from "./components/ChatPane";
import { FileIcon } from "./components/FileIcon";
import { FilePane } from "./components/FilePane";
import { HarnessGlyph } from "./components/HarnessGlyph";
import { activeSubagents, sideChatsOf, subagentsOf, unsettled } from "./components/children";
import { SideChatsPane } from "./components/SideChatsPane";
import { SubagentsPane } from "./components/SubagentsPane";
import { registerPane } from "./host/panes";
import type { Session } from "./state/protocol";
import { artifactsOf } from "./state/artifacts";
import { fileName } from "./state/files";
import type { State } from "./state/reducer";
import { sessionTitle } from "./state/sessions";
import type { TabOf } from "./state/workbench";
import { TerminalSurface } from "./terminal/TerminalSurface";

function chatTitle({ sessionId }: TabOf<"chat">, state: State): string {
  const session = state.sessions[sessionId ?? ""];
  if (!session) {
    return "New session";
  }
  return session.kind === "main" ? "Chat" : sessionTitle(session, state.transcripts[session.id]);
}

const artifactTitle = ({ artifactId, title }: TabOf<"canvas" | "markdown">, state: State) =>
  state.artifacts[artifactId]?.title ?? title;

const counted = (title: string, { length }: readonly unknown[]) =>
  length === 0 ? title : `${title} · ${length}`;

const statuses = (sessions: readonly Session[]) =>
  sessions.map(({ id, status }) => `${id}:${status}`).join();

function ChatIcon({ tab }: { tab: TabOf<"chat"> }) {
  const session = useDaemonState((state) => state.sessions[tab.sessionId ?? ""]);
  if (session?.kind === "side") {
    return <MessagesSquare size={14} aria-hidden />;
  }
  return session?.kind === "subagent" ? <HarnessGlyph target={session.target} /> : null;
}

export function registerPanes(): void {
  registerPane("chat", {
    title: chatTitle,
    Icon: ChatIcon,
    activity: ({ sessionId }, state) => state.sessions[sessionId ?? ""]?.status,
    Pane: ChatPane,
  });
  registerPane("terminal", {
    title: ({ terminalId }, state) => state.terminals[terminalId]?.title ?? "Terminal",
    Icon: () => <Terminal size={14} aria-hidden />,
    close: (daemon, { terminalId }) => daemon.attempt("terminal.close", { terminalId }),
    activity: ({ terminalId }, state) => state.terminalActivity[terminalId],
    Surface: TerminalSurface,
  });
  registerPane("subagents", {
    title: (_tab, { sessions }, mainId) =>
      counted("Subagents", activeSubagents(subagentsOf(sessions, mainId))),
    Icon: () => <Workflow size={14} aria-hidden />,
    activity: (_tab, { sessions }, mainId) => statuses(subagentsOf(sessions, mainId)),
    Pane: SubagentsPane,
  });
  registerPane("side-chats", {
    title: (_tab, { sessions }, mainId) =>
      counted("Side chats", unsettled(sideChatsOf(sessions, mainId))),
    Icon: () => <MessagesSquare size={14} aria-hidden />,
    activity: (_tab, { sessions }, mainId) => statuses(sideChatsOf(sessions, mainId)),
    Pane: SideChatsPane,
  });
  registerPane("artifacts", {
    title: (_tab, state, mainId) => counted("Artifacts", artifactsOf(state, mainId)),
    Icon: () => <Layers size={14} aria-hidden />,
    activity: (_tab, state, mainId) =>
      artifactsOf(state, mainId)
        .map(({ artifactId, revision }) => `${artifactId}:${revision}`)
        .join(),
    Pane: ArtifactsPane,
  });
  registerPane("file", {
    title: ({ path }) => fileName(path),
    Icon: ({ tab }) => <FileIcon path={tab.path} className="tab-icon" />,
    Pane: FilePane,
  });
  registerPane("canvas", {
    title: artifactTitle,
    Icon: () => <ChartColumn size={14} aria-hidden />,
    Surface: CanvasSurface,
  });
  registerPane("markdown", {
    title: artifactTitle,
    Icon: () => <FileText size={14} aria-hidden />,
    Pane: MarkdownPane,
  });
}
