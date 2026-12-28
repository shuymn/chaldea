import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

import { EndFollower } from "../state/end-follower";
import type { Transcript } from "../state/transcript";
import {
  extendedStart,
  prefetchScreens,
  trimmedStart,
  urgentScreens,
  windowStart,
} from "../state/turn-window";

const restDelay = 150;

type Options = {
  viewport: RefObject<HTMLElement | null>;
  column: RefObject<HTMLElement | null>;
  transcript: Pick<Transcript, "order" | "hasEarlier" | "beforeSeq">;
  loadEarlier: () => Promise<void>;
  isHeld: (turn: HTMLElement) => boolean;
};
type Anchor = { turn: HTMLElement; top: number };

export function useTranscriptWindow(options: Options) {
  const { viewport, column, transcript } = options;
  const { order } = transcript;
  const [first, setFirst] = useState<string | null>(null);
  const start = windowStart(order, first);
  const mounted = order[start] ?? null;
  if (first !== mounted) {
    setFirst(mounted);
  }
  const latest = useRef({ ...options, start });
  const follower = useRef<EndFollower>(null);
  const anchor = useRef<Anchor>(null);
  const requested = useRef<number>(null);
  const unguarding = useRef<ReturnType<typeof setTimeout>>(undefined);

  const expireGuard = useCallback(() => {
    const { current: end } = follower;
    if (end?.guarding && !end.gesturing) {
      clearTimeout(unguarding.current);
      unguarding.current = setTimeout(() => {
        if (!end.gesturing) {
          end.unguard();
        }
      }, restDelay);
    }
  }, []);

  const mountFrom = useCallback(
    (index: number) => {
      follower.current?.sync();
      const scroller = viewport.current;
      const top = scroller?.getBoundingClientRect().top ?? 0;
      const turn = [...(column.current?.querySelectorAll<HTMLElement>("[data-turn]") ?? [])].find(
        (element) => element.getBoundingClientRect().bottom > top,
      );
      anchor.current = turn ? { turn, top: turn.getBoundingClientRect().top } : null;
      setFirst(latest.current.transcript.order[index] ?? null);
    },
    [viewport, column],
  );

  const keepPlace = useCallback(() => {
    const { current: end } = follower;
    const { current: kept } = anchor;
    if (end?.pinned && !end.gesturing) {
      end.stick();
    } else if (end?.moved) {
      anchor.current = null;
    } else if (end && kept?.turn.isConnected) {
      const moved = kept.turn.getBoundingClientRect().top - kept.top;
      if (Math.abs(moved) >= 1) {
        end.moveBy(moved);
        expireGuard();
      }
    }
  }, [expireGuard]);

  const extend = useCallback(
    (commit: (change: () => void) => void) => {
      const scroller = viewport.current;
      const { start: from, transcript: known, loadEarlier } = latest.current;
      const screens = follower.current?.gesturing ? urgentScreens : prefetchScreens;
      if (!scroller || scroller.scrollTop >= screens * scroller.clientHeight) {
        return;
      }
      if (from > 0) {
        commit(() => mountFrom(extendedStart(from)));
      } else if (known.hasEarlier && requested.current !== known.beforeSeq) {
        requested.current = known.beforeSeq;
        void loadEarlier();
      }
    },
    [viewport, mountFrom],
  );

  const trim = useCallback(() => {
    const { start: from, transcript: known, isHeld } = latest.current;
    const { current: end } = follower;
    if (!end?.pinned || end.gesturing) {
      return;
    }
    if (trimmedStart(known.order, from, new Set()) !== from) {
      const turns = column.current?.querySelectorAll<HTMLElement>("[data-turn]") ?? [];
      const held = [...turns].filter(isHeld).map(({ dataset }) => dataset.turn ?? "");
      setFirst(known.order[trimmedStart(known.order, from, new Set(held))] ?? null);
    }
  }, [column]);

  useLayoutEffect(() => {
    const scroller = viewport.current;
    const content = column.current;
    if (!scroller || !content) {
      return;
    }
    const end = new EndFollower(scroller);
    follower.current = end;
    let resting: ReturnType<typeof setTimeout> | undefined;
    let held = false;
    const settle = () => {
      clearTimeout(resting);
      if (!held) {
        end.rest();
        trim();
        extend(flushSync);
        expireGuard();
      }
    };
    const wait = () => {
      clearTimeout(resting);
      resting = setTimeout(settle, restDelay);
    };
    const hold = () => {
      held = true;
      end.begin();
    };
    const release = () => {
      if (held) {
        held = false;
        wait();
      }
    };
    const attachment = new AbortController();
    const listen = <K extends keyof HTMLElementEventMap>(
      type: K,
      listener: (event: HTMLElementEventMap[K]) => void,
    ) => scroller.addEventListener(type, listener, { passive: true, signal: attachment.signal });
    listen("wheel", ({ deltaX, deltaY, ctrlKey }) => {
      if (!ctrlKey && Math.abs(deltaY) > Math.abs(deltaX)) {
        end.wheel(deltaY);
        wait();
      }
    });
    listen("touchstart", hold);
    listen("touchend", release);
    listen("touchcancel", release);
    listen("pointerdown", ({ target }) => target === scroller && hold());
    window.addEventListener("pointerup", release, { signal: attachment.signal });
    listen("scroll", () => {
      if (end.scrolled()) {
        anchor.current = null;
      }
      wait();
      if (end.gesturing) {
        extend(flushSync);
      }
    });
    listen("scrollend", settle);
    const observer = new ResizeObserver(() => {
      keepPlace();
      extend(flushSync);
    });
    observer.observe(content);
    observer.observe(scroller);
    end.stick();
    return () => {
      clearTimeout(resting);
      clearTimeout(unguarding.current);
      attachment.abort();
      observer.disconnect();
    };
  }, [viewport, column, expireGuard, extend, keepPlace, trim]);

  useLayoutEffect(() => {
    const { start: previousStart, transcript: previous } = latest.current;
    latest.current = { ...options, start };
    if (start !== previousStart || order !== previous.order) {
      keepPlace();
      extend((change) => change());
      trim();
    }
    follower.current?.stick();
  });

  return {
    turns: start === 0 ? order : order.slice(start),
    complete: start === 0,
    pin: useCallback(() => follower.current?.pin(), []),
    release: useCallback(() => follower.current?.release(), []),
    show: useCallback(
      (turnId: string): boolean => {
        const index = latest.current.transcript.order.indexOf(turnId);
        if (index < 0 || index >= latest.current.start) {
          return false;
        }
        follower.current?.release();
        flushSync(() => mountFrom(index));
        follower.current?.unguard();
        return true;
      },
      [mountFrom],
    ),
  };
}
