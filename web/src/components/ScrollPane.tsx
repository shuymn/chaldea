import { ScrollArea } from "@earendil-works/elanor-react";
import type { ReactNode, Ref } from "react";

type ScrollPaneProps = {
  children: ReactNode;
  className?: string;
  viewportClassName?: string;
  viewportRef?: Ref<HTMLDivElement>;
  fade?: boolean;
  axes?: "y" | "x" | "both";
  role?: "group";
  "aria-label"?: string;
};

export function ScrollPane(props: ScrollPaneProps) {
  const { className, fade = false, axes = "y" } = props;
  return (
    <ScrollArea.Root className={className ? `scroll-pane ${className}` : "scroll-pane"}>
      <ScrollArea.Viewport
        ref={props.viewportRef}
        className={props.viewportClassName}
        fade={fade}
        role={props.role}
        aria-label={props["aria-label"]}
      >
        <ScrollArea.Content
          className="scroll-content"
          style={axes === "y" ? { minWidth: 0 } : undefined}
        >
          {props.children}
        </ScrollArea.Content>
      </ScrollArea.Viewport>
      {axes !== "x" && (
        <ScrollArea.Scrollbar visibility="scrolling">
          <ScrollArea.Thumb />
        </ScrollArea.Scrollbar>
      )}
      {axes !== "y" && (
        <ScrollArea.Scrollbar orientation="horizontal" visibility="scrolling">
          <ScrollArea.Thumb />
        </ScrollArea.Scrollbar>
      )}
    </ScrollArea.Root>
  );
}
