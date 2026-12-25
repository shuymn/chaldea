import type { SyntheticEvent } from "react";

import { useQuery } from "../client/useQuery";
import type { PaneProps, SurfaceProps } from "../host/panes";
import { trackWindowFocus } from "../host/window-focus";
import type { TabOf } from "../state/workbench";
import { AnswerMarkdown } from "./AnswerMarkdown";
import { ScrollPane } from "./ScrollPane";

function trackFrameFocus({ currentTarget }: SyntheticEvent<HTMLIFrameElement>): void {
  if (currentTarget.contentWindow) {
    trackWindowFocus(currentTarget.contentWindow);
  }
}

export function CanvasSurface({ tab }: SurfaceProps<TabOf<"canvas">>) {
  return (
    <iframe
      className="canvas-frame"
      // oxlint-disable-next-line react/iframe-missing-sandbox -- Widgets are served same-origin by contract with the daemon.
      sandbox="allow-scripts allow-same-origin"
      src={`./widgets/${encodeURIComponent(tab.artifactId)}`}
      title={tab.title}
      onLoad={trackFrameFocus}
    />
  );
}

export function MarkdownPane({ tab }: PaneProps<TabOf<"markdown">>) {
  const { sessionId, artifactId, title } = tab;
  const artifact = useQuery("artifact.read", { sessionId, artifactId });
  return (
    <ScrollPane className="document-scroll">
      <article className="reading-column" aria-label={title} aria-busy={artifact === null}>
        {artifact && <AnswerMarkdown text={artifact.content} writing={false} />}
      </article>
    </ScrollPane>
  );
}
