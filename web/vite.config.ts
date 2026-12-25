import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

function widgetTokens(): Plugin {
  return {
    name: "chaldea:widget-tokens",
    generateBundle() {
      const path = createRequire(import.meta.url).resolve("@earendil-works/design-tokens/pi.css");
      this.emitFile({ type: "asset", fileName: "pi.css", source: readFileSync(path) });
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [react(), widgetTokens()],
  test: { include: ["src/**/*.test.ts"] },
});
