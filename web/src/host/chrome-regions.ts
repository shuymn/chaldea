import type { Rect } from "../state/splits";
import { onHostEvent } from "./bridge";

export type ChromeRegions = {
  dragRegions: Rect[];
  interactiveRegions: Rect[];
  guardedRegions: Rect[];
};
export type ChromeSurvey = {
  bars: Rect[];
  controls: Rect[];
  actions: { rect: Rect; clips: Rect[] }[];
  popupOpen: boolean;
};

const barSelector = ".sidebar-chrome, .band";
const barControls = '.band-tab, .band-status, button, a, input, [role="button"]';
const controlSelector = `:is(${barSelector}) :is(${barControls}), .splitter`;
const actionSelector = "[data-click-guard]";
const popupSelector = '.floating :is([role="menu"], [role="dialog"], [role="listbox"])';
const topEdge = 1;
const controlMargin = 1;
const restDelay = 150;

function overlap(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

const grown = ({ x, y, width, height }: Rect, by: number): Rect => ({
  x: x - by,
  y: y - by,
  width: width + 2 * by,
  height: height + 2 * by,
});

const hasArea = ({ width, height }: Rect): boolean => width > 0 && height > 0;

export function chromeRegions({ bars, controls, actions, popupOpen }: ChromeSurvey): ChromeRegions {
  const dragRegions = popupOpen ? [] : bars.filter((bar) => hasArea(bar) && bar.y <= topEdge);
  return {
    dragRegions,
    interactiveRegions: controls
      .filter(hasArea)
      .map((control) => grown(control, controlMargin))
      .filter((control) => dragRegions.some((bar) => overlap(bar, control))),
    guardedRegions: actions.flatMap(({ rect, clips }) => {
      const shown = clips.reduce<Rect | null>((part, clip) => part && overlap(part, clip), rect);
      return shown && hasArea(shown) ? [shown] : [];
    }),
  };
}

function rectOf(element: Element): Rect {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height };
}

function visible(selector: string): Element[] {
  return [...document.querySelectorAll(selector)].filter(
    (element) =>
      element.checkVisibility({ visibilityProperty: true }) && !element.closest("[inert]"),
  );
}

function scrollClips(element: Element): Rect[] {
  const clips: Rect[] = [];
  let pane = element.closest(".scroll-pane");
  while (pane) {
    clips.push(rectOf(pane));
    pane = pane.parentElement?.closest(".scroll-pane") ?? null;
  }
  return clips;
}

function survey(): ChromeSurvey {
  return {
    bars: visible(barSelector).map(rectOf),
    controls: visible(controlSelector).map(rectOf),
    actions: visible(actionSelector).map((element) => ({
      rect: rectOf(element),
      clips: scrollClips(element),
    })),
    popupOpen: visible(popupSelector).length > 0,
  };
}

const inactive = () => window.host?.isWindowFocused?.() === false;

function listen(type: string, listener: (event: Event) => void): void {
  document.addEventListener(type, listener, { capture: true, passive: true });
}

export function trackChromeRegions(report: (regions: ChromeRegions) => void): void {
  let scheduled = false;
  let reported = "";
  let rest: ReturnType<typeof setTimeout> | undefined;
  const scrolling = new Set<Element>();
  const measure = () => {
    scheduled = false;
    const regions = chromeRegions(survey());
    if (inactive()) {
      regions.guardedRegions.push(...[...scrolling].map(rectOf));
    }
    const encoded = JSON.stringify(regions);
    if (encoded !== reported) {
      reported = encoded;
      report(regions);
    }
  };
  const schedule = () => {
    if (scheduled) {
      return;
    }
    scheduled = true;
    if (document.hidden) {
      setTimeout(measure);
    } else {
      requestAnimationFrame(measure);
    }
  };
  const settle = () => {
    clearTimeout(rest);
    scrolling.clear();
    measure();
  };
  const scroll = ({ target }: Event) => {
    const viewport = target instanceof Element ? target : document.documentElement;
    const starts = !scrolling.has(viewport);
    scrolling.add(viewport);
    clearTimeout(rest);
    rest = setTimeout(settle, restDelay);
    if (starts && inactive()) {
      measure();
    }
  };
  new ResizeObserver(schedule).observe(document.documentElement);
  new MutationObserver(schedule).observe(document.documentElement, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  listen("scroll", scroll);
  listen("scrollend", settle);
  listen("transitionend", schedule);
  listen("animationend", schedule);
  listen("visibilitychange", measure);
  onHostEvent("window-focus", () => {
    if (inactive()) {
      measure();
    }
  });
  void document.fonts.ready.then(schedule);
}
