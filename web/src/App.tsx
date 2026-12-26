import { useEffect, useState } from "react";

import { Citations } from "./cite/citations";
import { CitationsContext } from "./cite/context";
import { useDaemon, useDaemonState } from "./client/context";
import { useRoute } from "./client/route";
import { CitationLayer } from "./components/CitationLayer";
import { useSidebarCollapsed } from "./components/preferences";
import { Sidebar, toggleSidebar } from "./components/Sidebar";
import { Workspace } from "./components/Workspace";
import { onMenuCommand } from "./host/bridge";
import { DragContext, DragCoordinator } from "./host/drag";
import { useWorkspace, WorkspaceContext, WorkspaceController } from "./host/workspace";
import { focusedSession } from "./state/workspace";

function useRouteSync(workspace: WorkspaceController, focused: string | null): void {
  const route = useRoute();
  const known = useDaemonState((state) => route === null || state.sessions[route] !== undefined);
  useEffect(() => {
    if (known) {
      workspace.follow(route);
    }
  }, [workspace, route, known]);
  useEffect(() => {
    if (known) {
      workspace.reveal(focused);
    }
  }, [workspace, focused, known]);
}

function Shell() {
  const daemon = useDaemon();
  const collapsed = useSidebarCollapsed();
  const [workspace] = useState(() => new WorkspaceController(daemon));
  const [citations] = useState(() => new Citations(workspace));
  const [drag] = useState(() => new DragCoordinator());
  const layout = useWorkspace(workspace);
  const selected = focusedSession(layout);
  const openSettings = () => workspace.focused().openSettings();
  useRouteSync(workspace, selected);
  useEffect(() => {
    const commands = {
      "toggle-sidebar": () => toggleSidebar(daemon),
      "new-terminal": () => void workspace.focused().newTerminal(),
      "open-settings": () => workspace.focused().openSettings(),
      "close-tab": workspace.closeActiveTab,
    };
    return onMenuCommand((command) => commands[command]());
  }, [daemon, workspace]);
  return (
    <WorkspaceContext value={workspace}>
      <CitationsContext value={citations}>
        <DragContext value={drag}>
          <div className="shell">
            <Sidebar
              selected={selected}
              collapsed={collapsed}
              onNewSession={workspace.newSession}
              onOpenSettings={openSettings}
            />
            <Workspace workspace={workspace} layout={layout} sidebarCollapsed={collapsed} />
          </div>
        </DragContext>
        <CitationLayer />
      </CitationsContext>
    </WorkspaceContext>
  );
}

export function App() {
  const bootstrapped = useDaemonState((state) => state.bootstrapped);
  return bootstrapped ? <Shell /> : <div className="shell" aria-busy />;
}
