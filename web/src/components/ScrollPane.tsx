import { ScrollArea } from "@earendil-works/elanor-react";
import type { ReactNode } from "react";

export function ScrollPane({ children }: { children: ReactNode }) {
  return (
    <ScrollArea.Root className="scroll-pane">
      <ScrollArea.Viewport fade>{children}</ScrollArea.Viewport>
      <ScrollArea.Scrollbar visibility="scrolling">
        <ScrollArea.Thumb />
      </ScrollArea.Scrollbar>
    </ScrollArea.Root>
  );
}
