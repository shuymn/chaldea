import { markdownComponents, type MarkdownLinkProps } from "@earendil-works/elanor-markdown/react";
import { createContext, use, type KeyboardEvent, type MouseEvent } from "react";

import { useDaemonState } from "../client/context";
import { linkedFile, resolvePath, type FileReference } from "../state/files";
import { useOpenBeside } from "./FileCard";
import { FileIcon } from "./FileIcon";

export type FileScope = { sessionId: string; directory?: string };

export const FileScopeContext = createContext<FileScope>({ sessionId: "" });

type FileAnchorProps = Pick<MarkdownLinkProps, "children"> & { file: FileReference };

function FileAnchor({ file: { path: linked, line }, children }: FileAnchorProps) {
  const { sessionId, directory } = use(FileScopeContext);
  const cwd = useDaemonState((state) => state.sessions[sessionId]?.cwd ?? "");
  const host = useDaemonState((state) => state.sessions[sessionId]?.host ?? "");
  const openBeside = useOpenBeside(sessionId);
  const path = resolvePath(directory ?? cwd, linked);
  const located = `${path}${line === undefined ? "" : `:${line}`}`;
  const open = (event: MouseEvent | KeyboardEvent) => {
    event.preventDefault();
    openBeside({ kind: "file", sessionId, path, ...(line !== undefined && { line }) });
  };
  return (
    <a
      role="link"
      tabIndex={0}
      className="file-link"
      title={host === "" ? located : `${host}:${located}`}
      onClick={(event) => window.getSelection()?.isCollapsed !== false && open(event)}
      onKeyDown={(event) => event.key === "Enter" && open(event)}
    >
      <FileIcon path={path} className="file-link-icon" />
      {children}
    </a>
  );
}

export function AnswerLink(props: MarkdownLinkProps) {
  const { target, children } = props;
  const file = target.kind === "web" ? linkedFile(target.href) : null;
  return file ? (
    <FileAnchor file={file}>{children}</FileAnchor>
  ) : (
    <markdownComponents.link {...props} />
  );
}
