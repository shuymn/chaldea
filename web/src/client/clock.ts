import { useSyncExternalStore } from "react";

type Ticker = {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => number;
  readonly isActive: () => boolean;
};

const tickers = new Map<number, Ticker>();

function createTicker(interval: number): Ticker {
  let now = Date.now();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | undefined;

  return {
    subscribe(listener) {
      if (listeners.size === 0) {
        timer = setInterval(() => {
          now = Date.now();
          for (const notify of listeners) {
            notify();
          }
        }, interval);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          clearInterval(timer);
          timer = undefined;
        }
      };
    },
    getSnapshot() {
      if (timer === undefined && Date.now() - now >= 50) {
        now = Date.now();
      }
      return now;
    },
    isActive() {
      return timer !== undefined;
    },
  };
}

export function clockTicker(interval: number): Ticker {
  let entry = tickers.get(interval);
  if (!entry) {
    entry = createTicker(interval);
    tickers.set(interval, entry);
  }
  return entry;
}

export function activeClockCount(): number {
  let count = 0;
  for (const entry of tickers.values()) {
    if (entry.isActive()) {
      count++;
    }
  }
  return count;
}

export function useNow(interval: number): number {
  const entry = clockTicker(interval);
  return useSyncExternalStore(entry.subscribe, entry.getSnapshot, entry.getSnapshot);
}
