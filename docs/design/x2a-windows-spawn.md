# X2a: Windows Spawn (main path)

On a real Windows 11 host (Claude Code 2.1.332, npm Codex 0.172.0) every spawn ended `spawn_failed` with no cause shown. X2a fixes the three causes; the Windows Codex hook command form is the next step.

## 1. Decisions

**D1. `child_env` drops `=`-prefixed entries on Windows.** Windows keeps per-drive current directories as hidden variables (`=C:`) that every process inherits and `std::env::vars_os` returns. `child_env` (`crates/core/src/launch.rs`) copies them into `SpawnSpec.env`, and `env_block` (`windows/cmdline.rs:100`) refuses the key, so the spawn is `NeverStarted`. Next to `ENV_SCRUB`, on Windows, drop every key whose first UTF-16 unit is `=`; only `cmd.exe` reads them, and it recreates them. *Rejected:* skipping them in the backend, which treats `SpawnSpec.env` as complete and refuses invalid input (`docs/design/pty-windows.md` §2.2).

**D2. Resolve the npm shim to its native `codex.exe`** (as `docs/design/pty-windows.md` §2.2 asks of an adapter). npm's `codex.cmd`, `codex.ps1`, and `codex` in `%APPDATA%\npm` each run `node <prefix>\node_modules\@openai\codex\bin\codex.js`. On Windows `codex.js` never calls `execve` ("unsupported") and spawns the native binary as a child, found through `require.resolve("@openai/codex-win32-<arch>/package.json")` + `vendor\<triple>\bin\codex.exe`, else through `<package>\vendor\<triple>\bin\codex.exe`.

In 0.172.0 the first is a nested alias, `…\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe`; the path holds no version (one version observed on Windows).

The resolver walks `PATH` in order:
- A directory's `codex.exe` wins.
- Else a `codex.cmd` with `node_modules\@openai\codex\bin\codex.js` beside it resolves through both candidates (the daemon's triple).
- A shim whose native binary is missing is `NotFound`, with that path (D3). Resolution never falls through to a later entry.

It checks file existence only and lives beside `find_program` in `crates/pty-runtime/src/host/mod.rs`; `Supervisor::program` calls it for Codex. A shim resolution also returns the environment `codex.js` gives the binary: it removes `CODEX_MANAGED_BY_{NPM,BUN,PNPM,VITE_PLUS}` and sets `CODEX_MANAGED_BY_NPM=1` and `CODEX_MANAGED_PACKAGE_ROOT` = the package directory's real path (`realpathSync`, no verbatim prefix). `child_env` applies it after the scrub; a native `codex.exe` from `PATH` gets none.

| Option | Launch pid | Ancestry binding (X1 prerequisite) | Wrapper rule |
|---|---|---|---|
| **A. Resolve (adopted)** | `codex.exe` | kept | no `.cmd` reaches `CreateProcessW` |
| B. Native exe on `PATH` as a prerequisite | `codex.exe` | kept | kept; every npm user edits `PATH` |
| C. Run `node codex.js` | `node.exe` | lost: `codex.exe` lies between emitter and launch, so `foreign_session` (mvp CL-17) | the non-pid-keeping launcher of mvp §4 "Deferred" |

**D3. Log the spawn cause.** `ops.rs:179` and `:208-209` drop the `SpawnError`. Each `spawn_failed` now logs one `warn` line: launch id, kind (`not_found`, `permission_denied`, `setup`, `started_then_failed`, `no_program`, `shutting_down`), stage, the `io::Error` text (fixed backend strings or OS text), and `argv[0]`. The line carries no environment entry, no `argv[1..]` (Codex's argv holds the prompt), and no token. Replies, events, and CLI output are unchanged; a `cause` in `SpawnResult` was rejected as a wire change for a diagnostic.

## 2. Acceptance criteria

These run on a real Windows host, through the CLI, against a daemon started by a plain `chaldea daemon start` from PowerShell.

| ID | Criterion | Check |
|---|---|---|
| X2a-1 | When the daemon environment holds `=`-prefixed entries, `spawn --agent claude` shall answer `started`, and the child shall have every other daemon variable and no `=`-prefixed key. | PEB key names of daemon and child |
| X2a-2 | Where Codex is installed only by npm, `spawn --agent codex` shall start `…\vendor\<triple>\bin\codex.exe` at the launch pid. | Launch pid's command line |
| X2a-3 | Where a `codex.exe` precedes the npm directory on `PATH`, the spawn shall start it. | Same, with a copy placed earlier |
| X2a-4 | Where `codex.exe` was resolved from the shim, its environment shall hold `CODEX_MANAGED_BY_NPM=1` and `CODEX_MANAGED_PACKAGE_ROOT` equal to the package directory. | The PEB environment of the launch pid |
| X2a-5 | If the package's native binary is missing, then `spawn` shall answer `spawn_failed`, create no process, and the daemon log shall hold one `warn` line with kind `not_found`, the missing path, and `argv[0]`, and no environment value, prompt, or token. | Prefix without `vendor`; sentinels searched in `daemon.log` |

## 3. Tests

- **D1:** `launch.rs` unit tests (`=C:`, `=ExitCode`, `=::` dropped on Windows; macOS unchanged); a Windows `supervisor_e2e` spawn of FakeCli with `=C:` in `SupervisorConfig.env`.
- **D2:** `host` tests over temp-dir layouts: nested alias, fallback, `PATH` order, missing binary, no fall-through, the returned environment; a `launch.rs` test that it overrides inherited `CODEX_MANAGED_BY_*`.
- **D3:** supervisor tests (no program, `NotFound`, injected `CreateProcess` fault) capturing the log line: fields present, sentinels absent.

## 4. Risks

| Risk | Response |
|---|---|
| Only the 0.172.0 layout is verified | A limit. A moved binary logs `not_found` with the path. |
| `codex.js` changes the environment it sets | The mirror drifts until updated; cited above. |
| pnpm, bun, Volta, Scoop installs | Off the main path; the log names what was found. |
| x64 daemon on arm64 Windows | A limit: only the daemon's triple is tried. |

On merge, X2a updates mvp §4 "Deferred" (PR 14 resolution), `docs/design/supervisor.md` "Program", `docs/design/hook-ingest.md` row 14, and `docs/design/x1-codex-adapter.md` §5.
