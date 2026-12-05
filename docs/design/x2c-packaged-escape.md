# X2c: Packaged-App Escape from the Launch Job (main path)

On a real Windows 11 host, mvp P-3 failed with Claude Code 2.1.332: `chaldea stop` answered `confirmed_within_deadline: true`, and 5 s later the PowerShell 7 that Claude's shell tool started through a member `cmd.exe` was alive. X2c makes a Windows stop end such processes.

## 1. Cause

A process created from a packaged (MSIX) executable is placed by Windows, at creation, in another job and outside the creator's job, even though Chaldea's job sets only `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (`crates/pty-runtime/src/windows/sys.rs:155-176`) and admits no breakaway (pty-windows D5). A probe created a job with that limit, started a child in it from creation (`PROC_THREAD_ATTRIBUTE_JOB_LIST`), and had the child start the target:

- `pwsh` through its App Execution Alias (from `CreateProcessW`, `cmd /c`, and Windows PowerShell 5) and through its real image path under `C:\Program Files\WindowsApps\…`: every run was in another job, not Chaldea's, carried the package's full name, reported the creating member as parent with a later creation time, survived the job's close, and ended by `TerminateProcess` on a handle.
- `winget` (App Installer) behaved the same. Created suspended, the target was outside before it ran: placement at creation, not a breakaway.
- `AssignProcessToJobObject` on the target failed with `ERROR_ACCESS_DENIED`; a child the packaged `pwsh` started was in no job.
- `PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY` on the job's child, with `PROCESS_CREATION_DESKTOP_APP_BREAKAWAY_DISABLE_PROCESS_TREE`, `…_OVERRIDE`, both, or `…_ENABLE_PROCESS_TREE`, changed nothing; Microsoft documents it as "relevant only to win32 applications that have been converted to UWP packages by using the Desktop Bridge" (`UpdateProcThreadAttribute`).

So pty-windows §2.5 "a process created by a member is a member" (W11) fails for packaged executables, and the proof (`windows/kill.rs:317`) counts only the job and `extra`.

## 2. Decisions

**D1. The Windows kill engine walks the process list from the job.** In `crates/pty-runtime`'s Windows backend, behind `PtyChild::kill_tree` (`backend.rs:143`, `windows/child.rs:87-110`). `JobOs` gains one call, `snapshot()`: one `sys::process_snapshot()` (`sys.rs:611`), rows `(pid, ppid)`. FakePty, the macOS backend, and the `PtyRuntime` trait are unchanged.

*Roots.* The leader, and each job member listed by `list_members` (`kill.rs:205`) and confirmed by `member_identity` (`kill.rs:176`), its handle kept until the call returns; each root's creation time is read on its own handle.

*A walk.* One snapshot; a row is a candidate when its `ppid` is the pid of a root or a found process, and it is not one already. Each candidate is opened (`PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE`) and accepted only when, on that handle, `IsProcessInJob(h, job)` is false (a member is the job's), its creation time is later than its parent's, and a second snapshot taken after the open still names that parent. An accepted process is *found*: its handle joins `held` (pty-windows §2.5 "What persists"), so termination and the proof's waits cover it unchanged, except that a found handle seen signalled is released only after a later walk.

*When.* New step 3a, between the opening check (`kill.rs:409`) and termination (`:414`): walks until one finds nothing new. Then one walk per proof round (`:421`), after the extras pass; a find is progress.

*Proof.* `tree_dead: true` additionally needs a walk that started after the leader, every root, and every found process were seen signalled, and that found nothing new. Since an ended process creates nothing, that walk sees every live child the tree created.

*Fail closed.* Walking from held members keeps `ppid` trustworthy (after termination a dead member's pid can be reused). A failed snapshot, or a candidate not openable with terminate rights or not verifiable, leaves no proof: its pid is a survivor, `tree_dead: false`.

**D2. Pid reuse and the unrelated-process guarantee.** A row's `ppid` is its creator's pid, never updated (`sys.rs:602`). The parent's handle is held from before the walk, so its pid names it for the whole time after its creation; a candidate created later, with that `ppid`, was created by it. A candidate created earlier was created by an older process with that pid and is rejected. A candidate's own pid could be reused between snapshot and open; the second snapshot, taken while the handle reserves it, reads the opened process's `ppid`. Termination goes through that handle only, as for an extra (§2.5 "Extras"). Nothing outside the descendant chain of the leader and the members is opened for termination.

**D3. Reports.** `KillReport` gains `outside: Vec<ProcessIdentity>`, the processes this call found (one per pid), empty on macOS and FakePty (`unix/kill.rs`, `fake.rs`). An unsignalled found process is a survivor through `held`, so a non-proving report already lists it, and `close` evidence names it `unresolved` (`daemon/src/supervisor/ops.rs:695`). The kill task's `kill call` log line (`ops.rs:880`) adds `outside`. Replies, events, and the evidence schema are unchanged; `confirmed_within_deadline` (`docs/design/supervisor.md` §2.3 Stop step 5, L-9) now also needs every found process seen dead by `proved_at`.

**D4. Crash recovery is unchanged.** After a crash no old member is held, so no walk is safe; outside-job processes without a recorded identity are already P-18's exception, `unrecorded_job_and_outside_job` (`docs/design/supervisor-recovery.md` RD9, L-2). Found processes are not persisted.

*Rejected:* continuous scanning (serves only orphans and crash recovery, off the main path, at a cost on every launch); assigning found descendants to the job (the packaged process refuses, so the walk is needed anyway); a documented limit (the stop would keep reporting confirmed over a survivor); the desktop app policy (no effect, §1).

## 3. Acceptance criteria

| ID | Criterion | Check |
|---|---|---|
| X2c-1 | When a stop is run for a Windows launch whose job member started a process that Windows placed outside the job, the stop shall end that process and its live descendants, and `confirmed_within_deadline` shall be true only if each was seen ended by `proved_at`. | Unit: synthetic `JobOs` (member → outside child → no-job grandchild). Real host: P-3 below |
| X2c-2 | If a snapshot fails, or a candidate cannot be opened with terminate rights or verified, then the call shall report `tree_dead: false` with that pid among the survivors. | Unit, each failure injected |
| X2c-3 | If a row's creation time is not later than its parent's, its `ppid` names no root or found process, or the second snapshot names another parent, then the kill shall not terminate it. | Unit: reused pid, unrelated row, reparented row; real host: P-3's unrelated witness |
| X2c-4 | When a found process creates a child before it ends, the call shall prove death only after a walk started after every root and found process ended. | Unit: scripted clock and snapshots |
| X2c-5 | While a launch's job holds every descendant, the kill shall find nothing outside it, and its reports shall equal today's apart from an empty `outside`. | Existing `windows/kill.rs` units; Windows CI tree-kill tests (CL-16) |

**Real-host check (P-3, Claude).** PowerShell 7 Store package installed; a Claude thread with a project MCP sleeper whose shell tool runs `pwsh -NoProfile -Command Start-Sleep 600` in the background; an unrelated sleep as witness. Record the tree (pid, ppid, creation time, `IsProcessInJob`) before the stop, the reply (`confirmed_within_deadline: true`, exit 0), the `kill call` line's `outside` naming the `pwsh`, and after 5 s every tree witness gone, the unrelated one alive. Repeat once with Codex.

## 4. Tests

- **Engine units** (`windows/kill.rs` tests, every OS): the synthetic process table gains rows and scripted snapshots; X2c-1 to X2c-4, plus the clock rules (no snapshot at or after the deadline) and the busy and expired paths, which take no snapshot.
- **Windows CI** (`windows/tests.rs`): `snapshot()` over a real FakeCli tree (rows, `ppid`, creation order); its stop finds nothing (X2c-5); an unrelated test process survives.
- **The escape itself** needs a packaged executable, which `windows-latest` is not known to have (`PROC_THREAD_ATTRIBUTE_PARENT_PROCESS` inherits that parent's job; `Win32_Process.Create` gives an unrelated parent; no breakaway). It is tested through the injected snapshot; the real case is the real-host check.

## 5. Invariants kept

- Thread state comes only from explicit events; the walk is kill evidence.
- OS differences stay in `crates/pty-runtime`; the daemon sees one report field more.
- Termination only through the job and handles verified on themselves.
- No breakaway (D5); no new process, adapter, or command.

## 6. Risks and limits

- **Started after the last walk:** a member created after step 3a's last walk that starts a packaged process before the job's termination reaches it is not a root; that process survives unreported.
- **Orphans:** a process whose parent ended before step 3a (a member that exited) has a `ppid` no held handle reserves, so it is not taken.
- **Reported parent:** a process created with `PROC_THREAD_ATTRIBUTE_PARENT_PROCESS` naming a launch process is treated as its descendant; a member naming an outside parent is not walked.

## 7. Documents to update with the implementation

- `docs/architecture.md:71`: the cause, verified (§1).
- `docs/design/pty-windows.md` §2.5 "What the job guarantees" (the packaged exception), "Outside the guarantee" and §3 (the walk replaces "does not walk the process list"), the steps (3a, round walk, proof rule), and `KillReport.outside`.
- `docs/design/supervisor.md` §2.3 Stop step 4: the `outside` log field. mvp P-3: unchanged.
