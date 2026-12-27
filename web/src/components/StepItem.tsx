import { Collapsible } from "@base-ui/react/collapsible";
import {
  ChevronRight,
  FileText,
  Globe,
  Pencil,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
} from "lucide-react";
import { memo, useMemo, useState, type ReactNode } from "react";

import { formatDuration } from "../state/format";
import {
  presentStep,
  type DiffRow,
  type DiffStat,
  type Step,
  type StepDetail,
  type StepView,
} from "../state/steps";
import { ScrollPane } from "./ScrollPane";

const icons = {
  file: FileText,
  pencil: Pencil,
  trash: Trash2,
  search: Search,
  globe: Globe,
  terminal: Terminal,
  sparkles: Sparkles,
  wrench: Wrench,
};

const diffLimit = 20;
const outputLimit = 16;
const commandLimit = 12;

type ClampedProps<T> = {
  items: T[];
  limit: number;
  more: string;
  children: (visible: T[]) => ReactNode;
};

function Clamped<T>({ items, limit, more, children }: ClampedProps<T>) {
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      {children(expanded ? items : items.slice(0, limit))}
      {items.length > limit && (
        <button type="button" className="step-more" onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show fewer lines" : more}
        </button>
      )}
    </>
  );
}

function DiffPanel({ rows }: { rows: DiffRow[] }) {
  return (
    <Clamped items={rows} limit={diffLimit} more={`Show all ${rows.length} lines`}>
      {(visible) => (
        <ScrollPane axes="x" className="step-diff">
          <div className="step-diff-rows">
            {visible.map(({ type, text }, index) => (
              <div key={index} className="diff-row" data-type={type}>
                {text}
              </div>
            ))}
          </div>
        </ScrollPane>
      )}
    </Clamped>
  );
}

function TextPanel(props: { className: string; text: string; limit: number; more?: string }) {
  const lines = props.text.split("\n");
  const more = props.more ?? `Show all ${lines.length} lines`;
  return (
    <div className="step-section">
      <Clamped items={lines} limit={props.limit} more={more}>
        {(visible) => <pre className={props.className}>{visible.join("\n")}</pre>}
      </Clamped>
    </div>
  );
}

function DetailPanel({ detail }: { detail: StepDetail }) {
  return (
    <>
      {detail.thought !== "" && <div className="step-thought">{detail.thought}</div>}
      {detail.fullCommand !== "" && (
        <TextPanel
          className="step-command"
          text={`$ ${detail.fullCommand}`}
          limit={commandLimit}
          more="Show full command"
        />
      )}
      {detail.diff.length > 0 && <DiffPanel rows={detail.diff} />}
      {detail.output !== "" && (
        <TextPanel className="step-output" text={detail.output} limit={outputLimit} />
      )}
    </>
  );
}

function DiffCount({ added, removed }: DiffStat) {
  const unchanged = added === 0 && removed === 0;
  return (
    <>
      {(added > 0 || unchanged) && <span className="diff-added">+{added}</span>}
      {(removed > 0 || unchanged) && <span className="diff-removed">−{removed}</span>}
    </>
  );
}

function StepSummary({ view }: { view: StepView }) {
  const Icon = icons[view.icon];
  const { diffStat, exitCode, durationMs } = view;
  return (
    <>
      <span className="step-label">
        <Icon size={14} aria-hidden />
        {view.verb !== "" && (
          <span className="step-verb" data-failed={view.failed || undefined}>
            {view.verb}
          </span>
        )}
        <span
          className="step-target"
          data-category={view.category}
          data-failed={(view.failed && view.verb === "") || undefined}
        >
          {view.target}
        </span>
      </span>
      <span className="step-meta">
        {diffStat && <DiffCount {...diffStat} />}
        {exitCode !== null && exitCode !== 0 && <span className="step-exit">exit {exitCode}</span>}
        {durationMs !== null && durationMs >= 100 && <span>{formatDuration(durationMs)}</span>}
        {view.hasDetail && <ChevronRight size={12} className="chevron" aria-hidden />}
      </span>
    </>
  );
}

type StepItemProps = { step: Step; cwd: string; active: boolean };

export const StepItem = memo(function StepItem({ step, cwd, active }: StepItemProps) {
  const view = useMemo(() => presentStep(step, { cwd, active }), [step, cwd, active]);
  if (!view.hasDetail) {
    return (
      <li>
        <div className="step-row">
          <StepSummary view={view} />
        </div>
      </li>
    );
  }
  return (
    <Collapsible.Root render={<li />}>
      <Collapsible.Trigger className="step-row">
        <StepSummary view={view} />
      </Collapsible.Trigger>
      <Collapsible.Panel className="step-detail">
        <DetailPanel detail={view.detail} />
      </Collapsible.Panel>
    </Collapsible.Root>
  );
});
