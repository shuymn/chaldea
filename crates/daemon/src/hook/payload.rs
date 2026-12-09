//! `decode`: the pure hook-head decoder (`docs/design/hook-ingest.md` §2.3 step 3), the fuzz
//! target of PR 22, and [`binding`], the one predicate of which hooks bind a launch.
//!
//! It reads only the dialect's routing fields (Claude's and Codex's `hook_event_name`,
//! `session_id`, `transcript_path`; agy's `hookEventName`, `conversationId`, `transcriptPath`,
//! `invocationNum`, `lastUserInput`), strings borrowed from the body when they have no escape
//! and owned when they have one; every other value is skipped without being built, though
//! its JSON syntax is still checked.

use std::borrow::Cow;
use std::fmt;

use chaldea_core::ids::Agent;
use serde::Deserialize;
use serde::de::{self, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

/// The `hook_event_name` that can bind a launch.
pub const SESSION_START: &str = "SessionStart";
/// agy's hook before each model call; its invocation zero can bind a resumed launch.
pub const PRE_INVOCATION: &str = "PreInvocation";

/// What [`decode`] made of a body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decoded<'a> {
    /// A JSON object with a non-empty string event name and session id; for a Claude or
    /// Codex `SessionStart`, `transcript_path` absent, `null`, or a string.
    Hook(HookHead<'a>),
    /// Not UTF-8, or not JSON (§2.7 row 1).
    Unparseable,
    /// JSON without the hook fields in their form (§2.7 row 2).
    SchemaMismatch,
}

/// The discriminating fields of a hook payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HookHead<'a> {
    pub event: Cow<'a, str>,
    pub session_id: Cow<'a, str>,
    /// Claude and Codex: read only for a `SessionStart`, `None` when absent or `null`. agy:
    /// read on every event, `None` unless a string.
    pub transcript_path: Option<Cow<'a, str>>,
    /// agy's `invocationNum` when a non-negative integer.
    pub invocation: Option<u64>,
    /// agy's `lastUserInput` is a string.
    pub has_prompt: bool,
}

impl HookHead<'_> {
    /// The fields as owned strings, for a closure that outlives the body.
    #[must_use]
    pub fn into_owned(self) -> HookHead<'static> {
        HookHead {
            event: Cow::Owned(self.event.into_owned()),
            session_id: Cow::Owned(self.session_id.into_owned()),
            transcript_path: self.transcript_path.map(|p| Cow::Owned(p.into_owned())),
            invocation: self.invocation,
            has_prompt: self.has_prompt,
        }
    }
}

/// What a hook does to an unbound launch (A1 D4; hook-ingest §2.5).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Binding {
    /// Not a binding candidate: routed as any other hook of an unbound launch.
    No,
    /// A binding candidate.
    Binds,
    /// A binding candidate for another session than the one the launch resumes:
    /// `foreign_session`, the launch stays unbound.
    Foreign,
}

/// The binding rule of `agent` for a hook `head` reaching an unbound launch that resumes
/// session `resumed` (`None` for a fresh launch): Claude and Codex bind on `SessionStart`.
/// agy binds a fresh launch on `SessionStart` and a resumed one on an invocation-zero
/// `PreInvocation` with a string `lastUserInput`, each with a non-empty absolute
/// `transcriptPath`; a resumed candidate of another `conversationId` is `Foreign`.
#[must_use]
pub fn binding(agent: Agent, resumed: Option<&str>, head: &HookHead<'_>) -> Binding {
    let candidate = match agent {
        Agent::Claude | Agent::Codex => head.event == SESSION_START,
        Agent::Agy => {
            let transcript = head
                .transcript_path
                .as_deref()
                .is_some_and(|p| p.starts_with('/'));
            let form = match resumed {
                None => head.event == SESSION_START,
                Some(_) => {
                    head.event == PRE_INVOCATION && head.invocation == Some(0) && head.has_prompt
                }
            };
            transcript && form
        }
    };
    match (agent, resumed) {
        _ if !candidate => Binding::No,
        (Agent::Agy, Some(s)) if head.session_id != s => Binding::Foreign,
        _ => Binding::Binds,
    }
}

/// The routing field names of `agent`'s payloads.
struct Dialect {
    event: &'static str,
    session: &'static str,
    transcript: &'static str,
    /// agy's `invocationNum` and `lastUserInput`.
    invocation: Option<(&'static str, &'static str)>,
}

fn dialect(agent: Agent) -> Dialect {
    match agent {
        Agent::Claude | Agent::Codex => Dialect {
            event: "hook_event_name",
            session: "session_id",
            transcript: "transcript_path",
            invocation: None,
        },
        Agent::Agy => Dialect {
            event: "hookEventName",
            session: "conversationId",
            transcript: "transcriptPath",
            invocation: Some(("invocationNum", "lastUserInput")),
        },
    }
}

/// Classifies `body` in `agent`'s dialect as a hook head, `Unparseable`, or
/// `SchemaMismatch`. Pure, no I/O, never panics. A repeated key counts with its last value,
/// as a parsed JSON tree reads it.
#[must_use]
pub fn decode(body: &[u8], agent: Agent) -> Decoded<'_> {
    let Ok(text) = std::str::from_utf8(body) else {
        return Decoded::Unparseable;
    };
    let d = dialect(agent);
    let mut de = serde_json::Deserializer::from_str(text);
    let Ok(top) = Top::deserialize_in(&mut de, &d) else {
        return Decoded::Unparseable;
    };
    if de.end().is_err() {
        return Decoded::Unparseable;
    }
    let Top::Object {
        event,
        session_id,
        transcript_path,
        invocation,
        prompt,
    } = top
    else {
        return Decoded::SchemaMismatch;
    };
    fn non_empty(v: Option<Val<'_>>) -> Option<Cow<'_, str>> {
        match v {
            Some(Val::Str(s)) if !s.is_empty() => Some(s),
            _ => None,
        }
    }
    let (Some(event), Some(session_id)) = (non_empty(event), non_empty(session_id)) else {
        return Decoded::SchemaMismatch;
    };
    let transcript_path = match (d.invocation, transcript_path) {
        (Some(_), Some(Val::Str(s))) => Some(s),
        (Some(_), _) => None,
        (None, _) if event != SESSION_START => None,
        (None, None | Some(Val::Null)) => None,
        (None, Some(Val::Str(s))) => Some(s),
        (None, Some(Val::U64(_) | Val::Other)) => return Decoded::SchemaMismatch,
    };
    Decoded::Hook(HookHead {
        event,
        session_id,
        transcript_path,
        invocation: match invocation {
            Some(Val::U64(n)) => Some(n),
            _ => None,
        },
        has_prompt: matches!(prompt, Some(Val::Str(_))),
    })
}

/// One field's value: a string, `null`, a non-negative integer, or anything else (skipped).
enum Val<'a> {
    Str(Cow<'a, str>),
    Null,
    U64(u64),
    Other,
}

impl<'de> Deserialize<'de> for Val<'de> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(ValVisitor)
    }
}

struct ValVisitor;

impl<'de> Visitor<'de> for ValVisitor {
    type Value = Val<'de>;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("any JSON value")
    }

    fn visit_borrowed_str<E: de::Error>(self, v: &'de str) -> Result<Val<'de>, E> {
        Ok(Val::Str(Cow::Borrowed(v)))
    }

    fn visit_str<E: de::Error>(self, v: &str) -> Result<Val<'de>, E> {
        Ok(Val::Str(Cow::Owned(v.to_owned())))
    }

    fn visit_string<E: de::Error>(self, v: String) -> Result<Val<'de>, E> {
        Ok(Val::Str(Cow::Owned(v)))
    }

    fn visit_unit<E: de::Error>(self) -> Result<Val<'de>, E> {
        Ok(Val::Null)
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<Val<'de>, E> {
        Ok(Val::Other)
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<Val<'de>, E> {
        Ok(Val::Other)
    }

    fn visit_u64<E: de::Error>(self, v: u64) -> Result<Val<'de>, E> {
        Ok(Val::U64(v))
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Val<'de>, E> {
        Ok(Val::Other)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Val<'de>, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(Val::Other)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Val<'de>, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(Val::Other)
    }
}

/// The top-level value: an object's routing fields, or anything else.
enum Top<'a> {
    Object {
        event: Option<Val<'a>>,
        session_id: Option<Val<'a>>,
        transcript_path: Option<Val<'a>>,
        invocation: Option<Val<'a>>,
        prompt: Option<Val<'a>>,
    },
    NotObject,
}

impl<'de> Top<'de> {
    fn deserialize_in<D: Deserializer<'de>>(d: D, dialect: &Dialect) -> Result<Self, D::Error> {
        d.deserialize_any(TopVisitor(dialect))
    }
}

struct TopVisitor<'d>(&'d Dialect);

impl<'de> Visitor<'de> for TopVisitor<'_> {
    type Value = Top<'de>;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("any JSON value")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Top<'de>, A::Error> {
        let d = self.0;
        let (mut event, mut session_id, mut transcript_path) = (None, None, None);
        let (mut invocation, mut prompt) = (None, None);
        while let Some(key) = map.next_key::<Val<'de>>()? {
            let slot = match &key {
                Val::Str(k) if k == d.event => &mut event,
                Val::Str(k) if k == d.session => &mut session_id,
                Val::Str(k) if k == d.transcript => &mut transcript_path,
                Val::Str(k) if d.invocation.is_some_and(|(n, _)| k == n) => &mut invocation,
                Val::Str(k) if d.invocation.is_some_and(|(_, p)| k == p) => &mut prompt,
                _ => {
                    map.next_value::<IgnoredAny>()?;
                    continue;
                }
            };
            *slot = Some(map.next_value::<Val<'de>>()?);
        }
        Ok(Top::Object {
            event,
            session_id,
            transcript_path,
            invocation,
            prompt,
        })
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Top<'de>, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(Top::NotObject)
    }

    fn visit_borrowed_str<E: de::Error>(self, _: &'de str) -> Result<Top<'de>, E> {
        Ok(Top::NotObject)
    }

    fn visit_str<E: de::Error>(self, _: &str) -> Result<Top<'de>, E> {
        Ok(Top::NotObject)
    }

    fn visit_unit<E: de::Error>(self) -> Result<Top<'de>, E> {
        Ok(Top::NotObject)
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<Top<'de>, E> {
        Ok(Top::NotObject)
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<Top<'de>, E> {
        Ok(Top::NotObject)
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<Top<'de>, E> {
        Ok(Top::NotObject)
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Top<'de>, E> {
        Ok(Top::NotObject)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hook<'a>(event: &'a str, session: &'a str, path: Option<&'a str>) -> Decoded<'a> {
        Decoded::Hook(HookHead {
            event: Cow::Borrowed(event),
            session_id: Cow::Borrowed(session),
            transcript_path: path.map(Cow::Borrowed),
            invocation: None,
            has_prompt: false,
        })
    }

    /// Bodies → `Decoded`.
    #[test]
    fn table() {
        let cases: &[(&[u8], Decoded<'_>)] = &[
            (
                br#"{"hook_event_name":"Stop","session_id":"s","x":[1,{"y":null}]}"#,
                hook("Stop", "s", None),
            ),
            (
                br#"{"hook_event_name":"SessionStart","session_id":"s","transcript_path":"/work/t.jsonl"}"#,
                hook("SessionStart", "s", Some("/work/t.jsonl")),
            ),
            (
                br#"{"hook_event_name":"SessionStart","session_id":"s","transcript_path":null}"#,
                hook("SessionStart", "s", None),
            ),
            (
                br#"{"hook_event_name":"SessionStart","session_id":"s"}"#,
                hook("SessionStart", "s", None),
            ),
            // Another event's transcript_path is not read.
            (
                br#"{"hook_event_name":"Stop","session_id":"s","transcript_path":5}"#,
                hook("Stop", "s", None),
            ),
            (
                br#"{"hook_event_name":"SessionStart","session_id":"s","transcript_path":5}"#,
                Decoded::SchemaMismatch,
            ),
            // The last of a repeated key counts.
            (
                br#"{"session_id":"a","hook_event_name":"Stop","session_id":"b"}"#,
                hook("Stop", "b", None),
            ),
            (br#"{"hook_event_name":"Stop"}"#, Decoded::SchemaMismatch),
            (
                br#"{"hook_event_name":"","session_id":"s"}"#,
                Decoded::SchemaMismatch,
            ),
            (
                br#"{"hook_event_name":"Stop","session_id":7}"#,
                Decoded::SchemaMismatch,
            ),
            (br#"{"x":1}"#, Decoded::SchemaMismatch),
            (b"[1,2]", Decoded::SchemaMismatch),
            (b"\"str\"", Decoded::SchemaMismatch),
            (b"null", Decoded::SchemaMismatch),
            (b"12", Decoded::SchemaMismatch),
            (b"not json", Decoded::Unparseable),
            (b"", Decoded::Unparseable),
            (br#"{"hook_event_name":"Stop","session_id":"s"} x"#, Decoded::Unparseable),
            (br#"{"hook_event_name":"Stop","session_id":"s""#, Decoded::Unparseable),
            (b"{\"a\":\"\xff\"}", Decoded::Unparseable),
            (b"\xff", Decoded::Unparseable),
            // A lone surrogate in a field it reads fails; in a skipped string it may pass
            // here, and the job's expansion refuses it (row 1).
            (
                br#"{"hook_event_name":"Stop","session_id":"\uD800"}"#,
                Decoded::Unparseable,
            ),
        ];
        for (body, want) in cases {
            assert_eq!(
                &decode(body, Agent::Claude),
                want,
                "{}",
                String::from_utf8_lossy(body)
            );
            assert_eq!(
                &decode(body, Agent::Codex),
                want,
                "{}",
                String::from_utf8_lossy(body)
            );
        }
    }

    /// A string with an escape is owned and unescaped; one without is borrowed.
    #[test]
    fn escaped_strings_are_owned() {
        let body = br#"{"hook_event_name":"SessionStart","session_id":"s","transcript_path":"C:\\work\\t.jsonl"}"#;
        let Decoded::Hook(h) = decode(body, Agent::Claude) else {
            panic!("not a hook");
        };
        assert!(matches!(h.event, Cow::Borrowed(_)));
        assert!(matches!(h.transcript_path, Some(Cow::Owned(_))));
        assert_eq!(h.transcript_path.as_deref(), Some(r"C:\work\t.jsonl"));
    }

    fn agy(
        event: &str,
        session: &str,
        path: Option<&str>,
        invocation: Option<u64>,
        has_prompt: bool,
    ) -> Decoded<'static> {
        Decoded::Hook(HookHead {
            event: Cow::Owned(event.to_owned()),
            session_id: Cow::Owned(session.to_owned()),
            transcript_path: path.map(|p| Cow::Owned(p.to_owned())),
            invocation,
            has_prompt,
        })
    }

    /// agy's dialect: camelCase routing fields; `transcriptPath`, `invocationNum`, and
    /// `lastUserInput` read on every event and never a mismatch; the snake_case fields are
    /// not agy's.
    #[test]
    fn agy_table() {
        let cases: &[(&[u8], Decoded<'_>)] = &[
            (
                br#"{"hookEventName":"PreInvocation","conversationId":"c","transcriptPath":"/work/t.jsonl","invocationNum":0,"lastUserInput":"hi"}"#,
                agy("PreInvocation", "c", Some("/work/t.jsonl"), Some(0), true),
            ),
            (
                br#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":2}"#,
                agy("PreInvocation", "c", None, Some(2), false),
            ),
            (
                br#"{"hookEventName":"PreInvocation","conversationId":"c","transcriptPath":5,"invocationNum":-1,"lastUserInput":null}"#,
                agy("PreInvocation", "c", None, None, false),
            ),
            (
                br#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":0.0,"lastUserInput":7}"#,
                agy("PreInvocation", "c", None, None, false),
            ),
            (
                br#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":"0"}"#,
                agy("PreInvocation", "c", None, None, false),
            ),
            (
                br#"{"hookEventName":"SessionStart","conversationId":"c","transcriptPath":"rel/t.jsonl"}"#,
                agy("SessionStart", "c", Some("rel/t.jsonl"), None, false),
            ),
            (
                br#"{"hook_event_name":"SessionStart","session_id":"s"}"#,
                Decoded::SchemaMismatch,
            ),
            (
                br#"{"hookEventName":"Stop","conversationId":""}"#,
                Decoded::SchemaMismatch,
            ),
            (br#"{"hookEventName":"Stop""#, Decoded::Unparseable),
        ];
        for (body, want) in cases {
            assert_eq!(
                &decode(body, Agent::Agy),
                want,
                "{}",
                String::from_utf8_lossy(body)
            );
        }
        // Claude's dialect does not read agy's names.
        assert_eq!(
            decode(
                br#"{"hookEventName":"SessionStart","conversationId":"c"}"#,
                Agent::Claude
            ),
            Decoded::SchemaMismatch
        );
    }

    /// The binding predicate (A1 D4): each agent's candidate forms, and agy's resumed
    /// candidate of another conversation.
    #[test]
    fn binding_rule() {
        let head = |b: &'static [u8], agent| match decode(b, agent) {
            Decoded::Hook(h) => h,
            d => panic!("{d:?}"),
        };
        let start = head(
            br#"{"hook_event_name":"SessionStart","session_id":"s"}"#,
            Agent::Claude,
        );
        let stop = head(
            br#"{"hook_event_name":"Stop","session_id":"s"}"#,
            Agent::Claude,
        );
        for agent in [Agent::Claude, Agent::Codex] {
            for resumed in [None, Some("other")] {
                assert_eq!(binding(agent, resumed, &start), Binding::Binds);
                assert_eq!(binding(agent, resumed, &stop), Binding::No);
            }
        }
        let path = r#""transcriptPath":"/work/t.jsonl""#;
        let agy_head = |json: String| match decode(json.as_bytes(), Agent::Agy) {
            Decoded::Hook(h) => h.into_owned(),
            d => panic!("{d:?}"),
        };
        let start = agy_head(format!(
            r#"{{"hookEventName":"SessionStart","conversationId":"c",{path}}}"#
        ));
        let pre0 = agy_head(format!(
            r#"{{"hookEventName":"PreInvocation","conversationId":"c",{path},"invocationNum":0,"lastUserInput":"x"}}"#
        ));
        assert_eq!(binding(Agent::Agy, None, &start), Binding::Binds);
        assert_eq!(binding(Agent::Agy, None, &pre0), Binding::No);
        assert_eq!(binding(Agent::Agy, Some("c"), &pre0), Binding::Binds);
        assert_eq!(binding(Agent::Agy, Some("c"), &start), Binding::No);
        assert_eq!(binding(Agent::Agy, Some("d"), &pre0), Binding::Foreign);
        for malformed in [
            r#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":0,"lastUserInput":"x"}"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"c","transcriptPath":"","invocationNum":0,"lastUserInput":"x"}"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"c","transcriptPath":"work/t","invocationNum":0,"lastUserInput":"x"}"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"c","transcriptPath":"/work/t","invocationNum":0}"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"c","transcriptPath":"/work/t","invocationNum":1,"lastUserInput":"x"}"#,
        ] {
            let h = agy_head(malformed.to_owned());
            assert_eq!(
                binding(Agent::Agy, Some("c"), &h),
                Binding::No,
                "{malformed}"
            );
            assert_eq!(
                binding(Agent::Agy, Some("d"), &h),
                Binding::No,
                "{malformed}"
            );
        }
        let rel = agy_head(
            r#"{"hookEventName":"SessionStart","conversationId":"c","transcriptPath":"t.jsonl"}"#
                .to_owned(),
        );
        assert_eq!(binding(Agent::Agy, None, &rel), Binding::No);
    }
}
