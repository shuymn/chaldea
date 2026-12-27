import { ChartColumn, FileText } from "lucide-react";

import { showBeside, useWorkbenchController } from "../host/workbench";
import type { Artifact } from "../state/protocol";
import { artifactTab, type Tab } from "../state/workbench";

export function useOpenBeside(sessionId: string) {
  const controller = useWorkbenchController();
  return (tab: Tab) => controller.edit((workbench) => showBeside(workbench, sessionId, tab));
}

export function FileCard({ sessionId, artifact }: { sessionId: string; artifact: Artifact }) {
  const open = useOpenBeside(sessionId);
  const Icon = artifact.kind === "widget" ? ChartColumn : FileText;
  return (
    <button
      type="button"
      className="file-card"
      onClick={() => open(artifactTab(sessionId, artifact))}
    >
      <Icon size={14} aria-hidden />
      <span className="truncate">{artifact.title}</span>
    </button>
  );
}
