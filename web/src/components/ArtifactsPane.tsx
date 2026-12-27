import { ArrowUpRight, ChartColumn, FileText } from "lucide-react";
import { useMemo } from "react";

import { useDaemonState } from "../client/context";
import { useDrag } from "../host/drag";
import { useWorkbenchController } from "../host/workbench";
import { artifactsOf } from "../state/artifacts";
import { fileName } from "../state/files";
import type { Artifact } from "../state/protocol";
import { artifactTab } from "../state/workbench";
import { tabDrag } from "./drag-items";
import { ScrollPane } from "./ScrollPane";

const kinds = {
  widget: { name: "Widget", Icon: ChartColumn },
  markdown: { name: "Markdown", Icon: FileText },
};

export function useArtifacts(mainId: string | null): readonly Artifact[] {
  const sessions = useDaemonState((state) => state.sessions);
  const artifacts = useDaemonState((state) => state.artifacts);
  return useMemo(() => artifactsOf({ sessions, artifacts }, mainId), [sessions, artifacts, mainId]);
}

function ArtifactRow({ artifact }: { artifact: Artifact }) {
  const { artifactId, sessionId, kind, title, path, revision = 1 } = artifact;
  const controller = useWorkbenchController();
  const { name, Icon } = kinds[kind];
  const icon = <Icon size={14} aria-hidden />;
  const tab = artifactTab(sessionId, artifact);
  const open = () => controller.open(tab);
  const file = fileName(path);
  const detail = file.startsWith(artifactId) ? `Revision ${revision}` : file;
  return (
    <div
      className="session-row"
      data-artifact={artifactId}
      {...useDrag().source(() => tabDrag(controller, tab, title, icon))}
    >
      <button type="button" className="row-open" aria-label={title} onClick={open} />
      <div className="row-heading">
        {icon}
        <span className="row-title truncate">{title}</span>
      </div>
      <div className="row-details">
        <span className="row-location truncate">
          {name} · {detail}
        </span>
      </div>
      <div className="row-actions">
        <button
          type="button"
          className="row-action"
          data-drag-exempt
          aria-label="Open in a tab"
          onClick={open}
        >
          <ArrowUpRight size={12} aria-hidden />
        </button>
      </div>
    </div>
  );
}

export function ArtifactsPane() {
  const artifacts = useArtifacts(useWorkbenchController().mainId);
  return (
    <div className="rail-list">
      <ScrollPane fade className="session-scroll" role="group" aria-label="Artifacts">
        <div className="session-list">
          {artifacts.length === 0 ? (
            <p className="menu-empty">No artifacts</p>
          ) : (
            artifacts.map((artifact) => (
              <ArtifactRow key={artifact.artifactId} artifact={artifact} />
            ))
          )}
        </div>
      </ScrollPane>
    </div>
  );
}
