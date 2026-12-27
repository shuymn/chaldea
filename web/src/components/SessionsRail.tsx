import { CircleX, Plus, Search, Settings, X } from "lucide-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import { useMobileShell } from "../host/mobile";
import { usePosture } from "../host/posture";
import { useImeGuard } from "../input/useImeGuard";
import { BandStatus } from "./Band";
import { FilterPopover } from "./FilterPopover";
import { SessionList } from "./SessionList";

type SessionsRailProps = {
  selected: string | null;
  openSessions: ReadonlySet<string | null>;
  hidden: boolean;
};

export function SessionsRail({ selected, openSessions, hidden }: SessionsRailProps) {
  const shell = useMobileShell();
  const compact = usePosture() === "compact";
  const [query, setQuery] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const ime = useImeGuard((event) => {
    if (event.key === "Escape") {
      setQuery(null);
    }
  });
  const search = () => {
    flushSync(() => setQuery(""));
    input.current?.focus();
  };
  return (
    <nav className="rail" data-side="start" aria-label="Sessions" hidden={hidden} inert={hidden}>
      <header className="rail-header">
        <h1 className="brand">Chaldea</h1>
        {compact && <BandStatus />}
        <FilterPopover />
      </header>
      <SessionList
        query={query ?? ""}
        selected={selected}
        openSessions={openSessions}
        onOpen={shell.show}
      />
      <footer className="rail-footer">
        {query === null ? (
          <>
            <div className="rail-segment">
              <button type="button" aria-label="Settings" onClick={shell.openSettings}>
                <Settings size={16} aria-hidden />
              </button>
              <button type="button" aria-label="Search" onClick={search}>
                <Search size={16} aria-hidden />
              </button>
            </div>
            <button
              type="button"
              className="rail-new"
              aria-label="New session"
              onClick={shell.newSession}
            >
              <Plus size={16} aria-hidden />
            </button>
          </>
        ) : (
          <>
            <div className="rail-search">
              <Search size={16} aria-hidden />
              <input
                autoComplete="off"
                data-1p-ignore
                ref={input}
                type="search"
                enterKeyHint="search"
                className="search-input"
                placeholder="Search sessions…"
                aria-label="Search sessions"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                {...ime}
              />
              {query !== "" && (
                <button
                  type="button"
                  className="rail-clear"
                  aria-label="Clear search"
                  onClick={search}
                >
                  <CircleX size={16} aria-hidden />
                </button>
              )}
            </div>
            <button
              type="button"
              className="rail-cancel"
              aria-label="Cancel search"
              onClick={() => setQuery(null)}
            >
              <X size={16} aria-hidden />
            </button>
          </>
        )}
      </footer>
    </nav>
  );
}
