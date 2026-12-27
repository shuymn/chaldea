import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";

import { useCitations } from "../cite/context";
import { useBackLayer } from "../host/mobile";
import type { QuoteChip } from "../state/protocol";
import { useEditedChip } from "./CitationLayer";
import { CiteEditor } from "./CiteEditor";
import { QuoteSummary } from "./QuoteSummary";

function DockedEditor({ sessionId, chip }: { sessionId: string; chip: QuoteChip }) {
  const citations = useCitations();
  const dock = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const returnAfter = (finish: () => void) => () => {
    flushSync(finish);
    citations.resume(sessionId);
  };
  const saveAndReturn = returnAfter(() => citations.close(false));
  const leave = useRef(saveAndReturn);
  useLayoutEffect(() => {
    leave.current = saveAndReturn;
  });
  useBackLayer(true, saveAndReturn);
  useLayoutEffect(() => input.current?.focus({ preventScroll: true }), []);
  useEffect(() => {
    const press = ({ target }: PointerEvent) => {
      if (target instanceof Node && !dock.current?.contains(target)) {
        leave.current();
      }
    };
    document.addEventListener("pointerdown", press, { capture: true });
    return () => document.removeEventListener("pointerdown", press, { capture: true });
  }, []);
  return (
    <section ref={dock} className="cite-dock" aria-label="Citation">
      <CiteEditor
        chip={chip}
        input={input}
        onDone={saveAndReturn}
        onRemove={returnAfter(() => citations.remove(false))}
      />
    </section>
  );
}

export function CiteDock() {
  const citations = useCitations();
  const { picked, editing } = useSyncExternalStore(citations.subscribe, citations.getState);
  const chip = useEditedChip(editing);
  if (editing && chip) {
    return <DockedEditor key={chip.id} sessionId={editing.sessionId} chip={chip} />;
  }
  return (
    picked && (
      <section className="cite-dock" aria-label="Selection">
        <div className="cite-picked">
          <QuoteSummary quote={picked.quote} />
          <button
            type="button"
            className="button"
            data-variant="secondary"
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => citations.cite()}
          >
            Cite
          </button>
        </div>
      </section>
    )
  );
}
