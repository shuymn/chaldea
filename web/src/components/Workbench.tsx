import { createElement, useMemo, useRef } from "react";

import { slotKey } from "../host/drag";
import { paneRenderer } from "../host/panes";
import type { SlotRegistry } from "../host/slots";
import { WorkbenchContext, type OpenWorkbench } from "../host/workbench";
import { placements, type Edges, type Rect } from "../state/splits";
import { focusPane, tabId } from "../state/workbench";
import { AddTabMenu, BandStatus, BandTab, LayoutMenu, PaneLauncher } from "./Band";
import { SidebarToggle } from "./Sidebar";
import { rectStyle, Splitter } from "./Splitter";

const wholeSlot: Rect = { x: 0, y: 0, width: 1, height: 1 };
const everyEdge: Edges = { top: true, left: true, right: true };

const within = (outer: Edges, inner: Edges): Edges => ({
  top: outer.top && inner.top,
  left: outer.left && inner.left,
  right: outer.right && inner.right,
});

export type SlotProps = OpenWorkbench & {
  slotId: string;
  rect: Rect;
  edges: Edges;
  focused: boolean;
  shared: boolean;
  sidebarCollapsed: boolean;
  surfaces: SlotRegistry;
  onFocus: () => void;
  onResize: (splitId: string, ratio: number) => void;
  onCommit: (splitId: string, ratio: number) => void;
};

type PaneViewProps = Pick<
  SlotProps,
  "controller" | "workbench" | "slotId" | "edges" | "shared" | "sidebarCollapsed" | "surfaces"
> & { paneId: string; rect: Rect; hidden: boolean; slotFocused: boolean };

function PaneView(props: PaneViewProps) {
  const { paneId, workbench, controller, rect, edges, hidden, surfaces } = props;
  const section = useRef<HTMLElement>(null);
  const pane = workbench.panes[paneId];
  const focused = props.slotFocused && workbench.focusedPaneId === paneId;
  const active = pane?.tabs.find((tab) => tabId(tab) === pane.activeTab);
  const Pane = active && paneRenderer(active.kind).Pane;
  const focus = () => controller.edit((current) => focusPane(current, paneId));
  return (
    <section
      ref={section}
      className="pane"
      aria-label="Pane"
      data-pane={paneId}
      data-focused={focused || undefined}
      data-inset-start={!edges.left || undefined}
      data-inset-top={!edges.top || undefined}
      data-hidden={hidden || undefined}
      inert={hidden}
      style={rectStyle(rect)}
      onFocusCapture={focus}
      onPointerDownCapture={focus}
    >
      <header className="band">
        {props.sidebarCollapsed && edges.top && edges.left && (
          <div className="band-chrome">
            <SidebarToggle collapsed />
          </div>
        )}
        <div className="band-tabs">
          {pane?.tabs.map((tab) => (
            <BandTab
              key={tabId(tab)}
              tab={tab}
              active={tab === active}
              controller={controller}
              slotId={props.slotId}
              shared={props.shared}
            />
          ))}
        </div>
        <div className="band-actions">
          <AddTabMenu paneId={paneId} workbench={workbench} controller={controller} />
        </div>
        <div className="band-rest">{edges.top && edges.right && <BandStatus />}</div>
        <div className="band-actions">
          <LayoutMenu
            paneId={paneId}
            workbench={workbench}
            controller={controller}
            measure={() => section.current?.getBoundingClientRect()}
          />
        </div>
      </header>
      {active === undefined && <PaneLauncher paneId={paneId} controller={controller} />}
      {active && Pane && createElement(Pane, { key: tabId(active), tab: active, focused })}
      {active && !Pane && <div className="surface-slot" ref={surfaces.ref(tabId(active))} />}
    </section>
  );
}

export function SlotView(props: SlotProps) {
  const { slotId, controller, workbench, edges, focused } = props;
  const { splits, maximizedPaneId } = workbench;
  const placed = useMemo(() => placements(splits), [splits]);
  return (
    <WorkbenchContext value={controller}>
      <div
        className="slot"
        data-slot={slotId}
        data-slot-session={slotKey(controller.mainId)}
        data-focused={focused || undefined}
        style={rectStyle(props.rect)}
        onFocusCapture={props.onFocus}
        onPointerDownCapture={props.onFocus}
      >
        {placed.panes.map((pane) => {
          const maximized = maximizedPaneId === pane.id;
          return (
            <PaneView
              key={pane.id}
              paneId={pane.id}
              slotId={slotId}
              workbench={workbench}
              controller={controller}
              rect={maximized ? wholeSlot : pane.rect}
              edges={within(edges, maximized ? everyEdge : pane.edges)}
              hidden={maximizedPaneId !== null && !maximized}
              slotFocused={focused}
              shared={props.shared}
              sidebarCollapsed={props.sidebarCollapsed}
              surfaces={props.surfaces}
            />
          );
        })}
        {maximizedPaneId === null &&
          placed.splits.map((placement) => (
            <Splitter
              key={placement.split.id}
              label="Resize panes"
              placement={placement}
              onResize={(ratio) => props.onResize(placement.split.id, ratio)}
              onCommit={(ratio) => props.onCommit(placement.split.id, ratio)}
            />
          ))}
      </div>
    </WorkbenchContext>
  );
}
