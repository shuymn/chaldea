import { Tooltip } from "@base-ui/react/tooltip";
import { Check, CodeXml, Copy, Download, Eye } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from "react";

import type { CiteOrigin } from "../cite/citations";
import { useCiteSource } from "../cite/context";
import { useDaemon, useDaemonState } from "../client/context";
import { useQueryStatus } from "../client/useQuery";
import { useTextFind } from "../find/useTextFind";
import { hostBridge } from "../host/bridge";
import { useWorkbenchController } from "../host/workbench";
import type { PaneProps } from "../host/panes";
import { directoryOf, extensionOf, fileName, fileUrl, type LineRange } from "../state/files";
import { formatSize } from "../state/format";
import type { FileContent } from "../state/protocol";
import { writableSessionId } from "../state/sessions";
import { updateTab, type TabOf } from "../state/workbench";
import { highlightCode } from "../workers/highlighter";
import { AnswerMarkdown } from "./AnswerMarkdown";
import { FileIcon } from "./FileIcon";
import { FindBar } from "./FindBar";
import { ScrollPane } from "./ScrollPane";
import { TooltipPopup } from "./TooltipPopup";

const highlightLimit = 256 * 1024;
const copiedDuration = 1500;

type CodeLine = readonly { content: string; color?: string | undefined }[];

const plainLines = (text: string): CodeLine[] =>
  text
    .replace(/\r?\n$/, "")
    .split(/\r?\n/)
    .map((content) => [{ content }]);

function useCodeLines(text: string, path: string): readonly CodeLine[] {
  const plain = useMemo(() => plainLines(text), [text]);
  const [colored, setColored] = useState<{ text: string; lines: readonly CodeLine[] } | null>(null);
  useEffect(() => {
    if (text.length > highlightLimit) {
      return;
    }
    let current = true;
    void highlightCode(text.replaceAll("\r\n", "\n"), extensionOf(path)).then((lines) => {
      if (current && lines) {
        setColored({ text, lines });
      }
    });
    return () => {
      current = false;
    };
  }, [text, path]);
  return colored?.text === text && colored.lines.length >= plain.length
    ? colored.lines.slice(0, plain.length)
    : plain;
}

type CodeViewProps = { text: string; path: string; range: LineRange; origin: CiteOrigin };

function CodeView({ text, path, range: { line, endLine = line }, origin }: CodeViewProps) {
  const lines = useCodeLines(text, path);
  const source = useCiteSource(origin);
  const current = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (line !== undefined) {
      current.current?.scrollIntoView({ block: "center" });
    }
  }, [line]);
  return (
    <pre
      className="code-view"
      aria-label={fileName(path)}
      style={{ "--gutter": `${String(lines.length).length}ch` } as CSSProperties}
      {...source}
    >
      {lines.map((tokens, index) => (
        <div
          // oxlint-disable-next-line react/no-array-index-key -- Lines have no identity beyond their number.
          key={index}
          ref={index + 1 === line ? current : undefined}
          className="code-line"
          data-line={index + 1}
          data-current={
            (line !== undefined &&
              endLine !== undefined &&
              index + 1 >= line &&
              index + 1 <= endLine) ||
            undefined
          }
        >
          {tokens.map(({ content, color }, position) => (
            // oxlint-disable-next-line react/no-array-index-key -- Tokens have no identity beyond their position.
            <span key={position} style={color === undefined ? undefined : { color }}>
              {content}
            </span>
          ))}
        </div>
      ))}
    </pre>
  );
}

type FileView = "rendered" | "source";
type FileBodyProps = { file: FileContent; tab: TabOf<"file">; view: FileView };

function FileBody({ file, tab, view }: FileBodyProps) {
  const { sessionId } = tab;
  const { path, name, size, kind, content = "" } = file;
  const writableId = useDaemonState((state) => writableSessionId(state.sessions, sessionId));
  const origin = useMemo<CiteOrigin>(
    () => ({ sessionId: writableId, kind: "file", title: name, sourceId: path }),
    [writableId, name, path],
  );
  switch (kind === "markdown" && view === "source" ? "code" : kind) {
    case "markdown":
      return (
        <article className="reading-column" aria-label={name}>
          <AnswerMarkdown
            text={content}
            writing={false}
            origin={origin}
            sessionId={sessionId}
            directory={directoryOf(path)}
          />
        </article>
      );
    case "code":
      return <CodeView text={content} path={path} range={tab} origin={origin} />;
    case "image":
      return <img className="file-image" src={fileUrl(sessionId, path)} alt={name} />;
    case "directory":
      return <p className="file-message">This path is a directory</p>;
    case "binary":
      return (
        <div className="file-summary">
          <FileIcon path={path} className="file-summary-icon" />
          <span className="file-summary-name">{name}</span>
          <span>
            {formatSize(size)} —{" "}
            {file.truncated
              ? "File exceeds 1 MB preview limit"
              : "Binary file cannot be previewed as text"}
          </span>
          <a
            className="button file-download"
            data-variant="secondary"
            href={fileUrl(sessionId, path, true)}
            download={name}
          >
            <Download size={14} aria-hidden />
            Download
          </a>
        </div>
      );
  }
}

function useCopy() {
  const daemon = useDaemon();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (copied) {
      const timer = setTimeout(() => setCopied(false), copiedDuration);
      return () => clearTimeout(timer);
    }
  }, [copied]);
  const copy = (text: string) =>
    hostBridge()
      .copyText(text)
      .then(
        () => setCopied(true),
        (error: unknown) => daemon.report(error),
      );
  return { copied, copy };
}

type HintProps = { text: string; held?: boolean; disabled?: boolean; children: ReactElement };

function Hint({ text, held = false, disabled = false, children }: HintProps) {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip.Root open={open || held} onOpenChange={setOpen} disabled={disabled}>
      <Tooltip.Trigger closeOnClick={false} render={children} />
      <TooltipPopup side="bottom" sideOffset={6}>
        {text}
      </TooltipPopup>
    </Tooltip.Root>
  );
}

function CopyPath({ path, place, disabled }: { path: string; place: string; disabled: boolean }) {
  const { copied, copy } = useCopy();
  return (
    <Hint text={copied ? "Copied path" : "Copy path"} held={copied} disabled={disabled}>
      <button
        type="button"
        className="file-place truncate"
        aria-label="Copy path"
        aria-description={place}
        disabled={disabled}
        onClick={() => void copy(path)}
      >
        {place}
      </button>
    </Hint>
  );
}

function CopyContents({ content }: { content: string }) {
  const { copied, copy } = useCopy();
  const Icon = copied ? Check : Copy;
  return (
    <Hint text={copied ? "Copied" : "Copy contents"} held={copied}>
      <button
        type="button"
        className="icon-button"
        aria-label="Copy contents"
        onClick={() => void copy(content)}
      >
        <Icon size={14} aria-hidden />
      </button>
    </Hint>
  );
}

type FileHeaderProps = {
  sessionId: string;
  path: string;
  file: FileContent | null;
  settled: boolean;
  view: FileView;
  onView: (view: FileView) => void;
};

function FileHeader({ sessionId, path, file, settled, view, onView }: FileHeaderProps) {
  const host = useDaemonState((state) => state.sessions[sessionId]?.host ?? "");
  const place = host === "" ? path : `${host}:${path}`;
  const readable = file !== null && file.kind !== "directory";
  const other = view === "rendered" ? "source" : "rendered";
  const ViewIcon = view === "rendered" ? CodeXml : Eye;
  return (
    <header className="file-header">
      <CopyPath path={path} place={place} disabled={!settled} />
      {readable && (
        <>
          <span className="file-dot" aria-hidden>
            ·
          </span>
          <span className="file-size">{formatSize(file.size)}</span>
        </>
      )}
      <div className="file-actions">
        {file?.kind === "markdown" && (
          <Hint text={`View ${other}`}>
            <button
              type="button"
              className="icon-button"
              aria-label={`View ${other}`}
              onClick={() => onView(other)}
            >
              <ViewIcon size={14} aria-hidden />
            </button>
          </Hint>
        )}
        {file?.content !== undefined && <CopyContents content={file.content} />}
        {readable && file.kind !== "binary" && (
          <Hint text="Download">
            <a
              className="icon-button"
              href={fileUrl(sessionId, path, true)}
              download={file.name}
              aria-label={`Download ${file.name}`}
            >
              <Download size={14} aria-hidden />
            </a>
          </Hint>
        )}
      </div>
    </header>
  );
}

export function FilePane({ tab, focused }: PaneProps<TabOf<"file">>) {
  const { sessionId, path, line } = tab;
  const controller = useWorkbenchController();
  const { data: file, error } = useQueryStatus("file.read", { sessionId, path }, { report: false });
  const settled = file !== null || error !== null;
  const viewport = useRef<HTMLDivElement>(null);
  const { engine, result } = useTextFind({ root: viewport, viewport });
  const searchable = file?.kind === "code" || file?.kind === "markdown";
  const [preferred, setPreferred] = useState<FileView>("rendered");
  const view = line === undefined ? preferred : "source";
  const show = (next: FileView) => {
    setPreferred(next);
    if (next === "rendered" && line !== undefined) {
      controller.edit((workbench) => updateTab(workbench, { kind: "file", sessionId, path }));
    }
  };
  return (
    <div className="file-pane" aria-busy={!settled}>
      <FileHeader
        sessionId={sessionId}
        path={file?.path ?? path}
        file={file}
        settled={settled}
        view={view}
        onView={show}
      />
      <FindBar focused={focused} engine={searchable ? engine : null} result={result} />
      <ScrollPane
        axes="both"
        className="file-scroll"
        viewportClassName="file-viewport"
        viewportRef={viewport}
      >
        {file && <FileBody file={file} tab={tab} view={view} />}
        {error !== null && file === null && (
          <p className="file-message" role="alert">
            {error}
          </p>
        )}
      </ScrollPane>
    </div>
  );
}
