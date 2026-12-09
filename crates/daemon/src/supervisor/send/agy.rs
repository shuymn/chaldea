//! `AgyDecoder` (`docs/design/a1-agy-adapter.md` "AgyDecoder", D7): the [`HookDecoder`] for
//! `Agent::Agy`. [`parse`] runs inside `lifecycle::recoverable` (C1 D7), so a panic there keeps
//! the body as `raw_unknown` `schema_mismatch`.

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

/// Reads one agy hook. Pure: no store, lock, or clock.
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
        "Stop"
            if j.get("fullyIdle").and_then(Value::as_bool) == Some(true)
                && j.get("continuationActive").and_then(Value::as_bool) == Some(false) =>
        {
            Parsed::Read(HookFact::Stop)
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
