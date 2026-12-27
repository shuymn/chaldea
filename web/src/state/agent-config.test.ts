import { describe, expect, test } from "vitest";

import {
  firstEnabled,
  hostAgent,
  hostSelections,
  noSelections,
  type AgentChoice,
} from "./agent-config";
import type { Host } from "./protocol";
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
