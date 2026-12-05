# X2a: Windows Spawn (main path)

On a real Windows 11 host (Claude Code 2.1.332, npm Codex 0.172.0) every spawn ended `spawn_failed`, causeless. X2a fixes the three causes; the Windows Codex hook command is next.

## 1. Decisions

**D1. `child_env` drops `=`-prefixed entries on Windows.**
- **Cause.** The daemon can inherit the hidden per-drive cwd variables (`=C:`), which `std::env::vars_os` returns. `child_env` (`crates/core/src/launch.rs`) copies them into `SpawnSpec.env`, and `env_block` (`windows/cmdline.rs:100`) refuses the key, so the spawn is `NeverStarted`.
- **Fix.** Next to `ENV_SCRUB`, drop a key when `input.host_os == HostOs::Windows && (input.key_has_prefix)(k, OsStr::new("="))`. No `cfg`, so tests run everywhere.
- **Effect.** Filtering discards inherited current-directory state for other drives; the child's own cwd is the launch's explicit absolute one.
- **Rejected:** skipping them in the backend, which treats `SpawnSpec.env` as complete and refuses invalid input (pty-windows §2.2).

**D2. Resolve the npm shim to its native `codex.exe`** (pty-windows §2.2 asks this of an adapter).

*Codex's launcher.* npm's shims in the global prefix (default `%APPDATA%\npm`) run `node <prefix>\node_modules\@openai\codex\bin\codex.js`, which on Windows never calls `execve` and spawns the native binary as a child: `vendor\<triple>\bin\codex.exe` of `require.resolve("@openai/codex-win32-<arch>/package.json")`, or `<package>\vendor\…` only when that resolve fails. In 0.172.0 the manifest is a nested alias, its path free of versions.

*The resolver* is a fixed lookup for the supported npm layouts, not `require.resolve` parity (no ancestor or `NODE_PATH` search). It walks `PATH` in order, keeping `find_program`'s absolute-directory filter and `is_file`:
1. a directory's `codex.exe` is used;
2. else a `codex.cmd` with `node_modules\@openai\codex\bin\codex.js` beside it picks the platform package by `package.json`, nested (`<package>\node_modules\@openai\codex-win32-<arch>`) then hoisted (`<prefix>\node_modules\…`), and the package-local `vendor` only when neither manifest exists (the daemon's `<arch>` and `<triple>`);
3. a shim whose selected binary is missing records that path, and the walk continues.

If nothing is usable, the lookup error names the agent and every missing path. It sits beside `find_program` (`crates/pty-runtime/src/host/mod.rs`); `Supervisor::program` returns its `Result`; the best-effort version probe (`version.rs:180`) takes `.ok()?`, and the launch op logs the lookup diagnostic. No environment is added.

*Rejected:* requiring the native exe on `PATH` (every npm user would edit `PATH`; step 1 still honours it), and running `node codex.js` (`node.exe` at the launch pid, with `codex.exe` between emitter and launch, so `foreign_session`, mvp CL-17). Resolution keeps `codex.exe` at the launch pid (X1's prerequisite).

**D3. Log the spawn cause.** The cause is dropped where lookup failure and refused shutdown admission share a branch (`ops.rs:176-180`), at `NeverStarted` (`:209-210`), and at `StartedThenFailed` under either cleanup outcome (`:212-245`; the unresolved branch logs kill and close evidence only). X2a separates lookup from admission and logs one `warn` line per failure with the launch id and what the path has: lookup, the agent and attempted native paths; admission, `shutting_down`; PTY, `argv[0]`, `NeverStartedKind` or `started_then_failed`, the backend error text, and `stage` where the error carries one (`StartedThenFailed`). The cause line comes alongside any existing cleanup diagnostic. No line carries environment entries, `argv[1..]` (Codex's prompt), or tokens. Replies, events, and CLI output are unchanged; a `cause` in `SpawnResult` would be a wire change for a diagnostic.

## 2. Acceptance criteria

Real Windows host, CLI only, daemon from a plain `chaldea daemon start` in PowerShell, `--prompt "x2a sentinel"`. Checks compare in memory and record only assertions, never environment values or command lines.

| ID | Criterion | Check |
|---|---|---|
| X2a-1 | When the daemon environment holds `=`-prefixed entries, `spawn --agent claude` shall answer `started`, and the child's keys shall equal the daemon's after the scrub, minus `=`-prefixed, plus the launch's `CHALDEA_*`. | PEB key sets of daemon and child |
| X2a-2 | Where Codex is a global npm install with Node and daemon of the same architecture, no earlier `PATH` entry supplies Codex, and no `codex.exe` sits beside the npm shim, `spawn --agent codex` shall start `…\vendor\<triple>\bin\codex.exe` at the launch pid. | Image path of the launch pid |
| X2a-3 | Where a `codex.exe` precedes the npm directory on `PATH`, the spawn shall start it. | Same, copy placed earlier |
| X2a-4 | If no usable Codex is found, then `spawn` shall answer `spawn_failed`, start no agent process, and log one `warn` line naming the agent and the missing native path. | A scratch prefix as the only Codex candidate on the daemon `PATH` (shim, `codex.js`, platform manifest, selected `codex.exe` missing) |
| X2a-5 | If an executable passes lookup and `CreateProcessW` refuses it, then the log shall hold one `warn` line with its path and the OS error text. | Text file `codex.exe` first on `PATH` (an OS error such as 216, `ERROR_EXE_MACHINE_TYPE_MISMATCH`) |

X2a-4 and X2a-5 also assert that `daemon.log` holds neither the sentinel nor a token.

## 3. Tests

- **D1:** `launch.rs` units (`=C:`, `=ExitCode`, `=::` dropped for Windows; macOS unchanged); a spawn with `=C:` in `SupervisorConfig.env` beside the `c.env` test in `crates/daemon/src/supervisor/tests/launch.rs`.
- **D2:** `host` tests over temp-dir layouts: nested, hoisted, fallback only without manifest, `PATH` order, incomplete shim then `codex.exe`, relative directory, directory named `codex.exe`, error paths.
- **D3:** supervisor tests capturing the line for lookup, admission, and injected FakePty errors (`NotFound`, `StartedThenFailed`, a program path holding a newline): one `WARN` line, fields present, sentinels and tokens absent. The real `CreateProcess` refusal is X2a-5's real-host check.

## 4. Risks and limits

- Limit: only the 0.172.0 layout is verified; a moved binary logs its missing path.
- Limit: an x64 daemon with arm64 Node tries only the daemon's architecture.
- No automated test drives the Windows resolver through `Supervisor::program` (the rig replaces the program); X2a-2's real-host check covers that wiring.
- Project-local, pnpm, bun, Volta, and Scoop installs are off the main path; the lookup error names what was tried.

mvp §2.7 "Env scrub" and §4 "Deferred", `docs/design/supervisor.md` "Program" and "Environment", `docs/design/hook-ingest.md` row 14, and `docs/design/x1-codex-adapter.md` §5 point here.
