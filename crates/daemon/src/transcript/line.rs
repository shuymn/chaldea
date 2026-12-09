//! What the line parsers share: their emits and outcomes, and the parser of a dialect.

use chaldea_core::ids::{Agent, Timestamp};
use chaldea_core::payload::RawUnknownReason;

use super::{agy, claude};

/// Assistant text found while feeding, in order.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Emit {
    /// Bytes of the line's text.
    Text(Vec<u8>),
    /// Bytes read before the parser knows whether they are text: held aside.
    Aside(Vec<u8>),
    /// The aside bytes follow the line's text.
    KeepAside,
    /// The aside bytes are dropped.
    DropAside,
}

impl Emit {
    /// Appends `b` as text or aside bytes, extending the last emit of the same kind.
    pub(crate) fn push(out: &mut Vec<Emit>, aside: bool, b: &[u8]) {
        match (out.last_mut(), aside) {
            (Some(Emit::Text(v)), false) | (Some(Emit::Aside(v)), true) => v.extend_from_slice(b),
            (_, false) => out.push(Emit::Text(b.to_vec())),
            (_, true) => out.push(Emit::Aside(b.to_vec())),
        }
    }
}

/// What one line is.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    /// An assistant line with text (the emitted text).
    Assistant {
        occurred_at: Option<Timestamp>,
        turn_ref: Option<String>,
    },
    /// A known line that produces no event.
    Skip,
    /// A line kept verbatim as `raw_unknown` with this reason.
    Raw(RawUnknownReason),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Dialect {
    Claude,
    Agy,
}

impl Dialect {
    pub(crate) fn of(agent: Agent) -> Option<Dialect> {
        match agent {
            Agent::Claude => Some(Dialect::Claude),
            Agent::Agy => Some(Dialect::Agy),
            Agent::Codex => None,
        }
    }

    pub(crate) fn agent(self) -> Agent {
        match self {
            Dialect::Claude => Agent::Claude,
            Dialect::Agy => Agent::Agy,
        }
    }
}

#[derive(Debug)]
pub(crate) enum LineParser {
    Claude(claude::LineParser),
    Agy(agy::LineParser),
}

impl LineParser {
    pub(crate) fn new(d: Dialect) -> LineParser {
        match d {
            Dialect::Claude => LineParser::Claude(claude::LineParser::default()),
            Dialect::Agy => LineParser::Agy(agy::LineParser::default()),
        }
    }

    pub(crate) fn feed(&mut self, bytes: &[u8], out: &mut Vec<Emit>) {
        match self {
            LineParser::Claude(p) => p.feed(bytes, out),
            LineParser::Agy(p) => p.feed(bytes, out),
        }
    }

    pub(crate) fn finish(self) -> Outcome {
        match self {
            LineParser::Claude(p) => p.finish(),
            LineParser::Agy(p) => p.finish(),
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Parses `line` in dialect `d`, fed in pieces of `piece` bytes, and applies the emits.
    /// A Claude `KeepAside` must follow aside bytes; an agy one may follow an empty reply.
    pub(crate) fn parse(d: Dialect, line: &[u8], piece: usize) -> (Outcome, Vec<u8>) {
        let mut p = LineParser::new(d);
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
                Emit::KeepAside => match (aside.take(), d) {
                    (Some(a), _) => text.extend(a),
                    (None, Dialect::Agy) => {}
                    (None, Dialect::Claude) => panic!("KeepAside without aside bytes"),
                },
                Emit::DropAside => aside = None,
            }
        }
        (p.finish(), text)
    }
}
