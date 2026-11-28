// A script the page's policy permits (`script-src 'self'`) that tries JavaScript `eval` and
// WebAssembly compilation (docs/design/t2-terminal.md T2-14, D6): `'wasm-unsafe-eval'` allows
// only the second.
const attempt = (f) => {
  try {
    f();
    return "ran";
  } catch (e) {
    return e instanceof EvalError ? "EvalError" : String(e);
  }
};
// The smallest module: the magic number and version 1.
const wasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
let compiled;
try {
  await WebAssembly.compile(wasm);
  compiled = "ran";
} catch (e) {
  compiled = String(e);
}
window.__cspFixture = {
  eval: attempt(() => eval("1 + 1")),
  fn: attempt(() => new Function("return 1")()),
  wasm: compiled,
};
