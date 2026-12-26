import { ChartColumn, FileText, MessagesSquare, Settings, Terminal, Workflow } from "lucide-react";

import { useDaemonState } from "./client/context";
import { CanvasSurface, MarkdownPane } from "./components/ArtifactPane";
import { ChatPane } from "./components/ChatPane";
import { HarnessGlyph } from "./components/HarnessGlyph";
import { SettingsPane } from "./components/SettingsPane";
import { activeSubagents, subagentsOf } from "./components/subagents";
import { SubagentsPane } from "./components/SubagentsPane";
import { registerPane } from "./host/panes";
import type { State } from "./state/reducer";
import { sessionTitle } from "./state/sessions";
import type { TabOf } from "./state/workbench";
import { TerminalSurface } from "./terminal/TerminalSurface";

function chatTitle({ sessionId }: TabOf<"chat">, state: State): string {
  const session = state.sessions[sessionId ?? ""];
  if (!session) {
    return "New session";
  }
  switch (session.kind) {
    case "main":
      return "Chat";
    case "side": {
      const named = session.title !== "" || state.transcripts[session.id]?.order.length;
      return named ? `Side: ${sessionTitle(session, state.transcripts[session.id])}` : "Side chat";
    }
    case "subagent":
      return sessionTitle(session, state.transcripts[session.id]);
  }
}

const artifactTitle = ({ artifactId, title }: TabOf<"canvas" | "markdown">, state: State) =>
  state.artifacts[artifactId]?.title ?? title;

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
    description: "Chat",
    Icon: ChatIcon,
    closing: "restorable",
    activity: ({ sessionId }, state) => state.sessions[sessionId ?? ""]?.status,
    Pane: ChatPane,
  });
  registerPane("terminal", {
    title: ({ terminalId }, state) => state.terminals[terminalId]?.title ?? "Terminal",
    Icon: () => <Terminal size={14} aria-hidden />,
    closing: "forget",
    close: (daemon, { terminalId }) => daemon.attempt("terminal.close", { terminalId }),
    activity: ({ terminalId }, state) => state.terminalActivity[terminalId],
    Surface: TerminalSurface,
  });
  registerPane("subagents", {
    title: (_tab, { sessions }, mainId) => {
      const active = activeSubagents(subagentsOf(sessions, mainId)).length;
      return active === 0 ? "Subagents" : `Subagents · ${active}`;
    },
    Icon: () => <Workflow size={14} aria-hidden />,
    closing: "forget",
    activity: (_tab, { sessions }, mainId) =>
      subagentsOf(sessions, mainId)
        .map(({ id, status }) => `${id}:${status}`)
        .join(),
    Pane: SubagentsPane,
  });
  registerPane("settings", {
    title: () => "Settings",
    Icon: () => <Settings size={14} aria-hidden />,
    closing: "forget",
    Pane: SettingsPane,
  });
  registerPane("canvas", {
    title: artifactTitle,
    description: "Preview",
    Icon: () => <ChartColumn size={14} aria-hidden />,
    closing: "restorable",
    Surface: CanvasSurface,
  });
  registerPane("markdown", {
    title: artifactTitle,
    description: "Document",
    Icon: () => <FileText size={14} aria-hidden />,
    closing: "restorable",
    Pane: MarkdownPane,
  });
}
