import { createElement, useLayoutEffect, useRef } from "react";

import { useDaemonState } from "../client/context";
import { paneRenderer } from "../host/panes";
import type { SlotRegistry } from "../host/slots";
import { WorkbenchContext, type OpenWorkbench } from "../host/workbench";
import { shownSession, tabId, type Tab } from "../state/workbench";
import { ChatPane } from "./ChatPane";
import { CiteDock } from "./CiteDock";

type MobileStageProps = Pick<OpenWorkbench, "controller" | "stage"> & {
  focused: boolean;
  surfaces: SlotRegistry;
};

function useReturnFromExit({ controller, stage }: Pick<OpenWorkbench, "controller" | "stage">) {
  const terminals = useDaemonState((state) => state.terminals);
  const previous = useRef<Tab>(stage);
  useLayoutEffect(() => {
    const { current: left } = previous;
    previous.current = stage;
    if (left.kind === "terminal" && !terminals[left.terminalId] && !controller.isRoot(stage)) {
      controller.open(controller.root);
    }
  }, [controller, stage, terminals]);
}

export function MobileStage({ controller, stage, focused, surfaces }: MobileStageProps) {
  useReturnFromExit({ controller, stage });
  const conversing =
    stage.kind === "chat" || stage.kind === "side-chats" || stage.kind === "subagents";
  const { Pane } = paneRenderer(stage.kind);
  return (
    <WorkbenchContext value={controller}>
      <section className="stage" aria-label="Stage" data-stage={tabId(stage)}>
        {conversing ? (
          <ChatPane tab={{ kind: "chat", sessionId: shownSession(stage) }} focused={focused} />
        ) : Pane ? (
          createElement(Pane, { key: tabId(stage), tab: stage, focused })
        ) : (
          <div className="surface-slot" ref={surfaces.ref(tabId(stage))} />
        )}
        <CiteDock />
      </section>
    </WorkbenchContext>
  );
}
