import { useEffect, useMemo, useRef, useState, type SyntheticEvent } from "react";

import { useCitations, useCiteSource } from "../cite/context";
import { adoptCiteStyle } from "../cite/highlight";
import { useDaemonState } from "../client/context";
import { useQueryStatus } from "../client/useQuery";
import { useTextFind } from "../find/useTextFind";
import type { PaneProps, SurfaceProps } from "../host/panes";
import { trackWindowFocus } from "../host/window-focus";
import { writableSessionId } from "../state/sessions";
import type { TabOf } from "../state/workbench";
import { AnswerMarkdown } from "./AnswerMarkdown";
import { FindBar } from "./FindBar";
import { ScrollPane } from "./ScrollPane";

const useWritableId = (sessionId: string) =>
  useDaemonState((state) => writableSessionId(state.sessions, sessionId));

const useRevision = (artifactId: string) =>
  useDaemonState((state) => state.artifacts[artifactId]?.revision);

export function CanvasSurface({ tab }: SurfaceProps<TabOf<"canvas">>) {
  const { artifactId: sourceId, title, sessionId } = tab;
  const citations = useCitations();
  const { ref: register, ...attributes } = useCiteSource({
    sourceId,
    kind: "widget",
    title,
    sessionId: useWritableId(sessionId),
  });
  const [body, setBody] = useState<HTMLElement | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const revision = useRevision(sourceId);
  const shown = useRef(revision);

  useEffect(() => {
    if (shown.current !== revision) {
      shown.current = revision;
      frame.current?.contentWindow?.location.reload();
    }
  }, [revision]);

  useEffect(() => (body ? citations.watch(body.ownerDocument) : undefined), [citations, body]);
  useEffect(() => {
    const unregister = register(body);
    return () => {
      if (typeof unregister === "function") {
        unregister();
      }
    };
  }, [register, body]);

  const attach = ({ currentTarget }: SyntheticEvent<HTMLIFrameElement>) => {
    const { contentWindow, contentDocument } = currentTarget;
    if (contentWindow && contentDocument) {
      trackWindowFocus(contentWindow);
      adoptCiteStyle(contentDocument);
      setBody(contentDocument.body);
    }
  };
  return (
    <iframe
      ref={frame}
      className="canvas-frame"
      {...attributes}
      // oxlint-disable-next-line react/iframe-missing-sandbox -- Widgets are served same-origin by contract with the daemon.
      sandbox="allow-scripts allow-same-origin"
      src={`./widgets/${encodeURIComponent(sourceId)}`}
      title={title}
      onLoad={attach}
    />
  );
}

export function MarkdownPane({ tab, focused }: PaneProps<TabOf<"markdown">>) {
  const { sessionId, artifactId, title } = tab;
  const writableId = useWritableId(sessionId);
  const revision = useRevision(artifactId);
  const column = useRef<HTMLElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const { engine, result } = useTextFind({ root: column, viewport });
  const { data: artifact, error } = useQueryStatus(
    "artifact.read",
    { sessionId, artifactId },
    { revision, report: false },
  );
  const origin = useMemo(
    () => ({ sourceId: artifactId, kind: "markdown" as const, title, sessionId: writableId }),
    [artifactId, title, writableId],
  );
  return (
    <>
      <FindBar focused={focused} engine={engine} result={result} />
      <ScrollPane
        className="document-scroll"
        viewportClassName="file-viewport"
        viewportRef={viewport}
      >
        <article
          ref={column}
          className="reading-column"
          aria-label={title}
          aria-busy={artifact === null && error === null}
        >
          {error !== null && artifact === null && (
            <p className="file-message" role="alert">
              {error}
            </p>
          )}
          {artifact && (
            <AnswerMarkdown
              text={artifact.content}
              writing={false}
              origin={origin}
              sessionId={sessionId}
            />
          )}
        </article>
      </ScrollPane>
    </>
  );
}
