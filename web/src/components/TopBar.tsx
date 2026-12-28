import { ArrowLeft, PanelLeft, PanelRight } from "lucide-react";

import { useDaemonState } from "../client/context";
import { useMobileShell, useMobileState } from "../host/mobile";
import { paneRenderer } from "../host/panes";
import { usePosture } from "../host/posture";
import type { OpenWorkbench } from "../host/workbench";
import { awaitsOperator } from "../state/interactions";
import type { Session } from "../state/protocol";
import type { State } from "../state/reducer";
import { familyOf, isRunning, sessionTitle } from "../state/sessions";
import { shownSession, type Tab } from "../state/workbench";
import { BandStatus } from "./Band";

export function childTitle(session: Session, state: State): string {
  const title = sessionTitle(session, state.transcripts[session.id]);
  return session.kind === "side" && session.title !== "" ? `Side: ${title}` : title;
}

function stageTitle(stage: Tab, state: State, mainId: string | null): string {
  const shown = state.sessions[shownSession(stage) ?? ""];
  return shown ? childTitle(shown, state) : paneRenderer(stage.kind).title(stage, state, mainId);
}

function activityOf({ sessions }: State, mainId: string | null): "approval" | "working" | null {
  const family = [...familyOf(sessions, mainId)].flatMap((id) => sessions[id ?? ""] ?? []);
  return family.some(awaitsOperator) ? "approval" : family.some(isRunning) ? "working" : null;
}

function WorkspaceButton({ mainId }: { mainId: string }) {
  const shell = useMobileShell();
  const { rail, drawer } = useMobileState(shell);
  const compact = usePosture() === "compact";
  const activity = useDaemonState((state) => activityOf(state, mainId));
  const labels = { approval: "Workspace, waiting for you", working: "Workspace, running" };
  return (
    <button
      type="button"
      className="bar-button"
      aria-label={activity === null ? "Workspace" : labels[activity]}
      aria-expanded={compact ? drawer : rail === "workspace"}
      onClick={compact ? shell.openDrawer : () => shell.toggleRail("workspace")}
    >
      <PanelRight size={16} aria-hidden />
      {activity !== null && (
        <span className="row-status workspace-dot" data-status={activity} aria-hidden />
      )}
    </button>
  );
}

type TopBarProps = Pick<OpenWorkbench, "controller" | "stage"> & { settings: boolean };

export function TopBar({ controller: { mainId }, stage, settings }: TopBarProps) {
  const shell = useMobileShell();
  const { rail } = useMobileState(shell);
  const compact = usePosture() === "compact";
  const title = useDaemonState((state) =>
    settings ? "Settings" : stageTitle(stage, state, mainId),
  );
  return (
    <header className="topbar">
      {compact ? (
        <button type="button" className="bar-button" aria-label="Back" onClick={shell.back}>
          <ArrowLeft size={16} aria-hidden />
        </button>
      ) : (
        <button
          type="button"
          className="bar-button"
          aria-label="Sessions"
          aria-expanded={rail === "sessions"}
          onClick={() => shell.toggleRail("sessions")}
        >
          <PanelLeft size={16} aria-hidden />
        </button>
      )}
      <h1 className="topbar-title truncate">{title}</h1>
      <BandStatus />
      {mainId !== null && !settings && <WorkspaceButton mainId={mainId} />}
    </header>
  );
}
