import { useMemo, useState } from "react";

import { PersistentSurfaceHost } from "../host/PersistentSurfaceHost";
import { SlotRegistry } from "../host/slots";
import { useWorkbenches } from "../host/workbench";
import { useSettingsOpen, type WorkspaceController } from "../host/workspace";
import { minimumExtent, placements, type Axis } from "../state/splits";
import { resizeSplit } from "../state/workbench";
import { isSplit, resizeSlots, type WorkspaceLayout } from "../state/workspace";
import { DropLayer } from "./DropLayer";
import { SettingsStage } from "./SettingsPane";
import { Splitter } from "./Splitter";
import { SlotView } from "./Workbench";

type Resizing = { slotId: string | null; splitId: string; ratio: number };

type WorkspaceProps = {
  workspace: WorkspaceController;
  layout: WorkspaceLayout;
  sidebarCollapsed: boolean;
};

export function Workspace({ workspace, layout: stored, sidebarCollapsed }: WorkspaceProps) {
  const [resizing, setResizing] = useState<Resizing | null>(null);
  const [surfaces] = useState(() => new SlotRegistry());
  const layout =
    resizing?.slotId === null ? resizeSlots(stored, resizing.splitId, resizing.ratio) : stored;
  const placed = useMemo(() => placements(layout.splits), [layout.splits]);
  const { slots } = stored;
  const covered = useSettingsOpen(workspace);
  const controllers = useMemo(
    () => placed.panes.map(({ id }) => workspace.workbench(slots[id]?.sessionId ?? null)),
    [workspace, placed, slots],
  );
  const open = useWorkbenches(controllers).map(({ controller, workbench }, index) => {
    const slot = placed.panes[index]!;
    const resized = resizing?.slotId === slot.id ? resizing : null;
    return {
      ...slot,
      controller,
      workbench: resized ? resizeSplit(workbench, resized.splitId, resized.ratio) : workbench,
      focused: !covered && slot.id === layout.focusedSlotId,
    };
  });
  const leafExtent = (id: string, axis: Axis) => {
    const splits = open.find((slot) => slot.id === id)?.workbench.splits ?? "1";
    return minimumExtent(splits, axis);
  };
  const focus = (slotId: string) => workspace.focus(slotId);
  return (
    <main className="workspace">
      <div className="workspace-layout" data-covered={covered || undefined} inert={covered}>
        {open.map(({ id, controller, ...slot }) => (
          <SlotView
            key={id}
            slotId={id}
            controller={controller}
            {...slot}
            shared={isSplit(layout)}
            sidebarCollapsed={sidebarCollapsed}
            surfaces={surfaces}
            onFocus={() => focus(id)}
            onResize={(splitId, ratio) => setResizing({ slotId: id, splitId, ratio })}
            onCommit={(splitId, ratio) => {
              setResizing(null);
              controller.edit((current) => resizeSplit(current, splitId, ratio));
            }}
          />
        ))}
        <PersistentSurfaceHost open={open} slots={surfaces} onFocus={focus} />
        {placed.splits.map((placement) => {
          const { id: splitId } = placement.split;
          return (
            <Splitter
              key={splitId}
              label="Resize sessions"
              placement={placement}
              leafExtent={leafExtent}
              onResize={(ratio) => setResizing({ slotId: null, splitId, ratio })}
              onCommit={(ratio) => {
                setResizing(null);
                workspace.edit((current) => resizeSlots(current, splitId, ratio));
              }}
            />
          );
        })}
      </div>
      {covered && (
        <SettingsStage sidebarCollapsed={sidebarCollapsed} onClose={workspace.closeSettings} />
      )}
      <DropLayer />
    </main>
  );
}
