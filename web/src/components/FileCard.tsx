import { ChartColumn, FileText } from "lucide-react";

import { useWorkbenchController } from "../host/workbench";
import type { Artifact } from "../state/protocol";
import { artifactTab, focusPane, openTab, paneOf, tabId } from "../state/workbench";

export function useOpenBeside(sessionId: string) {
  const controller = useWorkbenchController();
  return (tab: Parameters<typeof controller.open>[0]) =>
    controller.edit((workbench) => {
      const beside =
        paneOf(workbench, tabId({ kind: "chat", sessionId })) ?? workbench.focusedPaneId;
      return openTab(focusPane(workbench, beside), tab, { beside });
    });
}

export function FileCard({ sessionId, artifact }: { sessionId: string; artifact: Artifact }) {
  const openBeside = useOpenBeside(sessionId);
  const Icon = artifact.kind === "widget" ? ChartColumn : FileText;
  return (
    <button
      type="button"
      className="file-card"
      onClick={() => openBeside(artifactTab(sessionId, artifact))}
    >
      <Icon size={14} aria-hidden />
      <span className="truncate">{artifact.title}</span>
    </button>
  );
}
