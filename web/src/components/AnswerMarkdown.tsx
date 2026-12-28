import {
  imageLinks,
  MarkdownBlock,
  MarkdownRoot,
  useMarkdownBlocks,
  type MarkdownHeadingProps,
} from "@earendil-works/elanor-markdown/react";
import { Heading } from "@earendil-works/elanor-react";
import { memo, useMemo } from "react";

import type { CiteOrigin } from "../cite/citations";
import { useCiteSource } from "../cite/context";
import { parseSessionLink, sessionAddress } from "../client/route";
import { fileLink, fileReference } from "../state/files";
import { AnswerLink, FileScopeContext, type FileScope } from "./FileLink";

function ChatHeading({ depth, align, children }: MarkdownHeadingProps) {
  return (
    <Heading
      level={Math.max(2, depth) as 2 | 3 | 4 | 5 | 6}
      size={6}
      dir="auto"
      data-heading-depth={depth}
      style={align ? { textAlign: align } : undefined}
    >
      {children}
    </Heading>
  );
}

const components = { ...imageLinks, heading: ChatHeading, link: AnswerLink };

function linkFiles(url: string, kind: "link" | "image", defaultUrl: string | null) {
  if (kind !== "link" || defaultUrl !== null) {
    return defaultUrl;
  }
  const sessionId = parseSessionLink(url);
  if (sessionId !== null) {
    return sessionAddress(sessionId);
  }
  const file = fileReference(url);
  return file && fileLink(file);
}

type AnswerMarkdownProps = { text: string; writing: boolean };

function AnswerBlocks({ text, writing }: AnswerMarkdownProps) {
  const { settled, open, growing } = useMarkdownBlocks(text, { writing });
  return [...settled, ...open].map((block) => (
    <MarkdownBlock key={block.start} block={block} open={block === growing} />
  ));
}

export const AnswerMarkdown = memo(function AnswerMarkdown(
  props: AnswerMarkdownProps & FileScope & { origin: CiteOrigin },
) {
  const { sessionId, directory } = props;
  const scope = useMemo(
    () => ({ sessionId, ...(directory !== undefined && { directory }) }),
    [sessionId, directory],
  );
  const source = useCiteSource(props.origin);
  return (
    <div className="answer" {...source}>
      <FileScopeContext value={scope}>
        <MarkdownRoot components={components} urlTransform={linkFiles}>
          <AnswerBlocks text={props.text} writing={props.writing} />
        </MarkdownRoot>
      </FileScopeContext>
    </div>
  );
});
