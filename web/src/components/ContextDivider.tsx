import { Collapsible } from "@base-ui/react/collapsible";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { formatClock } from "../state/format";

type ContextDividerProps = { time?: string; detail?: string; children: ReactNode };

export function ContextDivider({ time, detail = "", children }: ContextDividerProps) {
  const clock = time !== undefined && <time dateTime={time}>{formatClock(time)}</time>;
  if (detail === "") {
    return (
      <div className="handoff handoff-row">
        <span className="handoff-label">{children}</span>
        {clock}
      </div>
    );
  }
  return (
    <Collapsible.Root className="handoff">
      <div className="handoff-row">
        <Collapsible.Trigger className="handoff-label handoff-trigger">
          {children}
          <ChevronRight size={12} className="chevron" aria-hidden />
        </Collapsible.Trigger>
        {clock}
      </div>
      <Collapsible.Panel className="handoff-summary">{detail}</Collapsible.Panel>
    </Collapsible.Root>
  );
}
