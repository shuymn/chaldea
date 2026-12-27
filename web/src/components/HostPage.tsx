import { ChevronDown } from "lucide-react";
import { useState } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { useEnabledTargets } from "../client/useTargetProjection";
import { useImeGuard } from "../input/useImeGuard";
import type { AgentChoice, Selections } from "../state/agent-config";
import {
  defaultRepositoryCommand,
  defaultWorktreeCommand,
  formatCommandLine,
  parseCommandLine,
} from "../state/command-line";
import type { Host } from "../state/protocol";
import { enabledTargets } from "../state/reducer";
import { AgentConfig, DefaultPermission } from "./AgentConfig";
import { GhostSelect } from "./GhostSelect";
import { HarnessGlyph } from "./HarnessGlyph";
import { useDefaultAgent, useHostSelections, usePreference } from "./preferences";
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
    setEdited((current) => (current === edited ? null : current));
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
      autoComplete="off"
      data-1p-ignore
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

function DefaultProvider({ host: { id } }: { host: Host }) {
  const daemon = useDaemon();
  const targets = useEnabledTargets(id);
  return (
    <GhostSelect
      label="Default provider"
      choices={targets.map((target) => ({ value: target, name: target }))}
      value={useDefaultAgent(id).target}
      onChange={(defaultTarget) => void daemon.attempt("host.save", { id, defaultTarget })}
    />
  );
}

function useProviderDefaults({ id, updatedAt }: Host, target: string) {
  const daemon = useDaemon();
  const saved = useHostSelections(id)(target);
  const [edited, setEdited] = useState<{ since: string; selections: Selections } | null>(null);
  const save = async ({ selections }: AgentChoice) => {
    setEdited({ since: updatedAt, selections });
    const defaultConfig = { targets: { [target]: selections } };
    if (!(await daemon.attempt("host.save", { id, defaultConfig }))) {
      setEdited(null);
    }
  };
  return { selections: edited?.since === updatedAt ? edited.selections : saved, save };
}

export function useHostAgent(id: string) {
  const daemon = useDaemon();
  const updatedAt = useDaemonState(
    (state) => state.hosts.find((host) => host.id === id)?.updatedAt,
  );
  const saved = useDefaultAgent(id);
  const [edited, setEdited] = useState<{ since: typeof updatedAt; agent: AgentChoice } | null>(
    null,
  );
  const save = (agent: AgentChoice) => {
    setEdited({ since: updatedAt, agent });
    const { target: defaultTarget, selections } = agent;
    const defaultConfig = { targets: { [defaultTarget]: selections } };
    void daemon
      .attempt("host.save", { id, defaultTarget, defaultConfig })
      .then((done) => !done && setEdited(null));
  };
  return { agent: edited?.since === updatedAt && edited ? edited.agent : saved, save };
}

function ProviderError({ host, target }: { host: string; target: string }) {
  const daemon = useDaemon();
  const error = useDaemonState((state) => state.probeErrors[host]?.[target]);
  return (
    error !== undefined && (
      <div className="settings-error">
        <p className="settings-error-text" role="alert">
          {error}
        </p>
        <button
          type="button"
          className="ghost-trigger settings-action"
          aria-label={`Retry ${target}`}
          onClick={() => void daemon.probe(host, target)}
        >
          Retry
        </button>
      </div>
    )
  );
}

function Provider({ host, target }: { host: Host; target: string }) {
  const { selections, save } = useProviderDefaults(host, target);
  const agent = { target, selections };
  const onChange = (next: AgentChoice) => void save(next);
  return (
    <div role="group" aria-label={target}>
      <div className="settings-row">
        <span className="settings-label settings-provider-name">
          <HarnessGlyph target={target} />
          {target}
        </span>
        <AgentConfig
          locked
          side="bottom"
          indicator={<ChevronDown size={12} aria-hidden />}
          scope={{ kind: "draft", host: host.id, ...agent, onChange }}
        />
        <DefaultPermission host={host.id} agent={agent} onChange={onChange} />
      </div>
      <ProviderError host={host.id} target={target} />
    </div>
  );
}

function RemoveHost({ id }: { id: string }) {
  const daemon = useDaemon();
  return (
    <button
      type="button"
      className="ghost-trigger settings-action"
      data-click-guard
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
      name: `${name} — Connection`,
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
      rows: [setting("Default provider", <DefaultProvider host={host} />)],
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
              label: `${target} Model Permission`,
              content: <Provider host={host} target={target} />,
            })),
    },
  ];
}
