//! C1-8, line handling: assistant text with its cursor, lines that produce no event, and
//! lines kept verbatim.

use super::{Fx, MODE, assistant, digest, shorts};
use crate::transcript::read::Step;

/// An assistant line becomes `assistant_message` with its position and time; another known
/// type produces no event; an unknown type, garbage, and the wrong shape are kept verbatim
/// with their reasons; the cursor ends after the last line with the digest of every byte.
#[test]
fn each_line_becomes_its_event_with_the_cursor() {
    let fx = Fx::new();
    let one = assistant("ok");
    let lines = [
        one.as_str(),
        MODE,
        "{\"type\":\"brand-new\",\"x\":1}\n",
        "garbage\n",
        "{\"type\":\"assistant\",\"message\":{\"content\":\"x\"}}\n",
        MODE,
    ];
    let body = lines.concat();
    fx.write(body.as_bytes());
    let mut tail = fx.tail();
    assert_eq!(fx.settle(&mut tail), Step::Wait);
    let evs = fx.events();
    assert_eq!(
        shorts(&evs),
        [
            "generation:1",
            "text:ok",
            "raw:unknown_event:{\"type\":\"brand-new\",\"x\":1}",
            "raw:unparseable:garbage",
            "raw:schema_mismatch:{\"type\":\"assistant\",\"message\":{\"content\":\"x\"}}",
        ]
    );
    let ends: Vec<usize> = lines
        .iter()
        .scan(0, |at, l| {
            *at += l.len();
            Some(*at)
        })
        .collect();
    assert_eq!(evs[1].offset_end, Some(ends[0] as u64));
    assert_eq!(evs[1].occurred_at, "2026-11-26T12:30:31.281Z");
    assert_eq!(evs[2].offset_end, Some(ends[2] as u64));
    assert_eq!(evs[4].offset_end, Some(ends[4] as u64));
    assert_eq!(evs[2].payload["content_type"], "application/json");
    assert_eq!(evs[3].payload["content_type"], "application/octet-stream");
    assert_eq!(evs[2].payload["source"], "transcript");
    assert_eq!(evs[2].payload["cli_version"], "1.0.0");
    let c = fx.cursor().unwrap();
    assert_eq!((c.generation, c.read_offset), (1, body.len() as u64));
    assert_eq!(c.read_continuity.0, digest(body.as_bytes()));
    // The event position is the last event's, with the digest of the bytes before it.
    assert_eq!(c.event_offset, ends[4] as u64);
    assert_eq!(c.event_continuity.0, digest(&body.as_bytes()[..ends[4]]));
}

/// A line still being written is read again once its newline arrives, and a second poll
/// with nothing new stores nothing.
#[test]
fn a_line_is_stored_once_its_newline_arrives() {
    let fx = Fx::new();
    let line = assistant("late");
    fx.write(&line.as_bytes()[..line.len() - 1]);
    let mut tail = fx.tail();
    assert_eq!(fx.settle(&mut tail), Step::Wait);
    assert_eq!(shorts(&fx.events()), ["generation:1"]);
    assert_eq!(fx.cursor().unwrap().read_offset, 0);
    fx.append(b"\n");
    assert_eq!(fx.settle(&mut tail), Step::Wait);
    assert_eq!(fx.settle(&mut tail), Step::Wait);
    assert_eq!(shorts(&fx.events()), ["generation:1", "text:late"]);
}

/// Japanese text and emoji arrive intact, escapes decoded.
#[test]
fn text_is_decoded_intact() {
    let fx = Fx::new();
    fx.write(assistant("日本語\\n😀 \\u304b\\u3099").as_bytes());
    let mut tail = fx.tail();
    fx.settle(&mut tail);
    assert_eq!(
        shorts(&fx.events()),
        ["generation:1", "text:日本語\n😀 か\u{3099}"]
    );
}

/// A line's `promptId` becomes the event's `turn_ref`; without one it is null.
#[test]
fn the_prompt_id_is_the_turn_ref() {
    let fx = Fx::new();
    let with = assistant("a").replacen("{", "{\"promptId\":\"p1\",", 1);
    fx.write([with, assistant("b")].concat().as_bytes());
    let mut tail = fx.tail();
    fx.settle(&mut tail);
    let evs = fx.events();
    assert_eq!(shorts(&evs), ["generation:1", "text:a", "text:b"]);
    assert_eq!(evs[1].payload["turn_ref"], "p1");
    assert!(evs[2].payload["turn_ref"].is_null());
}

/// `docs/design/a1-agy-adapter.md` D5 through the tailer: a `PLANNER_RESPONSE` with text is
/// `assistant_message` (no `turn_ref`), the skip forms store nothing, and every other line,
/// a Claude line included, is kept verbatim as agy's `raw_unknown`.
#[test]
fn agy_lines_in_the_agy_dialect() {
    let fx = Fx::agy();
    let claude = assistant("claude");
    let lines = [
        "{\"type\":\"USER_INPUT\",\"content\":\"hi\"}\n",
        "{\"type\":\"PLANNER_RESPONSE\",\"created_at\":\"2026-12-09T04:27:08Z\",\"content\":\"ぽん\"}\n",
        "{\"type\":\"PLANNER_RESPONSE\",\"tool_calls\":[]}\n",
        "{\"type\":\"GENERIC\",\"content\":\"out\"}\n",
        "{\"type\":\"SYSTEM_MESSAGE\",\"content\":\"note\"}\n",
        "{\"type\":\"CHECKPOINT\",\"content\":\"x\"}\n",
        "{\"type\":\"PLANNER_RESPONSE\",\"content\":7}\n",
        "{\"type\":\"PLANNER_RESPONSE\"\n",
        claude.as_str(),
    ];
    fx.write(lines.concat().as_bytes());
    let mut tail = fx.tail();
    assert_eq!(fx.settle(&mut tail), Step::Wait);
    let evs = fx.events();
    let raw = |l: &str| l.trim_end().to_owned();
    assert_eq!(
        shorts(&evs),
        [
            "generation:1".to_owned(),
            "text:ぽん".to_owned(),
            format!("raw:unknown_event:{}", raw(lines[5])),
            format!("raw:schema_mismatch:{}", raw(lines[6])),
            format!("raw:unparseable:{}", raw(lines[7])),
            format!("raw:unknown_event:{}", raw(lines[8])),
        ]
    );
    assert_eq!(evs[1].occurred_at, "2026-12-09T04:27:08.000Z");
    assert!(evs[1].payload["turn_ref"].is_null());
    for e in &evs[2..] {
        assert_eq!(e.payload["agent"], "agy");
    }
}
