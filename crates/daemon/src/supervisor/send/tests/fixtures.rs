//! Captured hook fixtures shared by the adapter suites (`fixtures/<agent>/<version>/`): one
//! hook's body and meta, reading them, posting them as a launch's hooks, decoding them against
//! their metas, and checking their hygiene.

use std::path::{Path, PathBuf};

use chaldea_core::event::TypedEvent;
use chaldea_core::payload::{Content, Encoding};
use serde_json::{Value, json};

use super::{Live, SRig};
use crate::supervisor::send::claude::Activity;
use crate::supervisor::send::{HookDecoder, HookFact};
use crate::supervisor::tests::support::hook::Hook;

/// One captured hook: its case, event, body, and meta.
pub(super) struct Fixture {
    pub case: String,
    pub event: String,
    pub json: Value,
    pub meta: Value,
}

fn read_json(p: &Path) -> Value {
    serde_json::from_slice(&std::fs::read(p).unwrap()).unwrap_or_else(|e| panic!("{p:?}: {e}"))
}

pub(super) fn sorted(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    v.sort();
    v
}

/// Every captured hook under one version directory, by case and file name.
pub(super) fn fixtures_in(dir: &Path) -> Vec<Fixture> {
    let mut out = Vec::new();
    for case in sorted(dir).into_iter().filter(|p| p.is_dir()) {
        for f in sorted(&case) {
            let name = f.file_name().unwrap().to_str().unwrap().to_owned();
            let Some(stem) = name.strip_suffix(".json") else {
                continue;
            };
            if stem.ends_with(".meta") {
                continue;
            }
            let event = stem.rsplit_once('-').unwrap().0.to_owned();
            out.push(Fixture {
                case: case.file_name().unwrap().to_str().unwrap().to_owned(),
                event,
                json: read_json(&f),
                meta: read_json(&case.join(format!("{stem}.meta.json"))),
            });
        }
    }
    assert!(!out.is_empty());
    out
}

/// The hook `<case>/<file>.json` under `dir` with its meta, read directly.
pub(super) fn fixture_at(dir: &Path, case: &str, file: &str) -> Fixture {
    let case_dir = dir.join(case);
    Fixture {
        case: case.to_owned(),
        event: file.rsplit_once('-').unwrap().0.to_owned(),
        json: read_json(&case_dir.join(format!("{file}.json"))),
        meta: read_json(&case_dir.join(format!("{file}.meta.json"))),
    }
}

/// `f` as a hook of `live`: its body with its session id (`session_id`, agy's
/// `conversationId`) set to `session`.
pub(super) fn hook_with(rig: &SRig, live: &Live, f: &Fixture, session: &str) -> Hook {
    let mut h = rig.hook_of(live, &f.event, &json!({}));
    let mut j = f.json.clone();
    j[super::session_key(live.hook.agent)] = session.into();
    h.body = serde_json::to_vec(&j).unwrap();
    h
}

/// The fact as a fixture meta writes it.
pub(super) fn fact_json(f: &HookFact) -> Value {
    match f {
        HookFact::SessionStart => json!("session_start"),
        HookFact::Stop => json!("stop"),
        HookFact::Interrupt => json!("interrupt"),
        HookFact::Other => json!("other"),
        HookFact::PromptSubmitted { prompt } => json!({ "prompt_submitted": { "prompt": prompt } }),
        HookFact::CardOpened {
            tool_name,
            tool_input,
            turn_ref,
            correlation: None,
        } => json!({ "card_opened": {
            "tool_name": tool_name, "tool_input": tool_input, "turn_ref": turn_ref,
        } }),
        HookFact::CardEvidence {
            tool_name,
            tool_input,
            tool_use_id,
        } => json!({ "card_evidence": {
            "tool_name": tool_name, "tool_input": tool_input, "tool_use_id": tool_use_id,
        } }),
        other => panic!("not a fixture fact: {other:?}"),
    }
}

pub(super) fn activity_json(a: &Activity) -> Value {
    json!({
        "kind": "tool_activity",
        "phase": a.phase,
        "tool_name": a.tool_name,
        "tool_use_id": a.tool_use_id,
        "turn_ref": a.turn_ref,
        "input": a.input,
        "output": a.output,
    })
}

fn inline_json(c: &Content) -> Value {
    match c {
        Content::Inline {
            inline,
            encoding: Encoding::Utf8,
        } => serde_json::from_str(inline).unwrap(),
        other => panic!("not inline JSON: {other:?}"),
    }
}

/// The `tool_activity` or `assistant_message` event `e` as a fixture meta writes it.
pub(super) fn event_json(e: &crate::hook::HookEvent) -> Value {
    if let TypedEvent::AssistantMessage(m) = &e.event {
        assert_eq!(e.name, "assistant_message");
        let Content::Inline {
            inline,
            encoding: Encoding::Utf8,
        } = &m.text
        else {
            panic!("not inline text: {:?}", m.text);
        };
        return json!({ "kind": "assistant_message", "text": inline, "turn_ref": m.turn_ref });
    }
    let TypedEvent::ToolActivity(t) = &e.event else {
        panic!("not a tool_activity: {:?}", e.event);
    };
    assert_eq!(e.name, "tool_activity");
    json!({
        "kind": "tool_activity",
        "phase": t.phase,
        "tool_name": t.tool_name,
        "tool_use_id": t.tool_use_id,
        "turn_ref": t.turn_ref,
        "input": inline_json(&t.input),
        "output": t.output.as_ref().map(inline_json),
    })
}

/// `f` decoded by `decoder` as a hook of `live` (a launch row and a read transaction of the
/// store), its fact and events checked against its meta, and no registered event read as
/// `Other` without an event; returns the fact and the events as the meta writes them.
pub(super) fn decoded(
    rig: &SRig,
    live: &Live,
    decoder: &dyn HookDecoder,
    f: &Fixture,
) -> (HookFact, Vec<Value>) {
    let launch = rig.launch(live.l);
    let at = format!("{}/{}", f.case, f.event);
    let body = serde_json::to_vec(&f.json).unwrap();
    let hook = crate::hook::AcceptedHook {
        thread: live.t,
        launch: &launch,
        emit_id: uuid::Uuid::new_v4(),
        receipt_ordinal: 1,
        event_name: &f.event,
        session_id: &live.session,
        json: &f.json,
        body: &body,
        intake: None,
        attempt: Some(1),
        intake_reliable: true,
        binding_ordinal: 1,
        promoted: false,
        turn_watermark: 0,
    };
    let (fact, events) = rig.srv.store.read(|tx| decoder.decode(tx, &hook));
    assert_eq!(fact_json(&fact), f.meta["fact"], "{at}");
    let events: Vec<Value> = events.iter().map(event_json).collect();
    assert_eq!(Value::Array(events.clone()), f.meta["events"], "{at}");
    assert!(
        fact != HookFact::Other || !events.is_empty(),
        "{at}: a registered event read as nothing"
    );
    (fact, events)
}

/// Every file under `root` is scrubbed (no home directory, user temp directory, or token),
/// and each body has its meta and the reverse.
pub(super) fn scrubbed_tree(root: &Path) {
    const BANNED: [&str; 8] = [
        "/Users/",
        "/home/",
        "C:\\Users\\",
        "C:\\\\Users\\\\",
        "/var/folders/",
        "/private/tmp/",
        "CHALDEA_HOOK_TOKEN",
        "Bearer ",
    ];
    let mut stack = vec![root.to_path_buf()];
    let mut files = 0;
    while let Some(p) = stack.pop() {
        if p.is_dir() {
            stack.extend(sorted(&p));
            continue;
        }
        files += 1;
        let text = String::from_utf8(std::fs::read(&p).unwrap()).unwrap();
        let readme = p.file_name().is_some_and(|n| n == "README.md");
        for b in BANNED {
            // A README may name the variable; a capture never holds it.
            if readme && b == "CHALDEA_HOOK_TOKEN" {
                continue;
            }
            assert!(!text.contains(b), "{p:?} contains {b:?}");
        }
        for prefix in ["chd_", "chdt_", "chdp_"] {
            let found = text.match_indices(prefix).any(|(i, _)| {
                text[i + prefix.len()..]
                    .chars()
                    .take(43)
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                    .count()
                    == 43
            });
            assert!(!found, "{p:?} holds a {prefix} token");
        }
        let name = p.file_name().unwrap().to_str().unwrap();
        if let Some(stem) = name.strip_suffix(".meta.json") {
            assert!(
                p.with_file_name(format!("{stem}.json")).is_file()
                    || p.with_file_name(format!("{stem}.jsonl")).is_file(),
                "{p:?} has no body"
            );
        } else if let Some(stem) = name
            .strip_suffix(".json")
            .or_else(|| name.strip_suffix(".jsonl"))
        {
            assert!(
                p.with_file_name(format!("{stem}.meta.json")).is_file(),
                "{p:?} has no meta"
            );
        } else {
            assert_eq!(name, "README.md", "{p:?}");
        }
    }
    assert!(files > 0);
}

/// Where a dialect keeps a fixture's event name and its recorded prompt.
pub(super) struct Keys {
    /// The event name's key.
    pub event: &'static str,
    /// Whether a fixture records a prompt.
    pub prompt: fn(&Fixture) -> bool,
    /// The recorded prompt's key.
    pub prompt_key: &'static str,
}

/// Claude's and Codex's keys: `hook_event_name`, and `UserPromptSubmit`'s `prompt`.
pub(super) const SNAKE: Keys = Keys {
    event: "hook_event_name",
    prompt: |f| f.event == "UserPromptSubmit",
    prompt_key: "prompt",
};

/// Each of `fixtures` is a registered event of `events` named as its file; its meta carries
/// only its keys; a recorded prompt is its meta's expected form, and every sent prompt is one
/// of `corpus` (a prompt with no sent text goes to `generated`).
pub(super) fn metas_consistent(
    fixtures: &[Fixture],
    keys_of: &Keys,
    events: &[&str],
    corpus: &[(&str, String)],
    generated: impl Fn(&str, &Fixture),
) {
    for f in fixtures {
        let at = format!("{}/{}", f.case, f.event);
        assert!(events.contains(&f.event.as_str()), "{at}");
        assert_eq!(f.json[keys_of.event], json!(f.event), "{at}");
        let keys: Vec<&str> = f
            .meta
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        let prompt = (keys_of.prompt)(f);
        for k in &keys {
            let allowed = match *k {
                "fact" | "events" | "route" => true,
                "sent" | "expected_prompt" => prompt,
                "subagent_tool" => matches!(f.event.as_str(), "PreToolUse" | "PostToolUse"),
                _ => false,
            };
            assert!(allowed, "{at}: meta key {k}");
        }
        for k in ["fact", "events", "route"] {
            assert!(keys.contains(&k), "{at}: no {k}");
        }
        assert!(
            ["bind", "interpret", "foreign_session"].contains(&f.meta["route"].as_str().unwrap()),
            "{at}"
        );
        if prompt {
            assert_eq!(
                f.json[keys_of.prompt_key], f.meta["expected_prompt"],
                "{at}"
            );
            match f.meta["sent"].as_str() {
                Some(sent) => assert!(
                    corpus.iter().any(|(c, t)| *c == f.case && *t == sent),
                    "{at}: {sent:?} is not a corpus prompt"
                ),
                None => {
                    assert!(keys.contains(&"sent") && f.meta["sent"].is_null(), "{at}");
                    generated(&at, f);
                }
            }
        }
    }
}
