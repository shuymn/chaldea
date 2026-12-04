//! `CodexDecoder` (`docs/design/x1-codex-adapter.md` D3–D5): the [`HookDecoder`] for
//! `Agent::Codex`. [`parse`] reads one hook's name and JSON into a [`Parsed`], purely; it runs
//! inside `lifecycle::recoverable` (C1 D7), so a panic there keeps the body as `raw_unknown`
//! `schema_mismatch` and stops nothing.
//!
//! | Hook | Fact | Event |
//! |---|---|---|
//! | `SessionStart` | `SessionStart` | — |
//! | `UserPromptSubmit` | `PromptSubmitted` (`prompt`) | — |
//! | `Stop` | `Stop` | `assistant_message` (`last_assistant_message` when a string) |
//! | `Interrupt` | `Interrupt` | — |
//! | `PermissionRequest` | `CardOpened` (`tool_input` without `description`) | — |
//! | `PreToolUse` | `Other` | `tool_activity` `started` |
//! | `PostToolUse` | `CardEvidence` (`tool_name`, `tool_input`, `tool_use_id`) | `tool_activity` `completed` (`tool_response`, any JSON) |
//!
//! `turn_ref` is the payload's `turn_id`. A registered hook missing a field its fact needs is
//! `schema_mismatch`; any other hook is `Other`.

use chaldea_core::event::TypedEvent;
use chaldea_core::payload::{AssistantMessage, ToolPhase};
use serde_json::Value;

use super::claude::{Activity, activity_event};
use super::hooks::{HookDecoder, HookFact};
use crate::hook::{AcceptedHook, HookEvent};
use crate::store::{ReadTx, StoreError, prepare_content};

/// An event a Codex hook reports besides its fact.
#[derive(Debug, Clone, PartialEq)]
pub enum Said {
    Activity(Activity),
    /// A `Stop`'s `last_assistant_message`.
    Assistant {
        text: String,
        turn_ref: Option<String>,
    },
}

/// What [`parse`] read from one hook.
#[derive(Debug, Clone, PartialEq)]
#[allow(
    clippy::large_enum_variant,
    reason = "one value per hook, returned once and taken apart at once"
)]
pub enum Parsed {
    Read {
        fact: HookFact,
        said: Option<Said>,
    },
    /// A registered hook without a field its fact needs.
    Malformed,
}

/// The payload parser `CodexDecoder` runs (a test passes its own).
pub type ParseFn = fn(&str, &Value) -> Parsed;

fn str_of(j: &Value, k: &str) -> Option<String> {
    j.get(k).and_then(Value::as_str).map(str::to_owned)
}

/// Reads one Codex hook (the table above). Pure: no store, lock, or clock.
#[must_use]
pub fn parse(event_name: &str, j: &Value) -> Parsed {
    let read = |fact, said| Parsed::Read { fact, said };
    let turn_ref = str_of(j, "turn_id");
    let tool = || Some((str_of(j, "tool_name")?, j.get("tool_input")?.clone()));
    let activity = |phase, tool_name, input, output| {
        Some(Said::Activity(Activity {
            phase,
            tool_name,
            tool_use_id: str_of(j, "tool_use_id"),
            turn_ref: turn_ref.clone(),
            input,
            output,
        }))
    };
    match event_name {
        "SessionStart" => read(HookFact::SessionStart, None),
        "UserPromptSubmit" => match str_of(j, "prompt") {
            Some(prompt) => read(HookFact::PromptSubmitted { prompt }, None),
            None => Parsed::Malformed,
        },
        "Stop" => {
            let said = str_of(j, "last_assistant_message").map(|text| Said::Assistant {
                text,
                turn_ref: turn_ref.clone(),
            });
            read(HookFact::Stop, said)
        }
        "Interrupt" => read(HookFact::Interrupt, None),
        "PermissionRequest" => match tool() {
            Some((tool_name, mut tool_input)) => {
                // The dialog's reason, absent from the call's `PostToolUse` (D5).
                if let Some(o) = tool_input.as_object_mut() {
                    o.remove("description");
                }
                read(
                    HookFact::CardOpened {
                        tool_name,
                        tool_input,
                        turn_ref,
                        correlation: None,
                    },
                    None,
                )
            }
            None => Parsed::Malformed,
        },
        "PreToolUse" => match tool() {
            Some((tool_name, input)) => read(
                HookFact::Other,
                activity(ToolPhase::Started, tool_name, input, None),
            ),
            None => Parsed::Malformed,
        },
        "PostToolUse" => match (
            tool(),
            str_of(j, "tool_use_id"),
            j.get("tool_response").cloned(),
        ) {
            (Some((tool_name, input)), Some(tool_use_id), Some(output)) => {
                let fact = HookFact::CardEvidence {
                    tool_name: tool_name.clone(),
                    tool_input: input.clone(),
                    tool_use_id: Some(tool_use_id),
                };
                read(
                    fact,
                    activity(ToolPhase::Completed, tool_name, input, Some(output)),
                )
            }
            _ => Parsed::Malformed,
        },
        _ => read(HookFact::Other, None),
    }
}

/// The Codex decoder: [`parse`] in the recovered region, then its event.
#[derive(Debug, Clone, Copy)]
pub struct CodexDecoder {
    parse: ParseFn,
}

impl Default for CodexDecoder {
    fn default() -> Self {
        CodexDecoder { parse }
    }
}

impl CodexDecoder {
    /// A decoder running `parse` in place of [`parse`] (tests).
    #[doc(hidden)]
    #[must_use]
    pub fn with_parse(parse: ParseFn) -> CodexDecoder {
        CodexDecoder { parse }
    }

    /// The fact and the event of `event_name` with `json`: [`parse`] under
    /// `lifecycle::recoverable`, a caught panic or a malformed hook as `SchemaMismatch`.
    #[must_use]
    pub fn read(&self, event_name: &str, json: &Value) -> (HookFact, Option<Said>) {
        let parse = self.parse;
        match crate::lifecycle::recoverable(|| parse(event_name, json)) {
            Ok(Parsed::Read { fact, said }) => (fact, said),
            Ok(Parsed::Malformed) | Err(_) => (HookFact::SchemaMismatch, None),
        }
    }
}

impl HookDecoder for CodexDecoder {
    fn decode(
        &self,
        _tx: &ReadTx<'_>,
        hook: &AcceptedHook<'_>,
    ) -> Result<(HookFact, Vec<HookEvent>), StoreError> {
        let (fact, said) = self.read(hook.event_name, hook.json);
        let event = match said {
            None => return Ok((fact, Vec::new())),
            Some(Said::Activity(a)) => activity_event(a)?,
            Some(Said::Assistant { text, turn_ref }) => {
                let p = prepare_content(text.into_bytes(), "text/plain; charset=utf-8")
                    .map_err(StoreError::Content)?;
                HookEvent {
                    event: TypedEvent::AssistantMessage(AssistantMessage {
                        text: p.content,
                        turn_ref,
                    }),
                    name: "assistant_message".into(),
                    annex: None,
                    blobs: p.blob.into_iter().collect(),
                }
            }
        };
        Ok((fact, vec![event]))
    }
}
