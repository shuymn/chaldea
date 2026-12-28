import { ImageViewer } from "@earendil-works/elanor-react";
import { useEffect, useMemo, useState } from "react";

import { AttachmentViewerContext, UploadsContext } from "./attach/context";
import { prepareImage } from "./attach/image";
import type { AttachmentPicture } from "./attach/picture";
import { Uploads } from "./attach/uploads";
import { Citations } from "./cite/citations";
import { CitationsContext } from "./cite/context";
import { useDaemon, useDaemonState } from "./client/context";
import { useRoute } from "./client/route";
import { AttachmentViewer } from "./components/AttachmentViewer";
import { CitationLayer } from "./components/CitationLayer";
import { useSidebarCollapsed } from "./components/preferences";
import { Sidebar, toggleSidebar } from "./components/Sidebar";
import { Workspace } from "./components/Workspace";
import { Finder, FinderContext } from "./find/finder";
import { onMenuCommand, onOpenSession } from "./host/bridge";
import { DragContext, DragCoordinator } from "./host/drag";
import { trackMenuState } from "./host/native-shell";
import {
  useSettingsOpen,
  useWorkspace,
  WorkspaceContext,
  WorkspaceController,
} from "./host/workspace";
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
  const [uploads] = useState(() => new Uploads(daemon, prepareImage));
  const [viewer] = useState(() => ImageViewer.createHandle<AttachmentPicture>());
  const [drag] = useState(() => new DragCoordinator());
  const [finder] = useState(() => new Finder());
  const layout = useWorkspace(workspace);
  const selected = focusedSession(layout);
  const settingsOpen = useSettingsOpen(workspace);
  const openSessions = useMemo(
    () => new Set(Object.values(layout.slots).map(({ sessionId }) => sessionId)),
    [layout.slots],
  );
  useRouteSync(workspace, selected);
  useEffect(() => {
    const commands = {
      "new-session": workspace.newSession,
      "toggle-sidebar": () => toggleSidebar(daemon),
      "new-terminal": workspace.newTerminal,
      "open-settings": workspace.openSettings,
      "close-tab": workspace.closeActiveTab,
      find: () => finder.run("find"),
      "find-next": () => finder.run("find-next"),
      "find-previous": () => finder.run("find-previous"),
      "use-selection-for-find": () => finder.run("use-selection-for-find"),
    };
    return onMenuCommand((command) => commands[command]());
  }, [daemon, workspace, finder]);
  useEffect(() => trackMenuState(workspace), [workspace]);
  useEffect(() => onOpenSession(workspace.show), [workspace]);
  return (
    <WorkspaceContext value={workspace}>
      <UploadsContext value={uploads}>
        <AttachmentViewerContext value={viewer}>
          <CitationsContext value={citations}>
            <FinderContext value={finder}>
              <DragContext value={drag}>
                <div className="shell">
                  <Sidebar
                    selected={selected}
                    openSessions={openSessions}
                    collapsed={collapsed}
                    settingsOpen={settingsOpen}
                    onNewSession={workspace.newSession}
                    onToggleSettings={workspace.toggleSettings}
                  />
                  <Workspace workspace={workspace} layout={layout} sidebarCollapsed={collapsed} />
                </div>
              </DragContext>
            </FinderContext>
            <CitationLayer />
            <AttachmentViewer />
          </CitationsContext>
        </AttachmentViewerContext>
      </UploadsContext>
    </WorkspaceContext>
  );
}

export function App() {
  const bootstrapped = useDaemonState((state) => state.bootstrapped);
  return bootstrapped ? <Shell /> : <div className="shell" aria-busy />;
}
