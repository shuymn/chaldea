import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  chromeRegions,
  trackChromeRegions,
  type ChromeRegions,
  type ChromeSurvey,
} from "./chrome-regions";

const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const nothing: ChromeSurvey = { bars: [], controls: [], actions: [], popupOpen: false };

test("only bars at the top of the window drag it", () => {
  const sidebar = box(10, 0, 255, 36);
  const top = box(276, 0, 600, 36);
  const inset = box(876, 1, 564, 36);
  const lower = box(276, 450, 1164, 36);
  const hidden = box(0, 0, 0, 0);
  const { dragRegions } = chromeRegions({ ...nothing, bars: [sidebar, top, inset, lower, hidden] });
  expect(dragRegions).toEqual([sidebar, top, inset]);
});

test("controls in the top bars keep one more pixel on every side", () => {
  const { interactiveRegions } = chromeRegions({
    ...nothing,
    bars: [box(276, 0, 600, 36), box(276, 450, 600, 36)],
    controls: [
      box(276.5, 0, 80, 36),
      box(872, 0, 9, 900),
      box(300, 450, 24, 24),
      box(400, 6, 0, 24),
    ],
  });
  expect(interactiveRegions).toEqual([box(275.5, -1, 82, 38), box(871, -1, 11, 902)]);
});

test("an open popup takes the next press on a bar", () => {
  expect(
    chromeRegions({
      ...nothing,
      bars: [box(0, 0, 600, 36)],
      controls: [box(0, 0, 80, 36)],
      popupOpen: true,
    }),
  ).toMatchObject({ dragRegions: [], interactiveRegions: [] });
});

test("an action is guarded where its scroll panes show it", () => {
  const list = box(0, 100, 276, 200);
  const { guardedRegions } = chromeRegions({
    ...nothing,
    actions: [
      { rect: box(900, 800, 80, 24), clips: [] },
      { rect: box(240, 90, 20, 20), clips: [list, box(0, 0, 276, 900)] },
      { rect: box(240, 310, 20, 20), clips: [list] },
      { rect: box(0, 0, 0, 0), clips: [] },
    ],
  });
  expect(guardedRegions).toEqual([box(900, 800, 80, 24), box(240, 100, 20, 10)]);
});

test("actions stay unmeasured while the window is focused", () => {
  expect(chromeRegions({ ...nothing, actions: null })).toMatchObject({
    guardedRegions: [],
    guardsMeasured: false,
  });
  expect(chromeRegions(nothing).guardsMeasured).toBe(true);
});

class FakeElement {
  readonly selector: string;
  readonly rect: ReturnType<typeof box>;
  constructor(selector: string, rect = box(0, 0, 0, 0)) {
    this.selector = selector;
    this.rect = rect;
  }
  matches(selectors: string): boolean {
    return selectors.split(/, (?![^(]*\))/).includes(this.selector);
  }
  closest(selectors: string): FakeElement | null {
    return this.matches(selectors) ? this : null;
  }
  checkVisibility(): boolean {
    return true;
  }
  getBoundingClientRect() {
    return this.rect;
  }
}
class FakeText {
  readonly parentElement = null;
}

describe("tracking", () => {
  const band = new FakeElement(".band", box(0, 0, 900, 36));
  const approve = new FakeElement("[data-click-guard]", box(700, 500, 80, 24));
  const transcript = new FakeElement(".scroll-viewport", box(0, 36, 900, 600));
  const answer = new FakeElement(".answer");
  const root = new FakeElement("html", box(0, 0, 900, 700));
  const elements: FakeElement[] = [];
  const listeners = new Map<string, (event: object) => void>();
  const query = vi.fn((selectors: string) =>
    elements.filter((element) => element.matches(selectors)),
  );
  let mutate: (records: object[]) => void;
  let resize: () => void;
  let focused: boolean;
  let reports: ChromeRegions[];

  const emit = (type: string, target: unknown = root) =>
    listeners.get(type)?.({ type, target, timeStamp: performance.now() });
  const change = (target: unknown, addedNodes: unknown[] = []) =>
    mutate([{ target, addedNodes, removedNodes: [] }]);
  const wheel = () => {
    emit("wheel", transcript);
    emit("scroll", transcript);
  };
  const focus = (next: boolean) => {
    focused = next;
    emit("chaldea:window-focus");
  };
  const work = () => {
    vi.advanceTimersByTime(20);
    const done = { queries: query.mock.calls.length, reports: reports.length };
    query.mockClear();
    reports.length = 0;
    return done;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    focused = true;
    reports = [];
    elements.splice(0, elements.length, band, approve);
    listeners.clear();
    const listen = (type: string, listener: (event: object) => void) =>
      listeners.set(type, listener);
    vi.stubGlobal("Element", FakeElement);
    vi.stubGlobal("Text", FakeText);
    vi.stubGlobal("window", {
      addEventListener: listen,
      host: { isWindowFocused: () => focused },
    });
    vi.stubGlobal("document", {
      addEventListener: listen,
      documentElement: root,
      fonts: { ready: new Promise(() => {}) },
      hidden: false,
      querySelectorAll: query,
    });
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 16));
    vi.stubGlobal(
      "MutationObserver",
      class {
        constructor(callback: typeof mutate) {
          mutate = callback;
        }
        observe() {}
      },
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: typeof resize) {
          resize = callback;
        }
        observe() {}
      },
    );
    trackChromeRegions((regions) => reports.push(regions));
    resize();
    work();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test("a focused window ignores what happens below its bars", () => {
    for (const target of [answer, transcript, approve, new FakeText()]) {
      change(target);
    }
    change(answer, [new FakeElement("[data-click-guard]")]);
    emit("transitionend", answer);
    emit("animationend", answer);
    wheel();
    vi.advanceTimersByTime(500);
    expect(work()).toEqual({ queries: 0, reports: 0 });
  });

  test("a focused window follows its bars and popups without looking for actions", () => {
    for (const [target, added] of [
      [band, []],
      [new FakeElement(".pane"), []],
      [answer, [new FakeElement(".floating")]],
    ] as const) {
      change(target, [...added]);
      vi.advanceTimersByTime(20);
      expect(query.mock.calls.flat()).not.toContain("[data-click-guard]");
      expect(work().queries).toBeGreaterThan(0);
    }
  });

  test("a portaled dialog takes the bars until it closes", () => {
    const dialog = new FakeElement('[role="dialog"]', box(0, 0, 900, 700));
    elements.push(dialog);
    change(answer, [dialog]);
    vi.advanceTimersByTime(20);
    expect(reports.at(-1)?.dragRegions).toEqual([]);
    elements.splice(elements.indexOf(dialog), 1);
    mutate([{ target: answer, addedNodes: [], removedNodes: [dialog] }]);
    vi.advanceTimersByTime(20);
    expect(reports.at(-1)?.dragRegions).toEqual([band.rect]);
  });

  test("a change during a scroll waits for its rest", () => {
    wheel();
    change(band);
    resize();
    emit("transitionend", band);
    expect(work()).toEqual({ queries: 0, reports: 0 });
    vi.advanceTimersByTime(200);
    expect(work().queries).toBeGreaterThan(0);
  });

  test("a measurement that was due before a scroll waits too", () => {
    change(band);
    wheel();
    expect(work()).toEqual({ queries: 0, reports: 0 });
    emit("scrollend", transcript);
    expect(work().queries).toBeGreaterThan(0);
  });

  test("a scroll without a gesture never holds a change back", () => {
    vi.advanceTimersByTime(1000);
    emit("scroll", transcript);
    change(band);
    expect(work().queries).toBeGreaterThan(0);
  });

  test("losing the focus measures every action at once, even during a scroll", () => {
    wheel();
    focus(false);
    expect(reports.at(-1)).toMatchObject({
      guardedRegions: [approve.rect, transcript.rect],
      guardsMeasured: true,
    });
    vi.advanceTimersByTime(200);
    expect(reports.at(-1)?.guardedRegions).toEqual([approve.rect]);
  });

  test("an unfocused window guards everything when a scroll hides a change", () => {
    focus(false);
    work();
    emit("scroll", transcript);
    expect(reports.at(-1)?.guardedRegions).toEqual([approve.rect, transcript.rect]);
    work();
    change(answer, [new FakeElement("[data-click-guard]")]);
    change(answer);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.guardedRegions).toEqual([root.rect]);
    expect(work().queries).toBe(0);
    vi.advanceTimersByTime(200);
    expect(reports.at(-1)?.guardedRegions).toEqual([approve.rect]);
  });

  test("an unfocused window follows changes anywhere", () => {
    focus(false);
    work();
    change(answer);
    expect(work().queries).toBeGreaterThan(0);
  });
});
