---
name: chaldea-role
description: Work as a named role whose memory lives in `roles/<name>/`. Use when a prompt is "<name>, continue", or an instruction names a role to start or work as.
---

# Chaldea Role

A role is a job the owner keeps delegating to, across threads and days. Its memory is the files in `roles/<name>/` at the repository root; the daemon keeps only the thread's name. You may be a fresh thread with no recollection: the files are the whole handoff.

## Start of every turn

1. Read `roles/<name>/brief.md` (what the role is for, its limits) and `roles/<name>/state.md` (where the work stands, pending decisions). On a first start, create `state.md` from the prompt's instruction.
2. If the prompt is an answer `<id>: <label>`, match it to the pending decision `<id>` in `state.md`, record the answer there, and carry on from it. If the label is not one of that decision's options, report the decision again (below) and end the turn.
3. If the prompt is "<name>, continue" and `state.md` lists a pending decision, report that decision again (below) with the same id, question, and every option from `state.md`, and end the turn: the owner has not answered it yet.

## End of every turn

1. Write `state.md` with your file tools, so a new thread can pick up from it alone: what is done, what is next, and each pending decision with its id, question, and options.
2. Report exactly one of these, as a standalone `chaldea task set …` shell call (one command on its own, so the owner's allow rule covers it and no permission card opens):
   - **A pending owner decision:** `chaldea task set blocked --summary "<id>: <question> Options: <option>, <option>."`, then end the turn. The summary carries the question and every option, so the owner can answer from it alone. Each option starts with a short label, distinct from the others, with no spaces, `/`, `,`, `(`, or `（`; either every option is a bare label or every option is a label, `: `, and a description; no option contains `, `. The id is `D-` and four hex digits you choose yourself, written directly with no command, and unused in `state.md`. The owner answers with a prompt `<id>: <label>`. This report is your only channel to the owner: a question tool (such as `AskUserQuestion`) blocks the terminal where the owner never sees it.
   - **The asked work ended:** `chaldea task set completed --summary "<one line>"`.
   - **The asked work cannot end:** `chaldea task set failed --summary "<why>"`.

The summary is at most 4 KiB; longer detail stays in `state.md` and the repository.

## Owner's setup (once per repository)

- Copy this directory to `.claude/skills/chaldea-role/` in the repository (or `~/.claude/skills/chaldea-role/` for every repository), and add one line to the repository's `CLAUDE.md`: "Roles live in `roles/<name>/`; follow the `chaldea-role` skill."
- In the repository's `.claude/settings.json`, allow `chaldea task set` and writes under `roles/`, so the role reports and records without a permission card. When Claude Code runs it through its PowerShell tool (as on Windows), also allow `PowerShell(chaldea task set:*)` beside `Bash(chaldea task set:*)`.
- Put `skills/chaldea-role/` on `PATH` for `role-continue` and `role-send` (POSIX `sh`; need `jq`, and `chaldea` for a local role or `ssh`, `sftp`, and `uuidgen` for a remote one).
- For a role owned by another host, add `<name> <[user@]host> <sh|powershell>` (an ssh alias for IPv6 or ports; the login shell last) to `${XDG_CONFIG_HOME:-$HOME/.config}/chaldea-role/hosts`; without a line the role runs locally. Both scripts then run that host's `chaldea` over `ssh` and stage the prompt with `sftp` (batch mode, known host key, `chaldea` on the login's `PATH`, its daemon running; on Windows, one started over `ssh` can outlive that session). Follow up on such a role with `role-send <name> <text>` or an `ssh` line a script printed; on a `powershell` host, put added flags such as `--launch <id>` inside the quoted remote command, before `; if ($LASTEXITCODE`.
- For a remote role, exit 1 before the write means nothing was sent, and a printed result keeps the remote `chaldea`'s status. Exit 4 means the outcome is unknown: run the printed rerun line exactly (it replays the same command id; never send a new prompt instead). Keep `chaldea-prompt-<id>.txt` in the remote login directory while the outcome stays unknown (the rerun exits 4 or prints no complete result), and delete it only after a complete result (exit 0, or exit 1 with result JSON). After `unknown_after_crash`, read `inspect` instead. On any other exit once the write may have run, read `inspect` on that host first.
- Write `roles/<name>/brief.md`. Start the role with `role-continue <name> --agent <agent> --cwd <repository> --prompt "<name>, start: <instruction>"`; afterwards `role-continue <name>` alone starts a new thread with the last thread's agent and path and the prompt "<name>, continue". It refuses while a thread of the name is live, naming it (for an exit whose end is unconfirmed, with the `chaldea stop <thread> --assume-dead` preview).
- After each prompt, run the wait the script printed: `chaldea wait <thread> --until task --input <input>`, or its `ssh` line for a remote role. Run a wait only after the original command or the exact rerun exits 0 with an input id; after exit 4, fill the printed template's `<thread_id>` and `<input_id>` with the ids from that successful run. A rejected send or failed spawn can print an input id with exit 1: no wait then. Locally, `role-send <name> <text>` runs `chaldea send @<name>` and prints no wait: use the thread `send` printed for `@<name>` and its `input_id`. Keep one prompt outstanding:
  - Exit 0 with `task_summary`: the role's report.
  - Exit 0 without it: the thread needs you (an open card or attention). Look with `chaldea inspect <thread>`, resolve it, then wait again on the same input.
  - Exit 4: a timeout. Wait again on the same input before the next prompt.
  - Exit 1: the wait could not read the thread's state, or the launch exited.
