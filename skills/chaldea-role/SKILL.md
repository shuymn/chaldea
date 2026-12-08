---
name: chaldea-role
description: Work as a named role whose memory lives in `roles/<name>/`. Use when a prompt is "<name>, continue" or names a role to start or work as.
---

# Chaldea Role

A role is a job the owner keeps delegating to, across threads and days. Its memory is the files in `roles/<name>/` at the repository root; the daemon keeps only the role's name. You may be a fresh thread with no recollection: the files are the whole handoff.

## Start of every turn

1. Read `roles/<name>/brief.md` (what the role is for, its limits) and `roles/<name>/state.md` (where the work stands, pending decisions). On a first start, create `state.md` from the prompt's instruction.
2. If the prompt is an answer `<id>: <option>`, match it to the pending decision `<id>` in `state.md`, record the answer there, and carry on from it.
3. If the prompt is "<name>, continue" and `state.md` lists a pending decision, report it again (below) under its saved id and end the turn: the owner has not answered it yet.

## End of every turn

Before ending a turn, write `state.md` so a new thread can pick up from it alone: what is done, what is next, and each pending decision with its id, question, and options. Then report exactly one of:

- **A pending owner decision:** use its id from `state.md`, or, for a new decision only, assign a new id `D-<4 hex digits>` and record it there; run `chaldea task set blocked --summary "<id>: <question>"`, and end the turn. The owner answers with a prompt `<id>: <option>`. Ask the owner only this way, through `task set`; a question tool (such as `AskUserQuestion`) blocks the terminal and the owner never sees it.
- **The asked work ended:** `chaldea task set completed --summary "<one line>"`, or `chaldea task set failed --summary "<why>"`.

The summary is at most 4 KiB; longer detail stays in `state.md` and the repository.

## Owner's setup (once per repository)

- Copy this skill to `.claude/skills/chaldea-role/SKILL.md` in the repository (or `~/.claude/skills/chaldea-role/` for every repository), and add one line to the repository's `CLAUDE.md`: "Roles live in `roles/<name>/`; follow the `chaldea-role` skill."
- Allow `chaldea task set` and writes under `roles/` in the project's `.claude/settings.json`, so the role reports and records without a permission card.
- Write `roles/<name>/brief.md`. Start the role with `chaldea role continue <name> --agent <agent> --cwd <repository> --prompt "<name>, start: <instruction>"`; afterwards `chaldea role continue <name>` sends "<name>, continue". After each prompt, `chaldea wait <thread> --until task --input <input_id>`, with the `input_id` that `role continue` or `send` printed, returns the report made after it in `task_summary`. Keep one prompt to the role outstanding at a time, since a report counts for whichever prompt came before it: send the next only after that wait returned a report. An exit 0 without `task_summary` is no report: the thread needs you (attention or an open permission card); look at it with `chaldea inspect <thread>`. After that, or after a timeout (exit 4), resolve the interruption and wait again on the same `input_id` before sending the next prompt.
