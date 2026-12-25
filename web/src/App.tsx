import { useEffect } from "react";

import { useDaemon, useDaemonState } from "./client/context";
import { useRoute } from "./client/route";
import { useSidebarCollapsed } from "./components/preferences";
import { Sidebar, SidebarToggle } from "./components/Sidebar";
import { paneRenderer, type Pane } from "./host/panes";

const noticeDuration = 8000;

function BandStatus() {
  const daemon = useDaemon();
  const lost = useDaemonState((state) => state.connection === "lost");
  const notice = useDaemonState((state) => state.notice);
  useEffect(() => {
    if (notice === null) {
      return;
    }
    const timer = setTimeout(() => daemon.dismissNotice(), noticeDuration);
    return () => clearTimeout(timer);
  }, [daemon, notice]);
  return (
    <p className="band-status truncate" role="status" data-negative={notice !== null || undefined}>
      {notice ?? (lost ? "Reconnecting…" : "")}
    </p>
  );
}

export function App() {
  const bootstrapped = useDaemonState((state) => state.bootstrapped);
  const route = useRoute();
  const sessionId = useDaemonState((state) =>
    route !== null && state.sessions[route] ? route : null,
  );
  const collapsed = useSidebarCollapsed();
  if (!bootstrapped) {
    return <div className="shell" aria-busy />;
  }
  const pane: Pane = { kind: "chat", sessionId };
  const { title, Component } = paneRenderer(pane.kind);
  return (
    <div className="shell">
      <Sidebar selected={sessionId} collapsed={collapsed} />
      <main className="workspace">
        <header className="band">
          {collapsed && (
            <div className="band-chrome">
              <SidebarToggle collapsed />
            </div>
          )}
          <h1 className="band-tab">{title(pane)}</h1>
          <div className="band-rest">
            <BandStatus />
          </div>
        </header>
        <Component pane={pane} />
      </main>
    </div>
  );
}
