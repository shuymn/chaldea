import { PanelLeft, Search, Settings, SquarePen } from "lucide-react";
import { useState } from "react";
import { flushSync } from "react-dom";

import { useDaemon } from "../client/context";
import type { DaemonClient } from "../client/daemon";
import { useDrag } from "../host/drag";
import { useSettingsOpen, useWorkspaceController } from "../host/workspace";
import { useImeGuard } from "../input/useImeGuard";
import { sessionDrag } from "./drag-items";
import { FilterPopover } from "./FilterPopover";
import { collapsedPreference } from "./preferences";
import { SessionList } from "./SessionList";

export function toggleSidebar(daemon: DaemonClient): void {
  const collapsed = daemon.getState().preferences[collapsedPreference] === true;
  const leaving = document.querySelector(collapsed ? ".band-chrome:not([inert] *)" : ".sidebar");
  const focusLeaves = leaving?.contains(document.activeElement) ?? false;
  flushSync(() => daemon.savePreference(collapsedPreference, !collapsed));
  if (focusLeaves) {
    document.querySelector<HTMLElement>(".sidebar-toggle:not([hidden] *, [inert] *)")?.focus();
  }
}

export function SidebarToggle({ collapsed }: { collapsed: boolean }) {
  const daemon = useDaemon();
  return (
    <button
      type="button"
      className="icon-button sidebar-toggle"
      aria-label={collapsed ? "Show sidebar" : "Hide sidebar"}
      aria-expanded={!collapsed}
      onClick={() => toggleSidebar(daemon)}
    >
      <PanelLeft size={16} aria-hidden />
    </button>
  );
}

type SidebarProps = {
  selected: string | null;
  openSessions: ReadonlySet<string | null>;
  collapsed: boolean;
};

export function Sidebar({ selected, openSessions, collapsed }: SidebarProps) {
  const workspace = useWorkspaceController();
  const settingsOpen = useSettingsOpen(workspace);
  const drag = useDrag();
  const [query, setQuery] = useState("");
  const ime = useImeGuard((event) => {
    if (event.key === "Escape") {
      setQuery("");
    }
  });

  return (
    <nav className="sidebar" aria-label="Sessions" hidden={collapsed} inert={collapsed}>
      <header className="sidebar-header">
        <div className="sidebar-chrome">
          <SidebarToggle collapsed={false} />
        </div>
        <div className="search-bar">
          <Search size={14} aria-hidden />
          <input
            autoComplete="off"
            data-1p-ignore
            type="search"
            className="search-input"
            placeholder="Search"
            aria-label="Search sessions"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            {...ime}
          />
          <FilterPopover />
          <button
            type="button"
            className="icon-button new-session"
            aria-label="New session"
            aria-pressed={selected === null}
            onClick={workspace.newSession}
            {...drag.source(() => sessionDrag(workspace))}
          >
            <SquarePen size={14} aria-hidden />
          </button>
        </div>
      </header>
      <SessionList
        query={query}
        selected={selected}
        openSessions={openSessions}
        onOpen={workspace.show}
      />
      <footer className="sidebar-footer">
        <button
          type="button"
          className="icon-button"
          aria-label="Settings"
          aria-pressed={settingsOpen}
          onClick={workspace.toggleSettings}
        >
          <Settings size={16} aria-hidden />
        </button>
      </footer>
    </nav>
  );
}
