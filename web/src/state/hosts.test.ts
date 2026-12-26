import { expect, test } from "vitest";

import { unusedHostId } from "./hosts";

test.each([
  ["Build Server", "build-server"],
  ["ビルド", "host"],
  ["taken", "taken-3"],
  ["Local", "local-2"],
  ["x".repeat(80), "x".repeat(56)],
])("derives an id from %s", (name, id) => {
  expect(unusedHostId(name, [{ id: "" }, { id: "taken" }, { id: "taken-2" }])).toBe(id);
});
