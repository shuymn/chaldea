//! `AgyDecoder` (`docs/design/a1-agy-adapter.md` "AgyDecoder", D7): the [`HookDecoder`] for
//! `Agent::Agy`. [`parse`] reads one hook's name and JSON into a [`Parsed`], purely; it runs
//! inside `lifecycle::recoverable` (C1 D7), so a panic there keeps the body as `raw_unknown`
//! `schema_mismatch` and stops nothing.
//!
//! | Hook | Fact |
//! |---|---|
//! | `SessionStart` | `SessionStart` |
//! | `PreInvocation` with `invocationNum` 0 | `PromptSubmitted` (`lastUserInput`) |
//! | `PreInvocation` with a positive integer `invocationNum` | `Other` |
//! | `Stop` with `fullyIdle: true` and `continuationActive: false` | `Stop` |
//! | any other `Stop` | `Other` |
//!
//! No hook carries assistant text (the transcript does) and none carries a turn id
//! (`turn_ref` `None`). A `PreInvocation` without a non-negative integer `invocationNum`, or
//! with 0 and no string `lastUserInput`, is `schema_mismatch`; any other hook is `Other`.

use serde_json::Value;

use super::claude::str_of;
use super::hooks::{HookDecoder, HookFact};
use crate::hook::{AcceptedHook, HookEvent};
use crate::store::{ReadTx, StoreError};

/// What [`parse`] read from one hook.
#[derive(Debug, Clone, PartialEq)]
pub enum Parsed {
    Read(HookFact),
    /// A registered hook without a field its fact needs.
    Malformed,
}

/// The payload parser `AgyDecoder` runs (a test passes its own).
pub type ParseFn = fn(&str, &Value) -> Parsed;

/// Reads one agy hook (the table above). Pure: no store, lock, or clock.
#[must_use]
pub fn parse(event_name: &str, j: &Value) -> Parsed {
    match event_name {
        "SessionStart" => Parsed::Read(HookFact::SessionStart),
        "PreInvocation" => match j.get("invocationNum").and_then(Value::as_u64) {
            Some(0) => match str_of(j, "lastUserInput") {
                Some(prompt) => Parsed::Read(HookFact::PromptSubmitted { prompt }),
                None => Parsed::Malformed,
            },
            Some(_) => Parsed::Read(HookFact::Other),
            None => Parsed::Malformed,
        },
        "Stop" => {
            let settled = j.get("fullyIdle") == Some(&Value::Bool(true))
                && j.get("continuationActive") == Some(&Value::Bool(false));
            Parsed::Read(if settled {
                HookFact::Stop
            } else {
                HookFact::Other
            })
        }
        _ => Parsed::Read(HookFact::Other),
    }
}

/// The agy decoder: [`parse`] in the recovered region.
#[derive(Debug, Clone, Copy)]
pub struct AgyDecoder {
    parse: ParseFn,
}

impl Default for AgyDecoder {
    fn default() -> Self {
        AgyDecoder { parse }
    }
}

impl AgyDecoder {
    /// A decoder running `parse` in place of [`parse`] (tests).
    #[doc(hidden)]
    #[must_use]
    pub fn with_parse(parse: ParseFn) -> AgyDecoder {
        AgyDecoder { parse }
    }

    /// The fact of `event_name` with `json`: [`parse`] under `lifecycle::recoverable`, a
    /// caught panic or a malformed hook as `SchemaMismatch`.
    #[must_use]
    pub fn read(&self, event_name: &str, json: &Value) -> HookFact {
        let parse = self.parse;
        match crate::lifecycle::recoverable(|| parse(event_name, json)) {
            Ok(Parsed::Read(fact)) => fact,
            Ok(Parsed::Malformed) | Err(_) => HookFact::SchemaMismatch,
        }
    }
}

impl HookDecoder for AgyDecoder {
    fn decode(
        &self,
        _tx: &ReadTx<'_>,
        hook: &AcceptedHook<'_>,
    ) -> Result<(HookFact, Vec<HookEvent>), StoreError> {
        Ok((self.read(hook.event_name, hook.json), Vec::new()))
    }
}
