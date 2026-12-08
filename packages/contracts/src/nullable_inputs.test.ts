// Command arguments whose `null` Rust reads as omitted: the generated type, the JSON
// Schema, and Rust agree on it. A field generated as `name?: T` instead would fail the
// typecheck of the fixture below (`docs/design/r2-role-tag.md` D3).

import { describe, expect, test } from "vitest";

import type { SpawnArgs } from "./generated/SpawnArgs";
import { SpawnArgs as validSpawnArgs } from "./validate/validators";

const nullName: SpawnArgs = { agent: "claude", cwd: "/work/repo", name: null };
const omitted: SpawnArgs = { agent: "claude", cwd: "/work/repo" };

describe("nullable command inputs", () => {
  test("spawn's `name: null` is a valid SpawnArgs, as omitting it is", () => {
    expect(validSpawnArgs(nullName)).toBe(true);
    expect(validSpawnArgs(omitted)).toBe(true);
  });
});
