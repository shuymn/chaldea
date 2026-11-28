// The composer of the selected thread (docs/design/w2-composer.md §2.1): a `<form>` with a
// visible label, a plain `<textarea>` (invariant 4), and a submit button. Enter follows
// keys.ts; the composing flag and the last `compositionend` reset on blur and on a thread
// switch (the parent keys this component by thread). The draft lives in the command state;
// the textarea is uncontrolled: it starts from the thread's stored draft, the browser owns
// its text, and every edit is recorded into the draft. The only write to it is the clear on
// `queued` (§2.1), so a render never puts the stored draft back over an edit whose input
// event has not run yet.

import { useId, useLayoutEffect, useRef } from "react";

import { canSend, lockReason, slots } from "../commands/controls";
import { INVALID_TEXT } from "../commands/messages";
import { busy, type CmdState, draftOf } from "../commands/reducer";
import type { State } from "../sync/state";
import { CommandLine } from "./CommandLine";
import { decide } from "./keys";
import type { Ops } from "./ops";

const finePointer = () => typeof matchMedia === "function" && matchMedia("(pointer: fine)").matches;

export function Composer(props: { state: State; cmds: CmdState; thread: string; ops: Ops }) {
  const { state, cmds, thread, ops } = props;
  const id = useId();
  const composing = useRef(false);
  const lastEnd = useRef<number | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const draft = draftOf(cmds, thread);
  // The text the textarea starts from: the stored draft at mount.
  const initial = useRef(draft.text).current;
  const invalid = cmds.invalid[thread];
  const slot = slots.send(thread);
  const lock = lockReason(state, thread);
  const sendable = canSend(state, thread) && !busy(cmds, slot);
  const reset = () => {
    composing.current = false;
    lastEnd.current = null;
  };
  // The queued clear (§2.1), applied to the textarea only while it still holds the submitted
  // text; during a composition it waits for `compositionend`, and is dropped if the draft
  // moved on by then.
  const revision = useRef(draft.revision);
  const deferred = useRef<{ revision: number; text: string } | null>(null);
  const clear = (text: string) => {
    const el = box.current;
    if (el !== null && el.value === text) el.value = "";
  };
  const sent = cmds.slots[slot];
  useLayoutEffect(() => {
    revision.current = draft.revision;
    deferred.current = null;
    // The reducer's clear: the draft emptied one revision after the submitted one, by its reply.
    if (sent?.text == null || sent.revision === null || sent.phase !== "settled") return;
    if (draft.text !== "" || draft.revision !== sent.revision + 1) return;
    if (composing.current) deferred.current = { revision: draft.revision, text: sent.text };
    else clear(sent.text);
    // Runs once per draft revision: the clear is that revision's.
  }, [draft.revision]);
  return (
    <form
      ref={form}
      className="composer flex flex-col gap-2 px-3 pb-3"
      aria-label="Composer"
      onSubmit={(e) => {
        e.preventDefault();
        // An edit whose input event has not run yet is recorded first: the send takes the
        // text shown.
        const el = box.current;
        if (el !== null && el.value !== draft.text) ops.edit(thread, el.value);
        // Ctrl+Enter submits even with the button disabled: a held slot or a lock is refused
        // in the reducer, which posts nothing and says why (a notice).
        ops.send(thread);
      }}
    >
      <label id={`${id}-label`} htmlFor={`${id}-text`} className="font-semibold">
        Message
      </label>
      <textarea
        ref={box}
        id={`${id}-text`}
        className="composer-text"
        rows={2}
        defaultValue={initial}
        aria-invalid={invalid !== undefined ? true : undefined}
        aria-describedby={`${id}-hint${invalid !== undefined ? ` ${id}-error` : ""}`}
        onChange={(e) => ops.edit(thread, e.target.value)}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={(e) => {
          composing.current = false;
          lastEnd.current = e.nativeEvent.timeStamp;
          const d = deferred.current;
          deferred.current = null;
          if (d !== null && d.revision === revision.current) clear(d.text);
        }}
        onBlur={reset}
        onKeyDown={(e) => {
          const n = e.nativeEvent;
          const d = decide({
            key: n.key,
            repeat: n.repeat,
            shift: n.shiftKey,
            ctrlOrMeta: n.ctrlKey || n.metaKey,
            isComposing: n.isComposing,
            keyCode: n.keyCode,
            composingFlag: composing.current,
            timeStamp: n.timeStamp,
            lastCompositionEnd: lastEnd.current,
            finePointer: finePointer(),
          });
          if (d === "submit") {
            e.preventDefault();
            form.current?.requestSubmit();
          } else if (d === "ignore") {
            e.preventDefault();
          }
        }}
      />
      <p id={`${id}-hint`} className="text-sm">
        {lock ?? "Enter sends on a desktop pointer, Ctrl or Cmd+Enter anywhere; Shift+Enter adds a line."}
      </p>
      {invalid !== undefined && (
        <p id={`${id}-error`} className="text-sm font-semibold">
          {INVALID_TEXT[invalid]}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className="control" disabled={!sendable}>
          Send
        </button>
      </div>
      <CommandLine state={state} cmds={cmds} slot={slot} ops={ops} />
    </form>
  );
}
