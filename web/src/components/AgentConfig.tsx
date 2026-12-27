import { Popover } from "@base-ui/react/popover";
import { Check, ChevronRight } from "lucide-react";
import { useEffect, useState, type ComponentType, type ReactNode } from "react";

import { useDaemon } from "../client/context";
import { useEnabledTargets, useTargetProjection } from "../client/useTargetProjection";
import {
  agentColumns,
  agentName,
  appliesSelections,
  choiceName,
  hasProjection,
  noSelections,
  offeredSelections,
  select,
  sessionSelections,
  type AgentChoice,
  type AgentColumns,
  type Column,
  type Selections,
  type Setting,
} from "../state/agent-config";
import type { Projection, Session } from "../state/protocol";
import { targetInfo } from "../state/reducer";
import { isRunning } from "../state/sessions";
import { GhostSelect } from "./GhostSelect";
import { HarnessGlyph } from "./HarnessGlyph";
import { ScrollPane } from "./ScrollPane";
import { Sheet } from "./Sheet";

export type AgentConfigScope =
  | {
      kind: "draft";
      host: string;
      target: string;
      selections: Selections;
      defaultsOf?: (target: string) => Selections;
      onChange: (next: AgentChoice) => void;
    }
  | { kind: "session"; session: Session };

type OnSelect = (setting: Setting, value: string) => void;

type Configuration = {
  target: string;
  probe: (target: string) => void;
  targets: readonly string[];
  projection: Projection | undefined;
  selections: Selections;
  loading: boolean;
  onTarget?: (target: string) => void;
  onSelect: OnSelect;
};

function pruned(before: Selections, after: Selections): boolean {
  return (
    before.modeId !== after.modeId ||
    Object.keys(before.configOptions).length !== Object.keys(after.configOptions).length
  );
}

function useConfiguration(scope: AgentConfigScope): Configuration {
  const daemon = useDaemon();
  const config = scope.kind === "session" ? scope.session.config : null;
  const { host, target } = scope.kind === "session" ? scope.session : scope;
  const targets = useEnabledTargets(host);
  const requested =
    scope.kind === "session" ? sessionSelections(scope.session.config) : scope.selections;
  const applied = config !== null && hasProjection(config) && appliesSelections(config);
  const { projection, settled, loading } = useTargetProjection(
    host,
    applied ? "" : target,
    requested.configOptions,
  );
  const offered = projection && settled ? offeredSelections(projection, requested) : requested;

  const probe = (id: string) => {
    if (!hasProjection(targetInfo(daemon.getState(), host, id))) {
      void daemon.probe(host, id);
    }
  };

  useEffect(() => {
    if (scope.kind === "draft" && pruned(requested, offered)) {
      scope.onChange({ target, selections: offered });
    }
  });

  if (scope.kind === "session") {
    const { session } = scope;
    return {
      target,
      probe,
      targets: [...new Set([...targets, target])],
      projection:
        settled && projection
          ? { ...projection, modes: session.config.modes ?? projection.modes }
          : hasProjection(session.config)
            ? session.config
            : projection,
      selections: requested,
      loading,
      ...(isRunning(session)
        ? {}
        : {
            onTarget: (next: string) => {
              if (next !== target) {
                void daemon.attempt("session.target.set", { sessionId: session.id, target: next });
              }
              probe(next);
            },
          }),
      onSelect: (setting, value) =>
        void daemon.attempt("session.config.set", {
          sessionId: session.id,
          ...(setting.source === "mode" ? { modeId: value } : { configId: setting.id, value }),
        }),
    };
  }
  return {
    target,
    probe,
    targets,
    projection,
    selections: offered,
    loading,
    onTarget: (next) => {
      if (next !== target) {
        scope.onChange({ target: next, selections: scope.defaultsOf?.(next) ?? noSelections });
      }
      probe(next);
    },
    onSelect: (setting, value) =>
      scope.onChange({ target, selections: select(offered, setting, value) }),
  };
}

function Option(props: {
  selected: boolean;
  icon?: ReactNode;
  name: string;
  mark: ReactNode;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={props.selected}
      className="agent-option"
      disabled={props.disabled}
      onClick={props.onSelect}
    >
      {props.icon}
      <span className="truncate">{props.name}</span>
      {props.mark}
    </button>
  );
}

function AgentColumn({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="agent-column" role="radiogroup" aria-label={title}>
      <span className="agent-column-title">{title}</span>
      <ScrollPane>
        <div className="agent-options">{children}</div>
      </ScrollPane>
    </div>
  );
}

function Choices(props: {
  title: string;
  column: Column | undefined;
  loading: boolean;
  onSelect: OnSelect;
}) {
  const { title, column, loading, onSelect } = props;
  return (
    <AgentColumn title={title}>
      {loading && !column?.choices.length && (
        <p className="agent-loading" role="status">
          Loading…
        </p>
      )}
      {column?.choices.map(({ value, name }) => {
        const selected = value === column.current;
        return (
          <Option
            key={value}
            selected={selected}
            name={name}
            mark={selected && <Check size={12} aria-hidden />}
            onSelect={() => onSelect(column.setting, value)}
          />
        );
      })}
    </AgentColumn>
  );
}

function ProviderTabs({ target, targets, onTarget }: Configuration) {
  return (
    <div className="sheet-tabs" role="radiogroup" aria-label="Provider">
      {targets.map((id) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={id === target}
          className="sheet-tab"
          disabled={onTarget === undefined && id !== target}
          onClick={() => onTarget?.(id)}
        >
          <HarnessGlyph target={id} />
          <span className="truncate">{id}</span>
        </button>
      ))}
    </div>
  );
}

function PermissionSelect({ column, onSelect }: { column: Column; onSelect: OnSelect }) {
  return (
    <GhostSelect
      label="Permission"
      choices={column.choices}
      value={column.current}
      onChange={(value) => onSelect(column.setting, value)}
    />
  );
}

export type DefaultPermissionProps = {
  host: string;
  agent: AgentChoice;
  onChange: (agent: AgentChoice) => void;
};

export function usePermission({ host, agent, onChange }: DefaultPermissionProps) {
  const { target, selections } = agent;
  const { projection } = useTargetProjection(host, target, selections.configOptions);
  const column = projection && agentColumns(projection, selections).permission;
  const choose = (value: string) =>
    column && onChange({ target, selections: select(selections, column.setting, value) });
  return { column, choose };
}

export function DefaultPermission(props: DefaultPermissionProps) {
  const { column, choose } = usePermission(props);
  return (
    <GhostSelect
      label="Permission"
      choices={column?.choices ?? []}
      value={column?.current ?? ""}
      onChange={choose}
    />
  );
}

export function AgentSummary({ session }: { session: Session }) {
  const { config } = session;
  const effort = choiceName(agentColumns(config, sessionSelections(config)).effort);
  return (
    <span className="agent-summary">
      <span className="agent-model truncate">{agentName(session)}</span>
      {effort !== "" && <span className="agent-effort">{effort}</span>}
    </span>
  );
}

export function ComposerAgent({ scope }: { scope: AgentConfigScope }) {
  return (
    <AgentSheet scope={scope} className="icon-button composer-button" Trigger={HarnessGlyph} />
  );
}

type AgentConfigProps = {
  scope: AgentConfigScope;
  side: "top" | "bottom";
  locked?: boolean;
  indicator?: ReactNode;
};

function NoAgents() {
  return (
    <p className="agent-empty">
      No agents configured. Add one to <code>targets.json</code> in the configuration directory.
    </p>
  );
}

function AgentFooter({ columns, onSelect }: { columns: AgentColumns; onSelect: OnSelect }) {
  return (
    <div className="agent-footer">
      <span>Permission</span>
      {columns.permission ? (
        <PermissionSelect column={columns.permission} onSelect={onSelect} />
      ) : (
        <span className="agent-unset">—</span>
      )}
    </div>
  );
}

export type AgentTriggerProps = { target: string; model: string; effort: string };
type AgentSheetProps = {
  scope: AgentConfigScope;
  className: string;
  Trigger: ComponentType<AgentTriggerProps>;
};

export function AgentSheet({ scope, className, Trigger }: AgentSheetProps) {
  const [open, setOpen] = useState(false);
  const configuration = useConfiguration(scope);
  const { target, probe, projection, selections, loading, onSelect } = configuration;
  const columns = projection ? agentColumns(projection, selections) : {};
  const show = () => {
    if (target !== "" && !hasProjection(projection)) {
      probe(target);
    }
    setOpen(true);
  };
  return (
    <>
      <button type="button" className={className} aria-label="Agent configuration" onClick={show}>
        <Trigger
          target={target}
          model={choiceName(columns.model)}
          effort={choiceName(columns.effort)}
        />
      </button>
      <Sheet label="Agent configuration" open={open} onOpenChange={setOpen}>
        {target === "" ? (
          <NoAgents />
        ) : (
          <>
            <ProviderTabs {...configuration} />
            <div className="agent-columns">
              <Choices title="Model" column={columns.model} loading={loading} onSelect={onSelect} />
              <Choices
                title="Effort"
                column={columns.effort}
                loading={loading}
                onSelect={onSelect}
              />
            </div>
            <AgentFooter columns={columns} onSelect={onSelect} />
          </>
        )}
      </Sheet>
    </>
  );
}

export function AgentConfig({ scope, side, locked = false, indicator }: AgentConfigProps) {
  const { target, probe, targets, projection, selections, loading, onTarget, onSelect } =
    useConfiguration(scope);
  const columns = projection ? agentColumns(projection, selections) : {};
  const model = choiceName(columns.model);
  const effort = choiceName(columns.effort);
  const retry = (open: boolean) => {
    if (open && target !== "" && !hasProjection(projection)) {
      probe(target);
    }
  };
  return (
    <Popover.Root onOpenChange={retry}>
      <Popover.Trigger className="ghost-trigger agent-trigger" aria-label="Agent configuration">
        {target !== "" && !locked && <HarnessGlyph target={target} />}
        <span className="agent-model truncate">
          {model || (locked ? "—" : target) || "No agent"}
        </span>
        {effort !== "" && <span className="agent-effort">{effort}</span>}
        {indicator}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="floating" side={side} align="end" sideOffset={12}>
          <Popover.Popup
            className="popover agent-popover"
            aria-label="Agent configuration"
            aria-busy={loading || undefined}
            data-locked={locked || undefined}
            data-loading={loading || undefined}
          >
            {target !== "" ? (
              <>
                <div className="agent-columns">
                  {!locked && (
                    <AgentColumn title="Provider">
                      {targets.map((id) => (
                        <Option
                          key={id}
                          selected={id === target}
                          icon={<HarnessGlyph target={id} />}
                          name={id}
                          mark={
                            targets.length > 1 ? (
                              <ChevronRight size={12} className="chevron" aria-hidden />
                            ) : (
                              <Check size={12} aria-hidden />
                            )
                          }
                          disabled={onTarget === undefined && id !== target}
                          onSelect={() => onTarget?.(id)}
                        />
                      ))}
                    </AgentColumn>
                  )}
                  <Choices
                    title="Model"
                    column={columns.model}
                    loading={loading}
                    onSelect={onSelect}
                  />
                  <Choices
                    title="Effort"
                    column={columns.effort}
                    loading={loading}
                    onSelect={onSelect}
                  />
                </div>
                {!locked && <AgentFooter columns={columns} onSelect={onSelect} />}
              </>
            ) : (
              <NoAgents />
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
