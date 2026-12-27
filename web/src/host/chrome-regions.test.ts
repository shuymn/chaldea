import { expect, test } from "vitest";

import { chromeRegions, type ChromeSurvey } from "./chrome-regions";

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
