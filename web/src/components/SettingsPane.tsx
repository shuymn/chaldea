import {
  Keyboard,
  Laptop,
  Search,
  Server,
  Settings as SettingsIcon,
  SlidersHorizontal,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { useDaemon, useDaemonState } from "../client/context";
import { useFinder } from "../find/finder";
import { useImeGuard } from "../input/useImeGuard";
import { BandStatus, TabFrame } from "./Band";
import { GhostSelect } from "./GhostSelect";
import { hostSections } from "./HostPage";
import { AddHost, PairMobile } from "./HostSettings";
import {
  defaultHostPreference,
  enterWhileRunningPreference,
  useDefaultHost,
  useEnterWhileRunning,
  type EnterWhileRunning,
} from "./preferences";
import { ScrollPane } from "./ScrollPane";
import { setting, type Section } from "./settings";
import { SidebarToggle } from "./Sidebar";

type Page = {
  key: string;
  name: string;
  icon: ReactNode;
  badge?: string | undefined;
  sections: Section[];
};

const enterChoices: { value: EnterWhileRunning; name: string }[] = [
  { value: "steer", name: "Steer current turn" },
  { value: "queue", name: "Queue follow-up" },
];

const nativeShortcuts = [["New session", "⌘N"]] as const;
const shortcuts = [
  ...(globalThis.window?.host?.nativeShell ? nativeShortcuts : []),
  ["New terminal", "⌘J"],
  ["Find", "⌘F"],
  ["Toggle sidebar", "⌘B"],
  ["Settings", "⌘,"],
  ["Close tab", "⌘W"],
  ["Alternate send", "⌘↵"],
] as const;

function EnterWhileRunningSetting() {
  const daemon = useDaemon();
  return (
    <GhostSelect
      label="Enter while running"
      choices={enterChoices}
      value={useEnterWhileRunning()}
      onChange={(value) => daemon.savePreference(enterWhileRunningPreference, value)}
    />
  );
}

function DefaultHostSetting() {
  const daemon = useDaemon();
  const hosts = useDaemonState((state) => state.hosts);
  return (
    <GhostSelect
      label="Default host"
      choices={hosts.map(({ id, name }) => ({ value: id, name }))}
      value={useDefaultHost()}
      onChange={(id) => daemon.savePreference(defaultHostPreference, id)}
    />
  );
}

const workspacePages: Page[] = [
  {
    key: "general",
    name: "General",
    icon: <SlidersHorizontal size={14} aria-hidden />,
    sections: [
      {
        key: "general",
        name: "General",
        actions: <PairMobile />,
        rows: [
          setting("Enter while running", <EnterWhileRunningSetting />),
          setting("Default host", <DefaultHostSetting />),
        ],
      },
    ],
  },
  {
    key: "shortcuts",
    name: "Shortcuts",
    icon: <Keyboard size={14} aria-hidden />,
    sections: [
      {
        key: "shortcuts",
        name: "Shortcuts",
        rows: shortcuts.map(([label, keys]) =>
          setting(label, <span className="settings-shortcut">{keys}</span>),
        ),
      },
    ],
  },
];

const hostKey = (id: string) => `host:${id}`;

function useHostPages(): Page[] {
  const hosts = useDaemonState((state) => state.hosts);
  const targetCatalog = useDaemonState((state) => state.targetCatalog);
  const defaultHost = useDefaultHost();
  return hosts.map((host) => ({
    key: hostKey(host.id),
    name: host.name,
    icon: host.local ? <Laptop size={14} aria-hidden /> : <Server size={14} aria-hidden />,
    badge: host.id === defaultHost ? "Default" : undefined,
    sections: hostSections(host, { targetCatalog }),
  }));
}

type PageGroupProps = {
  title: string;
  actions?: ReactNode;
  pages: readonly Page[];
  selected: string | undefined;
  onSelect: (key: string) => void;
};

function PageGroup({ title, actions, pages, selected, onSelect }: PageGroupProps) {
  return (
    <div className="settings-group" role="group" aria-label={title}>
      <header className="settings-group-heading">
        <span>{title}</span>
        {actions}
      </header>
      {pages.map(({ key, name, icon, badge }) => (
        <button
          key={key}
          type="button"
          className="settings-category"
          aria-current={key === selected ? "true" : undefined}
          onClick={() => onSelect(key)}
        >
          {icon}
          <span className="truncate">{name}</span>
          {badge !== undefined && <span className="settings-badge">{badge}</span>}
        </button>
      ))}
    </div>
  );
}

function matching(pages: readonly Page[], text: string): Section[] {
  return pages
    .flatMap(({ sections }) => sections)
    .map((section) => {
      const named = section.name.toLowerCase().includes(text);
      const rows = section.rows.filter(({ label }) => named || label.toLowerCase().includes(text));
      return { ...section, rows };
    })
    .filter(({ rows }) => rows.length > 0);
}

function Settings() {
  const [selected, setSelected] = useState("general");
  const [query, setQuery] = useState("");
  const finder = useFinder();
  const search = useRef<HTMLInputElement>(null);
  useEffect(
    () =>
      finder.activate({
        open: (wanted) => {
          if (wanted !== undefined) {
            flushSync(() => setQuery(wanted));
          }
          search.current?.focus();
          search.current?.select();
        },
        step: () => {},
        selectedText: () => window.getSelection()?.toString() ?? "",
      }),
    [finder],
  );
  const text = query.trim().toLowerCase();
  const ime = useImeGuard((event) => {
    if (event.key === "Escape") {
      setQuery("");
    }
  });
  const hostPages = useHostPages();
  const pages = [...workspacePages, ...hostPages];
  const page = pages.find(({ key }) => key === selected) ?? pages[0];
  const sections = text === "" ? (page?.sections ?? []) : matching(pages, text);
  const show = (key: string) => {
    setSelected(key);
    setQuery("");
  };
  const group = { selected: text === "" ? page?.key : undefined, onSelect: show };

  return (
    <div className="settings">
      <nav className="settings-rail" aria-label="Settings categories">
        <div className="settings-search">
          <Search size={14} aria-hidden />
          <input
            autoComplete="off"
            data-1p-ignore
            ref={search}
            type="search"
            className="search-input"
            placeholder="Search settings"
            aria-label="Search settings"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onCompositionEnd={ime.onCompositionEnd}
            onKeyDown={ime.onKeyDown}
          />
        </div>
        <ScrollPane className="settings-categories">
          <PageGroup title="Workspace" pages={workspacePages} {...group} />
          <PageGroup
            title="Hosts"
            actions={<AddHost onAdded={(id) => show(hostKey(id))} />}
            pages={hostPages}
            {...group}
          />
        </ScrollPane>
      </nav>
      <ScrollPane className="settings-scroll">
        <div className="settings-content">
          {sections.map(({ key, name, actions, rows }) => (
            <section key={key} className="settings-section" aria-label={name}>
              <header className="settings-heading">
                <h3 className="settings-title">{name}</h3>
                {actions}
              </header>
              {rows.map(({ key: row, content }) => (
                <div key={row} className="settings-item">
                  {content}
                </div>
              ))}
            </section>
          ))}
          {sections.length === 0 && <p className="menu-empty">No matching settings</p>}
        </div>
      </ScrollPane>
    </div>
  );
}

type SettingsStageProps = { sidebarCollapsed: boolean; onClose: () => void };

export function SettingsStage({ sidebarCollapsed, onClose }: SettingsStageProps) {
  return (
    <section className="pane settings-stage" aria-label="Settings" data-focused>
      <header className="band">
        {sidebarCollapsed && (
          <div className="band-chrome">
            <SidebarToggle collapsed />
          </div>
        )}
        <div className="band-tabs">
          <TabFrame
            id="settings"
            title="Settings"
            icon={<SettingsIcon size={14} aria-hidden />}
            active
            onClose={onClose}
          />
        </div>
        <div className="band-rest">
          <BandStatus />
        </div>
      </header>
      <Settings />
    </section>
  );
}
