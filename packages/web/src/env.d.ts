// Vite handles CSS imports.
declare module "*.css";

// A Vite asset URL (`?url`): the hashed path the build emits.
declare module "*?url" {
  const url: string;
  export default url;
}

/** True only in the test build and under Vitest (vite.config.ts). */
declare const __CHALDEA_TEST_BUILD__: boolean;
