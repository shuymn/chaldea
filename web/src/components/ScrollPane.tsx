import type { ReactNode, Ref } from "react";

type ScrollPaneProps = {
  children: ReactNode;
  className?: string;
  viewportClassName?: string;
  viewportRef?: Ref<HTMLDivElement>;
  axes?: "y" | "x" | "both";
  role?: "group";
  "aria-label"?: string;
};

const classes = (own: string, added: string | undefined) => (added ? `${own} ${added}` : own);

export function ScrollPane(props: ScrollPaneProps) {
  return (
    <div className={classes("scroll-pane", props.className)}>
      <div
        ref={props.viewportRef}
        className={classes("scroll-viewport", props.viewportClassName)}
        data-axes={props.axes ?? "y"}
        role={props.role}
        aria-label={props["aria-label"]}
      >
        <div className="scroll-content">{props.children}</div>
      </div>
    </div>
  );
}
