import { Popover } from "@base-ui/react/popover";
import { Check, ChevronRight } from "lucide-react";
import { useEffect, type ReactNode } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { useTargetProjection } from "../client/useTargetProjection";
import {
  agentColumns,
  appliesSelections,
  choiceName,
  hasProjection,
  noSelections,
  offeredSelections,
  select,
  sessionSelections,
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

export type AgentConfigScope =
  | {
      kind: "draft";
      host: string;
      target: string;
      selections: Selections;
      onChange: (next: { target: string; selections: Selections }) => void;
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
  const targets = useDaemonState((state) => state.targets);
  const config = scope.kind === "session" ? scope.session.config : null;
  const { host, target } = scope.kind === "session" ? scope.session : scope;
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
      targets: [...new Set([...targets.map(({ id }) => id), target])],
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
    targets: targets.map(({ id }) => id),
    projection,
    selections: offered,
    loading,
    onTarget: (next) => {
      if (next !== target) {
        scope.onChange({ target: next, selections: noSelections });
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
      <ScrollPane fade>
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

type DefaultPermissionProps = {
  host: string;
  target: string;
  value: string;
  onChange: (value: string) => void;
};

export function DefaultPermission({ host, target, value, onChange }: DefaultPermissionProps) {
  const { projection } = useTargetProjection(host, target, noSelections.configOptions);
  const permission = projection && agentColumns(projection, noSelections).permission;
  const choices = permission?.choices ?? [];
  const offered = choices.some((choice) => choice.value === value);
  return (
    <GhostSelect
      label="Default permission"
      choices={choices}
      value={offered ? value : (permission?.current ?? "")}
      onChange={onChange}
    />
  );
}

export function AgentSummary({ session: { target, config } }: { session: Session }) {
  const { model, effort } = agentColumns(config, sessionSelections(config));
  return (
    <span className="agent-summary">
      <HarnessGlyph target={target} />
      <span className="agent-model truncate">{choiceName(model) || target}</span>
      {choiceName(effort) !== "" && <span className="agent-effort">{choiceName(effort)}</span>}
    </span>
  );
}

type AgentConfigProps = {
  scope: AgentConfigScope;
  side: "top" | "bottom";
  permission?: boolean;
  indicator?: ReactNode;
};

export function AgentConfig({ scope, side, permission = true, indicator }: AgentConfigProps) {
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
        {target !== "" && <HarnessGlyph target={target} />}
        <span className="agent-model truncate">{model || target || "No agent"}</span>
        {effort !== "" && <span className="agent-effort">{effort}</span>}
        {indicator}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="floating" side={side} align="end" sideOffset={12}>
          <Popover.Popup
            className="popover agent-popover"
            aria-label="Agent configuration"
            aria-busy={loading || undefined}
            data-loading={loading || undefined}
          >
            {target !== "" ? (
              <>
                <div className="agent-columns">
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
                {permission && (
                  <div className="agent-footer">
                    <span>Permission</span>
                    {columns.permission && (
                      <PermissionSelect column={columns.permission} onSelect={onSelect} />
                    )}
                  </div>
                )}
              </>
            ) : (
              <p className="agent-empty">
                No agents configured. Add one to <code>targets.json</code> in the configuration
                directory.
              </p>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
