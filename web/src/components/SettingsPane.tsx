import {
  ChevronDown,
  Keyboard,
  LayoutList,
  Search,
  Server,
  SlidersHorizontal,
  Terminal,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { useImeGuard } from "../input/useImeGuard";
import {
  defaultRepositoryCommand,
  defaultWorktreeCommand,
  formatCommandLine,
  parseCommandLine,
} from "../state/command-line";
import { AgentConfig, DefaultPermission } from "./AgentConfig";
import { GhostSelect } from "./GhostSelect";
import { HarnessGlyph } from "./HarnessGlyph";
import { AddHost, EditHost, LocalHostRow, PairMobile } from "./HostSettings";
import {
  defaultAgentPreference,
  defaultHostPreference,
  defaultModePreference,
  enterWhileRunningPreference,
  useDefaultAgent,
  useDefaultHost,
  usePreference,
  type EnterWhileRunning,
} from "./preferences";
import { ScrollPane } from "./ScrollPane";

type Row = { key: string; label: string; content: ReactNode };
type SectionName = "General" | "Hosts" | "Providers" | "Shortcuts";
type Category = "All" | SectionName;
type Section = { name: SectionName; actions?: ReactNode; rows: Row[] };

const categories = [
  { name: "All", icon: <LayoutList size={14} aria-hidden /> },
  { name: "General", icon: <SlidersHorizontal size={14} aria-hidden /> },
  { name: "Hosts", icon: <Server size={14} aria-hidden /> },
  { name: "Providers", icon: <Terminal size={14} aria-hidden /> },
  { name: "Shortcuts", icon: <Keyboard size={14} aria-hidden /> },
] as const;

const enterChoices: { value: EnterWhileRunning; name: string }[] = [
  { value: "steer", name: "Steer current turn" },
  { value: "queue", name: "Queue follow-up" },
];

type CommandInputProps = {
  label: string;
  preference: "repositoryCommand" | "worktreeCommand";
  fallback: readonly string[];
};

function CommandInput({ label, preference, fallback }: CommandInputProps) {
  const daemon = useDaemon();
  const saved = formatCommandLine(usePreference<string[]>(preference) ?? fallback);
  const [edited, setEdited] = useState<string | null>(null);
  const commit = async () => {
    if (edited !== null && edited.trim() !== saved) {
      const tokens = parseCommandLine(edited);
      const value = tokens.length === 0 ? null : tokens;
      await daemon.attempt("preferences.save", { key: preference, value });
    }
    setEdited(null);
  };
  const ime = useImeGuard((event) => {
    if (event.key === "Enter") {
      void commit();
    } else if (event.key === "Escape") {
      setEdited(null);
    }
  });
  return (
    <input
      className="settings-input"
      aria-label={label}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      value={edited ?? saved}
      onChange={(event) => setEdited(event.target.value)}
      onBlur={() => void commit()}
      onCompositionEnd={ime.onCompositionEnd}
      onKeyDown={ime.onKeyDown}
    />
  );
}

function DefaultModel() {
  const daemon = useDaemon();
  const host = useDefaultHost();
  const agent = useDefaultAgent(host);
  return (
    <AgentConfig
      side="bottom"
      permission={false}
      indicator={<ChevronDown size={12} aria-hidden />}
      scope={{
        kind: "draft",
        host,
        ...agent,
        onChange: (next) => daemon.savePreference(defaultAgentPreference, next),
      }}
    />
  );
}

function DefaultPermissionSetting() {
  const daemon = useDaemon();
  const host = useDefaultHost();
  const { target } = useDefaultAgent(host);
  return (
    <DefaultPermission
      host={host}
      target={target}
      value={usePreference<string>(defaultModePreference) ?? ""}
      onChange={(value) => daemon.savePreference(defaultModePreference, value)}
    />
  );
}

function EnterWhileRunningSetting() {
  const daemon = useDaemon();
  return (
    <GhostSelect
      label="Enter while running"
      choices={enterChoices}
      value={usePreference<EnterWhileRunning>(enterWhileRunningPreference) ?? "steer"}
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

function setting(label: string, control: ReactNode): Row {
  return {
    key: label,
    label,
    content: (
      <div className="settings-row">
        <span className="settings-label">{label}</span>
        {control}
      </div>
    ),
  };
}

function useSections(): Section[] {
  const scratchDir = useDaemonState((state) => state.scratchDir);
  const hosts = useDaemonState((state) => state.hosts);
  const targets = useDaemonState((state) => state.targets);
  return [
    {
      name: "General",
      rows: [
        setting("Default model", <DefaultModel />),
        setting("Default permission", <DefaultPermissionSetting />),
        setting("Enter while running", <EnterWhileRunningSetting />),
        setting(
          "Repository discovery",
          <CommandInput
            label="Repository discovery"
            preference="repositoryCommand"
            fallback={defaultRepositoryCommand}
          />,
        ),
        setting(
          "Scratch directory",
          <span className="settings-value truncate" title={scratchDir}>
            {scratchDir}
          </span>,
        ),
        setting(
          "Worktree command",
          <CommandInput
            label="Worktree command"
            preference="worktreeCommand"
            fallback={defaultWorktreeCommand}
          />,
        ),
      ],
    },
    {
      name: "Hosts",
      actions: (
        <>
          <PairMobile />
          <AddHost />
        </>
      ),
      rows: [
        setting("Default host", <DefaultHostSetting />),
        ...hosts.map((host) => ({
          key: `host:${host.id}`,
          label: `${host.name} ${host.address}`,
          content: host.local ? <LocalHostRow host={host} /> : <EditHost host={host} />,
        })),
      ],
    },
    {
      name: "Providers",
      rows: targets.map(({ id }) => ({
        key: id,
        label: id,
        content: (
          <div className="settings-row">
            <span className="settings-label">
              <HarnessGlyph target={id} />
              {id}
            </span>
          </div>
        ),
      })),
    },
    {
      name: "Shortcuts",
      rows: [setting("New terminal", <span className="settings-shortcut">⌘J</span>)],
    },
  ];
}

export function SettingsPane() {
  const [category, setCategory] = useState<Category>("All");
  const [query, setQuery] = useState("");
  const text = query.trim().toLowerCase();
  const ime = useImeGuard((event) => {
    if (event.key === "Escape") {
      setQuery("");
    }
  });
  const sections = useSections()
    .filter(({ name }) => text !== "" || category === "All" || category === name)
    .map((section) => ({
      ...section,
      rows: section.rows.filter(({ label }) => label.toLowerCase().includes(text)),
    }))
    .filter(({ rows }) => text === "" || rows.length > 0);

  return (
    <div className="settings">
      <nav className="settings-rail" aria-label="Settings categories">
        <div className="settings-search">
          <Search size={14} aria-hidden />
          <input
            type="search"
            className="search-input"
            placeholder="Search"
            aria-label="Search settings"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onCompositionEnd={ime.onCompositionEnd}
            onKeyDown={ime.onKeyDown}
          />
        </div>
        <div className="settings-categories">
          {categories.map(({ name, icon }) => (
            <button
              key={name}
              type="button"
              className="settings-category"
              aria-current={category === name && text === "" ? "true" : undefined}
              onClick={() => {
                setCategory(name);
                setQuery("");
              }}
            >
              {icon}
              {name}
            </button>
          ))}
        </div>
      </nav>
      <ScrollPane className="settings-scroll">
        <div className="settings-content">
          {sections.map(({ name, actions, rows }) => (
            <section key={name} className="settings-section" aria-label={name}>
              <header className="settings-heading">
                <h3 className="settings-title">{name}</h3>
                {actions}
              </header>
              {rows.map(({ key, content }) => (
                <div key={key} className="settings-item">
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
