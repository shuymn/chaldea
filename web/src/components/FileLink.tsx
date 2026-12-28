import { markdownComponents, type MarkdownLinkProps } from "@earendil-works/elanor-markdown/react";
import { MessageSquare } from "lucide-react";
import { createContext, use, type ReactNode } from "react";

import { useDaemonState } from "../client/context";
import { addressedSession } from "../client/route";
import { useWorkspaceController } from "../host/workspace";
import { linkedFile, rangeSuffix, resolvePath, type FileReference } from "../state/files";
import { useOpenBeside } from "./FileCard";
import { FileIcon } from "./FileIcon";
import { HarnessGlyph } from "./HarnessGlyph";

export type FileScope = { sessionId: string; directory?: string };

export const FileScopeContext = createContext<FileScope>({ sessionId: "" });

type InAppAnchorProps = { title?: string; onOpen: () => void; children: ReactNode };

function InAppAnchor({ title, onOpen, children }: InAppAnchorProps) {
  return (
    <a
      role="link"
      tabIndex={0}
      className="file-link"
      title={title}
      onClick={(event) => {
        event.preventDefault();
        if (window.getSelection()?.isCollapsed !== false) {
          onOpen();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      {children}
    </a>
  );
}

type SessionAnchorProps = Pick<MarkdownLinkProps, "children"> & { sessionId: string };

function SessionAnchor({ sessionId, children }: SessionAnchorProps) {
  const target = useDaemonState((state) => state.sessions[sessionId]?.target);
  const workspace = useWorkspaceController();
  return (
    <InAppAnchor onOpen={() => workspace.show(sessionId)}>
      <span className="session-link-icon">
        {target === undefined ? (
          <MessageSquare size={14} aria-hidden />
        ) : (
          <HarnessGlyph target={target} />
        )}
      </span>
      {children}
    </InAppAnchor>
  );
}

type FileAnchorProps = Pick<MarkdownLinkProps, "children"> & { file: FileReference };

function FileAnchor({ file: { path: linked, ...range }, children }: FileAnchorProps) {
  const { sessionId, directory } = use(FileScopeContext);
  const cwd = useDaemonState((state) => state.sessions[sessionId]?.cwd ?? "");
  const host = useDaemonState((state) => state.sessions[sessionId]?.host ?? "");
  const openBeside = useOpenBeside(sessionId);
  const path = resolvePath(directory ?? cwd, linked);
  const located = path + rangeSuffix(range);
  return (
    <InAppAnchor
      title={host === "" ? located : `${host}:${located}`}
      onOpen={() => openBeside({ kind: "file", sessionId, path, ...range })}
    >
      <FileIcon path={path} className="file-link-icon" />
      {children}
    </InAppAnchor>
  );
}

export function AnswerLink(props: MarkdownLinkProps) {
  const { target, children } = props;
  const href = target.kind === "web" ? target.href : "";
  const sessionId = addressedSession(href);
  if (sessionId !== null) {
    return <SessionAnchor sessionId={sessionId}>{children}</SessionAnchor>;
  }
  const file = linkedFile(href);
  return file ? (
    <FileAnchor file={file}>{children}</FileAnchor>
  ) : (
    <markdownComponents.link {...props} />
  );
}
