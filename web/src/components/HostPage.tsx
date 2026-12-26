import { ChevronDown } from "lucide-react";
import { useState } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { useImeGuard } from "../input/useImeGuard";
import type { AgentChoice } from "../state/agent-config";
import {
  defaultRepositoryCommand,
  defaultWorktreeCommand,
  formatCommandLine,
  parseCommandLine,
} from "../state/command-line";
import type { Host } from "../state/protocol";
import { enabledTargets } from "../state/reducer";
import { AgentConfig, DefaultPermission } from "./AgentConfig";
import { HarnessGlyph } from "./HarnessGlyph";
import { useDefaultAgent, usePreference } from "./preferences";
import { note, setting, type Section } from "./settings";

const remoteScratch = ".chaldea/scratch";

type HostInputProps = {
  label: string;
  saved: string;
  prose?: boolean;
  onCommit: (text: string) => Promise<boolean>;
};

function HostInput({ label, saved, prose, onCommit }: HostInputProps) {
  const [edited, setEdited] = useState<string | null>(null);
  const commit = async () => {
    if (edited !== null && edited.trim() !== saved) {
      await onCommit(edited.trim());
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
      data-prose={prose || undefined}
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

type TextField = { label: string; field: "name" | "address" | "scratchDir"; fallback?: string };

function HostText({ host, label, field, fallback = "" }: TextField & { host: Host }) {
  const daemon = useDaemon();
  return (
    <HostInput
      label={label}
      saved={host[field] || fallback}
      prose={field === "name"}
      onCommit={(text) => daemon.attempt("host.save", { id: host.id, [field]: text })}
    />
  );
}

type CommandField = {
  label: string;
  field: "repositoryCommand" | "worktreeCommand";
  fallback: readonly string[];
};

function HostCommand({ host, label, field, fallback }: CommandField & { host: Host }) {
  const daemon = useDaemon();
  const shared = usePreference<string[]>(field) ?? fallback;
  const command = host[field].length > 0 ? host[field] : shared;
  return (
    <HostInput
      label={label}
      saved={formatCommandLine(command)}
      onCommit={(text) =>
        daemon.attempt("host.save", { id: host.id, [field]: parseCommandLine(text) })
      }
    />
  );
}

function useHostAgent({ id, updatedAt }: Host) {
  const daemon = useDaemon();
  const saved = useDefaultAgent(id);
  const [edited, setEdited] = useState<{ since: string; agent: AgentChoice } | null>(null);
  const save = async (agent: AgentChoice) => {
    setEdited({ since: updatedAt, agent });
    const { target: defaultTarget, selections: defaultConfig } = agent;
    if (!(await daemon.attempt("host.save", { id, defaultTarget, defaultConfig }))) {
      setEdited(null);
    }
  };
  return { agent: edited?.since === updatedAt ? edited.agent : saved, save };
}

function DefaultModel({ host }: { host: Host }) {
  const { agent, save } = useHostAgent(host);
  return (
    <AgentConfig
      side="bottom"
      permission={false}
      indicator={<ChevronDown size={12} aria-hidden />}
      scope={{ kind: "draft", host: host.id, ...agent, onChange: (next) => void save(next) }}
    />
  );
}

function DefaultHostPermission({ host }: { host: Host }) {
  const { agent, save } = useHostAgent(host);
  return <DefaultPermission host={host.id} agent={agent} onChange={(next) => void save(next)} />;
}

function RemoveHost({ id }: { id: string }) {
  const daemon = useDaemon();
  return (
    <button
      type="button"
      className="ghost-trigger settings-action"
      data-negative
      onClick={() => void daemon.attempt("host.remove", { id })}
    >
      Remove host
    </button>
  );
}

function LocalScratch({ host }: { host: Host }) {
  const fallback = useDaemonState((state) => state.defaultScratchDir);
  return <HostText host={host} label="Scratch directory" field="scratchDir" fallback={fallback} />;
}

export function hostSections(host: Host, catalog: Parameters<typeof enabledTargets>[0]): Section[] {
  const { id, name, local } = host;
  const key = `host:${id}`;
  const targets = enabledTargets(catalog, id);
  return [
    {
      key: `${key}:connection`,
      name: local ? `${name} — Connection` : `${name} — SSH Connection`,
      actions: !local && <RemoveHost id={id} />,
      rows: local
        ? [setting("Connection", <span className="settings-note">This Mac</span>)]
        : [
            setting("Name", <HostText host={host} label="Name" field="name" />),
            setting("SSH address", <HostText host={host} label="SSH address" field="address" />),
          ],
    },
    {
      key: `${key}:defaults`,
      name: `Defaults on ${name}`,
      rows: [
        setting("Default model", <DefaultModel host={host} />),
        setting("Default permission", <DefaultHostPermission host={host} />),
      ],
    },
    {
      key: `${key}:workspace`,
      name: `Workspace & Git on ${name}`,
      rows: [
        setting(
          "Repository discovery",
          <HostCommand
            host={host}
            label="Repository discovery"
            field="repositoryCommand"
            fallback={defaultRepositoryCommand}
          />,
        ),
        setting(
          "Worktree command",
          <HostCommand
            host={host}
            label="Worktree command"
            field="worktreeCommand"
            fallback={defaultWorktreeCommand}
          />,
        ),
        setting(
          "Scratch directory",
          local ? (
            <LocalScratch host={host} />
          ) : (
            <HostText
              host={host}
              label="Scratch directory"
              field="scratchDir"
              fallback={remoteScratch}
            />
          ),
        ),
      ],
    },
    {
      key: `${key}:providers`,
      name: `Providers on ${name}`,
      rows:
        targets.length === 0
          ? [note("No providers are enabled on this host")]
          : targets.map((target) => ({
              key: target,
              label: target,
              content: (
                <div className="settings-row">
                  <span className="settings-label">
                    <HarnessGlyph target={target} />
                    {target}
                  </span>
                </div>
              ),
            })),
    },
  ];
}
