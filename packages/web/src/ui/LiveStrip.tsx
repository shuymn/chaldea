// The live strip between the conversation and the composer: the thread's inputs from its
// copy, never from the history window, so their actions work whatever part of the history
// is shown. Open while an input is active; its height is bounded and scrolls by itself so it
// never pushes the composer off screen.

import { useEffect, useState } from "react";

import type { CmdState } from "../commands/reducer";
import { type State, threadCopy } from "../sync/state";
import { Inputs } from "./Inputs";
import type { Ops } from "./ops";

export function LiveStrip(props: { state: State; cmds: CmdState; thread: string; ops: Ops }) {
  const { state, cmds, thread, ops } = props;
  const copy = threadCopy(state, thread);
  const active = copy?.inputs.length ?? 0;
  const done = copy?.done.length ?? 0;
  const [open, setOpen] = useState(active > 0);
  useEffect(() => setOpen(active > 0), [active > 0]);
  if (active === 0 && done === 0) return null;
  return (
    <div className="live-strip border-t border-neutral-300 dark:border-neutral-700" data-live-strip="">
      <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="px-3 py-1 text-sm">
          Inputs: {active} active, {done} done
        </summary>
        <Inputs state={state} cmds={cmds} thread={thread} ops={ops} />
      </details>
    </div>
  );
}
