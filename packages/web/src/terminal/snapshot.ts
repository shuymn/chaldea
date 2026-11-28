// `attached` as local emulator writes (docs/design/t2-terminal.md §6.0 "Applying `attached`"):
// after `resize(cols, rows)` and `reset()`, these bytes rebuild the daemon's screen and modes.
// They go through attach.ts's `writing` flag, so a query reply they provoke is dropped.

import type { AttachServerMessage } from "@chaldea/contracts/generated/AttachServerMessage";

export type Attached = Extract<AttachServerMessage, { type: "attached" }>;

const CSI = "\x1b[";

/** The bytes that replay `m`'s grid, cursor, and modes into a freshly reset emulator. */
export function attachedBytes(m: Attached): string {
  let out = "";
  if (m.modes.alt_screen) out += `${CSI}?1049h`;
  if (m.grid !== null) {
    m.grid.forEach((row, r) => {
      out += `${CSI}${r + 1};1H`;
      // A wide character's tail is `""` (pty-runtime §2.6): the emulator advances past it
      // on its own.
      for (const cell of row) out += cell;
    });
  }
  out += `${CSI}${m.cursor.row + 1};${m.cursor.col + 1}H`;
  if (!m.modes.show_cursor) out += `${CSI}?25l`;
  if (m.modes.app_cursor) out += `${CSI}?1h`;
  if (m.modes.app_keypad) out += "\x1b=";
  if (m.modes.bracketed_paste) out += `${CSI}?2004h`;
  if (m.modes.kitty_flags !== 0) out += `${CSI}=${m.modes.kitty_flags};1u`;
  return out;
}
