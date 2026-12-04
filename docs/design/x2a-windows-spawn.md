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

It checks file existence only, parsing neither shim nor JavaScript, and lives beside `find_program` in `crates/pty-runtime/src/host/mod.rs`; `Supervisor::program` calls it for Codex.

| Option | Launch pid | Ancestry binding (X1 prerequisite) | Wrapper rule |
|---|---|---|---|
| **A. Resolve (adopted)** | `codex.exe` | kept | no `.cmd` reaches `CreateProcessW` |
| B. Native exe on `PATH` as a prerequisite | `codex.exe` | kept | kept; every npm user edits `PATH` |
| C. Run `node codex.js` | `node.exe` | lost: `codex.exe` lies between emitter and launch, so `foreign_session` (mvp CL-17) | the non-pid-keeping launcher of mvp §4 "Deferred" |

**D3. Keep the spawn cause.** `ops.rs:179` and `:208-209` drop the `SpawnError`.
- `SpawnResult` and `ResumeResult` gain `cause: Option<SpawnCause>`: `{ kind: not_found | permission_denied | setup | started_then_failed | no_program | shutting_down, stage, message, program }`.
- `message` is the `io::Error` text (fixed backend strings or OS text); `program` is `argv[0]` only, since Codex's argv carries the prompt.
- The daemon logs one `warn` line with the launch id and these fields. Neither carries environment entries, `argv[1..]`, or tokens.
- `launch_exited` is unchanged. The cause lives in the command receipt, so a retry replays it.
- The CLI prints `the agent's program could not be started: <kind>: <message> (<program>)`.

## 2. Acceptance criteria

These run on a real Windows host, through the CLI, against a daemon started by a plain `chaldea daemon start` from PowerShell.

| ID | Criterion | Check |
|---|---|---|
| X2a-1 | When the daemon environment holds `=`-prefixed entries, `spawn --agent claude` shall answer `started`, and the child shall have every other daemon variable and no `=`-prefixed key. | The PEB environment key names of the daemon and of `claude.exe` |
| X2a-2 | Where Codex is installed only by npm, `spawn --agent codex` shall start `…\vendor\<triple>\bin\codex.exe` at the launch pid. | The `Win32_Process` command line of the launch pid |
| X2a-3 | Where a `codex.exe` precedes the npm directory on `PATH`, the spawn shall start it. | Same, with a copy placed earlier |
| X2a-4 | If the package's native binary is missing, then `spawn` shall answer `spawn_failed` with `cause.kind` `not_found` naming the path, and create no process. | A scratch npm-like prefix without `vendor` |
| X2a-5 | If a spawn fails, then the reply and the log shall state kind, stage, message, and program, and contain no environment value, prompt, or token. | X2a-4 with a sentinel prompt and a sentinel variable |

## 3. Tests

- **D1:** `launch.rs` unit tests (`=C:`, `=ExitCode`, `=::` dropped on Windows; macOS unchanged); a Windows `supervisor_e2e` spawn of FakeCli with `=C:` in `SupervisorConfig.env`.
- **D2:** `host` tests over temp-dir layouts: nested alias, fallback, `PATH` order, missing binary, no fall-through.
- **D3:** supervisor tests (no program, `NotFound`, injected `CreateProcess` fault) checking `cause`, the log line, and absent sentinels; CLI output; contract export.

## 4. Risks

| Risk | Response |
|---|---|
| A later Codex moves the binary | `not_found` names the path; the resolver mirrors `codex.js`. |
| pnpm, bun, Volta, Scoop installs | Off the main path; the cause names what was found. |
| `codex.js` also sets `CODEX_MANAGED_BY_NPM` and `CODEX_MANAGED_PACKAGE_ROOT`; A does not | Codex's update hint may differ (open). |
| x64 daemon on arm64 | Only the daemon's triple is tried. |

On merge, X2a updates mvp §4 "Deferred" (PR 14 resolution), `docs/design/supervisor.md` "Program", `docs/design/hook-ingest.md` row 14, and `docs/design/x1-codex-adapter.md` §5.
