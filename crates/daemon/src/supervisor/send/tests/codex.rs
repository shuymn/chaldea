//! The Codex adapter's hook side (`docs/design/x1-codex-adapter.md` §4) through `CodexDecoder`
//! and the real `/hook` route: the captured fixtures, their hygiene, malformed hooks, a caught
//! parser panic, and the main path of a spawned launch (bind, ack, settle, send, card,
//! interrupt, resume).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use chaldea_core::adapter::HostOs;
use chaldea_core::ids::{Agent, LaunchId};
use chaldea_core::input::InputState;
use chaldea_core::payload::ApprovalOutcome;
use chaldea_core::state::TurnState;
use serde_json::{Value, json};

use super::evidence::{advance, count};
use super::fixtures::{
    Fixture, SNAKE, activity_json, decoded, fixture_at, fixtures_in, hook_with, metas_consistent,
    scrubbed_tree,
};
use super::flow::parts;
use super::human::{key, outcome};
use super::{Live, SRig, input_of, mvp_rig};
use crate::supervisor::send::codex::{CodexDecoder, Parsed, Said, parse};
use crate::supervisor::send::{Decoders, HookFact, SETTLE};
use crate::supervisor::tests::argv;
use crate::supervisor::tests::support::hook::Hook;

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/codex");
const VERSION: &str = "0.172.0";

fn version_dir() -> PathBuf {
    Path::new(FIXTURES).join(VERSION)
}

fn fixture(case: &str, file: &str) -> Fixture {
    fixture_at(&version_dir(), case, file)
}

/// Posts the hook `<case>/<file>` as a hook of `live` in its own session, requiring 200.
async fn post(rig: &SRig, live: &Live, case: &str, file: &str) -> Hook {
    let h = hook_with(rig, live, &fixture(case, file), &live.session);
    let r = rig.post_for(live, &h).await;
    assert_eq!(r.status, 200, "{case}/{file}: {r:?}");
    h
}

/// The said event as a fixture meta writes it.
fn said_json(s: &Said) -> Value {
    match s {
        Said::Activity(a) => activity_json(a),
        Said::Assistant { text, turn_ref } => {
            json!({ "kind": "assistant_message", "text": text, "turn_ref": turn_ref })
        }
    }
}

/// Every fixture, through `HookDecoder::decode` with a launch row and a read transaction,
/// gives its meta's fact and events; `parse` alone gives the same, and no registered event
/// decodes to `Other` without an event.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fixtures_decode() {
    let rig = SRig::new().await;
    let (live, _) = rig.spawn(Agent::Codex, None).await;
    let decoder = CodexDecoder::default();
    for f in fixtures_in(&version_dir()) {
        let at = format!("{}/{}", f.case, f.event);
        let (fact, events) = decoded(&rig, &live, &decoder, &f);
        let Parsed::Read { fact: p, said } = parse(&f.event, &f.json) else {
            panic!("{at}: malformed");
        };
        assert_eq!(p, fact, "{at}");
        assert_eq!(
            Value::Array(said.iter().map(said_json).collect()),
            Value::Array(events),
            "{at}"
        );
    }
    rig.stop().await;
}

/// Every prompt the captures sent, by case (the README's cases), written here independently
/// of the fixtures.
fn corpus() -> Vec<(&'static str, String)> {
    let lit = |c: &'static str, t: &str| (c, t.to_owned());
    vec![
        lit("plain-turn", "「ぽん」とだけ返して 🏓"),
        lit("send-ja", "「か\u{3099}」と🏓だけ\n返して"),
        lit(
            "permission-approved",
            "Run the shell command: touch /work/x1-outside.txt",
        ),
        lit("interrupt", "Run the shell command: sleep 30"),
        lit("resume", "--version とだけ書き返して"),
    ]
}

/// The fixtures stay publishable and consistent: scrubbed, each body with its meta, every
/// body one of the hooks a Codex launch registers, metas with only their keys, and every
/// sent prompt a corpus prompt.
#[test]
fn fixture_hygiene() {
    scrubbed_tree(Path::new(FIXTURES));
    let events: Vec<&str> = chaldea_core::launch::CODEX_HOOK_EVENTS
        .iter()
        .map(|(e, _)| *e)
        .collect();
    metas_consistent(
        &fixtures_in(&version_dir()),
        &SNAKE,
        &events,
        &corpus(),
        |at, _| {
            panic!("{at}: no Codex capture has a generated prompt");
        },
    );
}

/// A registered hook missing a field its fact needs (a `PostToolUse` without a string
/// `tool_use_id` or without `tool_response`) is `schema_mismatch`, while an MCP call's
/// object `tool_response` is kept as JSON in its completion; an unregistered
/// event is `Other`; a `Stop` without a string `last_assistant_message` is `Stop` with no
/// event.
#[test]
fn malformed_hooks() {
    let d = CodexDecoder::default();
    for (event, body) in [
        ("UserPromptSubmit", json!({})),
        ("UserPromptSubmit", json!({ "prompt": 1 })),
        ("PermissionRequest", json!({ "tool_input": {} })),
        ("PermissionRequest", json!({ "tool_name": "Bash" })),
        ("PreToolUse", json!({ "tool_name": "Bash" })),
        ("PostToolUse", json!({ "tool_name": "Bash" })),
        (
            "PostToolUse",
            json!({ "tool_name": "Bash", "tool_input": {}, "tool_response": "" }),
        ),
        (
            "PostToolUse",
            json!({ "tool_name": "Bash", "tool_input": {}, "tool_use_id": "u" }),
        ),
    ] {
        assert_eq!(
            d.read(event, &body),
            (HookFact::SchemaMismatch, None),
            "{event} {body}"
        );
    }
    let mcp = json!({
        "turn_id": "t", "tool_name": "mcp__fs__read", "tool_input": { "path": "/work/a" },
        "tool_use_id": "u", "tool_response": { "content": [{ "type": "text", "text": "a" }] },
    });
    let (fact, said) = d.read("PostToolUse", &mcp);
    assert!(matches!(fact, HookFact::CardEvidence { .. }), "{fact:?}");
    let Some(Said::Activity(a)) = said else {
        panic!("no completion: {said:?}");
    };
    assert_eq!(a.output, Some(mcp["tool_response"].clone()));
    assert_eq!(d.read("PreCompact", &json!({})), (HookFact::Other, None));
    for body in [
        json!({ "turn_id": "t", "last_assistant_message": null }),
        json!({ "turn_id": "t" }),
    ] {
        assert_eq!(d.read("Stop", &body), (HookFact::Stop, None), "{body}");
    }
}

/// A panic in the payload parser, through the Codex decoder slot, keeps the hook as
/// `raw_unknown` `schema_mismatch`, and the next hook is served and interpreted.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn parser_panic_is_schema_mismatch() {
    fn boom(event: &str, j: &Value) -> Parsed {
        if event == "Stop" {
            chaldea_pty_runtime::fake::inject_panic("injected parser panic");
        }
        parse(event, j)
    }
    let rig = SRig::with(|c| {
        c.decoders = Decoders {
            claude: Arc::new(crate::supervisor::send::fake_decoder::FakeDecoder),
            codex: Arc::new(CodexDecoder::with_parse(boom)),
            agy: Arc::new(crate::supervisor::send::fake_decoder::FakeDecoder),
        };
    })
    .await;
    let (live, _) = rig.spawn(Agent::Codex, None).await;
    post(&rig, &live, "plain-turn", "SessionStart-1").await;
    let stop = post(&rig, &live, "plain-turn", "Stop-1").await;
    let raws = rig.of_kind(live.t, "raw_unknown");
    let reasons: Vec<&Value> = raws.iter().map(|p| &p["reason"]).collect();
    assert_eq!(
        reasons,
        [&json!("unknown_event"), &json!("schema_mismatch")]
    );
    // The body kept is the one posted, byte for byte.
    assert_eq!(
        (&raws[1]["raw"]["encoding"], &raws[1]["raw"]["inline"]),
        (
            &json!("utf8"),
            &json!(String::from_utf8(stop.body).unwrap())
        )
    );
    post(&rig, &live, "plain-turn", "UserPromptSubmit-1").await;
    assert_eq!(rig.of_kind(live.t, "user_message").len(), 1);
    rig.stop().await;
}

/// The assistant texts of the thread, in order.
fn replies(rig: &SRig, live: &Live) -> Vec<Value> {
    rig.of_kind(live.t, "assistant_message")
        .into_iter()
        .map(|p| p["text"]["inline"].clone())
        .collect()
}

/// A Codex launch spawned with the captured `plain-turn` prompt and taken through that turn:
/// bound, its positional input acked, settled.
async fn plain_turn(rig: &SRig) -> Live {
    let prompt = fixture("plain-turn", "UserPromptSubmit-1").meta["sent"].clone();
    let (live, v) = rig.spawn(Agent::Codex, prompt.as_str()).await;
    let id = input_of(&v);
    rig.paste(&live, true).await;
    rig.until_input(id, InputState::Sent).await;
    post(rig, &live, "plain-turn", "SessionStart-1").await;
    assert_eq!(
        rig.thread(live.t).session_id.as_deref(),
        Some(live.session.as_str())
    );
    post(rig, &live, "plain-turn", "UserPromptSubmit-1").await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    post(rig, &live, "plain-turn", "Stop-1").await;
    advance(rig, &live, SETTLE).await;
    live
}

/// An `X-Chaldea-Agent` other than `codex` is metadata for a Codex launch (A1 D4 refuses a
/// conflict only for agy): an eligible `SessionStart` sent with `unknown` binds.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn agent_header_is_metadata() {
    let rig = mvp_rig().await;
    let prompt = fixture("plain-turn", "UserPromptSubmit-1").meta["sent"].clone();
    let (live, v) = rig.spawn(Agent::Codex, prompt.as_str()).await;
    rig.paste(&live, true).await;
    rig.until_input(input_of(&v), InputState::Sent).await;
    let mut h = hook_with(
        &rig,
        &live,
        &fixture("plain-turn", "SessionStart-1"),
        &live.session,
    );
    h.agent = Some("unknown".into());
    assert_eq!(rig.post_for(&live, &h).await.status, 200);
    assert_eq!(
        rig.launch(live.l).session_id.as_deref(),
        Some(live.session.as_str())
    );
    rig.stop().await;
}

/// X1-1, X1-3, X1-4: with `Decoders::mvp()`, the `plain-turn` hooks bind a spawned launch, ack
/// its positional prompt, and give readiness after the settle and the assistant text; a
/// `send` after it is written and the `send-ja` hooks ack it; the permission case opens a card
/// and resolves it `ran`; `Interrupt` sets the turn `unknown`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn main_path() {
    let rig = mvp_rig().await;
    let live = plain_turn(&rig).await;
    assert_eq!(replies(&rig, &live), [json!("ぽん")]);
    assert_eq!(count(&rig, &live, "stop_settled"), 1);
    assert_eq!(rig.thread(live.t).state.turn, TurnState::Idle);

    // `send-ja`: written as Codex's paste, then acked by its `UserPromptSubmit`.
    let text = fixture("send-ja", "UserPromptSubmit-1").meta["sent"]
        .as_str()
        .unwrap()
        .to_owned();
    let id = rig.send(&live, &text).await;
    rig.until_input(id, InputState::Sent).await;
    assert_eq!(
        live.child.writes(),
        parts(Agent::Codex, HostOs::Macos, &text)
    );
    let ups = fixture("send-ja", "UserPromptSubmit-1");
    post(&rig, &live, "send-ja", "UserPromptSubmit-1").await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    // The prompt recorded for that input is Codex's, decomposed mark and LF kept.
    let recorded: Vec<Value> = rig
        .of_kind(live.t, "user_message")
        .into_iter()
        .filter(|p| p["input_id"] == json!(id))
        .map(|p| p["prompt"]["inline"].clone())
        .collect();
    assert_eq!(recorded, [ups.meta["expected_prompt"].clone()]);
    post(&rig, &live, "send-ja", "Stop-1").await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 2);

    // `permission-approved`: the card opens, its key is written, and the call's
    // `PostToolUse` resolves it `ran` before the turn's `Stop`.
    post(&rig, &live, "permission-approved", "UserPromptSubmit-1").await;
    post(&rig, &live, "permission-approved", "PreToolUse-1").await;
    let card = post(&rig, &live, "permission-approved", "PermissionRequest-1").await;
    let c = chaldea_core::ids::ApprovalId(card.emit);
    assert_eq!(rig.thread(live.t).state.turn, TurnState::AwaitingApproval);
    let before = live.child.writes().len();
    let k = key(&rig, &live, &["enter"], Some(c)).await;
    assert_eq!((k.0, &k.1["outcome"]), (200, &json!("written")), "{k:?}");
    assert_eq!(live.child.writes()[before..], [b"\r".to_vec()]);
    post(&rig, &live, "permission-approved", "PostToolUse-1").await;
    assert_eq!(outcome(&rig, c), Some(ApprovalOutcome::Ran));
    post(&rig, &live, "permission-approved", "Stop-1").await;
    assert_eq!(outcome(&rig, c), Some(ApprovalOutcome::Ran));

    // `interrupt`: the turn ends unknown.
    post(&rig, &live, "interrupt", "UserPromptSubmit-1").await;
    post(&rig, &live, "interrupt", "Interrupt-1").await;
    assert_eq!(rig.thread(live.t).state.turn, TurnState::Unknown);
    rig.stop().await;
}

/// C1 D20 (R3): Codex's decoder reads no turn id, so two consecutive starts of a send-opened
/// turn with the same payload `turn_id` stay apart, and the turn's `Stop` settles nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn same_turn_id_starts_stay_apart() {
    let rig = mvp_rig().await;
    let live = plain_turn(&rig).await;
    let text = fixture("send-ja", "UserPromptSubmit-1").meta["sent"]
        .as_str()
        .unwrap()
        .to_owned();
    let id = rig.send(&live, &text).await;
    rig.until_input(id, InputState::Sent).await;
    post(&rig, &live, "send-ja", "UserPromptSubmit-1").await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    post(&rig, &live, "send-ja", "UserPromptSubmit-1").await;
    let starts: Vec<_> = rig
        .sl(&live)
        .state()
        .log
        .0
        .values()
        .filter_map(|(m, _)| match m {
            crate::hook::TurnMark::Start { turn, .. } => Some(turn.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(starts, [None, None]);
    post(&rig, &live, "send-ja", "Stop-1").await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 1, "only plain-turn's");
    rig.stop().await;
}

/// X1-6: after a stop, `resume --prompt` launches `codex resume` with the previous session
/// and `-- <prompt>`; the captured `resume` hooks bind the new launch to that session and ack
/// the new positional input.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn resume_with_prompt() {
    let rig = mvp_rig().await;
    let live = plain_turn(&rig).await;
    let r = rig.cmd("stop", &json!({ "thread_id": live.t })).await;
    assert_eq!(r.status, 200);
    let prompt = fixture("resume", "UserPromptSubmit-1").meta["sent"]
        .as_str()
        .unwrap()
        .to_owned();
    let v = rig
        .cmd_ok(
            "resume",
            &json!({ "thread_id": live.t, "expected_launch_id": live.l, "prompt": prompt }),
            200,
        )
        .await;
    let id = input_of(&v);
    let l2: LaunchId = serde_json::from_value(v["launch_id"].clone()).unwrap();
    let argv = argv(rig.pty.spawns().last().unwrap());
    // The program, then the adapter's argv in order.
    let mut want = vec!["resume".to_owned(), "--no-daemon".to_owned()];
    want.extend(chaldea_core::launch::codex_hook_args(
        "/work/bin/chaldea",
        HostOs::Macos,
    ));
    want.extend([live.session.clone(), "--".to_owned(), prompt.clone()]);
    assert_eq!(argv[1..], want);
    assert_eq!(want.len(), 19);
    let mut live2 = rig.adopt(live.t, l2, Agent::Codex);
    live2.session.clone_from(&live.session);
    rig.paste(&live2, true).await;
    rig.until_input(id, InputState::Sent).await;
    post(&rig, &live2, "resume", "SessionStart-1").await;
    assert_eq!(
        rig.launch(l2).session_id.as_deref(),
        Some(live.session.as_str())
    );
    post(&rig, &live2, "resume", "UserPromptSubmit-1").await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    rig.stop().await;
}
