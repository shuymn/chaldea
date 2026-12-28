import type { Rect } from "../state/splits";
import { onHostEvent } from "./bridge";

export type ChromeRegions = {
  dragRegions: Rect[];
  interactiveRegions: Rect[];
  guardedRegions: Rect[];
  guardsMeasured: boolean;
};
export type ChromeSurvey = {
  bars: Rect[];
  controls: Rect[];
  actions: { rect: Rect; clips: Rect[] }[] | null;
  popupOpen: boolean;
};

const barSelector = ".sidebar-chrome, .band";
const barControls = '.band-tab, .band-status, button, a, input, [role="button"]';
const controlSelector = `:is(${barSelector}) :is(${barControls}), .splitter`;
const actionSelector = "[data-click-guard]";
const popupSelector =
  '.floating :is([role="menu"], [role="dialog"], [role="listbox"]), [role="dialog"]';
const chromeSelector = `${barSelector}, .splitter`;
const popupLayerSelector = ".floating, .floating > *";
const layoutSelector =
  "html, body, body > *, .shell, .sidebar, .sidebar-header, .workspace, .workspace-layout, .slot, .pane";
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
    guardsMeasured: actions !== null,
    guardedRegions: (actions ?? []).flatMap(({ rect, clips }) => {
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

function survey(guards: boolean): ChromeSurvey {
  return {
    bars: visible(barSelector).map(rectOf),
    controls: visible(controlSelector).map(rectOf),
    actions: guards
      ? visible(actionSelector).map((element) => ({
          rect: rectOf(element),
          clips: scrollClips(element),
        }))
      : null,
    popupOpen: visible(popupSelector).length > 0,
  };
}

const inactive = () => window.host?.isWindowFocused?.() === false;

function listen(type: string, listener: (event: Event) => void): void {
  document.addEventListener(type, listener, { capture: true, passive: true });
}

const holdsChrome = (node: Node): boolean =>
  node instanceof Element && node.matches(`${chromeSelector}, .floating, [role="dialog"]`);

function shapesChrome(target: EventTarget | null): boolean {
  const element = target instanceof Text ? target.parentElement : target;
  return (
    element instanceof Element &&
    (element.matches(`${layoutSelector}, ${popupLayerSelector}`) ||
      element.closest(chromeSelector) !== null)
  );
}

const changesChrome = ({ target, addedNodes, removedNodes }: MutationRecord): boolean =>
  shapesChrome(target) || [...addedNodes, ...removedNodes].some(holdsChrome);

const wholeWindow = (): Rect => rectOf(document.documentElement);

export function trackChromeRegions(report: (regions: ChromeRegions) => void): void {
  let scheduled = false;
  let deferred = false;
  let reported: ChromeRegions | undefined;
  let rest: ReturnType<typeof setTimeout> | undefined;
  let lastInput = Number.NEGATIVE_INFINITY;
  const scrolling = new Set<Element>();
  const send = (regions: ChromeRegions) => {
    if (JSON.stringify(regions) !== JSON.stringify(reported)) {
      reported = regions;
      report(regions);
    }
  };
  const measure = () => {
    deferred = false;
    const regions = chromeRegions(survey(inactive()));
    if (inactive()) {
      regions.guardedRegions.push(...[...scrolling].map(rectOf));
    }
    send(regions);
  };
  const defer = () => {
    if (!deferred && inactive() && reported) {
      send({ ...reported, guardedRegions: [wholeWindow()] });
    }
    deferred = true;
  };
  const flush = () => {
    scheduled = false;
    if (scrolling.size > 0) {
      defer();
    } else {
      measure();
    }
  };
  const schedule = () => {
    if (scrolling.size > 0) {
      defer();
    } else if (!scheduled) {
      scheduled = true;
      if (document.hidden) {
        setTimeout(flush);
      } else {
        requestAnimationFrame(flush);
      }
    }
  };
  const settle = () => {
    clearTimeout(rest);
    if (scrolling.size > 0) {
      scrolling.clear();
      if (deferred || inactive()) {
        measure();
      }
    }
  };
  const scroll = ({ target, timeStamp }: Event) => {
    if (!inactive() && timeStamp - lastInput > restDelay) {
      return;
    }
    const viewport = target instanceof Element ? target : document.documentElement;
    const starts = !scrolling.has(viewport);
    scrolling.add(viewport);
    clearTimeout(rest);
    rest = setTimeout(settle, restDelay);
    if (starts && inactive()) {
      measure();
    }
  };
  const input = ({ timeStamp }: Event) => {
    lastInput = timeStamp;
  };
  const finish = ({ target }: Event) => {
    if (inactive() || shapesChrome(target)) {
      schedule();
    }
  };
  new ResizeObserver(schedule).observe(document.documentElement);
  new MutationObserver((records) => {
    if (inactive() || records.some(changesChrome)) {
      schedule();
    }
  }).observe(document.documentElement, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  for (const type of ["wheel", "touchmove"]) {
    listen(type, input);
  }
  listen("scroll", scroll);
  listen("scrollend", settle);
  listen("transitionend", finish);
  listen("animationend", finish);
  listen("visibilitychange", measure);
  onHostEvent("window-focus", () => {
    if (inactive()) {
      measure();
    }
  });
  void document.fonts.ready.then(schedule);
}
