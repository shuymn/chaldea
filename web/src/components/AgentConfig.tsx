import { Menu } from "@base-ui/react/menu";
import { Popover } from "@base-ui/react/popover";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { useDaemonState } from "../client/context";
import { choiceName, type AgentColumns, type Column, type Setting } from "../state/agent-config";
import { HarnessGlyph } from "./HarnessGlyph";
import { ScrollPane } from "./ScrollPane";

type AgentConfigProps = {
  target: string;
  targets: readonly string[];
  columns: AgentColumns;
  side: "top" | "bottom";
  onTarget?: (target: string) => void;
  onSelect: (setting: Setting, value: string) => void;
};

function Option(props: {
  selected: boolean;
  icon?: ReactNode;
  name: string;
  mark: ReactNode;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={props.selected}
      className="agent-option"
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
  onSelect: AgentConfigProps["onSelect"];
}) {
  const { title, column, onSelect } = props;
  return (
    <AgentColumn title={title}>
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

function Permission(props: { column: Column; onSelect: AgentConfigProps["onSelect"] }) {
  const { column, onSelect } = props;
  return (
    <Menu.Root>
      <Menu.Trigger className="ghost-trigger agent-permission" aria-label="Permission">
        <span className="truncate">{choiceName(column)}</span>
        <ChevronDown size={12} aria-hidden />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="floating" align="end" sideOffset={4}>
          <Menu.Popup className="menu">
            <ScrollPane fade>
              <Menu.RadioGroup
                value={column.current}
                onValueChange={(value: string) => onSelect(column.setting, value)}
              >
                {column.choices.map(({ value, name }) => (
                  <Menu.RadioItem key={value} value={value} className="menu-item" closeOnClick>
                    <span className="truncate">{name}</span>
                    <Menu.RadioItemIndicator className="menu-check">
                      <Check size={12} aria-hidden />
                    </Menu.RadioItemIndicator>
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
            </ScrollPane>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

export function AgentConfig(props: AgentConfigProps) {
  const { target, targets, columns, side, onTarget, onSelect } = props;
  const configured = useDaemonState((state) => state.targets.length > 0);
  const model = choiceName(columns.model);
  const effort = choiceName(columns.effort);
  return (
    <Popover.Root>
      <Popover.Trigger className="ghost-trigger agent-trigger" aria-label="Agent configuration">
        {target !== "" && <HarnessGlyph target={target} />}
        <span className="agent-model truncate">{model || target || "No agent"}</span>
        {effort !== "" && <span className="agent-effort">{effort}</span>}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="floating" side={side} align="end" sideOffset={12}>
          <Popover.Popup className="popover agent-popover" aria-label="Agent configuration">
            {configured || target !== "" ? (
              <>
                <div className="agent-columns">
                  <AgentColumn title="Provider">
                    {targets.map((id) => (
                      <Option
                        key={id}
                        selected={id === target}
                        icon={<HarnessGlyph target={id} />}
                        name={id}
                        mark={<ChevronRight size={12} className="chevron" aria-hidden />}
                        onSelect={() => onTarget?.(id)}
                      />
                    ))}
                  </AgentColumn>
                  <Choices title="Model" column={columns.model} onSelect={onSelect} />
                  <Choices title="Effort" column={columns.effort} onSelect={onSelect} />
                </div>
                <div className="agent-footer">
                  <span>Permission</span>
                  {columns.permission && (
                    <Permission column={columns.permission} onSelect={onSelect} />
                  )}
                </div>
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
