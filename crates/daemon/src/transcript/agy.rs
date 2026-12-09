//! The agy transcript line parser (`docs/design/a1-agy-adapter.md` D5): pure parsing, fed one
//! line's bytes in pieces like the Claude parser, reading only the top-level `type`,
//! `created_at`, `content`, and `tool_calls` and skipping every other value at any depth.
//!
//! A line is one JSON object with a string `type`. A `PLANNER_RESPONSE` with a string
//! `content` is assistant text. Skipped: `USER_INPUT`, `GENERIC`, and `SYSTEM_MESSAGE` with a
//! string `content`, and a `PLANNER_RESPONSE` without `content` with a `tool_calls` array.
//! Every other line is kept as `raw_unknown`.

use chaldea_core::ids::{Timestamp, stamp_millis};
use chaldea_core::payload::RawUnknownReason;

use super::claude::{Capped, Emit, Outcome};
use super::json::{Sink, Tok, Tokenizer};

const PLANNER_RESPONSE: &str = "PLANNER_RESPONSE";
/// The types skipped when their `content` is a string (`fixtures/agy/1.5.27/`).
const TEXT_TYPES: &[&str] = &["USER_INPUT", "GENERIC", "SYSTEM_MESSAGE"];

/// The longest key or `type` / `created_at` value compared; a longer one matches nothing.
const KEY_BYTES: usize = 32;
const VALUE_BYTES: usize = 64;

/// A top-level member as read.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Field<T> {
    Absent,
    /// Of another kind, or repeated.
    Bad,
    Got(T),
}

/// What the next value is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Slot {
    Root,
    Type,
    Stamp,
    Content,
    ToolCalls,
    Ignore,
}

/// Where a string's pieces go.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StrTo {
    Key,
    Capped(Slot),
    Text,
    Aside,
    Discard,
}

/// The parse state of one line.
#[derive(Debug)]
struct Walk {
    /// Inside the line's object.
    top: bool,
    /// The depth inside a skipped container (0: not skipping).
    skip: usize,
    slot: Slot,
    str_to: StrTo,
    key: Capped,
    value: Capped,
    not_object: bool,
    /// The `type`; `None` inside when longer than `VALUE_BYTES` (no known type is).
    ty: Field<Option<String>>,
    stamp: Option<String>,
    content: Field<()>,
    tool_calls: Field<()>,
    /// `content` was read before `type`: its bytes are held aside.
    aside: bool,
}

impl Walk {
    fn planner(&self) -> bool {
        matches!(&self.ty, Field::Got(Some(t)) if t == PLANNER_RESPONSE)
    }
}

struct Feed<'a> {
    w: &'a mut Walk,
    out: &'a mut Vec<Emit>,
}

impl Feed<'_> {
    fn emit_bytes(&mut self, aside: bool, b: &[u8]) {
        match (self.out.last_mut(), aside) {
            (Some(Emit::Text(v)), false) | (Some(Emit::Aside(v)), true) => v.extend_from_slice(b),
            (_, false) => self.out.push(Emit::Text(b.to_vec())),
            (_, true) => self.out.push(Emit::Aside(b.to_vec())),
        }
    }

    fn slot(&self) -> Slot {
        if self.w.top { self.w.slot } else { Slot::Root }
    }

    /// The slot of the value after the key just read; a repeated member is `Bad`.
    fn key_slot(&mut self) -> Slot {
        let w = &mut *self.w;
        let (slot, seen) = match w.key.text() {
            Some("type") => (Slot::Type, !matches!(w.ty, Field::Absent)),
            Some("created_at") => (Slot::Stamp, false),
            Some("content") => (Slot::Content, !matches!(w.content, Field::Absent)),
            Some("tool_calls") => (Slot::ToolCalls, !matches!(w.tool_calls, Field::Absent)),
            _ => return Slot::Ignore,
        };
        if !seen {
            return slot;
        }
        match slot {
            Slot::Type => w.ty = Field::Bad,
            Slot::Content => w.content = Field::Bad,
            _ => w.tool_calls = Field::Bad,
        }
        Slot::Ignore
    }

    /// A value of the wrong kind in `slot`.
    fn mismatch(&mut self, slot: Slot) {
        let w = &mut *self.w;
        match slot {
            Slot::Root => w.not_object = true,
            Slot::Type => w.ty = Field::Bad,
            Slot::Content => w.content = Field::Bad,
            Slot::ToolCalls => w.tool_calls = Field::Bad,
            Slot::Stamp => w.stamp = None,
            Slot::Ignore => {}
        }
    }

    fn begin_string(&mut self) {
        let slot = self.slot();
        self.w.str_to = match slot {
            Slot::Type | Slot::Stamp => {
                self.w.value.reset(VALUE_BYTES);
                StrTo::Capped(slot)
            }
            Slot::Content => {
                self.w.content = Field::Got(());
                match self.w.ty {
                    Field::Absent => {
                        self.w.aside = true;
                        StrTo::Aside
                    }
                    _ if self.w.planner() => StrTo::Text,
                    _ => StrTo::Discard,
                }
            }
            Slot::Ignore => StrTo::Discard,
            Slot::Root | Slot::ToolCalls => {
                self.mismatch(slot);
                StrTo::Discard
            }
        };
    }

    fn end_string(&mut self) {
        let w = &mut *self.w;
        match w.str_to {
            StrTo::Capped(Slot::Type) => w.ty = Field::Got(w.value.text().map(str::to_owned)),
            StrTo::Capped(_) => w.stamp = w.value.text().map(str::to_owned),
            StrTo::Key | StrTo::Text | StrTo::Aside | StrTo::Discard => {}
        }
    }

    fn begin_container(&mut self, object: bool) {
        let slot = self.slot();
        match (slot, object) {
            (Slot::Root, true) => self.w.top = true,
            (Slot::ToolCalls, false) => {
                self.w.tool_calls = Field::Got(());
                self.w.skip = 1;
            }
            _ => {
                self.mismatch(slot);
                self.w.skip = 1;
            }
        }
    }

    fn end_top(&mut self) {
        self.w.top = false;
        if self.w.aside {
            self.out.push(if self.w.planner() {
                Emit::KeepAside
            } else {
                Emit::DropAside
            });
        }
    }
}

impl Sink for Feed<'_> {
    fn tok(&mut self, t: Tok<'_>) {
        if self.w.skip > 0 {
            match t {
                Tok::BeginObject | Tok::BeginArray => self.w.skip += 1,
                Tok::EndObject | Tok::EndArray => self.w.skip -= 1,
                _ => {}
            }
            return;
        }
        match t {
            Tok::StrBegin { key: true } => {
                self.w.key.reset(KEY_BYTES);
                self.w.str_to = StrTo::Key;
            }
            Tok::StrBegin { key: false } => self.begin_string(),
            Tok::Chunk(b) => match self.w.str_to {
                StrTo::Key => self.w.key.push(b),
                StrTo::Capped(_) => self.w.value.push(b),
                StrTo::Text => self.emit_bytes(false, b),
                StrTo::Aside => self.emit_bytes(true, b),
                StrTo::Discard => {}
            },
            Tok::StrEnd => {
                if self.w.str_to == StrTo::Key {
                    self.w.slot = self.key_slot();
                } else {
                    self.end_string();
                }
            }
            Tok::Scalar => {
                let slot = self.slot();
                self.mismatch(slot);
            }
            Tok::BeginObject => self.begin_container(true),
            Tok::BeginArray => self.begin_container(false),
            Tok::EndObject | Tok::EndArray => self.end_top(),
        }
    }
}

/// `created_at` as a store stamp: `YYYY-MM-DDTHH:MM:SSZ` gains `.000`, a valid
/// `YYYY-MM-DDTHH:MM:SS.mmmZ` is kept, anything else gives none.
fn occurred_at(stamp: &str) -> Option<Timestamp> {
    let s = match stamp.strip_suffix('Z') {
        Some(head) if head.len() == 19 => format!("{head}.000Z"),
        _ => stamp.to_owned(),
    };
    stamp_millis(&s).map(|_| Timestamp(s))
}

/// One line's parser: [`feed`](Self::feed) its bytes (without the newline) in pieces, then
/// [`finish`](Self::finish).
#[derive(Debug)]
pub(crate) struct LineParser {
    tok: Tokenizer,
    walk: Walk,
    syntax: bool,
}

impl Default for LineParser {
    fn default() -> Self {
        LineParser {
            tok: Tokenizer::default(),
            walk: Walk {
                top: false,
                skip: 0,
                slot: Slot::Ignore,
                str_to: StrTo::Discard,
                key: Capped::new(KEY_BYTES),
                value: Capped::new(VALUE_BYTES),
                not_object: false,
                ty: Field::Absent,
                stamp: None,
                content: Field::Absent,
                tool_calls: Field::Absent,
                aside: false,
            },
            syntax: false,
        }
    }
}

impl LineParser {
    /// Feeds the next piece of the line; text found is appended to `out`.
    pub(crate) fn feed(&mut self, bytes: &[u8], out: &mut Vec<Emit>) {
        if self.syntax {
            return;
        }
        let mut f = Feed {
            w: &mut self.walk,
            out,
        };
        self.syntax = self.tok.feed(bytes, &mut f).is_err();
    }

    /// Classifies the line once all its bytes were fed.
    pub(crate) fn finish(mut self) -> Outcome {
        let mut out = Vec::new();
        let mut f = Feed {
            w: &mut self.walk,
            out: &mut out,
        };
        if self.syntax || self.tok.finish(&mut f).is_err() {
            return Outcome::Raw(RawUnknownReason::Unparseable);
        }
        let w = self.walk;
        if w.not_object {
            return Outcome::Raw(RawUnknownReason::SchemaMismatch);
        }
        let ty = match w.ty {
            Field::Absent | Field::Bad => return Outcome::Raw(RawUnknownReason::SchemaMismatch),
            Field::Got(None) => return Outcome::Raw(RawUnknownReason::UnknownEvent),
            Field::Got(Some(t)) => t,
        };
        let text = w.content == Field::Got(());
        if ty == PLANNER_RESPONSE {
            if text {
                return Outcome::Assistant {
                    occurred_at: w.stamp.as_deref().and_then(occurred_at),
                    turn_ref: None,
                };
            }
            if w.content == Field::Absent && w.tool_calls == Field::Got(()) {
                return Outcome::Skip;
            }
            return Outcome::Raw(RawUnknownReason::SchemaMismatch);
        }
        if TEXT_TYPES.contains(&ty.as_str()) {
            if text {
                Outcome::Skip
            } else {
                Outcome::Raw(RawUnknownReason::SchemaMismatch)
            }
        } else {
            Outcome::Raw(RawUnknownReason::UnknownEvent)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Parses `line` fed in pieces of `piece` bytes and applies the emits.
    fn parse(line: &[u8], piece: usize) -> (Outcome, Vec<u8>) {
        let mut p = LineParser::default();
        let mut out = Vec::new();
        for c in line.chunks(piece.max(1)) {
            p.feed(c, &mut out);
        }
        let mut text = Vec::new();
        let mut aside: Option<Vec<u8>> = None;
        for e in out {
            match e {
                Emit::Text(b) => text.extend_from_slice(&b),
                Emit::Aside(b) => aside.get_or_insert_default().extend_from_slice(&b),
                Emit::KeepAside => text.extend(aside.take().unwrap_or_default()),
                Emit::DropAside => aside = None,
            }
        }
        (p.finish(), text)
    }

    /// The text, `skip`, or the `raw_unknown` reason of `line`, the same in every piece size.
    fn class(line: &str) -> String {
        let mut got = None;
        for piece in [1, 3, line.len()] {
            let (o, text) = parse(line.as_bytes(), piece);
            let r = match o {
                Outcome::Assistant { .. } => format!("text:{}", String::from_utf8(text).unwrap()),
                Outcome::Skip => "skip".to_owned(),
                Outcome::Raw(r) => format!("{r:?}"),
            };
            if let Some(g) = &got {
                assert_eq!(&r, g, "{line} in pieces of {piece}");
            }
            got = Some(r);
        }
        got.unwrap()
    }

    /// D5's assistant and skip forms; every other line is `raw_unknown` with its reason.
    #[test]
    fn classifies_lines() {
        let cases = [
            (
                r#"{"type":"PLANNER_RESPONSE","created_at":"2026-12-09T04:27:08Z","content":"ぽん"}"#,
                "text:ぽん",
            ),
            (
                r#"{"content":"a\"b","x":{"content":"no"},"type":"PLANNER_RESPONSE"}"#,
                "text:a\"b",
            ),
            (
                r#"{"type":"PLANNER_RESPONSE","content":"t","tool_calls":[{"name":"run"}]}"#,
                "text:t",
            ),
            (
                r#"{"type":"PLANNER_RESPONSE","thinking":"x","tool_calls":[{"name":"run","args":{}}]}"#,
                "skip",
            ),
            (r#"{"content":"","type":"PLANNER_RESPONSE"}"#, "text:"),
            (r#"{"type":"USER_INPUT","content":"hi"}"#, "skip"),
            (r#"{"content":"hi","type":"GENERIC"}"#, "skip"),
            (r#"{"type":"SYSTEM_MESSAGE","content":""}"#, "skip"),
            (r#"{"type":"NEW_KIND","content":"x"}"#, "UnknownEvent"),
            (r#"{"type":"user_input","content":"x"}"#, "UnknownEvent"),
            (r#"{"type":"PLANNER_RESPONSE"}"#, "SchemaMismatch"),
            (
                r#"{"type":"PLANNER_RESPONSE","content":null,"tool_calls":[]}"#,
                "SchemaMismatch",
            ),
            (
                r#"{"type":"PLANNER_RESPONSE","tool_calls":{}}"#,
                "SchemaMismatch",
            ),
            (
                r#"{"type":"PLANNER_RESPONSE","content":["x"]}"#,
                "SchemaMismatch",
            ),
            (
                r#"{"type":"PLANNER_RESPONSE","content":"a","content":"b"}"#,
                "SchemaMismatch",
            ),
            (
                r#"{"type":"PLANNER_RESPONSE","tool_calls":[],"tool_calls":[]}"#,
                "SchemaMismatch",
            ),
            (r#"{"type":"USER_INPUT"}"#, "SchemaMismatch"),
            (r#"{"type":"GENERIC","content":3}"#, "SchemaMismatch"),
            (
                r#"{"type":"SYSTEM_MESSAGE","content":{"text":"x"}}"#,
                "SchemaMismatch",
            ),
            (r#"{"type":1,"content":"x"}"#, "SchemaMismatch"),
            (
                r#"{"type":"GENERIC","type":"GENERIC","content":"x"}"#,
                "SchemaMismatch",
            ),
            (r#"{"content":"x"}"#, "SchemaMismatch"),
            (r#"["PLANNER_RESPONSE"]"#, "SchemaMismatch"),
            (r#""PLANNER_RESPONSE""#, "SchemaMismatch"),
            (r#"{"type":"PLANNER_RESPONSE","content":"x""#, "Unparseable"),
            ("not json", "Unparseable"),
            ("", "Unparseable"),
            (r#"{"type":"GENERIC","content":"x"} {}"#, "Unparseable"),
        ];
        for (line, want) in cases {
            assert_eq!(class(line), want, "{line}");
        }
    }

    #[test]
    fn deep_unused_values_are_skipped() {
        let deep = |n: usize| format!("{}0{}", "[".repeat(n), "]".repeat(n));
        let line = format!(
            r#"{{"unused":{},"type":"PLANNER_RESPONSE","tool_calls":{},"content":"ok"}}"#,
            deep(100_000),
            deep(200)
        );
        assert_eq!(class(&line), "text:ok");
    }

    /// `created_at` with seconds gains `.000`; a valid millisecond stamp is kept; anything
    /// else (another form, an impossible date) gives none.
    #[test]
    fn normalises_created_at() {
        let at = |stamp: &str| {
            let l = format!(r#"{{"type":"PLANNER_RESPONSE","created_at":{stamp},"content":"t"}}"#);
            match parse(l.as_bytes(), l.len()).0 {
                Outcome::Assistant {
                    occurred_at,
                    turn_ref: None,
                } => occurred_at.map(|t| t.0),
                o => panic!("{o:?}"),
            }
        };
        assert_eq!(
            at(r#""2026-12-09T04:27:08Z""#).as_deref(),
            Some("2026-12-09T04:27:08.000Z")
        );
        assert_eq!(
            at(r#""2026-12-09T04:27:08.123Z""#).as_deref(),
            Some("2026-12-09T04:27:08.123Z")
        );
        for bad in [
            r#""2026-02-30T04:27:08Z""#,
            r#""2026-12-09T24:27:08Z""#,
            r#""2026-12-09 04:27:08Z""#,
            r#""2026-12-09T04:27:08+00:00""#,
            r#""2026-12-09T04:27:08.1Z""#,
            r#""2026-12-09T04:27:08""#,
            r#""yesterday""#,
            "1765254428",
        ] {
            assert_eq!(at(bad), None, "{bad}");
        }
    }
}
