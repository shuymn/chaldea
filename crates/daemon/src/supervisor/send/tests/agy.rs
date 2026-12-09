//! The agy adapter's hook side (`docs/design/a1-agy-adapter.md` §5) through `AgyDecoder` and
//! the real `/hook` route: the captured fixtures, their hygiene, malformed hooks, a caught
//! parser panic, the `Stop` qualification (D7), binding (D4), and the main path of a spawned
//! launch (positional prompt, PTY send, resume), the state sources, and a missing entry.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chaldea_core::adapter::HostOs;
use chaldea_core::ids::{Agent, InputId, LaunchId};
use chaldea_core::input::InputState;
use chaldea_core::state::{ProcessState, TurnState};
use serde_json::{Value, json};

use super::evidence::{advance, count};
use super::fixtures::{
    Fixture, Keys, decoded, fixture_at, fixtures_in, hook_with, metas_consistent, scrubbed_tree,
};
use super::flow::parts;
use super::gate::stays_queued;
use super::{Live, SRig};
use crate::supervisor::send::agy::{AgyDecoder, Parsed, parse};
use crate::supervisor::send::{Decoders, HookFact, SETTLE};
use crate::supervisor::tests::argv;
use crate::supervisor::tests::support::hook::Hook;

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/agy");
const VERSION: &str = "1.5.27";

fn version_dir() -> PathBuf {
    Path::new(FIXTURES).join(VERSION)
}

fn fixture(case: &str, file: &str) -> Fixture {
    fixture_at(&version_dir(), case, file)
}

fn sent(case: &str, file: &str) -> String {
    fixture(case, file).meta["sent"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// Posts the hook `<case>/<file>` as a hook of `live` in its own session, requiring 200.
async fn post(rig: &SRig, live: &Live, case: &str, file: &str) -> Hook {
    let h = hook_with(rig, live, &fixture(case, file), &live.session);
    let r = rig.post_for(live, &h).await;
    assert_eq!(r.status, 200, "{case}/{file}: {r:?}");
    h
}

/// Posts `body` (agy's fields of `live` merged with it) as a hook of `live`.
async fn post_body(rig: &SRig, live: &Live, event: &str, extra: &Value) -> Hook {
    let h = rig.hook_of(live, event, extra);
    let r = rig.post_for(live, &h).await;
    assert_eq!(r.status, 200, "{event}: {r:?}");
    h
}

/// agy's fixture keys: `hookEventName`, and `PreInvocation` 0's `lastUserInput`.
const AGY: Keys = Keys {
    event: "hookEventName",
    prompt: |f| f.event == "PreInvocation" && f.json["invocationNum"] == json!(0),
    prompt_key: "lastUserInput",
};

/// A rig with the daemon's decoders (its clock starts stopped).
async fn mvp_rig() -> SRig {
    SRig::with(|c| c.decoders = Decoders::mvp()).await
}

fn input_of(v: &Value) -> InputId {
    serde_json::from_value(v["input_id"].clone()).unwrap()
}

fn reasons(rig: &SRig, live: &Live) -> Vec<Value> {
    rig.of_kind(live.t, "raw_unknown")
        .into_iter()
        .map(|p| p["reason"].clone())
        .collect()
}

/// Every fixture, through `HookDecoder::decode` with a launch row and a read transaction,
/// gives its meta's fact (no hook gives an event); `parse` alone gives the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fixtures_decode() {
    let rig = SRig::new().await;
    let (live, _) = rig.spawn(Agent::Agy, Some("p")).await;
    let decoder = AgyDecoder::default();
    for f in fixtures_in(&version_dir()) {
        let at = format!("{}/{}", f.case, f.event);
        let (fact, events) = decoded(&rig, &live, &decoder, &f);
        assert!(events.is_empty(), "{at}");
        assert_eq!(parse(&f.event, &f.json), Parsed::Read(fact), "{at}");
    }
    rig.stop().await;
}

/// Every prompt the captures sent, by case (the README's cases), written here independently
/// of the fixtures.
fn corpus() -> Vec<(&'static str, String)> {
    let lit = |c: &'static str, t: &str| (c, t.to_owned());
    vec![
        lit(
            "plain-turn",
            "「ぽん」とだけ返して \u{1f3d3}\u{1f468}\u{200d}\u{1f469}\u{200d}\u{1f467}",
        ),
        lit(
            "send-ja",
            "か\u{3099}と \u{2705} を含むこの2行に「OK」とだけ返して\n2行目\tタブ",
        ),
        lit(
            "tool-call",
            "Use your directory listing tool on the current directory, then reply with just the number of entries.",
        ),
        lit(
            "resume",
            "--version と書かれた行に「再開」とだけ返して \u{1f501}",
        ),
        lit("resume", "「もう一度」とだけ返して \u{1f642}"),
        lit(
            "prompt-forms",
            "「了解」とだけ返して\tタブ\r\nか\u{3099} CRLF後",
        ),
        lit("prompt-forms", "  「了解」とだけ返して\r\n前後空白\t "),
        lit("prompt-prefixes", "/zz-a1-probe 「了解」とだけ返して"),
        lit("prompt-prefixes", "!echo a1-bang-probe"),
        lit("prompt-prefixes", "「確認」とだけ返して"),
    ]
}

/// The fixtures stay publishable and consistent: scrubbed, each body with its meta, every
/// body one of the hooks the global entry registers, metas with only their keys, and every
/// sent prompt a corpus prompt.
#[test]
fn fixture_hygiene() {
    scrubbed_tree(Path::new(FIXTURES));
    metas_consistent(
        &fixtures_in(&version_dir()),
        &AGY,
        &["SessionStart", "PreInvocation", "Stop"],
        &corpus(),
        |at, _| panic!("{at}: no agy capture has a generated prompt"),
    );
}

/// A `PreInvocation` without a non-negative integer `invocationNum`, or with 0 and no string
/// `lastUserInput`, is `schema_mismatch`; a tool round, an unregistered event, and a `Stop`
/// other than D7's are `Other`.
#[test]
fn malformed_hooks() {
    let d = AgyDecoder::default();
    for body in [
        json!({}),
        json!({ "invocationNum": -1, "lastUserInput": "x" }),
        json!({ "invocationNum": 0.5, "lastUserInput": "x" }),
        json!({ "invocationNum": 1.0, "lastUserInput": "x" }),
        json!({ "invocationNum": "0", "lastUserInput": "x" }),
        json!({ "invocationNum": null, "lastUserInput": "x" }),
        json!({ "invocationNum": 0 }),
        json!({ "invocationNum": 0, "lastUserInput": null }),
        json!({ "invocationNum": 0, "lastUserInput": 7 }),
    ] {
        assert_eq!(
            d.read("PreInvocation", &body),
            HookFact::SchemaMismatch,
            "{body}"
        );
    }
    assert_eq!(
        d.read(
            "PreInvocation",
            &json!({ "invocationNum": 0, "lastUserInput": "" })
        ),
        HookFact::PromptSubmitted {
            prompt: String::new()
        }
    );
    assert_eq!(
        d.read("PreInvocation", &json!({ "invocationNum": 3 })),
        HookFact::Other
    );
    assert_eq!(d.read("PostInvocation", &json!({})), HookFact::Other);
    assert_eq!(d.read("PreToolUse", &json!({})), HookFact::Other);
    let settled = json!({ "fullyIdle": true, "continuationActive": false });
    assert_eq!(d.read("Stop", &settled), HookFact::Stop);
    for body in [
        json!({ "fullyIdle": false, "continuationActive": false }),
        json!({ "fullyIdle": true, "continuationActive": true }),
        json!({ "fullyIdle": true }),
        json!({ "continuationActive": false }),
        json!({ "fullyIdle": "true", "continuationActive": false }),
        json!({}),
    ] {
        assert_eq!(d.read("Stop", &body), HookFact::Other, "{body}");
    }
}

/// A panic in the payload parser, through the agy decoder slot, keeps the hook as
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
        let fake = Arc::new(crate::supervisor::send::fake_decoder::FakeDecoder);
        c.decoders = Decoders {
            claude: fake.clone(),
            codex: fake,
            agy: Arc::new(AgyDecoder::with_parse(boom)),
        };
    })
    .await;
    let (live, _) = rig.spawn(Agent::Agy, Some("p")).await;
    post(&rig, &live, "plain-turn", "SessionStart-1").await;
    let stop = post(&rig, &live, "plain-turn", "Stop-1").await;
    let raws = rig.of_kind(live.t, "raw_unknown");
    // The binding `SessionStart` says nothing agy records (`unknown_event`), as Codex's.
    assert_eq!(
        reasons(&rig, &live),
        [json!("unknown_event"), json!("schema_mismatch")]
    );
    assert_eq!(
        (&raws[1]["raw"]["encoding"], &raws[1]["raw"]["inline"]),
        (
            &json!("utf8"),
            &json!(String::from_utf8(stop.body).unwrap())
        )
    );
    post(&rig, &live, "plain-turn", "PreInvocation-1").await;
    assert_eq!(rig.of_kind(live.t, "user_message").len(), 1);
    rig.stop().await;
}

/// An agy launch spawned with the captured `plain-turn` prompt and taken through that turn:
/// bound by its `SessionStart`, its positional input acked by `PreInvocation` 0, settled by a
/// D7 `Stop`.
async fn plain_turn(rig: &SRig) -> Live {
    let prompt = sent("plain-turn", "PreInvocation-1");
    let (live, v) = rig.spawn(Agent::Agy, Some(&prompt)).await;
    let spawned = rig.pty.spawns().len();
    let a = argv(&rig.pty.spawns()[spawned - 1]);
    assert_eq!(a[1..], ["-i".to_owned(), prompt.clone()]);
    let id = input_of(&v);
    assert_eq!(
        rig.input(id).encoding,
        chaldea_core::payload::InputEncoding::Positional
    );
    rig.paste(&live, true).await;
    rig.until_input(id, InputState::Sent).await;
    post(rig, &live, "plain-turn", "SessionStart-1").await;
    assert_eq!(
        rig.launch(live.l).session_id.as_deref(),
        Some(live.session.as_str())
    );
    assert_eq!(
        rig.thread(live.t).transcript_path.as_deref(),
        fixture("plain-turn", "SessionStart-1").json["transcriptPath"].as_str()
    );
    post(rig, &live, "plain-turn", "PreInvocation-1").await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    post(rig, &live, "plain-turn", "Stop-1").await;
    advance(rig, &live, SETTLE).await;
    live
}

/// A1-1, A1-2 (plan layer): the `plain-turn` hooks bind a spawned launch, ack its positional
/// prompt byte-equal, and give `stop_settled` readiness; a `send` after it is written as one
/// bracketed paste and a CR, and the `send-ja` hooks ack it with agy's recorded form; no
/// PTY byte was written before that send.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn main_path() {
    let rig = mvp_rig().await;
    let live = plain_turn(&rig).await;
    assert!(live.child.writes().is_empty(), "{:?}", live.child.writes());
    assert_eq!(count(&rig, &live, "stop_settled"), 1);
    assert_eq!(rig.thread(live.t).state.turn, TurnState::Idle);
    let first: Vec<Value> = rig
        .of_kind(live.t, "user_message")
        .into_iter()
        .map(|p| p["prompt"]["inline"].clone())
        .collect();
    assert_eq!(first, [json!(sent("plain-turn", "PreInvocation-1"))]);

    let text = sent("send-ja", "PreInvocation-1");
    let id = rig.send(&live, &text).await;
    rig.until_input(id, InputState::Sent).await;
    assert_eq!(live.child.writes(), parts(Agent::Agy, HostOs::Macos, &text));
    assert_eq!(live.child.writes().len(), 2);
    let f = fixture("send-ja", "PreInvocation-1");
    post(&rig, &live, "send-ja", "PreInvocation-1").await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    let recorded: Vec<Value> = rig
        .of_kind(live.t, "user_message")
        .into_iter()
        .filter(|p| p["input_id"] == json!(id))
        .map(|p| p["prompt"]["inline"].clone())
        .collect();
    assert_eq!(recorded, [f.meta["expected_prompt"].clone()]);
    post(&rig, &live, "send-ja", "Stop-1").await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 2);
    rig.stop().await;
}

/// D6: while DECSET 2004 is off an agy send on a ready launch stays `queued` and writes
/// nothing; once it is on again the send is written.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn paste_off_writes_nothing() {
    let rig = mvp_rig().await;
    let live = plain_turn(&rig).await;
    rig.paste(&live, false).await;
    let id = stays_queued(&rig, &live, "agy, 2004 off").await;
    rig.paste(&live, true).await;
    rig.pass(&live).await;
    rig.until_input(id, InputState::Sent).await;
    rig.stop().await;
}

/// D4: a hook buffered with `X-Chaldea-Agent` omitted keeps it omitted through the stored
/// meta and is promoted at the binding: its prompt acks.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn omitted_header_is_promoted() {
    let rig = mvp_rig().await;
    let prompt = sent("plain-turn", "PreInvocation-1");
    let (live, v) = rig.spawn(Agent::Agy, Some(&prompt)).await;
    let id = input_of(&v);
    rig.paste(&live, true).await;
    rig.until_input(id, InputState::Sent).await;
    let mut h = hook_with(
        &rig,
        &live,
        &fixture("plain-turn", "PreInvocation-1"),
        &live.session,
    );
    h.agent = None;
    assert_eq!(rig.post_for(&live, &h).await.status, 200);
    assert_eq!(rig.launch(live.l).session_id, None);
    assert_eq!(rig.input(id).state, InputState::Sent);
    post(&rig, &live, "plain-turn", "SessionStart-1").await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    assert_eq!(reasons(&rig, &live), [json!("unknown_event")]);
    rig.stop().await;
}

/// D7: a `Stop` that is not fully idle, or with a continuation active, is `raw_unknown`
/// `unknown_event`: the turn stays running and no readiness is recorded, however long it
/// settles; the D7 `Stop` after it settles the turn.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_qualification() {
    let rig = mvp_rig().await;
    let live = plain_turn(&rig).await;
    let text = sent("send-ja", "PreInvocation-1");
    let id = rig.send(&live, &text).await;
    rig.until_input(id, InputState::Sent).await;
    post(&rig, &live, "send-ja", "PreInvocation-1").await;
    assert_eq!(rig.thread(live.t).state.turn, TurnState::Running);
    let n = reasons(&rig, &live).len();
    for extra in [
        json!({ "fullyIdle": false, "continuationActive": false }),
        json!({ "fullyIdle": true, "continuationActive": true }),
    ] {
        post_body(&rig, &live, "Stop", &extra).await;
        advance(&rig, &live, SETTLE * 2).await;
    }
    assert_eq!(
        reasons(&rig, &live)[n..],
        [json!("unknown_event"), json!("unknown_event")]
    );
    assert_eq!(rig.thread(live.t).state.turn, TurnState::Running);
    assert_eq!(count(&rig, &live, "stop_settled"), 1);
    post(&rig, &live, "send-ja", "Stop-1").await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(rig.thread(live.t).state.turn, TurnState::Idle);
    assert_eq!(count(&rig, &live, "stop_settled"), 2);
    rig.stop().await;
}

/// Stops `live`'s thread and resumes it with `prompt`; returns the new launch (its session the
/// old one) and the new input.
async fn resumed(rig: &SRig, live: &Live, prompt: &str) -> (Live, InputId) {
    let r = rig.cmd("stop", &json!({ "thread_id": live.t })).await;
    assert_eq!(r.status, 200);
    assert!(rig.launch(live.l).death_confirmed);
    let v = rig
        .cmd_ok(
            "resume",
            &json!({ "thread_id": live.t, "expected_launch_id": live.l, "prompt": prompt }),
            200,
        )
        .await;
    let l2: LaunchId = serde_json::from_value(v["launch_id"].clone()).unwrap();
    let a = argv(rig.pty.spawns().last().unwrap());
    assert_eq!(
        a[1..],
        [
            "--conversation".to_owned(),
            live.session.clone(),
            "-i".to_owned(),
            prompt.to_owned()
        ]
    );
    let mut live2 = rig.adopt(live.t, l2, Agent::Agy);
    live2.session.clone_from(&live.session);
    rig.paste(&live2, true).await;
    let id = input_of(&v);
    rig.until_input(id, InputState::Sent).await;
    (live2, id)
}

/// A1-3 (plan layer), D4: after a confirmed stop, `resume --prompt` with a prompt starting
/// `--` launches `--conversation <session> -i <prompt>`; the resumed launch's first
/// `PreInvocation` 0 binds it to the same session and acks the positional input in one job.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn resume_binds_on_invocation_zero() {
    let rig = mvp_rig().await;
    let live = plain_turn(&rig).await;
    let prompt = sent("resume", "PreInvocation-1");
    assert!(prompt.starts_with("--version"));
    let (live2, id) = resumed(&rig, &live, &prompt).await;
    let before = rig.events(live.t).len();
    post(&rig, &live2, "resume", "PreInvocation-1").await;
    assert_eq!(
        rig.launch(live2.l).session_id.as_deref(),
        Some(live.session.as_str())
    );
    assert_eq!(rig.input(id).state, InputState::Acked);
    // Bound and acked by the one delivery: its events are consecutive, `session_bound` first.
    let kinds: Vec<String> = rig.events(live.t)[before..]
        .iter()
        .map(|(k, _)| k.clone())
        .collect();
    assert_eq!(kinds.first().map(String::as_str), Some("session_bound"));
    assert!(kinds.iter().any(|k| k == "user_message"), "{kinds:?}");
    let prompts: Vec<Value> = rig
        .of_kind(live.t, "user_message")
        .into_iter()
        .filter(|p| p["input_id"] == json!(id))
        .map(|p| p["prompt"]["inline"].clone())
        .collect();
    assert_eq!(prompts, [json!(prompt)]);
    post(&rig, &live2, "resume", "Stop-1").await;
    advance(&rig, &live2, SETTLE).await;
    assert_eq!(rig.thread(live.t).state.turn, TurnState::Idle);
    rig.stop().await;
}

/// D4: before the resumed launch's valid binding hook, a candidate of another conversation
/// from the launch's process, and the right conversation from another process, are each
/// `foreign_session` and leave the launch unbound; malformed candidates (no or a relative
/// `transcriptPath`, no string `lastUserInput`) bind nothing; the valid hook then binds.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn resume_binding_candidates() {
    let rig = mvp_rig().await;
    let live = plain_turn(&rig).await;
    let (live2, id) = resumed(&rig, &live, &sent("resume", "PreInvocation-1")).await;
    let f = fixture("resume", "PreInvocation-1");
    let raws = || rig.of_kind(live.t, "raw_unknown").len();
    let n = raws();
    // Another conversation, the right process.
    let wrong = hook_with(&rig, &live2, &f, "another-conversation");
    assert_eq!(rig.post_for(&live2, &wrong).await.status, 200);
    // The right conversation, a process whose chain does not reach the launch.
    let stranger = hook_with(&rig, &live2, &f, &live2.session).pid(Some(1));
    assert_eq!(rig.post_for(&live2, &stranger).await.status, 200);
    let tail: Vec<Value> = rig.of_kind(live.t, "raw_unknown")[n..]
        .iter()
        .map(|p| p["reason"].clone())
        .collect();
    assert_eq!(tail, [json!("foreign_session"), json!("foreign_session")]);
    assert_eq!(rig.launch(live2.l).session_id, None);
    // Malformed candidates: not candidates, so buffered as any hook of an unbound launch.
    let base = f.json.clone();
    for change in [
        |j: &mut Value| {
            j.as_object_mut().unwrap().remove("transcriptPath");
        },
        |j: &mut Value| j["transcriptPath"] = json!("brain/t.jsonl"),
        |j: &mut Value| {
            j.as_object_mut().unwrap().remove("lastUserInput");
        },
    ] {
        let mut j = base.clone();
        j["conversationId"] = json!(live2.session);
        change(&mut j);
        let mut h = rig.hook_of(&live2, "PreInvocation", &json!({}));
        h.body = serde_json::to_vec(&j).unwrap();
        assert_eq!(rig.post_for(&live2, &h).await.status, 200);
        assert_eq!(rig.launch(live2.l).session_id, None, "{j}");
    }
    post(&rig, &live2, "resume", "PreInvocation-1").await;
    assert_eq!(
        rig.launch(live2.l).session_id.as_deref(),
        Some(live.session.as_str())
    );
    assert_eq!(rig.input(id).state, InputState::Acked);
    // The buffered malformed candidates were promoted after the binding: two lack a usable
    // transcript path and are prompts again (each a `user_message`), one lacks its prompt.
    assert!(
        rig.of_kind(live.t, "raw_unknown")[n..]
            .iter()
            .any(|p| p["reason"] == json!("schema_mismatch")),
        "{:?}",
        rig.of_kind(live.t, "raw_unknown")
    );
    rig.stop().await;
}

/// D4: an omitted or matching `X-Chaldea-Agent` passes; an explicit conflicting one is
/// `raw_unknown` `schema_mismatch`, interpreted nothing, bound or buffered.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn agent_header() {
    let rig = mvp_rig().await;
    let prompt = sent("plain-turn", "PreInvocation-1");
    let (live, v) = rig.spawn(Agent::Agy, Some(&prompt)).await;
    let id = input_of(&v);
    rig.paste(&live, true).await;
    rig.until_input(id, InputState::Sent).await;
    // Unbound: a conflicting `SessionStart` neither binds nor is buffered.
    let mut h = hook_with(
        &rig,
        &live,
        &fixture("plain-turn", "SessionStart-1"),
        &live.session,
    );
    h.agent = Some("codex".into());
    assert_eq!(rig.post_for(&live, &h).await.status, 200);
    assert_eq!(rig.launch(live.l).session_id, None);
    assert_eq!(reasons(&rig, &live), [json!("schema_mismatch")]);
    // Omitted: binds.
    let mut h = hook_with(
        &rig,
        &live,
        &fixture("plain-turn", "SessionStart-1"),
        &live.session,
    );
    h.agent = None;
    assert_eq!(rig.post_for(&live, &h).await.status, 200);
    assert_eq!(
        rig.launch(live.l).session_id.as_deref(),
        Some(live.session.as_str())
    );
    // Bound: a conflicting prompt is not interpreted; the matching one acks.
    let mut h = hook_with(
        &rig,
        &live,
        &fixture("plain-turn", "PreInvocation-1"),
        &live.session,
    );
    h.agent = Some("claude".into());
    assert_eq!(rig.post_for(&live, &h).await.status, 200);
    assert_eq!(rig.input(id).state, InputState::Sent);
    assert_eq!(
        reasons(&rig, &live),
        [
            json!("schema_mismatch"),
            json!("unknown_event"),
            json!("schema_mismatch")
        ]
    );
    let h = hook_with(
        &rig,
        &live,
        &fixture("plain-turn", "PreInvocation-1"),
        &live.session,
    );
    assert_eq!(h.agent.as_deref(), Some("agy"));
    assert_eq!(rig.post_for(&live, &h).await.status, 200);
    assert_eq!(rig.input(id).state, InputState::Acked);
    rig.stop().await;
}

/// D4: unparseable and truncated bodies keep `unparseable`; a body without its routing
/// fields is `schema_mismatch`; an invalid `invocationNum` is the decoder's
/// `schema_mismatch`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn malformed_deliveries() {
    let rig = mvp_rig().await;
    let live = plain_turn(&rig).await;
    let n = reasons(&rig, &live).len();
    let mut h = rig.hook_of(&live, "PreInvocation", &json!({}));
    h.body = b"{\"hookEventName\":".to_vec();
    assert_eq!(rig.post_for(&live, &h).await.status, 200);
    let h = rig
        .hook_of(&live, "PreInvocation", &json!({ "invocationNum": 0 }))
        .truncated();
    assert_eq!(rig.post_for(&live, &h).await.status, 200);
    for body in [
        &br#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":1,"x":"\uD800"}"#[..],
        b"{\"hookEventName\":\"PreInvocation\",\"conversationId\":\"c\",\"invocationNum\":1,\"x\":\"\xff\"}",
    ] {
        let mut h = rig.hook_of(&live, "PreInvocation", &json!({}));
        h.body = body.to_vec();
        assert_eq!(rig.post_for(&live, &h).await.status, 200);
    }
    let mut h = rig.hook_of(&live, "Stop", &json!({}));
    h.body = br#"{"hookEventName":"Stop","fullyIdle":true}"#.to_vec();
    assert_eq!(rig.post_for(&live, &h).await.status, 200);
    for n in [json!(-1), json!(1.5), json!("0")] {
        post_body(
            &rig,
            &live,
            "PreInvocation",
            &json!({ "invocationNum": n, "lastUserInput": "x" }),
        )
        .await;
    }
    assert_eq!(
        reasons(&rig, &live)[n..],
        [
            json!("unparseable"),
            json!("unparseable"),
            json!("unparseable"),
            json!("unparseable"),
            json!("schema_mismatch"),
            json!("schema_mismatch"),
            json!("schema_mismatch"),
            json!("schema_mismatch"),
        ]
    );
    rig.stop().await;
}

/// Invariant 1: PTY text that looks like a reply, a prompt, or an exit moves no state while
/// the hooks are withheld; the hooks then bind, ack, and settle, and the process exit without
/// a `Stop` records the launch `exited`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn state_comes_from_hooks_and_exit() {
    let rig = mvp_rig().await;
    let prompt = sent("plain-turn", "PreInvocation-1");
    let (live, v) = rig.spawn(Agent::Agy, Some(&prompt)).await;
    let id = input_of(&v);
    rig.paste(&live, true).await;
    rig.until_input(id, InputState::Sent).await;
    let kinds = rig.kinds(live.t);
    let state = rig.thread(live.t).state;
    live.child
        .emit("\r\n> 「ぽん」とだけ返して\r\nぽん\r\n✓ Done. Goodbye!\r\n$ ".as_bytes());
    let screen = format!("/api/threads/{}/screen", live.t);
    rig.until_async("the screen shows the text", || async {
        let r = rig
            .srv
            .send(&rig.srv.req("GET", &screen).bearer(&rig.owner))
            .await;
        String::from_utf8_lossy(&r.body).contains("Goodbye")
    })
    .await;
    advance(&rig, &live, SETTLE * 3).await;
    assert_eq!(rig.kinds(live.t), kinds);
    assert_eq!(rig.thread(live.t).state, state);
    assert_eq!(rig.launch(live.l).session_id, None);
    assert_eq!(rig.input(id).state, InputState::Sent);

    post(&rig, &live, "plain-turn", "SessionStart-1").await;
    post(&rig, &live, "plain-turn", "PreInvocation-1").await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    assert_eq!(rig.thread(live.t).state.turn, TurnState::Running);
    live.child.exit(chaldea_pty_runtime::ChildExit {
        code: Some(0),
        signal: None,
    });
    rig.until("the launch exited", || {
        rig.thread(live.t).state.process == ProcessState::Exited
    })
    .await;
    assert!(rig.of_kind(live.t, "launch_exited").len() == 1);
    rig.stop().await;
}

/// A missing entry (D1): without hooks the launch stays unbound, raises
/// `session_start_timeout` at 20 s, and a queued `send` writes no PTY byte.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn missing_entry() {
    let rig = mvp_rig().await;
    let (live, _) = rig
        .spawn(Agent::Agy, Some(&sent("plain-turn", "PreInvocation-1")))
        .await;
    rig.paste(&live, true).await;
    let id = rig.send(&live, "two").await;
    let start = rig.sup.entry(live.l).unwrap().committed().unwrap().at;
    rig.sup.tick(start + Duration::from_secs(20)).await;
    advance(&rig, &live, Duration::from_secs(21)).await;
    assert!(
        rig.events(live.t)
            .iter()
            .any(|(_, p)| p.to_string().contains("session_start_timeout")),
        "{:?}",
        rig.kinds(live.t)
    );
    assert_eq!(rig.launch(live.l).session_id, None);
    assert_eq!(rig.input(id).state, InputState::Queued);
    assert!(live.child.writes().is_empty(), "{:?}", live.child.writes());
    rig.stop().await;
}
