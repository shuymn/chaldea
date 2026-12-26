import { Menu } from "@base-ui/react/menu";
import {
  Ellipsis,
  Maximize2,
  MessagesSquare,
  Minimize2,
  PanelBottom,
  PanelRight,
  Plus,
  Terminal,
  Workflow,
  X,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { useDaemonState } from "../client/context";
import { useDrag, type DragItem } from "../host/drag";
import { paneRenderer } from "../host/panes";
import type { WorkbenchController } from "../host/workbench";
import { useWorkspaceController } from "../host/workspace";
import type { State } from "../state/reducer";
import { sessionTitle } from "../state/sessions";
import { minimumPane } from "../state/splits";
import {
  activateTab,
  closePane,
  focusPane,
  openTab,
  splitPane,
  tabId,
  toggleMaximized,
  type Placement,
  type Tab,
  type Workbench,
} from "../state/workbench";
import { sessionDrag, tabDrag } from "./drag-items";
import { HarnessGlyph } from "./HarnessGlyph";
import { ScrollPane } from "./ScrollPane";
import { activeSubagents, unsettled, useSideChats, useSubagents } from "./children";

export function BandStatus() {
  const lost = useDaemonState((state) => state.connection === "lost");
  const notice = useDaemonState((state) => state.notice);
  return (
    <p className="band-status truncate" role="status" data-negative={notice !== null || undefined}>
      {notice ?? (lost ? "Reconnecting…" : "")}
    </p>
  );
}

function rootTitle(state: State, sessionId: string | null): string {
  const session = state.sessions[sessionId ?? ""];
  return session ? sessionTitle(session, state.transcripts[session.id]) : "New session";
}

type BandTabProps = {
  tab: Tab;
  active: boolean;
  controller: WorkbenchController;
  slotId: string;
  shared: boolean;
};

export function BandTab({ tab, active, controller, slotId, shared }: BandTabProps) {
  const id = tabId(tab);
  const { mainId } = controller;
  const workspace = useWorkspaceController();
  const coordinator = useDrag();
  const renderer = paneRenderer(tab.kind);
  const root = controller.isRoot(tab);
  const named = root && shared;
  const title = useDaemonState((state) =>
    named ? rootTitle(state, mainId) : renderer.title(tab, state, mainId),
  );
  const main = useDaemonState((state) => state.sessions[mainId ?? ""]);
  const activity = useDaemonState((state) => renderer.activity?.(tab, state, mainId));
  const [seen, setSeen] = useState(activity);
  if (active && seen !== activity) {
    setSeen(activity);
  }
  const { Icon } = renderer;
  const icon = named && main ? <HarnessGlyph target={main.target} /> : Icon && <Icon tab={tab} />;
  const drag =
    root && !shared
      ? {}
      : coordinator.source(() =>
          root ? sessionDrag(workspace, main, title) : tabDrag(controller, tab, title, icon),
        );
  const label = (
    <>
      {icon}
      <span className="truncate">{title}</span>
    </>
  );
  return (
    <h2 className="band-tab" data-active={active || undefined} data-tab={id} {...drag}>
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
      {(named || controller.isClosable(tab)) && (
        <button
          type="button"
          className="band-tab-close"
          data-drag-exempt
          aria-label={`Close ${title}`}
          onClick={() => (named ? workspace.close(slotId) : void controller.close(id))}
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

type BandMenuProps = {
  label: string;
  icon: ReactNode;
  align: "start" | "end";
  focus: ReturnType<typeof useFocusReturn>;
  onOpen?: () => void;
  children: (dismiss: () => void) => ReactNode;
};

function BandMenu({ label, icon, align, focus, onOpen, children }: BandMenuProps) {
  const [open, setOpen] = useState(false);
  return (
    <Menu.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        focus.onOpenChange(next);
        if (next) {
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
            <ScrollPane fade>{children(focus.act(() => setOpen(false)))}</ScrollPane>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

type AddItemProps = {
  label: string;
  icon: ReactNode;
  note?: ReactNode;
  disabled?: boolean;
  describe: () => DragItem;
  dismiss: () => void;
  onClick: () => void;
};

function AddItem({ label, icon, note, disabled = false, ...props }: AddItemProps) {
  const coordinator = useDrag();
  const item = useRef<HTMLDivElement>(null);
  return (
    <Menu.Item
      ref={item}
      className="menu-item"
      disabled={disabled}
      onClick={props.onClick}
      onPointerDown={(event) => {
        if (!disabled) {
          coordinator
            .source(props.describe, {
              popup: item.current?.closest(".menu") ?? null,
              onLeave: props.dismiss,
            })
            .onPointerDown(event);
        }
      }}
    >
      {icon}
      <span className="truncate">{label}</span>
      {note}
    </Menu.Item>
  );
}

type ClosedTabProps = Pick<AddItemProps, "dismiss" | "onClick"> & {
  tab: Tab;
  controller: WorkbenchController;
};

function ClosedTab({ tab, controller, ...props }: ClosedTabProps) {
  const { title, Icon } = paneRenderer(tab.kind);
  const name = useDaemonState((state) => title(tab, state, controller.mainId));
  const icon = Icon && <Icon tab={tab} />;
  return (
    <AddItem
      label={name}
      icon={icon}
      describe={() => tabDrag(controller, tab, name, icon)}
      {...props}
    />
  );
}

export type PaneMenuProps = {
  paneId: string;
  workbench: Workbench;
  controller: WorkbenchController;
};

type Opening = {
  label: string;
  icon: ReactNode;
  count: number;
  describe: () => DragItem;
} & (
  | { tab: Tab; create?: undefined }
  | { create: (placement: Placement) => Promise<void>; tab?: undefined }
);

function useOpenings(controller: WorkbenchController): Opening[] {
  const { mainId } = controller;
  const sideChats = unsettled(useSideChats(mainId)).length;
  const subagents = activeSubagents(useSubagents(mainId)).length;
  const creation = (
    label: string,
    icon: ReactNode,
    create: (placement: Placement) => Promise<void>,
  ): Opening => ({
    label,
    icon,
    count: 0,
    create,
    describe: () => ({
      label,
      icon,
      among: { panesOf: mainId },
      accepts: () => true,
      drop: (placement) => void create(placement),
    }),
  });
  const view = (label: string, icon: ReactNode, count: number, tab: Tab): Opening => ({
    label,
    icon,
    count,
    tab,
    describe: () => tabDrag(controller, tab, label, icon),
  });
  const sideIcon = <MessagesSquare size={14} aria-hidden />;
  return [
    creation("New terminal", <Terminal size={14} aria-hidden />, controller.newTerminal),
    creation("New side chat", sideIcon, controller.newSideChat),
    view("Side chats", sideIcon, sideChats, { kind: "side-chats", openSessionId: null }),
    view("Subagents", <Workflow size={14} aria-hidden />, subagents, {
      kind: "subagents",
      openSessionId: null,
    }),
  ];
}

export function AddTabMenu({ paneId, workbench, controller }: PaneMenuProps) {
  const focus = useFocusReturn();
  const openings = useOpenings(controller);
  const disabled = controller.mainId === null;
  const open = (tab: Tab) =>
    focus.act(() => controller.edit((current) => openTab(focusPane(current, paneId), tab)));
  const create = (action: (placement: Placement) => Promise<void>) =>
    focus.act(() => void action({ id: paneId, zone: "center" }));
  return (
    <BandMenu label="New tab" icon={<Plus size={16} aria-hidden />} align="start" focus={focus}>
      {(dismiss) => (
        <>
          {openings.map((opening) => (
            <AddItem
              key={opening.label}
              label={opening.label}
              icon={opening.icon}
              note={opening.count > 0 && <span className="menu-note">{opening.count}</span>}
              disabled={disabled}
              describe={opening.describe}
              dismiss={dismiss}
              onClick={opening.tab ? open(opening.tab) : create(opening.create)}
            />
          ))}
          {workbench.closedTabs.length > 0 && (
            <Menu.Group>
              <Menu.Separator className="menu-separator" />
              <Menu.GroupLabel className="menu-heading">Closed tabs</Menu.GroupLabel>
              {workbench.closedTabs.map((tab) => (
                <ClosedTab
                  key={tabId(tab)}
                  tab={tab}
                  controller={controller}
                  dismiss={dismiss}
                  onClick={open(tab)}
                />
              ))}
            </Menu.Group>
          )}
        </>
      )}
    </BandMenu>
  );
}

export function PaneLauncher({ paneId, controller }: Omit<PaneMenuProps, "workbench">) {
  const coordinator = useDrag();
  const disabled = controller.mainId === null;
  const placement: Placement = { id: paneId, zone: "center" };
  return (
    <div className="pane-launcher" role="group" aria-label="Open in this pane">
      {useOpenings(controller).map(({ label, icon, count, describe, tab, create }) => (
        <button
          key={label}
          type="button"
          className="launcher-action"
          disabled={disabled}
          onClick={() => (tab ? controller.place(tab, placement) : void create(placement))}
          {...(!disabled && coordinator.source(describe))}
        >
          {icon}
          {label}
          {count > 0 && <span className="menu-note">{count}</span>}
        </button>
      ))}
    </div>
  );
}

export function LayoutMenu(props: PaneMenuProps & { measure: () => DOMRect | undefined }) {
  const { paneId, workbench, controller, measure } = props;
  const focus = useFocusReturn();
  const [room, setRoom] = useState({ row: true, column: true });
  const maximized = workbench.maximizedPaneId !== null;
  const split = (side: "right" | "bottom") =>
    focus.act(() =>
      controller.edit((current) =>
        splitPane(current, paneId, side, tabId({ kind: "chat", sessionId: controller.mainId })),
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
      {() => (
        <>
          <Menu.Item className="menu-item" disabled={!room.row} onClick={split("right")}>
            <PanelRight size={14} aria-hidden />
            Split right
          </Menu.Item>
          <Menu.Item className="menu-item" disabled={!room.column} onClick={split("bottom")}>
            <PanelBottom size={14} aria-hidden />
            Split down
          </Menu.Item>
          <Menu.Item
            className="menu-item"
            disabled={typeof workbench.splits === "string"}
            onClick={focus.act(() =>
              controller.edit((current) => toggleMaximized(current, paneId)),
            )}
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
        </>
      )}
    </BandMenu>
  );
}
