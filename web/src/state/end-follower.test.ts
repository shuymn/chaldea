import { expect, test } from "vitest";

import { EndFollower } from "./end-follower";

function scroller(scrollHeight = 1000, clientHeight = 400) {
  let position = 0;
  return {
    scrollHeight,
    clientHeight,
    get scrollTop() {
      return position;
    },
    set scrollTop(next: number) {
      position = Math.max(0, Math.min(next, this.scrollHeight - this.clientHeight));
    },
  };
}

function followed() {
  const view = scroller();
  const end = new EndFollower(view);
  end.stick();
  return { view, end };
}

test("a followed end stays in view while content arrives", () => {
  const { view, end } = followed();
  expect(view.scrollTop).toBe(600);
  view.scrollHeight = 1300;
  end.stick();
  expect(view.scrollTop).toBe(900);
});

test("one pixel upwards stops following at once and for good", () => {
  const { view, end } = followed();
  end.wheel(-1);
  expect(end.pinned).toBe(false);
  view.scrollTop -= 1;
  end.scrolled();
  view.scrollHeight = 1300;
  end.stick();
  expect(view.scrollTop).toBe(599);
  end.rest();
  expect(view.scrollTop).toBe(599);
});

test("dragging upwards without a wheel stops following", () => {
  const { view, end } = followed();
  end.begin();
  view.scrollTop -= 1;
  end.scrolled();
  expect(end.pinned).toBe(false);
});

test("a gesture is never interrupted and catches up when it rests", () => {
  const { view, end } = followed();
  end.wheel(3);
  view.scrollHeight = 1300;
  end.stick();
  expect(view.scrollTop).toBe(600);
  end.rest();
  expect(view.scrollTop).toBe(900);
});

test("following resumes within four pixels of the end", () => {
  const { view, end } = followed();
  end.wheel(-10);
  view.scrollTop = 500;
  end.scrolled();
  view.scrollTop = 595;
  end.scrolled();
  expect(end.pinned).toBe(false);
  view.scrollTop = 596;
  end.scrolled();
  expect(end.pinned).toBe(true);
});

test("a wheel at the very end follows again", () => {
  const { end } = followed();
  end.wheel(-1);
  end.wheel(1);
  expect(end.pinned).toBe(true);
});

test("a wheel over a conversation that fits keeps following", () => {
  const view = scroller(300);
  const end = new EndFollower(view);
  end.wheel(-5);
  end.rest();
  view.scrollHeight = 700;
  end.stick();
  expect(view.scrollTop).toBe(300);
});

test("content that shrinks does not count as scrolling up", () => {
  const { view, end } = followed();
  view.scrollHeight = 800;
  view.scrollTop = 400;
  end.scrolled();
  expect(end.pinned).toBe(true);
});

test("the bounce past the end does not count as scrolling up", () => {
  const position = { scrollTop: 600, scrollHeight: 1000, clientHeight: 400 };
  const end = new EndFollower(position);
  end.wheel(5);
  for (const top of [630, 610, 600]) {
    position.scrollTop = top;
    end.scrolled();
  }
  expect(end.pinned).toBe(true);
});

test("sending a message follows at once, even during a gesture", () => {
  const { view, end } = followed();
  end.wheel(-10);
  view.scrollTop = 100;
  end.scrolled();
  end.pin();
  expect(view.scrollTop).toBe(600);
  expect(end.guarding).toBe(false);
});

test("a correction that the scrolling thread overwrites is made again", () => {
  const { view, end } = followed();
  end.wheel(-40);
  view.scrollTop = 100;
  end.scrolled();
  view.scrollHeight = 3000;
  end.moveBy(2000);
  expect(view.scrollTop).toBe(2100);
  view.scrollTop = 60;
  end.scrolled();
  expect(view.scrollTop).toBe(2060);
  view.scrollTop = 1900;
  end.scrolled();
  expect(view.scrollTop).toBe(1900);
  end.rest();
  view.scrollTop = 0;
  end.scrolled();
  expect(view.scrollTop).toBe(0);
});

function correctedAtRest() {
  const { view, end } = followed();
  end.wheel(-40);
  view.scrollTop = 100;
  end.scrolled();
  end.rest();
  view.scrollHeight = 3000;
  end.moveBy(2000);
  return { view, end };
}

test("a correction made at rest survives a stale position", () => {
  const { view, end } = correctedAtRest();
  view.scrollTop = 100;
  expect(end.scrolled()).toBe(false);
  expect(view.scrollTop).toBe(2100);
});

test("a jump to the start after an observed correction is kept", () => {
  const { view, end } = correctedAtRest();
  expect(end.scrolled()).toBe(false);
  view.scrollTop = 0;
  expect(end.scrolled()).toBe(true);
  expect(view.scrollTop).toBe(0);
});

test("a jump back is kept once the correction is no longer guarded", () => {
  const { view, end } = correctedAtRest();
  end.unguard();
  view.scrollTop = 100;
  expect(end.scrolled()).toBe(true);
  expect(view.scrollTop).toBe(100);
});

test("a jump after a correction without a gesture is kept", () => {
  const { view, end } = followed();
  end.release();
  view.scrollTop = 100;
  end.scrolled();
  view.scrollHeight = 3000;
  end.moveBy(2000);
  view.scrollTop = 100;
  expect(end.scrolled()).toBe(true);
  expect(view.scrollTop).toBe(100);
});
