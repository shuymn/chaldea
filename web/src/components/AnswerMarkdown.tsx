import {
  imageLinks,
  MarkdownBlock,
  MarkdownRoot,
  useMarkdownBlocks,
  type MarkdownHeadingProps,
} from "@earendil-works/elanor-markdown/react";
import { Heading } from "@earendil-works/elanor-react";
import { memo } from "react";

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

const components = { ...imageLinks, heading: ChatHeading };

type AnswerMarkdownProps = { text: string; writing: boolean };

function AnswerBlocks({ text, writing }: AnswerMarkdownProps) {
  const { settled, open, growing } = useMarkdownBlocks(text, { writing });
  return [...settled, ...open].map((block) => (
    <MarkdownBlock key={block.start} block={block} open={block === growing} />
  ));
}

export const AnswerMarkdown = memo(function AnswerMarkdown(props: AnswerMarkdownProps) {
  return (
    <div className="answer">
      <MarkdownRoot components={components}>
        <AnswerBlocks {...props} />
      </MarkdownRoot>
    </div>
  );
});
