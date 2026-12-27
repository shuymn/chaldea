import { createElement, type ReactNode } from "react";

import type { DragItem } from "../host/drag";
import type { WorkbenchController } from "../host/workbench";
import type { WorkspaceController } from "../host/workspace";
import type { Session } from "../state/protocol";
import { takesTab, type Tab } from "../state/workbench";
import { takesSession } from "../state/workspace";
import { HarnessGlyph } from "./HarnessGlyph";

export function tabDrag(
  controller: WorkbenchController,
  tab: Tab,
  label: string,
  icon: ReactNode,
): DragItem {
  return {
    label,
    icon,
    among: { panesOf: controller.mainId },
    accepts: (placement) => takesTab(controller.read(), tab, placement),
    drop: (placement) => controller.place(tab, placement),
  };
}

export function sessionDrag(
  workspace: WorkspaceController,
  session: Session | undefined,
  label: string,
): DragItem {
  const sessionId = session?.id ?? null;
  return {
    label,
    icon: session && createElement(HarnessGlyph, { target: session.target }),
    among: { slots: workspace.slotExtent },
    accepts: (placement) => takesSession(workspace.read(), sessionId, placement),
    drop: (placement) => workspace.place(sessionId, placement),
  };
}

export function childDrag(
  controller: WorkbenchController,
  { id, target }: Session,
  label: string,
): DragItem {
  const tab: Tab = { kind: "chat", sessionId: id };
  return tabDrag(controller, tab, label, createElement(HarnessGlyph, { target }));
}
