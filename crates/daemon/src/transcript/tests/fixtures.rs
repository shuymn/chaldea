//! The committed transcript excerpts (`fixtures/<agent>/<cli-version>/<case>/transcript.jsonl`)
//! each decode to the events their `transcript.meta.json` records, and nothing else.

use std::path::Path;

use super::{Fx, inline};
use crate::transcript::read::Step;

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures");

/// Checks every excerpt under `fixtures/<agent>/` with `fx`; the number checked.
fn check_all(agent: &str, fx: fn() -> Fx) -> usize {
    let mut seen = 0;
    for version in std::fs::read_dir(Path::new(FIXTURES).join(agent)).unwrap() {
        let version = version.unwrap().path();
        if !version.is_dir() {
            continue;
        }
        for case in std::fs::read_dir(&version).unwrap() {
            let case = case.unwrap().path();
            if case.join("transcript.jsonl").exists() {
                check(&case, &fx());
                seen += 1;
            }
        }
    }
    seen
}

#[test]
fn every_claude_transcript_fixture_decodes_to_its_events() {
    let seen = check_all("claude", Fx::new);
    assert!(seen >= 4, "{seen} transcript fixtures");
}

/// `docs/design/a1-agy-adapter.md` D5: every line of the agy excerpts is an assistant line
/// or a skip form, each assistant line's time its `created_at` with `.000`.
#[test]
fn every_agy_transcript_fixture_decodes_to_its_events() {
    let seen = check_all("agy", Fx::agy);
    assert!(seen >= 4, "{seen} transcript fixtures");
}

fn check(case: &Path, fx: &Fx) {
    let bytes = std::fs::read(case.join("transcript.jsonl")).unwrap();
    let meta: serde_json::Value =
        serde_json::from_slice(&std::fs::read(case.join("transcript.meta.json")).unwrap()).unwrap();
    assert_eq!(
        meta["lines"].as_u64().unwrap(),
        bytes.iter().filter(|b| **b == b'\n').count() as u64,
        "{}",
        case.display()
    );
    fx.write(&bytes);
    let mut tail = fx.tail();
    assert_eq!(fx.settle(&mut tail), Step::Wait, "{}", case.display());
    let got: Vec<serde_json::Value> = fx
        .events()
        .into_iter()
        .filter(|e| e.kind != "transcript_generation")
        .map(|e| {
            assert_eq!(e.kind, "assistant_message", "{}: {e:?}", case.display());
            serde_json::json!({
                "kind": e.kind,
                "text": inline(&e.payload["text"]),
                "occurred_at": e.occurred_at,
            })
        })
        .collect();
    assert_eq!(
        serde_json::Value::Array(got),
        meta["events"],
        "{}",
        case.display()
    );
    assert_eq!(fx.cursor().unwrap().read_offset, bytes.len() as u64);
}
