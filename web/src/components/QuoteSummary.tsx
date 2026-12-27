import { ChartColumn, FileCode, FileText, Quote as QuoteMark, Workflow } from "lucide-react";

import type { Quote } from "../state/protocol";

const icons: Record<string, typeof QuoteMark> = {
  markdown: FileText,
  widget: ChartColumn,
  subagent: Workflow,
  file: FileCode,
};

export function QuoteIcon({ kind }: { kind: string }) {
  const Icon = icons[kind] ?? QuoteMark;
  return <Icon size={12} aria-hidden />;
}

export function QuoteSummary({ quote }: { quote: Quote }) {
  const { kind, title, excerpt } = quote;
  return (
    <span className="quote-summary">
      <QuoteIcon kind={kind} />
      <span className="truncate">{[title, excerpt].filter(Boolean).join(" · ")}</span>
    </span>
  );
}
