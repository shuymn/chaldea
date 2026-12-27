import { useMemo, useState } from "react";

import { PersistentSurfaceHost } from "../host/PersistentSurfaceHost";
import { useMobileShell, useMobileState } from "../host/mobile";
import { usePosture } from "../host/posture";
import { SlotRegistry } from "../host/slots";
import { useWorkbenches } from "../host/workbench";
import { useSettingsOpen, type WorkspaceController } from "../host/workspace";
import { placements } from "../state/splits";
import { resizeSplit, tabId } from "../state/workbench";
import { isSplit, resizeSlots, type WorkspaceLayout } from "../state/workspace";
import { DropLayer } from "./DropLayer";
import { MobileSettings } from "./MobileSettings";
import { MobileStage } from "./MobileStage";
import { SettingsStage } from "./SettingsPane";
import { Splitter } from "./Splitter";
import { TopBar } from "./TopBar";
import { SlotView } from "./Workbench";
import { WorkspaceRail } from "./WorkspaceRail";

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
  const open = useWorkbenches(controllers).map(({ controller, workbench, stage }, index) => {
    const slot = placed.panes[index]!;
    const resized = resizing?.slotId === slot.id ? resizing : null;
    return {
      ...slot,
      controller,
      stage,
      workbench: resized ? resizeSplit(workbench, resized.splitId, resized.ratio) : workbench,
      focused: !covered && slot.id === layout.focusedSlotId,
    };
  });
  const focus = (slotId: string) => workspace.focus(slotId);
  const posture = usePosture();
  const mobile = posture !== "desktop";
  const shell = useMobileShell();
  const { home } = useMobileState(shell);
  const staged = mobile && (open.find(({ id }) => id === layout.focusedSlotId) ?? open[0]);
  const away = home && posture === "compact";
  return (
    <>
      <main className="workspace" inert={away}>
        {staged && <TopBar {...staged} settings={covered} />}
        <div className="workspace-layout" data-covered={covered || undefined} inert={covered}>
          {staged ? (
            <MobileStage {...staged} focused={staged.focused && !away} surfaces={surfaces} />
          ) : (
            open.map(({ id, controller, ...slot }) => (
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
            ))
          )}
          <PersistentSurfaceHost
            open={open}
            slots={surfaces}
            {...(staged && {
              stage: { slotId: staged.id, tabId: away ? null : tabId(staged.stage) },
            })}
            onFocus={focus}
          />
          {!mobile &&
            placed.splits.map((placement) => {
              const { id: splitId } = placement.split;
              return (
                <Splitter
                  key={splitId}
                  label="Resize sessions"
                  placement={placement}
                  leafExtent={workspace.slotExtent}
                  onResize={(ratio) => setResizing({ slotId: null, splitId, ratio })}
                  onCommit={(ratio) => {
                    setResizing(null);
                    workspace.edit((current) => resizeSlots(current, splitId, ratio));
                  }}
                />
              );
            })}
        </div>
        {covered && mobile && <MobileSettings />}
        {covered && !mobile && (
          <SettingsStage sidebarCollapsed={sidebarCollapsed} onClose={workspace.closeSettings} />
        )}
        <DropLayer />
      </main>
      {staged && !covered && <WorkspaceRail {...staged} />}
    </>
  );
}
