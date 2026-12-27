import { ChartColumn, FileText, Quote as QuoteMark, Workflow } from "lucide-react";

import type { Quote } from "../state/protocol";
import { FileIcon } from "./FileIcon";

const icons: Record<string, typeof QuoteMark> = {
  markdown: FileText,
  widget: ChartColumn,
  subagent: Workflow,
};

export function QuoteIcon({ kind, sourceId }: Pick<Quote, "kind" | "sourceId">) {
  if (kind === "file") {
    return <FileIcon path={sourceId} size={12} />;
  }
  const Icon = icons[kind] ?? QuoteMark;
  return <Icon size={12} aria-hidden />;
}

export function QuoteSummary({ quote }: { quote: Quote }) {
  const { title, excerpt } = quote;
  return (
    <span className="quote-summary">
      <QuoteIcon {...quote} />
      <span className="truncate">{[title, excerpt].filter(Boolean).join(" · ")}</span>
    </span>
  );
}
