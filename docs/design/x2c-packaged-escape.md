# X2c: Packaged-App Escape from the Launch Job (main path)

On a real Windows 11 host, mvp P-3 failed with Claude Code 2.1.332: the stop answered `confirmed_within_deadline: true`, and 5 s later the PowerShell 7 Claude's shell tool started through a member `cmd.exe` was alive. X2c makes a Windows stop end such processes.

## 1. Cause

A process created from a packaged (MSIX) executable is placed by Windows, at creation, in another job and outside the creator's, although Chaldea's job sets only `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (`crates/pty-runtime/src/windows/sys.rs:155-176`) and admits no breakaway (pty-windows D5). A probe's job with that limit held a child from creation, which started the target:

- `pwsh` through its alias (from `CreateProcessW`, `cmd /c`, Windows PowerShell 5) or its real path under `C:\Program Files\WindowsApps\…`, and `winget`: each was in another job with its package identity, reported the member as parent with a later creation time, survived the job's close, and ended by `TerminateProcess` on a handle. Created suspended, it was already outside.
- `AssignProcessToJobObject` on it failed (`ERROR_ACCESS_DENIED`); a child it started was in no job.
- `PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY` on the child (every flag combination) changed nothing; `UpdateProcThreadAttribute` documents it as "relevant only to win32 applications that have been converted to UWP packages by using the Desktop Bridge".

So pty-windows §2.5 "a process created by a member is a member" (W11) fails here, and the proof (`windows/kill.rs:317`) counts only the job and `extra`.

## 2. Decisions

**D1. The Windows kill engine walks the process list.** In the Windows backend behind `PtyChild::kill_tree` (`windows/child.rs:87-110`); `JobOs` gains `snapshot()`, one `sys::process_snapshot()` (`sys.rs:611`). FakePty, macOS, and `PtyRuntime` are unchanged.

*Parents.* Every walk's parents: the leader (the handle `WindowsChild` keeps), the job's current members (each opened, membership and creation time read on that handle, held for the call), and every *found* process in `KillState.held` from this or an earlier call (entries tagged found). Nothing else is kept across calls.

*A walk.* One snapshot, drained whatever the row order: a row is a candidate when its `ppid` is a parent's pid and it is not a parent; an accepted candidate is a parent for the rest of the walk. Reserved pids (0, 4, the daemon's) are skipped. Each candidate is opened as `open_verified` does (`kill.rs:141`, query-and-wait on `ERROR_ACCESS_DENIED`); one second snapshot serves all of them. A candidate is ignored when it is in Chaldea's job, its creation time is not strictly after its parent's (equal is not a descendant), or the second snapshot does not report the same parent; it is gone when its open fails with `ERROR_INVALID_PARAMETER` or it is missing from the second snapshot. Otherwise it is found: its handle joins `held`, which termination reaches (`kill.rs:534`).

*Where.* (1) The opening check (`kill.rs:409`) walks before it may return `AlreadyDead`. (2) One pre-kill walk before `terminate_job` (`:414`), no loop, so termination is never starved. (3) One walk per proof round (`:421`); a find is progress. Every native call, each Toolhelp call included, checks `expired()` first (pty-windows §2.5 clock rules).

*Proof.* `tree_dead: true` needs, besides today's rule, a successful walk started after the job count read 0 and the leader and every held process were seen signalled, finding nothing new. Members counted out have stopped (pty-windows §2.5 "Bound") and ended processes create nothing, so that walk sees every live reported child. `proved_at` is read when it completes. A found handle seen signalled is skipped by `terminate()` and released only after such a walk.

*Fail closed* (`tree_dead: false`, method `windows_job_incomplete`) for: a failed snapshot; a failed member list, or a listed member whose membership or creation time cannot be read while it is not gone; a found process opened without terminate rights, or one not seen signalled by the deadline (`TerminateProcess` is asynchronous). An unsignalled found process is a survivor through `held`.

**D2. The guarantee is verified reported ancestry.** A row's `ppid` is the pid Windows reports as its parent, never updated (`sys.rs:602`). A held parent's pid names it from its creation on, so a candidate created strictly later that reports it is its reported child; one created earlier belongs to an older owner of the pid. The second snapshot, taken while the candidate's handle reserves its pid, reads the opened process's reported parent. Termination goes through that handle only. Nothing is terminated that is not a verified reported descendant of the leader or a member, under valid creation-time ordering (§6).

**D3. Reports.** `KillReport` gains `outside: Vec<ProcessIdentity>`, this call's found processes (one per pid), empty on macOS and FakePty. It is log-only, in the `kill call` line (`daemon/src/supervisor/ops.rs:880`); a survivor among them already reaches `close` evidence as `unresolved` (`ops.rs:695`). Replies, events, and evidence schema are unchanged. The 5 s rule and its outcomes apply unchanged (`docs/design/supervisor.md` §2.3 Stop step 5, L-9): a proof whose `proved_at` is at or before `RequestStart` + 5 s is exit 0, an accepted later one exit 4, none by the kill's submission + 12 s exit 1.

**D4. Crash recovery is unchanged.** After a crash no old parent is held, so no walk is safe; outside-job processes without a usable recorded identity stay P-18's exception, `unrecorded_job_and_outside_job` (`docs/design/supervisor-recovery.md` RD9, L-2). Found processes are not persisted.

*Rejected:* continuous scanning (serves only orphans and crash recovery, off the main path); assigning found descendants to the job (refused); a documented limit (the stop would report confirmed over a survivor); the desktop app policy (§1); a pre-kill fixed-point loop (can starve `terminate_job`).

## 3. Acceptance criteria

| ID | Criterion | Check |
|---|---|---|
| X2c-1 | When a stop is run for a Windows launch whose leader or member started a process Windows placed outside the job, the stop shall end it and its live reported descendants, and be confirmed only by a clean walk after all ended. | Unit: synthetic `JobOs` (member → outside child → no-job grandchild); real host: P-3 |
| X2c-2 | If the leader has exited and the job is empty while an outside child of the leader lives, then the opening check shall not report `AlreadyDead`. | Unit |
| X2c-3 | If a snapshot or the member list fails, a member is unreadable, or a found process cannot be terminated or never signals, then the call shall report `tree_dead: false`, `windows_job_incomplete`. | Unit, each injected; `TerminateProcess` succeeding with no signal |
| X2c-4 | If a candidate is in the job, not created strictly after its parent (equal included), reported with another parent by the second snapshot, or gone mid-walk, then the kill shall not terminate it nor count it a survivor. | Unit; real host: P-3's unrelated witness |
| X2c-5 | When a call finds a process and ends without proof, a later call shall walk from it. | Unit: a failed scan, then an empty-job close |
| X2c-6 | While the job holds every descendant, reports shall equal today's apart from an empty `outside`. | Existing `windows/kill.rs` units; Windows CI tree-kill tests (CL-16) |

**Real-host check (P-3, Claude).** Store PowerShell 7; a Claude thread with a project MCP sleeper whose shell tool runs `pwsh -NoProfile -Command Start-Sleep 600` in the background; an unrelated sleep. Before the stop, attest the `pwsh`'s package identity, its parent's membership, and that it is outside the job; then record the reply (`confirmed_within_deadline: true`, exit 0), `outside`, and after 5 s every tree witness gone, the unrelated one alive. Repeat once with Codex.

## 4. Tests

- **Engine units** (`windows/kill.rs`, every OS), with scripted snapshots: X2c-1 to X2c-5, the clock rules (no call at or after the deadline), and busy and expired paths taking no snapshot.
- **Windows CI** (`windows/tests.rs`): `snapshot()` over a real FakeCli tree; its stop finds nothing (X2c-6); an unrelated process survives.
- **The escape itself** needs a packaged executable: `windows-latest` installs `pwsh` from an MSI, and its `winget` has no sleeper mode. It is tested through injected snapshots; the real case is the real-host check.

## 5. Invariants kept

State only from explicit events (the walk is kill evidence); OS differences in `crates/pty-runtime`; termination only through the job and self-verified handles; no breakaway (D5), process, or command added.

## 6. Risks and limits

- **Late creation:** a member created after the pre-kill pass's member list that starts a packaged process before termination reaches it is no parent; that process survives unreported.
- **Orphans:** a process whose parent ended before any walk held it reports a parent no handle reserves; it is not taken.
- **Reported parent:** a creator can set another reported parent (`PROC_THREAD_ATTRIBUTE_PARENT_PROCESS`): a process reporting a launch process is treated as its descendant; one a member created under another parent is missed.
- **Clock rollback:** creation times are wall-clock UTC; after a step back, an old child of a pid's previous owner can look newer than the parent.

## 7. Documents to update with the implementation

- `docs/architecture.md:71` (the cause, verified) and §6's test inventory.
- `docs/design/pty-windows.md` lines 45, 213, 542, 583 (D4), §2.5's guarantee, outside-the-guarantee, and steps, and §3.
- `docs/design/pty-runtime.md` §2.1 `KillReport`; `docs/design/supervisor.md` §2.3 Stop step 4 (the `outside` log field). mvp P-3: unchanged.
