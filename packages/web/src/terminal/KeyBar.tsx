// The key bar (docs/design/t2-terminal.md §2.5, §6.0 "Card mode", "Focus"): a `role="toolbar"`
// with `focusgroup` and a roving-tabindex fallback where it is unsupported (`toolbar` guide),
// beside the terminal inside the lazy chunk. Its buttons keep the terminal's focus
// (`preventDefault` on `pointerdown`) and are disabled through `aria-disabled`, so they stay
// reachable by the arrow keys. Every tap goes to the controller, which writes only through the
// one write latch.

import type { KeyToken } from "@chaldea/contracts/generated/KeyToken";
import { useEffect, useRef } from "react";

import type { AttachController, BarPin, BarView } from "./attach";
import { BAR, isNav, tokenLabel } from "./keys";

const GROUPS = ["Control keys", "Arrow keys", "Choices", "Enter"];

/** The roving tabindex `focusgroup` gives natively (`toolbar` "Fallbacks"), only where it is missing. */
function useRovingFallback(bar: React.RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    const el = bar.current;
    if (el === null || "focusGroup" in HTMLElement.prototype) return;
    const items = () => [...el.querySelectorAll<HTMLButtonElement>("button")];
    items().forEach((b, i) => (b.tabIndex = i === 0 ? 0 : -1));
    const focusin = (e: FocusEvent) => {
      const all = items();
      if (all.includes(e.target as HTMLButtonElement)) for (const b of all) b.tabIndex = b === e.target ? 0 : -1;
    };
    const keydown = (e: KeyboardEvent) => {
      const all = items();
      const i = all.indexOf(e.target as HTMLButtonElement);
      if (i < 0) return;
      const rtl = getComputedStyle(el).direction === "rtl";
      const steps: Record<string, number> = { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1 };
      const to =
        e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : e.key in steps ? (i + steps[e.key]! + all.length) % all.length : null;
      if (to === null) return;
      e.preventDefault();
      all[to]?.focus();
    };
    el.addEventListener("focusin", focusin);
    el.addEventListener("keydown", keydown);
    return () => {
      el.removeEventListener("focusin", focusin);
      el.removeEventListener("keydown", keydown);
    };
  }, [bar]);
}

function barLabel(bar: BarView): string {
  switch (bar.mode) {
    case "plain":
      return "Terminal keys";
    case "unbound":
      return "Unbound terminal keys";
    case "card":
      return `Card keys: ${bar.bound?.toolName ?? ""}`;
    case "stale":
      return `Card keys: ${bar.bound?.toolName ?? ""} (waiting for the thread to catch up)`;
  }
}

export function KeyBar(props: { bar: BarView; ctl: AttachController | null; id: string }) {
  const { bar, ctl, id } = props;
  const ref = useRef<HTMLDivElement>(null);
  useRovingFallback(ref);
  // The pin of the press in progress, taken at its start (pointerdown or the activating
  // keydown): the click acts only on that mode, card, launch, and attempt.
  const pressed = useRef<{ readonly label: string; readonly pin: BarPin } | null>(null);
  const press = (label: string) => {
    if (ctl !== null) pressed.current = { label, pin: ctl.pin() };
  };
  const usable = (t: KeyToken) => bar.enabled && bar.mode !== "stale" && (bar.mode !== "card" || isNav(t) || bar.decide);
  const labelId = `${id}-label`;
  return (
    <div className="keybar flex flex-col gap-1" data-bar-mode={bar.mode}>
      <p id={labelId} className="text-sm font-semibold" data-bar-label="">
        {barLabel(bar)}
      </p>
      {bar.bound !== null && (
        <p className="text-sm break-words" data-bound-card={bar.bound.approvalId} dir="auto">
          {bar.bound.toolName}: {bar.bound.preview.slice(0, 200)}
        </p>
      )}
      {bar.cards.length > 1 && bar.bound !== null && (
        <label className="flex items-center gap-2 text-sm">
          Card
          <select
            className="field"
            value={bar.bound.approvalId}
            disabled={!bar.enabled}
            onChange={(e) => ctl?.bindCard(e.currentTarget.value)}
          >
            {bar.cards.map((c) => (
              <option key={c.approvalId} value={c.approvalId}>
                {c.toolName}: {c.preview.slice(0, 60)}
              </option>
            ))}
          </select>
        </label>
      )}
      <div
        ref={ref}
        role="toolbar"
        aria-labelledby={labelId}
        {...({ focusgroup: "toolbar wrap" } as Record<string, string>)}
        className="flex flex-wrap items-center gap-1"
      >
        {BAR.map((group, g) => (
          <span key={GROUPS[g]} className="contents">
            {g > 0 && <span role="separator" aria-orientation="vertical" className="keybar-sep" />}
            <span role="group" aria-label={GROUPS[g]} className="flex gap-1">
              {group.map((k) => {
                const off = !usable(k.token);
                return (
                  <button
                    key={k.label}
                    type="button"
                    className="control keybar-key"
                    aria-label={k.name}
                    aria-disabled={off}
                    data-key={k.label}
                    // The terminal keeps focus (§6.0 "Focus").
                    onPointerDown={(e) => {
                      e.preventDefault();
                      press(k.label);
                    }}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" && e.key !== " ") return;
                      // A held key's repeats are not fresh presses: no repeated activation
                      // (as the terminal drops a refused key's repeats, §6.0 "Keyboard").
                      if (e.repeat) {
                        e.preventDefault();
                        return;
                      }
                      press(k.label);
                    }}
                    onClick={(e) => {
                      const p = pressed.current;
                      pressed.current = null;
                      // A disabled deciding key still reaches the controller, so the latch can
                      // refuse it while a request is in flight.
                      if (bar.enabled && ctl !== null) ctl.barKey(k.token, e.timeStamp, p?.label === k.label ? p.pin : ctl.pin());
                    }}
                  >
                    {k.label}
                  </button>
                );
              })}
            </span>
          </span>
        ))}
      </div>
      {bar.mode === "card" && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span data-staged="">
            Staged: {bar.staged.length === 0 ? "none" : bar.staged.map(tokenLabel).join(" ")}
          </span>
          <button type="button" className="control" disabled={bar.staged.length === 0} onClick={() => ctl?.clearStaged()}>
            Clear
          </button>
          <button type="button" className="control" disabled={!bar.enabled} onClick={() => ctl?.useRawKeys()}>
            Use raw terminal keys
          </button>
        </div>
      )}
      {(bar.retry || bar.forget || bar.result !== null) && (
        <p className="flex flex-wrap items-center gap-2 text-sm" data-card-result="">
          {bar.result !== null && <span>{bar.result}</span>}
          {bar.retry && (
            <button type="button" className="control" onClick={() => ctl?.retryCard()}>
              Retry
            </button>
          )}
          {bar.forget && (
            <button type="button" className="control" onClick={() => ctl?.forgetCard()}>
              Forget
            </button>
          )}
        </p>
      )}
    </div>
  );
}
