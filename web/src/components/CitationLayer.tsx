import { Popover } from "@base-ui/react/popover";
import { Quote as QuoteMark } from "lucide-react";
import { useEffect, useRef, useSyncExternalStore } from "react";

import { quoteAnchor, type Editing } from "../cite/citations";
import { useCitations } from "../cite/context";
import { useDaemonState } from "../client/context";
import { useMobile } from "../host/posture";
import { quoteChipsOf, readMessage, sessionDraftKey } from "../state/message";
import type { QuoteChip } from "../state/protocol";
import { CiteEditor } from "./CiteEditor";

function CiteTrigger() {
  const citations = useCitations();
  const { picked } = useSyncExternalStore(citations.subscribe, citations.getState);
  return (
    <Popover.Root open={picked !== null} onOpenChange={(open) => !open && citations.dismiss()}>
      <Popover.Portal>
        <Popover.Positioner
          className="floating"
          side="top"
          align="start"
          sideOffset={6}
          anchor={picked && quoteAnchor(picked.source, picked.quote)}
        >
          <Popover.Popup
            className="menu cite-trigger"
            aria-label="Selection"
            initialFocus={false}
            finalFocus={false}
          >
            <button
              type="button"
              className="menu-item"
              onPointerDown={(event) => event.preventDefault()}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => citations.cite()}
            >
              <QuoteMark size={12} aria-hidden />
              Cite
            </button>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function CitePopover({ chip, source }: { chip: QuoteChip; source: Editing["source"] }) {
  const citations = useCitations();
  const input = useRef<HTMLTextAreaElement>(null);
  const anchor = source
    ? quoteAnchor(source, chip.quote)
    : () => document.querySelector(`[data-quote-chip="${CSS.escape(chip.id)}"]`);
  return (
    <Popover.Root open onOpenChange={(open) => !open && citations.close(false)}>
      <Popover.Portal>
        <Popover.Positioner
          className="floating"
          side={source ? "bottom" : "top"}
          align="start"
          sideOffset={6}
          anchor={anchor}
        >
          <Popover.Popup
            className="cite-popover"
            aria-label="Citation"
            initialFocus={input}
            finalFocus={false}
          >
            <CiteEditor
              chip={chip}
              input={input}
              onDone={() => citations.close(true)}
              onRemove={() => citations.remove()}
            />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function useEditedChip(editing: Editing | null): QuoteChip | null | undefined {
  return useDaemonState(
    ({ drafts }) =>
      editing &&
      quoteChipsOf(readMessage(drafts[sessionDraftKey(editing.sessionId)])).find(
        ({ id }) => id === editing.chipId,
      ),
  );
}

export function CitationLayer() {
  const citations = useCitations();
  const mobile = useMobile();
  const { editing } = useSyncExternalStore(citations.subscribe, citations.getState);
  const chip = useEditedChip(editing);

  useEffect(() => citations.watch(document), [citations]);
  useEffect(() => citations.follow(), [citations]);

  return (
    !mobile && (
      <>
        <CiteTrigger />
        {editing && chip && <CitePopover key={chip.id} chip={chip} source={editing.source} />}
      </>
    )
  );
}
