import { describe, expect, test } from "vitest";

import {
  agentColumns,
  agentName,
  choiceName,
  firstEnabled,
  hostAgent,
  hostSelections,
  noSelections,
  sessionProjection,
  sessionSelections,
  type AgentChoice,
} from "./agent-config";
import type { Host, Projection, Session, SessionConfig } from "./protocol";
import { enabledTargets } from "./reducer";

const host: Host = {
  id: "devbox",
  name: "Devbox",
  address: "devbox.example.test",
  scratchDir: "",
  repositoryCommand: [],
  worktreeCommand: [],
  defaultTarget: "",
  defaultConfig: {},
  local: false,
  createdAt: "",
  updatedAt: "",
};
const choice = (target: string, model = "large"): AgentChoice => ({
  target,
  selections: { configOptions: { model }, modeId: "code" },
});

describe("host defaults", () => {
  test("read the stored agent of the host", () => {
    expect(hostAgent(host)).toBeUndefined();
    expect(hostAgent({ ...host, defaultTarget: "there" })).toEqual({
      target: "there",
      selections: noSelections,
    });
    const defaultConfig = {
      targets: { there: choice("there").selections, here: { modeId: "ask" } },
    };
    expect(hostAgent({ ...host, defaultTarget: "there", defaultConfig })).toEqual(choice("there"));
    expect(hostSelections({ ...host, defaultConfig }, "here")).toEqual({
      configOptions: {},
      modeId: "ask",
    });
    expect(hostSelections({ ...host, defaultConfig }, "elsewhere")).toBeUndefined();
  });

  test("take the first choice that the host enables", () => {
    const targetCatalog = [
      { id: "everywhere", hosts: [] },
      { id: "here", hosts: [""] },
      { id: "there", hosts: ["devbox"] },
    ];
    const enabled = enabledTargets({ targetCatalog }, "devbox");
    expect(enabled).toEqual(["everywhere", "there"]);
    expect(firstEnabled(enabled, [undefined, choice("here"), choice("there")])).toEqual(
      choice("there"),
    );
    expect(firstEnabled(enabled, [choice("here"), null])).toEqual({
      target: "everywhere",
      selections: noSelections,
    });
    expect(firstEnabled([], [choice("here")]).target).toBe("");
  });
});

describe("session settings", () => {
  const model = {
    id: "model",
    category: "model",
    type: "select",
    currentValue: "small",
    options: [
      { value: "small", name: "Small" },
      { value: "large", name: "Large" },
    ],
  };
  const config: SessionConfig = {
    configOptions: [
      model,
      { id: "search", type: "boolean", currentValue: false },
      { id: "unset", type: "select" },
    ],
    modes: { currentModeId: "code", availableModes: [{ id: "ask" }, { id: "code" }] },
    selections: {},
    selectedModeId: "",
    usage: null,
  };
  const fresh: Projection = {
    configOptions: [
      { ...model, options: [...model.options, { value: "next", name: "Next" }] },
      { id: "effort", type: "select", currentValue: "medium", options: [] },
    ],
    modes: {
      currentModeId: "ask",
      availableModes: [{ id: "ask" }, { id: "code" }, { id: "full-access", name: "Full access" }],
    },
  };

  test("default to the current values", () => {
    const current = { configOptions: { model: "small", search: false }, modeId: "code" };
    expect(sessionSelections(config)).toEqual(current);
    expect(sessionSelections({ ...config, selections: null })).toEqual(current);
    expect(sessionSelections({ ...config, configOptions: null, modes: null })).toEqual(
      noSelections,
    );
    expect(agentName({ target: "example", config } as Session)).toBe("Small");
  });

  test("prefer explicit selections", () => {
    const chosen = { ...config, selections: { model: "large" }, selectedModeId: "ask" };
    expect(sessionSelections(chosen)).toEqual({
      configOptions: { model: "large", search: false },
      modeId: "ask",
    });
  });

  test("offer the choices of the target and keep the session's values", () => {
    const merged = sessionProjection(config, fresh, true);
    expect(merged).toEqual({
      configOptions: fresh.configOptions,
      modes: { currentModeId: "code", availableModes: fresh.modes?.availableModes },
    });
    const columns = agentColumns(merged!, sessionSelections(config));
    expect(columns.model?.choices.map(({ value }) => value)).toEqual(["small", "large", "next"]);
    expect(columns.permission?.choices.at(-1)?.name).toBe("Full access");
    expect([choiceName(columns.model), choiceName(columns.permission)]).toEqual(["Small", "code"]);
  });

  test("fall back to the mode of the target once the session's mode is withdrawn", () => {
    const modes = { currentModeId: "ask", availableModes: [{ id: "ask" }] };
    expect(sessionProjection(config, { ...fresh, modes }, true)?.modes).toEqual(modes);
    expect(sessionProjection({ ...config, modes: null }, fresh, true)?.modes).toEqual(fresh.modes);
    expect(sessionProjection(config, { ...fresh, modes: null }, true)?.modes).toEqual(config.modes);
  });

  test("keep the session's own projection until the target has settled", () => {
    const unknown = { ...config, configOptions: [], modes: null };
    expect(sessionProjection(config, fresh, false)).toBe(config);
    expect(sessionProjection(config, undefined, true)).toBe(config);
    expect(sessionProjection(unknown, fresh, false)).toBe(fresh);
    expect(sessionProjection(unknown, undefined, false)).toBeUndefined();
  });
});
