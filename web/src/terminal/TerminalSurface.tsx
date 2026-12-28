import {
  memo,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type CSSProperties,
  type FormEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type WheelEvent,
} from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { FindBar } from "../components/FindBar";
import { nothingFound } from "../find/finder";
import { findCommandOf } from "../host/platform";
import { useCoarsePointer, useMobile } from "../host/posture";
import type { SurfaceProps } from "../host/panes";
import { useImeGuard } from "../input/useImeGuard";
import { usePaneFocus } from "../input/usePaneFocus";
import type { TabOf } from "../state/workbench";
import type { CellStyle, Cursor, Rgb, Row, Run, Underline } from "./frame";
import { fitGrid, type CellSize } from "./geometry";
import { KeyBar } from "./KeyBar";
import { ModifierLatch } from "./latch";
import { loadGhosttyVt } from "./load";
import { joinRows, selectedRows } from "./selection";
import type { CellSpan } from "./search";
import { TerminalSession } from "./session";
import type { TerminalColors } from "./terminal";

const probeText = "0".repeat(64);
const resizeInterval = 100;
const defaultGrid = { cols: 80, rows: 24, cellWidth: 8, cellHeight: 20 };
const underlineStyles: Record<Exclude<Underline, "none">, string> = {
  single: "solid",
  double: "double",
  curly: "wavy",
  dotted: "dotted",
  dashed: "dashed",
};

function themeColors(): TerminalColors {
  const styles = getComputedStyle(document.documentElement);
  const color = (token: string): Rgb => {
    const value = Number.parseInt(styles.getPropertyValue(token).trim().slice(1), 16);
    return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
  };
  return {
    foreground: color("--text-code"),
    background: color("--bg-canvas"),
    cursor: color("--text-primary"),
    ansi: Array.from({ length: 16 }, (_, index) => color(`--terminal-ansi-${index}`)),
  };
}

function runStyle(style: CellStyle | null, cells: number): CSSProperties {
  const width = { inlineSize: `calc(${cells} * var(--terminal-cell))` };
  if (style === null) {
    return width;
  }
  const { underline, underlineColor, strikethrough, overline } = style;
  const lines = [
    underline !== "none" && "underline",
    strikethrough && "line-through",
    overline && "overline",
  ].filter(Boolean);
  return {
    ...width,
    color: style.invisible ? "transparent" : (style.foreground ?? undefined),
    backgroundColor: style.background ?? undefined,
    fontWeight: style.bold ? 700 : undefined,
    fontStyle: style.italic ? "italic" : undefined,
    textDecorationLine: lines.length > 0 ? lines.join(" ") : undefined,
    textDecorationStyle:
      underline === "none"
        ? undefined
        : (underlineStyles[underline] as CSSProperties["textDecorationStyle"]),
    textDecorationColor: underlineColor ?? undefined,
  };
}

function RunView({ run: { text, cells, style, href } }: { run: Run }) {
  return (
    <span
      className="terminal-run"
      data-blink={style?.blink || undefined}
      data-faint={style?.faint || undefined}
      data-link={href ?? undefined}
      style={runStyle(style, cells)}
    >
      {text}
    </span>
  );
}

const RowView = memo(function RowView({ row: { runs, wrapped } }: { row: Row }) {
  return (
    <div className="terminal-row" data-wrapped={wrapped || undefined}>
      {runs.map((run, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- Runs have no identity beyond their position.
        <RunView key={index} run={run} />
      ))}
    </div>
  );
});

function cellPosition({ x, y }: Pick<Cursor, "x" | "y">): CSSProperties {
  return {
    insetInlineStart: `calc(${x} * var(--terminal-cell))`,
    insetBlockStart: `calc(${y} * var(--terminal-line))`,
  };
}

function useSession(terminalId: string): TerminalSession | null {
  const daemon = useDaemon();
  const [session, setSession] = useState<TerminalSession | null>(null);
  useEffect(() => {
    let opened: TerminalSession | undefined;
    let current = true;
    loadGhosttyVt().then(
      (vt) => {
        if (current) {
          const { cols, rows } = daemon.getState().terminals[terminalId] ?? defaultGrid;
          opened = new TerminalSession(vt, terminalId, {
            grid: { ...defaultGrid, cols, rows },
            colors: themeColors(),
            onUnseenOutput: () => daemon.recordTerminalActivity(terminalId),
          });
          setSession(opened);
        }
      },
      (error: unknown) => current && daemon.report(error),
    );
    return () => {
      current = false;
      opened?.dispose();
    };
  }, [daemon, terminalId]);
  return session;
}

function useFittedGrid(session: TerminalSession, visible: boolean) {
  const screen = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLSpanElement>(null);
  const [cell, setCell] = useState<CellSize>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    if (!visible || !screen.current || !probe.current) {
      return;
    }
    const [container, sample] = [screen.current, probe.current];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waiting = false;
    const fit = () => {
      const sampled = sample.getBoundingClientRect();
      const measured = { width: sampled.width / probeText.length, height: sampled.height };
      setCell((previous) =>
        previous.width === measured.width && previous.height === measured.height
          ? previous
          : measured,
      );
      const grid = fitGrid(container.clientWidth, container.clientHeight, measured);
      if (grid) {
        session.resize(grid);
      }
    };
    const schedule = () => {
      if (timer !== undefined) {
        waiting = true;
        return;
      }
      fit();
      timer = setTimeout(() => {
        timer = undefined;
        if (waiting) {
          waiting = false;
          schedule();
        }
      }, resizeInterval);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(container);
    observer.observe(sample);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [session, visible]);
  return { screen, probe, cell };
}

function useTerminalInput(
  session: TerminalSession,
  latch: ModifierLatch,
  input: RefObject<HTMLTextAreaElement | null>,
) {
  const consumed = useRef("");
  const pressLatched = (text: string): boolean => {
    const modified = latch.typed(text);
    return modified !== null && session.pressKey(modified);
  };
  const { onKeyDown, ...ime } = useImeGuard({
    onKeyDown: (event) => {
      if (
        event.metaKey ||
        event.key === "Dead" ||
        event.key === "Process" ||
        findCommandOf(event.nativeEvent) !== undefined
      ) {
        return;
      }
      if (session.pressKey(latch.apply(event.nativeEvent))) {
        event.preventDefault();
        input.current?.focus({ preventScroll: true });
      }
    },
    onCompose: (composing, target) => {
      consumed.current = "";
      target.toggleAttribute("data-composing", composing);
      if (!composing && target instanceof HTMLTextAreaElement) {
        target.value = "";
      }
    },
    onCommit: (data) => {
      const { current: sent } = consumed;
      session.insertText(data.startsWith(sent) ? data.slice(sent.length) : data);
    },
  });
  return {
    onKeyDown,
    ...ime,
    onInput: ({ currentTarget }: FormEvent<HTMLTextAreaElement>) => {
      const { value } = currentTarget;
      if (currentTarget.hasAttribute("data-composing")) {
        const typed = value.slice(consumed.current.length);
        if (pressLatched(typed)) {
          consumed.current = value;
        }
        return;
      }
      if (!pressLatched(value)) {
        session.insertText(value);
      }
      currentTarget.value = "";
    },
    onPaste: (event: ClipboardEvent<HTMLElement>) => {
      event.preventDefault();
      session.paste(event.clipboardData.getData("text/plain"));
    },
  };
}

function useKeyBar(): boolean {
  const coarse = useCoarsePointer();
  return useMobile() || coarse;
}

function CursorView({ cursor }: { cursor: Cursor }) {
  return (
    <span
      className="terminal-cursor"
      data-shape={cursor.shape}
      style={{
        ...cellPosition(cursor),
        inlineSize: `calc(${cursor.cells} * var(--terminal-cell))`,
      }}
      aria-hidden
    >
      {cursor.text}
    </span>
  );
}

function MatchView({ span: { x, y, cells, current } }: { span: CellSpan }) {
  return (
    <span
      className="terminal-match"
      data-current={current || undefined}
      style={{ ...cellPosition({ x, y }), inlineSize: `calc(${cells} * var(--terminal-cell))` }}
      aria-hidden
    />
  );
}

function openLink(event: MouseEvent): void {
  const { target, metaKey, ctrlKey } = event;
  const link = target instanceof Element && target.closest<HTMLElement>("[data-link]");
  const selecting = window.getSelection()?.isCollapsed === false;
  if (link && (metaKey || ctrlKey) && !selecting) {
    event.preventDefault();
    window.open(link.dataset.link, "_blank", "noopener,noreferrer");
  }
}

type ScreenProps = { session: TerminalSession; label: string; visible: boolean; focused: boolean };

function TerminalScreen({ session, label, visible, focused }: ScreenProps) {
  const { frame, found, title, exitCode } = useSyncExternalStore(
    session.subscribe,
    session.getView,
  );
  const { screen, probe, cell } = useFittedGrid(session, visible);
  const input = useRef<HTMLTextAreaElement>(null);
  const [latch] = useState(() => new ModifierLatch());
  const keyed = useKeyBar();
  const { onKeyDown, onPaste, ...textInput } = useTerminalInput(session, latch, input);
  const pending = useRef(0);
  const pointers = useRef(new Map<number, number>());

  useEffect(() => {
    if (!visible) {
      pointers.current.clear();
      pending.current = 0;
    }
    session.setVisible(visible);
  }, [session, visible]);
  usePaneFocus(focused, input, () => input.current?.focus({ preventScroll: true }));

  const scroll = (lines: number) => {
    pending.current += lines;
    const rows = Math.trunc(pending.current);
    pending.current -= rows;
    if (rows !== 0) {
      session.scrollBy(rows);
    }
  };
  const linesIn = (pixels: number) => pixels / (cell.height || defaultGrid.cellHeight);
  const turnWheel = ({ deltaMode, deltaY, nativeEvent }: WheelEvent) =>
    scroll(deltaMode === nativeEvent.DOM_DELTA_LINE ? deltaY : linesIn(deltaY));
  const touch = ({ pointerType, pointerId, clientY }: ReactPointerEvent) => {
    if (pointerType === "touch") {
      pending.current = 0;
      pointers.current.set(pointerId, clientY);
    }
  };
  const drag = useEffectEvent(({ pointerId, clientY }: PointerEvent) => {
    const previous = pointers.current.get(pointerId);
    if (previous === undefined) {
      return;
    }
    pointers.current.set(pointerId, clientY);
    if (pointers.current.size === 1 && window.getSelection()?.isCollapsed !== false) {
      scroll(linesIn(previous - clientY));
    }
  });
  useEffect(() => {
    const { current: touches } = pointers;
    const lift = ({ pointerId }: PointerEvent) => {
      if (touches.delete(pointerId)) {
        pending.current = 0;
      }
    };
    const attachment = new AbortController();
    const { signal } = attachment;
    window.addEventListener("pointermove", (event) => drag(event), { signal });
    window.addEventListener("pointerup", lift, { signal });
    window.addEventListener("pointercancel", lift, { signal });
    return () => {
      attachment.abort();
      touches.clear();
    };
  }, []);
  const copy = (event: ClipboardEvent) => {
    const selection = window.getSelection();
    const rows = selection && screen.current ? selectedRows(selection, screen.current) : [];
    if (rows.length > 0) {
      event.preventDefault();
      event.clipboardData.setData("text/plain", joinRows(rows));
    }
  };
  const refocus = () => {
    if (window.getSelection()?.isCollapsed !== false) {
      input.current?.focus({ preventScroll: true });
    }
  };

  return (
    <div
      className="terminal"
      role="group"
      aria-label={title || label}
      tabIndex={-1}
      style={
        {
          "--terminal-cell": `${cell.width}px`,
          color: frame.foreground,
          backgroundColor: frame.background,
        } as CSSProperties
      }
      onClick={openLink}
      onContextMenu={openLink}
      onCopy={copy}
      onKeyDown={onKeyDown}
      onMouseUp={refocus}
      onPaste={onPaste}
      onWheel={turnWheel}
    >
      <div className="terminal-screen" ref={screen} onPointerDown={touch}>
        <span className="terminal-probe" ref={probe} aria-hidden>
          {probeText}
        </span>
        <div className="terminal-rows">
          {frame.rows.map((row) => (
            <RowView key={row.id} row={row} />
          ))}
        </div>
        {found?.spans.map((span) => (
          <MatchView key={`${span.x}:${span.y}`} span={span} />
        ))}
        {frame.cursor && exitCode === null && <CursorView cursor={frame.cursor} />}
        <textarea
          autoComplete="off"
          data-1p-ignore
          ref={input}
          className="terminal-input"
          data-pane-input={focused || undefined}
          aria-label="Terminal input"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          rows={1}
          style={frame.cursor ? cellPosition(frame.cursor) : undefined}
          {...textInput}
        />
      </div>
      {exitCode !== null && <p className="terminal-exit">Process exited with code {exitCode}</p>}
      {keyed && exitCode === null && <KeyBar session={session} latch={latch} />}
    </div>
  );
}

function selectedTerminalText(scope: Element): string {
  const selection = window.getSelection();
  const screen = scope.querySelector<HTMLElement>(".terminal-screen");
  return selection && screen ? joinRows(selectedRows(selection, screen)) : "";
}

function TerminalFind({ session, focused }: { session: TerminalSession; focused: boolean }) {
  const { found } = useSyncExternalStore(session.subscribe, session.getView);
  return (
    <FindBar
      focused={focused}
      engine={session.find}
      result={found ?? nothingFound}
      selectedText={selectedTerminalText}
    />
  );
}

export function TerminalSurface({ tab, visible, focused }: SurfaceProps<TabOf<"terminal">>) {
  const { terminalId } = tab;
  const session = useSession(terminalId);
  const label = useDaemonState((state) => state.terminals[terminalId]?.title ?? "Terminal");
  return (
    session && (
      <>
        <TerminalFind session={session} focused={focused} />
        <TerminalScreen session={session} label={label} visible={visible} focused={focused} />
      </>
    )
  );
}
