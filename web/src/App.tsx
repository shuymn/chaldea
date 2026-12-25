import { useEffect, useMemo } from "react";

import { Citations } from "./cite/citations";
import { CitationsContext } from "./cite/context";
import { useDaemon, useDaemonState } from "./client/context";
import { openSession, useRoute } from "./client/route";
import { CitationLayer } from "./components/CitationLayer";
import { useSidebarCollapsed } from "./components/preferences";
import { Sidebar, toggleSidebar } from "./components/Sidebar";
import { Workbench } from "./components/Workbench";
import { onMenuCommand } from "./host/bridge";
import { WorkbenchContext, WorkbenchController } from "./host/workbench";

function Shell({ sessionId }: { sessionId: string | null }) {
  const daemon = useDaemon();
  const collapsed = useSidebarCollapsed();
  const controller = useMemo(() => new WorkbenchController(daemon, sessionId), [daemon, sessionId]);
  const citations = useMemo(() => new Citations(controller), [controller]);
  useEffect(() => {
    const commands = {
      "toggle-sidebar": () => toggleSidebar(daemon),
      "new-terminal": () => void controller.newTerminal(),
      "open-settings": controller.openSettings,
      "close-tab": controller.closeActiveTab,
    };
    return onMenuCommand((command) => commands[command]());
  }, [daemon, controller]);
  return (
    <WorkbenchContext value={controller}>
      <CitationsContext value={citations}>
        {" "}
        <div className="shell">
          <Sidebar
            selected={sessionId}
            collapsed={collapsed}
            onNewSession={() => {
              new WorkbenchController(daemon, null).open({ kind: "chat", sessionId: null });
              openSession(null);
            }}
            onOpenSettings={controller.openSettings}
          />
          <Workbench controller={controller} sidebarCollapsed={collapsed} />
        </div>
        <CitationLayer />
      </CitationsContext>
    </WorkbenchContext>
  );
}

export function App() {
  const bootstrapped = useDaemonState((state) => state.bootstrapped);
  const route = useRoute();
  const sessionId = useDaemonState((state) =>
    route !== null && state.sessions[route] ? route : null,
  );
  return bootstrapped ? <Shell sessionId={sessionId} /> : <div className="shell" aria-busy />;
}
