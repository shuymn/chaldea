import type { Rect } from "../state/splits";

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
const controlSelector = [
  ".band-tab",
  ".band-status",
  ".splitter",
  "button",
  "a",
  "input",
  '[role="button"]',
].join();
const actionSelector = [
  ".dock-actions button",
  ".composer-action",
  ".subagent-header button",
  ".row-action",
  ".menu-item-negative",
  ".settings-action[data-negative]",
].join();
const popupSelector = '.floating :is([role="menu"], [role="dialog"], [role="listbox"])';
const topEdge = 1;
const controlMargin = 1;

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

export function trackChromeRegions(report: (regions: ChromeRegions) => void): void {
  let scheduled = false;
  let reported = "";
  const measure = () => {
    scheduled = false;
    const regions = chromeRegions(survey());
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
  new ResizeObserver(schedule).observe(document.documentElement);
  new MutationObserver(schedule).observe(document.documentElement, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  for (const type of ["scroll", "transitionend", "animationend"]) {
    document.addEventListener(type, schedule, { capture: true, passive: true });
  }
  document.addEventListener("visibilitychange", measure);
  void document.fonts.ready.then(schedule);
}
