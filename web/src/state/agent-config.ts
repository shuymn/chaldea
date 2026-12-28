import type {
  ConfigOption,
  Host,
  Modes,
  Projection,
  Scalar,
  SelectChoice,
  Session,
  SessionConfig,
} from "./protocol";

export type Choice = { value: string; name: string };
export type Setting = { source: "option"; id: string } | { source: "mode" };
export type Column = { setting: Setting; choices: Choice[]; current: string };
export type AgentColumns = { model?: Column; effort?: Column; permission?: Column };
export type Selections = { configOptions: Record<string, Scalar>; modeId: string };

export type AgentChoice = { target: string; selections: Selections };

export const noSelections: Selections = { configOptions: {}, modeId: "" };

function flatten(options: ConfigOption["options"]): SelectChoice[] {
  return (options ?? []).flatMap((option) => ("options" in option ? option.options : [option]));
}

function labels(option: ConfigOption): string {
  return `${option.id} ${option.name ?? ""}`;
}

function optionColumn(option: ConfigOption, selections: Selections): Column {
  return {
    setting: { source: "option", id: option.id },
    choices: flatten(option.options).map(({ value, name }) => ({ value, name })),
    current: String(selections.configOptions[option.id] ?? option.currentValue ?? ""),
  };
}

function offersValue(option: ConfigOption | undefined, value: Scalar): boolean {
  return option?.type === "boolean"
    ? typeof value === "boolean"
    : flatten(option?.options).some((choice) => choice.value === value);
}

export function offeredSelections(projection: Projection, selections: Selections): Selections {
  const options = projection.configOptions ?? [];
  const modes = projection.modes?.availableModes ?? [];
  return {
    configOptions: Object.fromEntries(
      Object.entries(selections.configOptions).filter(([id, value]) =>
        offersValue(
          options.find((option) => option.id === id),
          value,
        ),
      ),
    ),
    modeId: modes.some(({ id }) => id === selections.modeId) ? selections.modeId : "",
  };
}

export function agentColumns(projection: Projection, requested: Selections): AgentColumns {
  const selections = offeredSelections(projection, requested);
  const selects = (projection.configOptions ?? []).filter((option) => option.type !== "boolean");
  const find = (category: string, label: RegExp) =>
    selects.find((option) => option.category === category) ??
    selects.find((option) => !option.category && label.test(labels(option)));
  const model = find("model", /\bmodel\b/i);
  const effort = find("thought_level", /effort|reasoning|thinking|thought/i);
  const mode = find("mode", /\bmode\b|permission/i);
  const columns: AgentColumns = {};
  if (model) {
    columns.model = optionColumn(model, selections);
  }
  if (effort) {
    columns.effort = optionColumn(effort, selections);
  }
  if (mode) {
    columns.permission = optionColumn(mode, selections);
  } else if (projection.modes) {
    columns.permission = {
      setting: { source: "mode" },
      choices: (projection.modes.availableModes ?? []).map(({ id, name }) => ({
        value: id,
        name: name ?? id,
      })),
      current: selections.modeId || projection.modes.currentModeId,
    };
  }
  return columns;
}

export function modelName(projection: Projection | undefined, model: string): string {
  const choices = projection && agentColumns(projection, noSelections).model?.choices;
  return choices?.find(({ value }) => value === model)?.name ?? model;
}

export function choiceName(column: Column | undefined): string {
  return column?.choices.find(({ value }) => value === column.current)?.name ?? "";
}

export function agentName({ target, config }: Session): string {
  return choiceName(agentColumns(config, sessionSelections(config)).model) || target;
}

export function select(selections: Selections, setting: Setting, value: string): Selections {
  return setting.source === "mode"
    ? { ...selections, modeId: value }
    : { ...selections, configOptions: { ...selections.configOptions, [setting.id]: value } };
}

export function sessionSelections(config: SessionConfig): Selections {
  const currentValues = Object.fromEntries(
    (config.configOptions ?? []).flatMap(({ id, currentValue }) =>
      typeof currentValue === "string" || typeof currentValue === "boolean"
        ? [[id, currentValue]]
        : [],
    ),
  );
  return {
    configOptions: { ...currentValues, ...config.selections },
    modeId: config.selectedModeId || config.modes?.currentModeId || "",
  };
}

export function appliesSelections({ configOptions, selections }: SessionConfig): boolean {
  return (configOptions ?? []).every(
    ({ id, currentValue }) => (selections?.[id] ?? currentValue) === currentValue,
  );
}

export function hasProjection(projection: Projection | undefined): projection is Projection {
  return (
    projection !== undefined &&
    ((projection.configOptions?.length ?? 0) > 0 || projection.modes !== null)
  );
}

function sessionModes(session: Modes | null, target: Modes | null): Modes | null {
  if (!target) {
    return session;
  }
  const current = target.availableModes?.find(({ id }) => id === session?.currentModeId);
  return { ...target, currentModeId: current?.id ?? target.currentModeId };
}

export function sessionProjection(
  sessionConfig: SessionConfig,
  targetProjection: Projection | undefined,
  settled: boolean,
): Projection | undefined {
  if (settled && targetProjection) {
    return {
      configOptions: targetProjection.configOptions,
      modes: sessionModes(sessionConfig.modes, targetProjection.modes),
    };
  }
  return hasProjection(sessionConfig) ? sessionConfig : targetProjection;
}

export function withPermission(
  projection: Projection | undefined,
  selections: Selections,
  value: string | undefined,
): Selections {
  const permission = projection && agentColumns(projection, selections).permission;
  return permission?.choices.some((choice) => choice.value === value) && value !== undefined
    ? select(selections, permission.setting, value)
    : selections;
}

export function hostSelections({ defaultConfig }: Host, target: string): Selections | undefined {
  const saved = defaultConfig.targets?.[target];
  return saved && { ...noSelections, ...saved };
}

export function hostAgent(host: Host): AgentChoice | undefined {
  const { defaultTarget: target } = host;
  return target === ""
    ? undefined
    : { target, selections: hostSelections(host, target) ?? noSelections };
}

export function firstEnabled(
  enabled: readonly string[],
  candidates: readonly (AgentChoice | null | undefined)[],
): AgentChoice {
  return (
    candidates.find((candidate) => enabled.includes(candidate?.target ?? "")) ?? {
      target: enabled[0] ?? "",
      selections: noSelections,
    }
  );
}
