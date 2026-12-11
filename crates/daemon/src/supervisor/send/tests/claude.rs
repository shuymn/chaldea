//! The Claude adapter's hook side (C1b) through `ClaudeDecoder` and the real `/hook` route:
//! the captured fixtures (C1-3), their hygiene, prompt forms (C1-5), binding and readiness
//! (C1-2), session switches (C1-14), the card rule (C1-7), the ack window (C1-6), the resume
//! rebind (C1-10), the stall before `SessionStart` (C1-13), and a caught parser panic (C1-4).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chaldea_core::adapter::HostOs;
use chaldea_core::ids::{Agent, ApprovalId, InputId};
use chaldea_core::input::InputState;
use chaldea_core::input::encode::{expected_prompt, prompt_matches};
use chaldea_core::payload::{ApprovalOutcome, InputEncoding};
use serde_json::{Value, json};

use super::fixtures::{
    Fixture, SNAKE, activity_json, decoded, fixture_at, fixtures_in, hook_with, metas_consistent,
    scrubbed_tree,
};
use super::flow::parts;
use super::human::{key, outcome};
use super::outcomes::tick_at;
use super::{Live, SRig};
use crate::supervisor::send::claude::{ClaudeDecoder, Parsed, parse, subagent_tool};
use crate::supervisor::send::fake_decoder::FakeDecoder;
use crate::supervisor::send::{ACK_WINDOW, Decoders, HookFact};
use crate::supervisor::tests::support::hook::Hook;

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/claude");
const VERSIONS: [&str; 3] = ["2.1.331", "2.1.333", "2.1.341"];

/// Every captured hook of every version, by case and file name (case names are unique
/// across versions).
fn fixtures() -> Vec<Fixture> {
    VERSIONS
        .iter()
        .flat_map(|v| fixtures_in(&Path::new(FIXTURES).join(v)))
        .collect()
}

/// The hook `<case>/<file>` of the version that holds `case`.
pub(super) fn fixture(case: &str, file: &str) -> Fixture {
    let dir: PathBuf = VERSIONS
        .iter()
        .map(|v| Path::new(FIXTURES).join(v))
        .find(|d| d.join(case).is_dir())
        .unwrap_or_else(|| panic!("no case {case}"));
    fixture_at(&dir, case, file)
}

/// `f` as a hook of `live` in `live`'s own session.
pub(super) fn own(rig: &SRig, live: &Live, f: &Fixture) -> Hook {
    hook_with(rig, live, f, &live.session)
}

/// Posts `h` for `live`, requiring 200.
pub(super) async fn post(rig: &SRig, live: &Live, h: &Hook) {
    let r = rig.post_for(live, h).await;
    assert_eq!(r.status, 200, "{r:?}");
}

/// C1-3: every fixture, through `HookDecoder::decode` with a launch row and a read
/// transaction of the store, gives its recorded fact and events; `parse` alone gives the
/// same, and no registered event decodes to `Other` without an event. A tool hook is a
/// subagent's exactly as its meta's `subagent_tool` records (C1 D19).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fixtures_decode() {
    let rig = claude_rig().await;
    let (live, _) = rig.spawn(Agent::Claude, None).await;
    let decoder = ClaudeDecoder::default();
    for f in fixtures() {
        let at = format!("{}/{}", f.case, f.event);
        let (fact, events) = decoded(&rig, &live, &decoder, &f);
        let Parsed::Read { fact: p, activity } = parse(&f.event, &f.json) else {
            panic!("{at}: malformed");
        };
        assert_eq!(p, fact, "{at}");
        assert_eq!(
            Value::Array(activity.iter().map(activity_json).collect()),
            Value::Array(events),
            "{at}"
        );
        let expected = matches!(f.event.as_str(), "PreToolUse" | "PostToolUse")
            && f.meta["subagent_tool"]
                .as_bool()
                .unwrap_or_else(|| panic!("{at}: no subagent_tool"));
        assert_eq!(subagent_tool(&f.event, &f.json), expected, "{at}");
    }
    rig.stop().await;
}

/// C1-3: a registered hook missing a field its fact needs is `schema_mismatch`; an
/// unregistered event is `Other`.
#[test]
fn malformed_hooks() {
    let d = ClaudeDecoder::default();
    for (event, body) in [
        ("UserPromptSubmit", json!({})),
        ("UserPromptSubmit", json!({ "prompt": 1 })),
        ("PermissionRequest", json!({ "tool_input": {} })),
        ("PreToolUse", json!({ "tool_name": "Bash" })),
        ("PostToolUse", json!({ "tool_name": "Bash" })),
    ] {
        assert_eq!(
            d.read(event, &body),
            (HookFact::SchemaMismatch, None),
            "{event} {body}"
        );
    }
    assert_eq!(d.read("Notification", &json!({})), (HookFact::Other, None));
}

/// The fixtures stay publishable and consistent: no home directory, user temp directory, or
/// token; each body (a hook's `.json`, a transcript's `.jsonl`) has its meta and the reverse; every body is a registered event named as
/// its file; metas carry only their keys; a recorded prompt is its meta's expected form, and
/// every sent prompt is one of [`corpus`].
#[test]
fn fixture_hygiene() {
    scrubbed_tree(Path::new(FIXTURES));
    metas_consistent(
        &fixtures(),
        &SNAKE,
        &chaldea_core::launch::CLAUDE_HOOK_EVENTS,
        &corpus(),
        |at, f| {
            let p = f.json["prompt"].as_str().unwrap();
            let sha = crate::store::sha256_hex(p.as_bytes());
            assert!(UNSENT_SHA256.contains(&(at, sha.as_str())), "{at}: {p:?}");
        },
    );
}

/// The SHA-256 of each prompt the captures hold that the daemon did not send, by case and
/// event: a completion Claude generated, or a prompt typed with `chaldea key`.
const UNSENT_SHA256: [(&str, &str); 10] = [
    (
        "subagent/UserPromptSubmit",
        "10809841b79e9eec15e8f50bc7c3f2a9999f6b99dd433b8a0d5c2f2a78cc72f4",
    ),
    (
        "subagent-idle-completion/UserPromptSubmit",
        "0bf1d9c911df155efd2c6b3f364e4e0b0a47caa71e01239d48597dab0ecd894e",
    ),
    (
        "background-subagent/UserPromptSubmit",
        "74de301ca8d6550dc54fa28e8b47a59697cb69b08b0a0308fb77a6576ed9a936",
    ),
    (
        "mid-turn-task-notification/UserPromptSubmit",
        "0cd898bef89c9e8f1915984af5ad655684579a55a664de2738d7113906b32606",
    ),
    (
        "mid-turn-shell-notification/UserPromptSubmit",
        "d46919e2646dcfa0559bd39a97e2c6b84519cae02ae294827d9d606770e66db2",
    ),
    (
        "queued-notification-after-stop/UserPromptSubmit",
        "9999516cecc61a67b019fd320afc76b64f4a75e57b41af11fa5115edfbf46211",
    ),
    (
        "mid-turn-agent-message/UserPromptSubmit",
        "7f262b07bfe34b700d56b9c05a15ac79464e8cd805c704e9d272380b7358da35",
    ),
    (
        "queued-agent-message-after-stop/UserPromptSubmit",
        "05a7776e083ee71471f54117fc7aff06aabe1d86af111adb69b4019da43ee9ff",
    ),
    (
        "mid-turn-typed/UserPromptSubmit",
        "1ff200c8a447d365f8b5969193e7aa07962993703d09291a588b0741d3d22e99",
    ),
    (
        "mid-turn-queued-typed/UserPromptSubmit",
        "da54b85029d373b8b7700a545d2a02760aa4f47a739650a2467d71ac51d9ca5e",
    ),
];

/// The prompt that opened `mid-turn-task-notification` and `mid-turn-shell-notification`.
const MID_TURN_SHELL: &str = "Capture test, follow exactly. 1) Start `sleep 10` with the Bash \
     tool using run_in_background: true. 2) Then run `sleep 5` in the foreground with Bash, as \
     8 separate Bash calls one after another (not in parallel, not combined). 3) Then reply \
     with the single word done. Do nothing else.\n";

/// Every prompt the captures sent, by case: synthetic instructions and the corpus of the
/// README, written here independently of the fixtures.
fn corpus() -> Vec<(&'static str, String)> {
    let lit = |c: &'static str, t: &str| (c, t.to_owned());
    vec![
        lit("plain-turn", "Reply with exactly the word ok."),
        lit("clear", "Reply with exactly the word cleared."),
        lit("resume-in-session", "Reply with exactly the word resumed."),
        lit("resume", "Reply with exactly the word again."),
        lit(
            "permission-approved",
            "Use the Bash tool to run exactly this command and nothing else: printf c1b > c1b-approved.txt",
        ),
        lit(
            "permission-denied",
            "Use the Bash tool to run exactly this command and nothing else: printf c1b > c1b-denied.txt",
        ),
        lit(
            "subagent",
            "Use the Agent tool to start one general-purpose subagent whose only task is to use \
             the Bash tool to run exactly: printf sub > c1b-sub.txt . Do nothing else yourself.",
        ),
        lit("corpus-fa19", "\u{fa19}"),
        lit("corpus-ends", "\n  both ends  \n"),
        lit("corpus-tab", "a\tb"),
        (
            "corpus-wrapped",
            "e\u{301}\t\u{304b}\u{3099} line\n".repeat(300),
        ),
        ("corpus-wrapped-small", "y".repeat(801)),
        lit("corpus-del", "a\u{7f}b"),
        lit("corpus-c1", "a\u{80}b\u{9f}c"),
        lit("corpus-hash", "#zz corpus"),
        lit(
            "background-subagent",
            "Use the Agent tool with run_in_background set to true to start one \
             general-purpose subagent whose only task is: run the Bash command date 40 times, \
             one separate Bash call at a time, then reply done. Right after starting it, end \
             your turn by replying with the single word started. Do not wait for it.",
        ),
        lit("send-during-subagent", "Reply with exactly the word pong."),
        lit("mid-turn-task-notification", MID_TURN_SHELL),
        lit("mid-turn-shell-notification", MID_TURN_SHELL),
        lit(
            "mid-turn-agent-message",
            "Capture test, follow exactly. 1) Use the Agent tool with run_in_background: true \
             and subagent_type general-purpose, telling the subagent only: \"Run `date` once \
             with Bash, then finish.\" 2) Then run `sleep 5` in the foreground with Bash, as 8 \
             separate Bash calls one after another (not in parallel, not combined). 3) Then \
             reply with the single word done. Do nothing else.\n",
        ),
        lit(
            "mid-turn-typed",
            "Capture test, follow exactly. 1) Run `sleep 5` in the foreground with Bash, as 8 \
             separate Bash calls one after another (not in parallel, not combined). 2) Then \
             reply with the single word done. Do nothing else.\n",
        ),
        lit(
            "mid-turn-queued-typed",
            "Capture test, follow exactly. 1) Run `sleep 3` once in the foreground with Bash. \
             2) Then, with no further tool calls, write a plain-text essay of about 400 words \
             on the history of the pencil as your final answer.\n",
        ),
        lit(
            "queued-notification-after-stop",
            "Capture test, follow exactly. 1) Start `sleep 6` with the Bash tool using \
             run_in_background: true. 2) Then, with no further tool calls, write a plain-text \
             essay of about 600 words on the history of the pencil as your final answer.\n",
        ),
        lit(
            "queued-agent-message-after-stop",
            "Capture test, follow exactly. 1) Use the Agent tool with run_in_background: true \
             and subagent_type general-purpose, telling the subagent only: \"Run `sleep 5` \
             once with Bash, then finish.\" 2) Then, with no further tool calls, write a \
             plain-text essay of about 600 words on the history of the pencil as your final \
             answer.\n",
        ),
    ]
}

/// The captured prompts: `(case, sent, recorded)` for every `UserPromptSubmit` the daemon sent.
fn sent_prompts() -> Vec<(String, String, String)> {
    fixtures()
        .into_iter()
        .filter(|f| f.event == "UserPromptSubmit" && f.meta["sent"].is_string())
        .map(|f| {
            (
                f.case.clone(),
                f.meta["sent"].as_str().unwrap().to_owned(),
                f.meta["expected_prompt"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

/// C1-5: each captured prompt is `prompt_matches` its sent text, the two wrapped ones (4,800
/// bytes, and 801 bytes, which Claude folds by its length in characters) included; the others
/// equal `expected_prompt` literally. No sent text matches another case's recorded form.
#[test]
fn captured_prompt_forms() {
    let p = InputEncoding::BracketedPaste;
    let all = sent_prompts();
    let wrapped = ["corpus-wrapped", "corpus-wrapped-small"];
    for w in wrapped {
        assert!(all.iter().any(|(c, ..)| c == w), "{w}");
    }
    for (case, sent, recorded) in &all {
        assert!(prompt_matches(Agent::Claude, p, sent, recorded), "{case}");
        if !wrapped.contains(&case.as_str()) {
            assert_eq!(
                expected_prompt(Agent::Claude, p, sent).as_deref(),
                Some(recorded.as_str()),
                "{case}"
            );
        }
        for (other, _, r) in &all {
            if other != case && r != recorded {
                assert!(
                    !prompt_matches(Agent::Claude, p, sent, r),
                    "{case} vs {other}"
                );
            }
        }
    }
}

/// A rig whose Claude launches use `ClaudeDecoder` (Codex keeps `FakeDecoder`).
pub(super) async fn claude_rig() -> SRig {
    SRig::with(claude_decoders).await
}

fn claude_decoders(c: &mut crate::supervisor::SupervisorConfig) {
    c.decoders = Decoders {
        claude: Arc::new(ClaudeDecoder::default()),
        codex: Arc::new(FakeDecoder),
        agy: Arc::new(FakeDecoder),
    };
}

/// A Claude launch, DECSET 2004 on, bound by the captured `SessionStart`.
pub(super) async fn bound(rig: &SRig) -> Live {
    let (live, _) = rig.spawn(Agent::Claude, None).await;
    rig.paste(&live, true).await;
    post(
        rig,
        &live,
        &own(rig, &live, &fixture("plain-turn", "SessionStart-1")),
    )
    .await;
    live
}

/// A bound Claude launch through `ClaudeDecoder`, the clock stopped.
pub(super) async fn settle_rig() -> (SRig, Live) {
    let rig = claude_rig().await;
    let live = bound(&rig).await;
    rig.clock.stop();
    (rig, live)
}

/// Posts the captured hook `<case>/<file>` as `live`'s.
pub(super) async fn hook(rig: &SRig, live: &Live, case: &str, file: &str) {
    post(rig, live, &own(rig, live, &fixture(case, file))).await;
}

/// Posts the captured hook `<case>/<file>` with `edit` applied to its body; returns the body.
pub(super) async fn hook_edited(
    rig: &SRig,
    live: &Live,
    case: &str,
    file: &str,
    edit: impl FnOnce(&mut Value),
) -> Value {
    let mut f = fixture(case, file);
    edit(&mut f.json);
    post(rig, live, &own(rig, live, &f)).await;
    f.json
}

/// Waits until `id`'s ack window started, ticks at its end, and waits until `id` is
/// `unconfirmed`; returns the window's start.
pub(super) async fn expire_ack_window(rig: &SRig, live: &Live, id: InputId) -> Instant {
    let sl = rig.sl(live);
    rig.until("the window started", || {
        sl.state().sent_at.contains_key(&id)
    })
    .await;
    let t0 = sl.state().sent_at[&id];
    tick_at(rig, live, t0 + ACK_WINDOW).await;
    rig.until_input(id, InputState::Unconfirmed).await;
    t0
}

/// The `raw_unknown` reasons of `live`'s thread, in order.
fn raw_reasons(rig: &SRig, live: &Live) -> Vec<String> {
    rig.of_kind(live.t, "raw_unknown")
        .into_iter()
        .map(|p| p["reason"].as_str().unwrap().to_owned())
        .collect()
}

/// C1-5: each captured corpus prompt, sent by `send`, is written once (one paste, one
/// submit) and its captured `UserPromptSubmit` acks it; the first prompt of `spawn --prompt`
/// likewise.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn corpus_prompts_ack() {
    for f in fixtures()
        .into_iter()
        .filter(|f| f.event == "UserPromptSubmit" && f.meta["sent"].is_string())
    {
        let sent = f.meta["sent"].as_str().unwrap().to_owned();
        let rig = claude_rig().await;
        let live = bound(&rig).await;
        let id = rig.send(&live, &sent).await;
        rig.until_input(id, InputState::Sent).await;
        post(&rig, &live, &own(&rig, &live, &f)).await;
        assert_eq!(rig.input(id).state, InputState::Acked, "{}", f.case);
        assert_eq!(
            live.child.writes(),
            parts(Agent::Claude, HostOs::Macos, &sent),
            "{}",
            f.case
        );
        assert_eq!(rig.of_kind(live.t, "user_message").len(), 1, "{}", f.case);
        rig.stop().await;
    }
    let f = fixture("plain-turn", "UserPromptSubmit-1");
    let sent = f.meta["sent"].as_str().unwrap().to_owned();
    let rig = claude_rig().await;
    let (live, v) = rig.spawn(Agent::Claude, Some(&sent)).await;
    let id: InputId = serde_json::from_value(v["input_id"].clone()).unwrap();
    rig.paste(&live, true).await;
    post(
        &rig,
        &live,
        &own(&rig, &live, &fixture("plain-turn", "SessionStart-1")),
    )
    .await;
    rig.until_input(id, InputState::Sent).await;
    post(&rig, &live, &own(&rig, &live, &f)).await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    assert_eq!(
        live.child.writes(),
        parts(Agent::Claude, HostOs::Macos, &sent)
    );
    rig.stop().await;
}

/// C1 D16: the two captured prompts Claude ran as commands (README "Prompt corpus"), and a
/// slash command after a space, which Claude trims, are refused at `send` (`rejected`,
/// `lossy_text`) with zero bytes written.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn command_prefix_refused() {
    let rig = claude_rig().await;
    let live = bound(&rig).await;
    for text in ["!echo corpus", "/zzexample corpus", " /clear"] {
        let r = rig.send_text(&live, text).await;
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let v: Value = serde_json::from_slice(&r.body).unwrap();
        assert_eq!(
            (v["state"].clone(), v["reject_reason"].clone()),
            (json!("rejected"), json!("lossy_text")),
            "{text}"
        );
        let id: InputId = serde_json::from_value(v["input_id"].clone()).unwrap();
        assert_eq!(rig.input(id).state, InputState::Rejected);
    }
    rig.pass(&live).await;
    assert!(live.child.input().is_empty(), "no byte");
    rig.stop().await;
}

/// C1-2: the captured `SessionStart` binds the launch and, with intake facts, records
/// `session_start` readiness; without them it binds and records none, so a send waits.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn session_start_binds() {
    let rig = claude_rig().await;
    let live = bound(&rig).await;
    assert_eq!(
        rig.thread(live.t).session_id.as_deref(),
        Some(live.session.as_str())
    );
    assert!(
        rig.launch(live.l).readiness.is_some(),
        "{:?}",
        rig.kinds(live.t)
    );
    rig.stop().await;

    let rig = claude_rig().await;
    let (live, _) = rig.spawn(Agent::Claude, None).await;
    rig.paste(&live, true).await;
    let sl = rig.sl(&live);
    *crate::supervisor::send::lock(&sl.hooks.observe) = Some(Box::new(|_, _| {
        crate::supervisor::live::LaunchObservation::Unobservable
    }));
    post(
        &rig,
        &live,
        &own(&rig, &live, &fixture("plain-turn", "SessionStart-1")),
    )
    .await;
    assert!(crate::supervisor::send::lock(&sl.hooks.observe).is_none());
    assert_eq!(
        rig.thread(live.t).session_id.as_deref(),
        Some(live.session.as_str())
    );
    assert!(rig.launch(live.l).readiness.is_none());
    let id = rig.send(&live, "waits").await;
    rig.pass(&live).await;
    assert_eq!(rig.input(id).state, InputState::Queued);
    assert!(live.child.input().is_empty(), "no byte");
    rig.stop().await;
}

/// Spawns Claude held at `BeforePublish` and adopts the launch: the held point, the spawn's
/// reply, and the launch.
async fn held_before_publish(
    rig: &SRig,
) -> (
    crate::supervisor::tests::Armed,
    tokio::task::JoinHandle<crate::supervisor::tests::support::http::Reply>,
    Live,
) {
    let held = rig.pauses.arm(crate::supervisor::Pause::BeforePublish);
    let args = json!({ "agent": "claude", "cwd": rig.cwd.path().to_string_lossy() });
    let spawn = crate::supervisor::tests::support::http::spawn_send(
        &rig.srv,
        &rig.srv.command(
            "spawn",
            &rig.owner,
            crate::supervisor::tests::cid(),
            &args.to_string(),
        ),
    );
    tokio::task::block_in_place(|| held.wait());
    let (t, l) = rig.srv.store.read(|r| {
        let t = r.threads()?.pop().unwrap();
        Ok((t.thread_id, t.current_launch_id.unwrap()))
    });
    (held, spawn, rig.adopt(t, l, Agent::Claude))
}

/// SF-8: a `SessionStart` taken in after the child was created and before the launch was
/// published (a CLI that emits it at once) waits for the publication: published while the
/// intake waits, its facts are present, so it binds the launch and records `session_start`.
/// The facts deadline outlasts every bound here, so the publication cannot outlive the wait.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn session_start_before_publication() {
    let rig = SRig::with_intake_wait(super::LONG_INTAKE_WAIT, claude_decoders).await;
    let (held, spawn, live) = held_before_publish(&rig).await;
    let entry = rig.sup.entry(live.l).unwrap();
    let (waiting_tx, waiting) = std::sync::mpsc::channel();
    *crate::supervisor::lock(&entry.hooks.publication_waiting) = Some(Box::new(move || {
        let _ = waiting_tx.send(());
    }));
    let hook = own(&rig, &live, &fixture("plain-turn", "SessionStart-1"));
    let post = crate::supervisor::tests::support::http::spawn_send(&rig.srv, &hook.req(&rig.srv));
    crate::supervisor::tests::support::http::reached_sync(waiting).await;
    held.go();
    assert_eq!(spawn.await.unwrap().status, 200);
    assert_eq!(post.await.unwrap().status, 200);
    assert_eq!(
        rig.thread(live.t).session_id.as_deref(),
        Some(live.session.as_str())
    );
    assert_eq!(super::evidence::evidences(&rig, &live), ["session_start"]);
    rig.stop().await;
}

/// SF-8 (kept): the same `SessionStart` with the publication held past its facts deadline
/// has no intake facts: it binds the launch, records no readiness, and, with no event of its
/// own, is kept as `raw_unknown` `unknown_event`, so a send waits.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn session_start_before_publication_after_deadline() {
    let rig = claude_rig().await;
    let (held, spawn, live) = held_before_publish(&rig).await;
    let hook = own(&rig, &live, &fixture("plain-turn", "SessionStart-1"));
    // The intake (its ordinal, facts, and the pid wait's origin) has ended, its facts taken
    // while the launch is unpublished, before the publication is let go.
    let (after_intake, go_on) = rig.ingest.points.arm_intake(1);
    let post = crate::supervisor::tests::support::http::spawn_send(&rig.srv, &hook.req(&rig.srv));
    crate::supervisor::tests::support::http::reached(after_intake).await;
    held.go();
    go_on.send(()).unwrap();
    assert_eq!(spawn.await.unwrap().status, 200);
    assert_eq!(post.await.unwrap().status, 200);
    assert_eq!(
        rig.thread(live.t).session_id.as_deref(),
        Some(live.session.as_str())
    );
    assert!(
        rig.launch(live.l).readiness.is_none(),
        "{:?}",
        rig.kinds(live.t)
    );
    assert_eq!(raw_reasons(&rig, &live), ["unknown_event"]);
    rig.paste(&live, true).await;
    let id = rig.send(&live, "waits").await;
    rig.pass(&live).await;
    assert_eq!(rig.input(id).state, InputState::Queued);
    assert!(live.child.input().is_empty(), "no byte");
    rig.stop().await;
}

/// SF-10: the publication wait's clock check at the facts deadline selects its final
/// attempt; a publication made after that check and before the attempt's read is used: the
/// `SessionStart` has its facts.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn published_at_facts_deadline() {
    let rig = claude_rig().await;
    let (held, spawn, live) = held_before_publish(&rig).await;
    let entry = rig.sup.entry(live.l).unwrap();
    let e = entry.clone();
    *crate::supervisor::lock(&entry.hooks.final_wake) = Some(Box::new(move || {
        held.go();
        let end = std::time::Instant::now() + Duration::from_secs(10);
        while e.published().is_none() {
            assert!(std::time::Instant::now() < end, "published");
            std::thread::yield_now();
        }
    }));
    let hook = own(&rig, &live, &fixture("plain-turn", "SessionStart-1"));
    // The worker parked through the intake: the start commit's wake cannot have it hold the
    // state during the intake's one remaining attempt.
    let r = rig.worker_parked(&live, rig.post(&hook)).await;
    assert_eq!(r.status, 200);
    assert!(
        crate::supervisor::lock(&entry.hooks.final_wake).is_none(),
        "the final wake ran"
    );
    assert_eq!(spawn.await.unwrap().status, 200);
    assert_eq!(super::evidence::evidences(&rig, &live), ["session_start"]);
    rig.stop().await;
}

/// C1-14 (D5): `/clear` and an in-session `/resume` start another session; its hooks are
/// `foreign_session` and the launch keeps its binding, so its own session's hooks still
/// count. `/compact` keeps the session: interpreted, and not evidence again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn session_switch_keeps_binding() {
    for case in ["clear", "resume-in-session"] {
        let rig = claude_rig().await;
        let live = bound(&rig).await;
        for file in ["SessionStart-1", "UserPromptSubmit-1", "Stop-1"] {
            let f = fixture(case, file);
            assert_eq!(f.meta["route"], json!("foreign_session"));
            let other = f.json["session_id"].as_str().unwrap().to_owned();
            assert_ne!(other, live.session);
            post(&rig, &live, &hook_with(&rig, &live, &f, &other)).await;
        }
        assert_eq!(raw_reasons(&rig, &live), ["foreign_session"; 3], "{case}");
        assert_eq!(
            rig.thread(live.t).session_id.as_deref(),
            Some(live.session.as_str())
        );
        assert!(rig.of_kind(live.t, "user_message").is_empty(), "{case}");
        post(
            &rig,
            &live,
            &own(&rig, &live, &fixture("plain-turn", "UserPromptSubmit-1")),
        )
        .await;
        assert_eq!(rig.of_kind(live.t, "user_message").len(), 1, "{case}");
        rig.stop().await;
    }
    let rig = claude_rig().await;
    let live = bound(&rig).await;
    let f = fixture("compact", "SessionStart-1");
    assert_eq!(f.meta["route"], json!("interpret"));
    post(&rig, &live, &own(&rig, &live, &f)).await;
    // Interpreted, and with no event of its own kept as `unknown_event`.
    assert_eq!(raw_reasons(&rig, &live), ["unknown_event"]);
    assert_eq!(rig.of_kind(live.t, "readiness_observed").len(), 1);
    assert_eq!(
        rig.thread(live.t).session_id.as_deref(),
        Some(live.session.as_str())
    );
    rig.stop().await;
}

/// C1-10 (hook half): a resumed launch's captured `SessionStart` (`--resume`, same session)
/// binds the new launch to the thread's session and records readiness.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn resume_rebinds() {
    let rig = claude_rig().await;
    let live = bound(&rig).await;
    let r = rig.cmd("stop", &json!({ "thread_id": live.t })).await;
    assert_eq!(r.status, 200);
    let v = rig
        .cmd_ok(
            "resume",
            &json!({ "thread_id": live.t, "expected_launch_id": live.l }),
            200,
        )
        .await;
    let l2 = serde_json::from_value(v["launch_id"].clone()).unwrap();
    let mut live2 = rig.adopt(live.t, l2, Agent::Claude);
    live2.session.clone_from(&live.session);
    rig.paste(&live2, true).await;
    post(
        &rig,
        &live2,
        &own(&rig, &live2, &fixture("resume", "SessionStart-1")),
    )
    .await;
    assert_eq!(
        rig.launch(l2).session_id.as_deref(),
        Some(live.session.as_str())
    );
    assert!(rig.launch(l2).readiness.is_some());
    let f = fixture("resume", "UserPromptSubmit-1");
    let id = rig.send(&live2, f.meta["sent"].as_str().unwrap()).await;
    rig.until_input(id, InputState::Sent).await;
    post(&rig, &live2, &own(&rig, &live2, &f)).await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    rig.stop().await;
}

/// D11: a hook kept as `raw_unknown` carries the launch's probed CLI version.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn version_in_raw_unknown() {
    let rig = SRig::with(|c| {
        c.decoders = Decoders {
            claude: Arc::new(ClaudeDecoder::default()),
            codex: Arc::new(FakeDecoder),
            agy: Arc::new(FakeDecoder),
        };
        let argv = crate::supervisor::tests::version::fake_program(&[
            "--version-text",
            "2.1.331 (Claude Code)",
        ]);
        c.program = Some(Arc::new(move |_| Some(argv.clone())));
    })
    .await;
    let live = bound(&rig).await;
    let f = fixture("clear", "SessionStart-1");
    let other = f.json["session_id"].as_str().unwrap().to_owned();
    post(&rig, &live, &hook_with(&rig, &live, &f, &other)).await;
    let raws = rig.of_kind(live.t, "raw_unknown");
    assert_eq!(raws.len(), 1);
    assert_eq!(
        (raws[0]["reason"].clone(), raws[0]["cli_version"].clone()),
        (json!("foreign_session"), json!("2.1.331"))
    );
    rig.stop().await;
}

/// C1-6: a Claude input not acknowledged in its ack window ends `unconfirmed`, raises its
/// attention, and is never written again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unacked_is_unconfirmed() {
    let rig = claude_rig().await;
    let live = bound(&rig).await;
    let id = rig.send(&live, "nobody hears").await;
    rig.until_input(id, InputState::Sent).await;
    rig.clock.stop();
    let t0 = expire_ack_window(&rig, &live, id).await;
    assert!(
        rig.thread(live.t)
            .state
            .attention
            .contains(&chaldea_core::state::AttentionCause::InputUnconfirmed { input_id: id })
    );
    tick_at(&rig, &live, t0 + ACK_WINDOW * 4).await;
    assert_eq!(
        live.child.writes(),
        parts(Agent::Claude, HostOs::Macos, "nobody hears"),
        "no second submit"
    );
    assert_eq!(rig.input(id).state, InputState::Unconfirmed);
    rig.stop().await;
}

/// C1-13: a Claude launch that never sends `SessionStart` carries `session_start_timeout`
/// at 20 s, and its first prompt is never written, DECSET 2004 on and an early hook of its
/// session taken in included.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stall_before_session_start() {
    let rig = claude_rig().await;
    let (live, v) = rig.spawn(Agent::Claude, Some("first")).await;
    let id: InputId = serde_json::from_value(v["input_id"].clone()).unwrap();
    rig.paste(&live, true).await;
    post(
        &rig,
        &live,
        &own(&rig, &live, &fixture("plain-turn", "Stop-1")),
    )
    .await;
    let start = rig.sup.entry(live.l).unwrap().committed().unwrap().at;
    rig.sup.tick(start + Duration::from_secs(20)).await;
    rig.until("raised", || {
        rig.events(live.t)
            .iter()
            .any(|(_, p)| p.to_string().contains("session_start_timeout"))
    })
    .await;
    rig.pass(&live).await;
    assert_eq!(rig.input(id).state, InputState::Queued);
    assert!(live.child.input().is_empty(), "no byte");
    rig.stop().await;
}

/// The captured card hooks of `permission-approved`, with `prompt_id` set to `turn`.
fn turn_hooks(turn: &str) -> (Fixture, Fixture) {
    let mut pr = fixture("permission-approved", "PermissionRequest-1");
    let mut post = fixture("permission-approved", "PostToolUse-1");
    pr.json["prompt_id"] = turn.into();
    post.json["prompt_id"] = turn.into();
    (pr, post)
}

/// A turn start of `live`.
async fn start(rig: &SRig, live: &Live, turn: &str) {
    let mut f = fixture("permission-approved", "UserPromptSubmit-1");
    f.json["prompt_id"] = turn.into();
    f.json["prompt"] = turn.into();
    post(rig, live, &own(rig, live, &f)).await;
}

/// A card opened by the captured `PermissionRequest` (no `tool_use_id`).
async fn open(rig: &SRig, live: &Live, f: &Fixture) -> ApprovalId {
    let h = own(rig, live, f);
    post(rig, live, &h).await;
    ApprovalId(h.emit)
}

/// EC-11 (`docs/design/esc-orphan-card.md`): the dismissed call's captured `PostToolUse`
/// keeps its `tool_activity` and resolves nothing; the card stays `superseded`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn post_tool_use_after_dismiss_keeps_activity() {
    let rig = claude_rig().await;
    let live = bound(&rig).await;
    start(&rig, &live, "t1").await;
    let (pr, done) = turn_hooks("t1");
    let c = open(&rig, &live, &pr).await;
    let args = json!({
        "thread_id": live.t, "expected_launch_id": live.l, "dismiss_approval_ids": [c],
    });
    assert_eq!(rig.cmd("ready", &args).await.status, 200);
    let n = rig.of_kind(live.t, "tool_activity").len();
    post(&rig, &live, &own(&rig, &live, &done)).await;
    assert_eq!(outcome(&rig, c), Some(ApprovalOutcome::Superseded));
    assert_eq!(rig.of_kind(live.t, "tool_activity").len(), n + 1);
    assert_eq!(
        rig.thread(live.t).state.turn,
        chaldea_core::state::TurnState::Idle
    );
    rig.stop().await;
}

/// C1-7 (D15) control: the call's captured `PostToolUse`, received after the card, resolves
/// the one equal open card `ran`; its key was written before. A denial (no hook after the
/// card) leaves the card open until the turn boundary supersedes it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn card_ran_and_denied() {
    let rig = claude_rig().await;
    let live = bound(&rig).await;
    start(&rig, &live, "t1").await;
    let (pr, done) = turn_hooks("t1");
    let c = open(&rig, &live, &pr).await;
    let r = key(&rig, &live, &["enter"], Some(c)).await;
    assert_eq!(
        (r.0, r.1["outcome"].clone()),
        (200, json!("written")),
        "{r:?}"
    );
    post(&rig, &live, &own(&rig, &live, &done)).await;
    assert_eq!(outcome(&rig, c), Some(ApprovalOutcome::Ran));
    assert_eq!(rig.of_kind(live.t, "tool_activity").len(), 1);
    post(
        &rig,
        &live,
        &own(&rig, &live, &fixture("plain-turn", "Stop-1")),
    )
    .await;
    // Denied: Escape, then nothing until the next turn.
    start(&rig, &live, "t2").await;
    let d = fixture("permission-denied", "PermissionRequest-1");
    let c = open(&rig, &live, &d).await;
    assert_eq!(key(&rig, &live, &["escape"], Some(c)).await.0, 200);
    assert_eq!(outcome(&rig, c), None);
    start(&rig, &live, "t3").await;
    assert_eq!(outcome(&rig, c), Some(ApprovalOutcome::Superseded));
    rig.stop().await;
}

/// C1-7 (D15): an equal `PostToolUse` resolves nothing when it was received below the turn
/// watermark (the previous turn's, committed late), below the card (taken in before it,
/// committed after), or with two equal cards open (one of two equal calls denied).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn coarse_refusals() {
    // The previous turn's `PostToolUse`, committed after the next turn's start and card.
    let rig = claude_rig().await;
    let live = bound(&rig).await;
    start(&rig, &live, "t1").await;
    let (_, late) = turn_hooks("t1");
    let (got, release) = rig.ingest.points.arm_job(rig.next_ordinal(&live));
    let h = own(&rig, &live, &late);
    let reply = crate::supervisor::tests::support::http::spawn_send(&rig.srv, &h.req(&rig.srv));
    got.await.unwrap();
    start(&rig, &live, "t2").await;
    let (pr, _) = turn_hooks("t2");
    let c = open(&rig, &live, &pr).await;
    release.send(()).unwrap();
    assert_eq!(reply.await.unwrap().status, 200);
    assert_eq!(outcome(&rig, c), None, "below the watermark");
    rig.stop().await;

    // The same turn's `PostToolUse` taken in before the card, committed after it.
    let rig = claude_rig().await;
    let live = bound(&rig).await;
    start(&rig, &live, "t1").await;
    let (pr, done) = turn_hooks("t1");
    let (got, release) = rig.ingest.points.arm_job(rig.next_ordinal(&live));
    let h = own(&rig, &live, &done);
    let reply = crate::supervisor::tests::support::http::spawn_send(&rig.srv, &h.req(&rig.srv));
    got.await.unwrap();
    let c = open(&rig, &live, &pr).await;
    release.send(()).unwrap();
    assert_eq!(reply.await.unwrap().status, 200);
    assert_eq!(outcome(&rig, c), None, "below the card");
    rig.stop().await;

    // Two equal cards, one denied with Escape: the other call's evidence resolves neither.
    let rig = claude_rig().await;
    let live = bound(&rig).await;
    start(&rig, &live, "t1").await;
    let (pr, done) = turn_hooks("t1");
    let (a, b) = (open(&rig, &live, &pr).await, open(&rig, &live, &pr).await);
    assert_eq!(key(&rig, &live, &["escape"], Some(a)).await.0, 200);
    post(&rig, &live, &own(&rig, &live, &done)).await;
    assert_eq!(
        (outcome(&rig, a), outcome(&rig, b)),
        (None, None),
        "two equal cards"
    );
    rig.stop().await;
}

/// C1-7 (D15): with the send side gone (the launch left the live map, its exit job refused,
/// so the store still holds it live and the card open), the turn watermark reads `u64::MAX`:
/// an equal `PostToolUse` taken in after the card and committed then resolves nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_send_side_resolves_nothing() {
    let rig = SRig::with(|c| {
        c.decoders = Decoders {
            claude: Arc::new(ClaudeDecoder::default()),
            codex: Arc::new(FakeDecoder),
            agy: Arc::new(FakeDecoder),
        };
        c.exit_steps.push(Arc::new(super::turn_order::RefuseExit));
    })
    .await;
    let live = bound(&rig).await;
    rig.clock.stop();
    start(&rig, &live, "t1").await;
    let (pr, done) = turn_hooks("t1");
    let c = open(&rig, &live, &pr).await;
    let held = super::turn_order::hold(&rig, &live, own(&rig, &live, &done), true).await;
    live.child.exit(chaldea_pty_runtime::ChildExit {
        code: Some(0),
        signal: None,
    });
    let sl = rig.sl(&live);
    rig.until("the launch left the live map", || {
        rig.sup.entry(live.l).is_none()
    })
    .await;
    sl.wake.notify_one();
    rig.until("the send side is gone", || {
        rig.sup.send.launch(live.l).is_none()
    })
    .await;
    assert_eq!(
        rig.launch(live.l).exit_reason,
        None,
        "the exit is unrecorded"
    );
    assert_eq!(held.finish().await.status, 200);
    assert_eq!(outcome(&rig, c), None);
    rig.stop().await;
}

/// C1-7: two cards of different calls resolve one at a time; the turn leaves
/// `awaiting_approval` only with the last, back to `running`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cards_resolve_in_turn() {
    let rig = claude_rig().await;
    let live = bound(&rig).await;
    start(&rig, &live, "t1").await;
    let (pr1, done1) = turn_hooks("t1");
    let (mut pr2, mut done2) = turn_hooks("t1");
    for f in [&mut pr2, &mut done2] {
        f.json["tool_input"]["command"] = "printf other > other.txt".into();
    }
    let (a, b) = (open(&rig, &live, &pr1).await, open(&rig, &live, &pr2).await);
    let awaiting = |rig: &SRig| {
        super::turn_order::turn(rig, &live) == chaldea_core::state::TurnState::AwaitingApproval
    };
    assert!(awaiting(&rig));
    post(&rig, &live, &own(&rig, &live, &done2)).await;
    assert_eq!(
        (outcome(&rig, a), outcome(&rig, b)),
        (None, Some(ApprovalOutcome::Ran))
    );
    assert!(awaiting(&rig), "one card still open");
    post(&rig, &live, &own(&rig, &live, &done1)).await;
    assert_eq!(outcome(&rig, a), Some(ApprovalOutcome::Ran));
    assert_eq!(
        super::turn_order::turn(&rig, &live),
        chaldea_core::state::TurnState::Running
    );
    rig.stop().await;
}

/// C1-4 (hook half): a panic in the payload parser keeps the hook as `raw_unknown`
/// `schema_mismatch`, and the next hook is served and interpreted.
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
            claude: Arc::new(ClaudeDecoder::with_parse(boom)),
            codex: Arc::new(FakeDecoder),
            agy: Arc::new(FakeDecoder),
        };
    })
    .await;
    let live = bound(&rig).await;
    post(
        &rig,
        &live,
        &own(&rig, &live, &fixture("plain-turn", "Stop-1")),
    )
    .await;
    assert_eq!(raw_reasons(&rig, &live), ["schema_mismatch"]);
    post(
        &rig,
        &live,
        &own(&rig, &live, &fixture("plain-turn", "UserPromptSubmit-1")),
    )
    .await;
    assert_eq!(rig.of_kind(live.t, "user_message").len(), 1);
    rig.stop().await;
}
