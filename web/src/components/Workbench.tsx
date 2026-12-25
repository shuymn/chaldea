import { Menu } from "@base-ui/react/menu";
import {
  Ellipsis,
  Maximize2,
  Minimize2,
  PanelBottom,
  PanelRight,
  Plus,
  Terminal,
  Workflow,
  MessagesSquare,
  X,
} from "lucide-react";
import {
  createElement,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { useDaemonState } from "../client/context";
import { paneRenderer } from "../host/panes";
import { PersistentSurfaceHost } from "../host/PersistentSurfaceHost";
import { SlotRegistry } from "../host/slots";
import { useWorkbench, type WorkbenchController } from "../host/workbench";
import {
  activateTab,
  clampRatio,
  closePane,
  focusPane,
  minimumPane,
  openTab,
  placements,
  resizeSplit,
  splitPane,
  tabId,
  toggleMaximized,
  type Edges,
  type Rect,
  type SplitPlacement,
  type Tab,
  type Workbench as WorkbenchState,
} from "../state/workbench";
import { ScrollPane } from "./ScrollPane";
import { SidebarToggle } from "./Sidebar";
import { activeSubagents, useSubagents } from "./subagents";

const wholeWorkspace: Rect = { x: 0, y: 0, width: 1, height: 1 };
const everyEdge: Edges = { top: true, left: true, right: true };
const keyboardStep = 0.02;

const percent = (share: number) => `${share * 100}%`;

function rectStyle({ x, y, width, height }: Rect): CSSProperties {
  return {
    insetInlineStart: percent(x),
    insetBlockStart: percent(y),
    inlineSize: percent(width),
    blockSize: percent(height),
  };
}

function BandStatus() {
  const lost = useDaemonState((state) => state.connection === "lost");
  const notice = useDaemonState((state) => state.notice);
  return (
    <p className="band-status truncate" role="status" data-negative={notice !== null || undefined}>
      {notice ?? (lost ? "Reconnecting…" : "")}
    </p>
  );
}

function BandTab(props: { tab: Tab; active: boolean; controller: WorkbenchController }) {
  const { tab, active, controller } = props;
  const id = tabId(tab);
  const renderer = paneRenderer(tab.kind);
  const title = useDaemonState((state) => renderer.title(tab, state, controller.mainId));
  const activity = useDaemonState((state) => renderer.activity?.(tab, state, controller.mainId));
  const [seen, setSeen] = useState(activity);
  if (active && seen !== activity) {
    setSeen(activity);
  }
  const { Icon } = renderer;
  const label = (
    <>
      {Icon && <Icon tab={tab} />}
      <span className="truncate">{title}</span>
    </>
  );
  return (
    <h2 className="band-tab" data-active={active || undefined} data-tab={id}>
      {active ? (
        <span className="band-tab-label">{label}</span>
      ) : (
        <button
          type="button"
          className="band-tab-label band-tab-select"
          onClick={() => controller.edit((current) => activateTab(current, id))}
        >
          {label}
        </button>
      )}
      {!active && seen !== activity && (
        <span className="band-tab-unseen" role="img" aria-label="New activity" />
      )}
      {controller.isClosable(tab) && (
        <button
          type="button"
          className="band-tab-close"
          aria-label={`Close ${title}`}
          onClick={() => void controller.close(id)}
        >
          <X size={12} aria-hidden />
        </button>
      )}
    </h2>
  );
}

function useFocusReturn() {
  const acted = useRef(false);
  return {
    act: (action: () => void) => () => {
      acted.current = true;
      action();
    },
    onOpenChange: (open: boolean) => {
      if (open) {
        acted.current = false;
      }
    },
    finalFocus: () =>
      !acted.current || (document.querySelector<HTMLElement>("[data-pane-input]") ?? false),
  };
}

function BandMenu(props: {
  label: string;
  icon: ReactNode;
  align: "start" | "end";
  focus: ReturnType<typeof useFocusReturn>;
  onOpen?: () => void;
  children: ReactNode;
}) {
  const { label, icon, align, focus, onOpen, children } = props;
  return (
    <Menu.Root
      onOpenChange={(open) => {
        focus.onOpenChange(open);
        if (open) {
          onOpen?.();
        }
      }}
    >
      <Menu.Trigger className="icon-button band-action" aria-label={label}>
        {icon}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="floating" align={align} sideOffset={6}>
          <Menu.Popup className="menu" aria-label={label} finalFocus={focus.finalFocus}>
            <ScrollPane fade>{children}</ScrollPane>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

function ClosedTab(props: { tab: Tab; mainId: string | null; onClick: () => void }) {
  const { tab, mainId, onClick } = props;
  const { title, Icon, description } = paneRenderer(tab.kind);
  const name = useDaemonState((state) => title(tab, state, mainId));
  return (
    <Menu.Item className="menu-item" onClick={onClick}>
      {Icon && <Icon tab={tab} />}
      <span className="truncate">{name}</span>
      {description !== undefined && <span className="menu-note">{description}</span>}
    </Menu.Item>
  );
}

type PaneMenuProps = {
  paneId: string;
  workbench: WorkbenchState;
  controller: WorkbenchController;
};

function AddTabMenu({ paneId, workbench, controller }: PaneMenuProps) {
  const focus = useFocusReturn();
  const { mainId } = controller;
  const active = activeSubagents(useSubagents(mainId)).length;
  const unavailable = mainId === null;
  const open = (tab: Tab) =>
    focus.act(() => controller.edit((current) => openTab(focusPane(current, paneId), tab)));
  const create = (action: () => Promise<void>) =>
    focus.act(() => {
      controller.edit((current) => focusPane(current, paneId));
      void action();
    });
  return (
    <BandMenu label="New tab" icon={<Plus size={16} aria-hidden />} align="start" focus={focus}>
      <Menu.Item
        className="menu-item"
        disabled={unavailable}
        onClick={create(controller.newTerminal)}
      >
        <Terminal size={14} aria-hidden />
        New terminal
      </Menu.Item>
      <Menu.Item
        className="menu-item"
        disabled={unavailable}
        onClick={create(controller.newSideChat)}
      >
        <MessagesSquare size={14} aria-hidden />
        New side chat
      </Menu.Item>
      <Menu.Item
        className="menu-item"
        disabled={unavailable}
        onClick={open({ kind: "subagents", openSessionId: null })}
      >
        <Workflow size={14} aria-hidden />
        Subagents
        {active > 0 && <span className="menu-note">{active}</span>}
      </Menu.Item>
      {workbench.closedTabs.length > 0 && (
        <Menu.Group>
          <Menu.Separator className="menu-separator" />
          <Menu.GroupLabel className="menu-heading">Closed tabs</Menu.GroupLabel>
          {workbench.closedTabs.map((tab) => (
            <ClosedTab key={tabId(tab)} tab={tab} mainId={mainId} onClick={open(tab)} />
          ))}
        </Menu.Group>
      )}
    </BandMenu>
  );
}

function LayoutMenu(props: PaneMenuProps & { measure: () => DOMRect | undefined }) {
  const { paneId, workbench, controller, measure } = props;
  const focus = useFocusReturn();
  const [room, setRoom] = useState({ row: true, column: true });
  const maximized = workbench.maximizedPaneId !== null;
  const split = (axis: "row" | "column") =>
    focus.act(() =>
      controller.edit((current) =>
        splitPane(current, paneId, axis, tabId({ kind: "chat", sessionId: controller.mainId })),
      ),
    );
  const checkRoom = () => {
    const { width = 0, height = 0 } = measure() ?? {};
    setRoom({ row: width >= 2 * minimumPane.row, column: height >= 2 * minimumPane.column });
  };
  return (
    <BandMenu
      label="Pane layout"
      icon={<Ellipsis size={16} aria-hidden />}
      align="end"
      focus={focus}
      onOpen={checkRoom}
    >
      <Menu.Item className="menu-item" disabled={!room.row} onClick={split("row")}>
        <PanelRight size={14} aria-hidden />
        Split right
      </Menu.Item>
      <Menu.Item className="menu-item" disabled={!room.column} onClick={split("column")}>
        <PanelBottom size={14} aria-hidden />
        Split down
      </Menu.Item>
      <Menu.Item
        className="menu-item"
        disabled={typeof workbench.splits === "string"}
        onClick={focus.act(() => controller.edit((current) => toggleMaximized(current, paneId)))}
      >
        {maximized ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}
        {maximized ? "Restore panes" : "Maximize pane"}
      </Menu.Item>
      {typeof workbench.splits !== "string" && (
        <>
          <Menu.Separator className="menu-separator" />
          <Menu.Item
            className="menu-item"
            onClick={focus.act(() => controller.edit((current) => closePane(current, paneId)))}
          >
            <X size={14} aria-hidden />
            Close pane
          </Menu.Item>
        </>
      )}
    </BandMenu>
  );
}

type PaneViewProps = PaneMenuProps & {
  rect: Rect;
  edges: Edges;
  hidden: boolean;
  sidebarCollapsed: boolean;
  slots: SlotRegistry;
};

function PaneView(props: PaneViewProps) {
  const { paneId, workbench, controller, rect, edges, hidden, sidebarCollapsed, slots } = props;
  const section = useRef<HTMLElement>(null);
  const pane = workbench.panes[paneId];
  const focused = workbench.focusedPaneId === paneId;
  const active = pane?.tabs.find((tab) => tabId(tab) === pane.activeTab);
  const Pane = active && paneRenderer(active.kind).Pane;
  const focus = () => controller.edit((current) => focusPane(current, paneId));
  return (
    <section
      ref={section}
      className="pane"
      aria-label="Pane"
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
        {sidebarCollapsed && edges.top && edges.left && (
          <div className="band-chrome">
            <SidebarToggle collapsed />
          </div>
        )}
        <div className="band-tabs">
          {pane?.tabs.map((tab) => (
            <BandTab key={tabId(tab)} tab={tab} active={tab === active} controller={controller} />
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
      {active === undefined && <p className="pane-empty">No open tabs</p>}
      {active && Pane && createElement(Pane, { key: tabId(active), tab: active, focused })}
      {active && !Pane && <div className="surface-slot" ref={slots.ref(tabId(active))} />}
    </section>
  );
}

function Splitter(props: {
  placement: SplitPlacement;
  onResize: (ratio: number) => void;
  onCommit: (ratio: number) => void;
}) {
  const { split, rect } = props.placement;
  const { axis, ratio } = split;
  const element = useRef<HTMLDivElement>(null);
  const latest = useRef(ratio);
  const grabbed = useRef(0);
  const row = axis === "row";
  const extent = () => {
    const bounds = element.current?.offsetParent?.getBoundingClientRect();
    const start = row ? (bounds?.x ?? 0) : (bounds?.y ?? 0);
    const size = row ? (bounds?.width ?? 1) : (bounds?.height ?? 1);
    return {
      start: start + size * (row ? rect.x : rect.y),
      size: size * (row ? rect.width : rect.height),
    };
  };
  const pointerOffset = (event: PointerEvent) => (row ? event.clientX : event.clientY);
  const drag = (event: PointerEvent) => {
    if (element.current?.hasPointerCapture(event.pointerId)) {
      const { start, size } = extent();
      const position = pointerOffset(event) - grabbed.current;
      latest.current = clampRatio(split, size, (position - start) / size);
      props.onResize(latest.current);
    }
  };
  const nudge = (event: KeyboardEvent) => {
    const backward = row ? "ArrowLeft" : "ArrowUp";
    const forward = row ? "ArrowRight" : "ArrowDown";
    if (event.key === backward || event.key === forward) {
      event.preventDefault();
      const step = event.key === forward ? keyboardStep : -keyboardStep;
      props.onCommit(clampRatio(split, extent().size, ratio + step));
    }
  };
  const boundary: Rect = row
    ? { ...rect, x: rect.x + rect.width * ratio }
    : { ...rect, y: rect.y + rect.height * ratio };
  const { insetInlineStart, insetBlockStart, inlineSize, blockSize } = rectStyle(boundary);
  return (
    <div
      ref={element}
      className="splitter"
      role="separator"
      aria-label="Resize panes"
      aria-orientation={row ? "vertical" : "horizontal"}
      aria-valuenow={Math.round(ratio * 100)}
      tabIndex={0}
      style={{ insetInlineStart, insetBlockStart, ...(row ? { blockSize } : { inlineSize }) }}
      onPointerDown={(event) => {
        event.preventDefault();
        const { start, size } = extent();
        latest.current = ratio;
        grabbed.current = pointerOffset(event) - (start + size * ratio);
        element.current?.setPointerCapture(event.pointerId);
      }}
      onPointerMove={drag}
      onLostPointerCapture={() => props.onCommit(latest.current)}
      onKeyDown={nudge}
    />
  );
}

type WorkbenchProps = { controller: WorkbenchController; sidebarCollapsed: boolean };

export function Workbench({ controller, sidebarCollapsed }: WorkbenchProps) {
  const stored = useWorkbench(controller);
  const [dragged, setDragged] = useState<{ id: string; ratio: number } | null>(null);
  const [slots] = useState(() => new SlotRegistry());
  const workbench = useMemo(
    () => (dragged ? resizeSplit(stored, dragged.id, dragged.ratio) : stored),
    [stored, dragged],
  );
  const placed = useMemo(() => placements(workbench.splits), [workbench.splits]);
  const { maximizedPaneId } = workbench;
  return (
    <main className="workspace">
      {placed.panes.map(({ id, rect, edges }) => {
        const maximized = maximizedPaneId === id;
        return (
          <PaneView
            key={id}
            paneId={id}
            workbench={workbench}
            controller={controller}
            rect={maximized ? wholeWorkspace : rect}
            edges={maximized ? everyEdge : edges}
            hidden={maximizedPaneId !== null && !maximized}
            sidebarCollapsed={sidebarCollapsed}
            slots={slots}
          />
        );
      })}
      <PersistentSurfaceHost workbench={workbench} controller={controller} slots={slots} />
      {maximizedPaneId === null &&
        placed.splits.map((placement) => {
          const { id } = placement.split;
          return (
            <Splitter
              key={id}
              placement={placement}
              onResize={(ratio) => setDragged({ id, ratio })}
              onCommit={(ratio) => {
                setDragged(null);
                controller.edit((current) => resizeSplit(current, id, ratio));
              }}
            />
          );
        })}
    </main>
  );
}
