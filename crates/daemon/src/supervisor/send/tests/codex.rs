//! The Codex adapter's hook side (`docs/design/x1-codex-adapter.md` §4) through `CodexDecoder`
//! and the real `/hook` route: the captured fixtures, their hygiene, malformed hooks, a caught
//! parser panic, and the main path of a spawned launch (bind, ack, settle, send, card,
//! interrupt, resume).

use std::path::Path;
use std::sync::Arc;

use chaldea_core::adapter::HostOs;
use chaldea_core::ids::{Agent, InputId, LaunchId};
use chaldea_core::input::InputState;
use chaldea_core::input::encode::{Purpose, encode};
use chaldea_core::payload::ApprovalOutcome;
use chaldea_core::state::TurnState;
use serde_json::{Value, json};

use super::claude::{Fixture, event_json, fact_json, fixtures_in, metas_consistent, scrubbed_tree};
use super::evidence::{advance, count};
use super::human::{key, outcome};
use super::{Live, SRig};
use crate::supervisor::send::codex::{CodexDecoder, Parsed, Said, parse};
use crate::supervisor::send::{Decoders, HookDecoder, HookFact, SETTLE};
use crate::supervisor::tests::support::hook::Hook;

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/codex");
const VERSION: &str = "0.172.0";

fn fixtures() -> Vec<Fixture> {
    fixtures_in(&Path::new(FIXTURES).join(VERSION))
}

fn fixture(case: &str, file: &str) -> Fixture {
    fixtures()
        .into_iter()
        .find(|f| f.case == case && format!("{}-1", f.event) == file)
        .unwrap_or_else(|| panic!("{case}/{file}"))
}

/// `f` as a hook of `live`, in `live`'s own session.
fn own(rig: &SRig, live: &Live, f: &Fixture) -> Hook {
    let mut h = rig.hook_of(live, &f.event, &json!({}));
    let mut j = f.json.clone();
    j["session_id"] = live.session.clone().into();
    h.body = serde_json::to_vec(&j).unwrap();
    h
}

async fn post(rig: &SRig, live: &Live, case: &str, file: &str) -> Hook {
    let h = own(rig, live, &fixture(case, file));
    let r = rig.post_for(live, &h).await;
    assert_eq!(r.status, 200, "{case}/{file}: {r:?}");
    h
}

/// The said event as a fixture meta writes it.
fn said_json(s: &Said) -> Value {
    match s {
        Said::Activity(a) => json!({
            "kind": "tool_activity",
            "phase": a.phase,
            "tool_name": a.tool_name,
            "tool_use_id": a.tool_use_id,
            "turn_ref": a.turn_ref,
            "input": a.input,
            "output": a.output,
        }),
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
    let launch = rig.launch(live.l);
    let decoder = CodexDecoder::default();
    for f in fixtures() {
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
    metas_consistent(&fixtures(), &events, &corpus(), |at, _| {
        panic!("{at}: no Codex capture has a generated prompt");
    });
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

fn input_of(v: &Value) -> InputId {
    serde_json::from_value(v["input_id"].clone()).unwrap()
}

/// The assistant texts of the thread, in order.
fn replies(rig: &SRig, live: &Live) -> Vec<Value> {
    rig.of_kind(live.t, "assistant_message")
        .into_iter()
        .map(|p| p["text"]["inline"].clone())
        .collect()
}

/// A rig with the daemon's decoders and a stopped clock.
async fn mvp_rig() -> SRig {
    let rig = SRig::with(|c| c.decoders = Decoders::mvp()).await;
    rig.clock.stop();
    rig
}

/// A spawned Codex launch with `prompt` taken through the captured `plain-turn` turn: bound,
/// its positional input acked, settled; returns the launch and the input.
async fn plain_turn(rig: &SRig, prompt: &str) -> (Live, InputId) {
    let (live, v) = rig.spawn(Agent::Codex, Some(prompt)).await;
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
    (live, id)
}

/// X1-1, X1-3, X1-4: with `Decoders::mvp()`, the `plain-turn` hooks bind a spawned launch, ack
/// its positional prompt, and give readiness after the settle and the assistant text; a
/// `send` after it is written and the `send-ja` hooks ack it; the permission case opens a card
/// and resolves it `ran`; `Interrupt` sets the turn `unknown`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn main_path() {
    let rig = mvp_rig().await;
    let sent = fixture("plain-turn", "UserPromptSubmit-1").meta["sent"]
        .as_str()
        .unwrap()
        .to_owned();
    let (live, _) = plain_turn(&rig, &sent).await;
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
    let e = encode(Agent::Codex, HostOs::Macos, &text, Purpose::Send).unwrap();
    assert_eq!(
        live.child.writes(),
        [e.text, e.submit.unwrap().bytes.to_vec()]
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

/// X1-6: after a stop, `resume --prompt` launches `codex resume` with the previous session
/// and `-- <prompt>`; the captured `resume` hooks bind the new launch to that session and ack
/// the new positional input.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn resume_with_prompt() {
    let rig = mvp_rig().await;
    let (live, _) = plain_turn(&rig, "「ぽん」とだけ返して 🏓").await;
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
    let argv: Vec<String> = rig
        .pty
        .spawns()
        .last()
        .unwrap()
        .argv
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    // The program, then the adapter's argv in order.
    let mut want = vec!["resume".to_owned(), "--no-daemon".to_owned()];
    want.extend(chaldea_core::launch::codex_hook_args("/work/bin/chaldea"));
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
