import wasmUrl from "./ghostty-vt-1.0.1-small.wasm?url";
import { GhosttyVt } from "./ghostty-vt";

let loading: Promise<GhosttyVt> | undefined;

export function loadGhosttyVt(): Promise<GhosttyVt> {
  loading ??= WebAssembly.instantiateStreaming(fetch(wasmUrl), {}).then(
    ({ instance }) => new GhosttyVt(instance),
  );
  loading.catch(() => {
    loading = undefined;
  });
  return loading;
}
