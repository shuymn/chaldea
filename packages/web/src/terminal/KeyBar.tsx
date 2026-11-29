// The key bar (docs/design/t2-terminal.md §2.5, §6.0 "Card mode", "Focus"): a `role="toolbar"`
// with `focusgroup` and a roving-tabindex fallback where it is unsupported (`toolbar` guide),
// beside the terminal inside the lazy chunk. Its buttons keep the terminal's focus
// (`preventDefault` on `pointerdown`) and are disabled through `aria-disabled`, so they stay
// reachable by the arrow keys. Every tap goes to the controller, which writes only through the
// one write latch, and only after the activation guard (§2.5) lets the click through: a press
// begun under one generation never acts under another.

import type { KeyToken } from "@chaldea/contracts/generated/KeyToken";
import { useEffect, useRef, useState } from "react";

import { type AttachController, type BarView, CHOOSE_RESYNCED } from "./attach";
import { ActivationGuard, BAR, isNav, tokenLabel } from "./keys";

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

/** The guard's window listeners: a pointer's cancel, or the window's blur, cancels its presses. */
function useGuard(): ActivationGuard {
  const [guard] = useState(() => new ActivationGuard());
  useEffect(() => {
    const cancel = (e: PointerEvent) => guard.cancel(`p${e.pointerId}`);
    // The window's own blur (the capture listener also sees every element's).
    const blur = (e: FocusEvent) => {
      if (e.target === e.currentTarget) guard.cancel();
    };
    const opts = { capture: true };
    window.addEventListener("pointercancel", cancel, opts);
    window.addEventListener("blur", blur, opts);
    return () => {
      window.removeEventListener("pointercancel", cancel, opts);
      window.removeEventListener("blur", blur, opts);
    };
  }, [guard]);
  return guard;
}

function barLabel(bar: BarView): string {
  const label = (() => {
    switch (bar.mode) {
      case "plain":
        return "Terminal keys";
      case "choose":
        // A resync with no card open pauses the keys with nothing to choose.
        return bar.cards.length === 0 && bar.cause === CHOOSE_RESYNCED ? "Terminal keys paused" : "Choose a card";
      case "unbound":
        return "Unbound terminal keys";
      case "card":
        return `Card keys: ${bar.bound?.toolName ?? ""}`;
    }
  })();
  return bar.current ? label : `${label} (waiting for the thread to catch up)`;
}

export function KeyBar(props: { bar: BarView; ctl: AttachController | null; id: string }) {
  const { bar, ctl, id } = props;
  const ref = useRef<HTMLDivElement>(null);
  useRovingFallback(ref);
  const guard = useGuard();
  const generation = () => ctl?.getState().bar.generation ?? -1;
  /**
   * The guard's handlers for control `key`: its press starts (`keys` limits the keyboard ones,
   * whose repeats never activate), and its activation, which runs `act` only if the guard lets
   * it through.
   */
  const guarded = (key: string, keys: (e: React.KeyboardEvent) => boolean = (e) => e.key === "Enter" || e.key === " ") => ({
    onPointerDown: (e: React.PointerEvent) => guard.start(key, generation(), `p${e.pointerId}`),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (!keys(e)) return;
      if (e.repeat) {
        // A held key's repeats are not fresh presses (as the terminal drops a refused key's
        // repeats, §6.0 "Keyboard").
        e.preventDefault();
        return;
      }
      guard.start(key, generation());
    },
    act: (e: React.SyntheticEvent, act: () => void) => {
      // The pointer a click came from, as Chromium and WebKit report it (none from the keyboard
      // or a script: -1, or no type).
      const n = e.nativeEvent as Partial<PointerEvent>;
      const pointer = typeof n.pointerId === "number" && n.pointerId >= 0 && n.pointerType ? `p${n.pointerId}` : undefined;
      if (guard.click(key, generation(), pointer)) act();
    },
  });
  const usable = (t: KeyToken) =>
    bar.enabled && bar.current && bar.mode !== "choose" && (bar.mode !== "card" || isNav(t) || bar.decide);
  const labelId = `${id}-label`;
  const picker = guarded("picker", () => true);
  const raw = guarded("raw");
  const clear = guarded("clear");
  const retry = guarded("retry");
  const forget = guarded("forget");
  return (
    <div className="keybar flex flex-col gap-1" data-bar-mode={bar.mode}>
      {/* The label is one line and the key row comes next: what changes with the mode is
          below the keys, so a mode change never moves them. */}
      <p id={labelId} className="truncate text-sm font-semibold" data-bar-label="">
        {barLabel(bar)}
      </p>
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
                const key = guarded(k.label);
                return (
                  // Mounted across every mode and binding (focus and the one Tab stop stay);
                  // the guard keeps a press from acting under another.
                  <button
                    key={k.label}
                    type="button"
                    className="control keybar-key"
                    aria-label={k.name}
                    aria-disabled={!usable(k.token)}
                    data-key={k.label}
                    onPointerDown={(e) => {
                      // The terminal keeps focus (§6.0 "Focus").
                      e.preventDefault();
                      key.onPointerDown(e);
                    }}
                    onKeyDown={key.onKeyDown}
                    onClick={(e) =>
                      key.act(e, () => {
                        // A disabled deciding key still reaches the controller, so the latch
                        // can refuse it while a request is in flight.
                        if (ctl?.getState().bar.enabled) ctl.barKey(k.token, e.timeStamp);
                      })
                    }
                  >
                    {k.label}
                  </button>
                );
              })}
            </span>
          </span>
        ))}
      </div>
      <p role="status" className="text-sm" data-bar-cause="">
        {bar.cause ?? ""}
      </p>
      {bar.bound !== null && (
        <p className="text-sm break-words" data-bound-card={bar.bound.approvalId} dir="auto">
          {bar.bound.toolName}: {bar.bound.preview.slice(0, 200)}
        </p>
      )}
      {(bar.cards.length > 0 || bar.mode === "choose") && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {bar.cards.length > 0 && (
            // `min-w-0` on both flex items: a long preview shrinks the picker, never the page.
            <label className="flex min-w-0 items-center gap-2">
              Card
              <select
                className="field min-w-0"
                value={bar.bound?.approvalId ?? ""}
                disabled={!bar.enabled}
                onPointerDown={picker.onPointerDown}
                onKeyDown={picker.onKeyDown}
                onChange={(e) => {
                  const card = e.currentTarget.value;
                  picker.act(e, () => ctl?.pickCard(card));
                }}
              >
                <option value="" disabled>
                  Choose a card…
                </option>
                {bar.cards.map((c) => (
                  <option key={c.approvalId} value={c.approvalId}>
                    {c.toolName}: {c.preview.slice(0, 60)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {(bar.mode === "choose" || bar.mode === "card") && (
            <button
              type="button"
              className="control"
              disabled={!bar.enabled}
              onPointerDown={raw.onPointerDown}
              onKeyDown={raw.onKeyDown}
              onClick={(e) => raw.act(e, () => ctl?.useRawKeys())}
            >
              Use raw terminal keys
            </button>
          )}
        </div>
      )}
      {bar.mode === "card" && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span data-staged="">
            Staged: {bar.staged.length === 0 ? "none" : bar.staged.map(tokenLabel).join(" ")}
          </span>
          <button
            type="button"
            className="control"
            disabled={bar.staged.length === 0}
            onPointerDown={clear.onPointerDown}
            onKeyDown={clear.onKeyDown}
            onClick={(e) => clear.act(e, () => ctl?.clearStaged())}
          >
            Clear
          </button>
        </div>
      )}
      {(bar.retry || bar.forget || bar.result !== null) && (
        <p className="flex flex-wrap items-center gap-2 text-sm" data-card-result="">
          {bar.result !== null && <span>{bar.result}</span>}
          {bar.retry && (
            <button
              type="button"
              className="control"
              onPointerDown={retry.onPointerDown}
              onKeyDown={retry.onKeyDown}
              onClick={(e) => retry.act(e, () => ctl?.retryCard())}
            >
              Retry
            </button>
          )}
          {bar.forget && (
            <button
              type="button"
              className="control"
              onPointerDown={forget.onPointerDown}
              onKeyDown={forget.onKeyDown}
              onClick={(e) => forget.act(e, () => ctl?.forgetCard())}
            >
              Forget
            </button>
          )}
        </p>
      )}
    </div>
  );
}
