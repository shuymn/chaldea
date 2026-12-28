import { useSyncExternalStore, type ReactNode, type SyntheticEvent } from "react";

import { useDaemon } from "../client/context";
import { hostBridge } from "../host/bridge";
import { namedKey, type Modifier, type ModifierLatch } from "./latch";
import type { TerminalSession } from "./session";

const keepFocus = (event: SyntheticEvent) => event.preventDefault();

type KeyProps = { label?: string; latched?: boolean; onPress: () => void; children: ReactNode };

function Key({ label, latched, onPress, children }: KeyProps) {
  return (
    <button
      type="button"
      className="keybar-key"
      tabIndex={-1}
      aria-label={label}
      aria-pressed={latched}
      onPointerDown={keepFocus}
      onMouseDown={keepFocus}
      onClick={onPress}
    >
      {children}
    </button>
  );
}

type KeyBarProps = { session: TerminalSession; latch: ModifierLatch };

export function KeyBar({ session, latch }: KeyBarProps) {
  const daemon = useDaemon();
  const latched = useSyncExternalStore(latch.subscribe, latch.getState);
  const press = (name: string) => () => session.pressKey(latch.apply(namedKey(name)));
  const modifier = (name: Modifier, title: string) => (
    <Key latched={latched[name]} onPress={() => latch.toggle(name)}>
      {title}
    </Key>
  );
  const paste = () =>
    hostBridge()
      .readClipboardText()
      .then(
        (text) => session.paste(text),
        (error: unknown) => daemon.report(error),
      );
  return (
    <div className="keybar" role="toolbar" aria-label="Terminal keys">
      <Key onPress={press("Escape")}>Esc</Key>
      {modifier("ctrl", "Ctrl")}
      {modifier("alt", "Alt")}
      <Key onPress={press("Tab")}>Tab</Key>
      <Key label="Left" onPress={press("ArrowLeft")}>
        ←
      </Key>
      <Key label="Down" onPress={press("ArrowDown")}>
        ↓
      </Key>
      <Key label="Up" onPress={press("ArrowUp")}>
        ↑
      </Key>
      <Key label="Right" onPress={press("ArrowRight")}>
        →
      </Key>
      <Key onPress={() => void paste()}>Paste</Key>
    </div>
  );
}
