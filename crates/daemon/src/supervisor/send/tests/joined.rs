//! Joined starts (send §2.4 "Joined starts", C1 D20): a prompt Claude takes in while a
//! send-opened turn runs joins that turn's start, so the turn's `Stop` settles; owner writes,
//! other turn ids, and unanchored openers keep the starts apart or hold the settle.

use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use chaldea_core::adapter::HostOs;
use chaldea_core::ids::{Agent, ApprovalId, InputId};
use chaldea_core::input::InputState;
use chaldea_core::payload::ApprovalOutcome;
use chaldea_core::state::TurnState;
use serde_json::{Value, json};

use super::claude::{bound, claude_rig, fixture, own, post};
use super::evidence::{advance, count};
use super::flow::parts;
use super::human::{key, outcome};
use super::outcomes::tick_at;
use super::turn_order::{hold, turn};
use super::{Live, SRig, set_hook};
use crate::hook::TurnMark;
use crate::supervisor::live::LaunchObservation;
use crate::supervisor::send::{Candidate, SETTLE, TurnLog, lock};

const NOTIFIED: &str = "mid-turn-task-notification";
const HANDED_BACK: &str = "mid-turn-agent-message";
const NOTIFIED_341: &str = "mid-turn-shell-notification";
const TYPED: &str = "mid-turn-typed";
const QUEUED_TYPED: &str = "mid-turn-queued-typed";
const QUEUED_NOTIFICATION: &str = "queued-notification-after-stop";
const QUEUED_AGENT_MESSAGE: &str = "queued-agent-message-after-stop";

/// A bound Claude launch through `ClaudeDecoder`, the clock stopped.
async fn rig() -> (SRig, Live) {
    let rig = claude_rig().await;
    let live = bound(&rig).await;
    rig.clock.stop();
    (rig, live)
}

/// Posts the captured hook `<case>/<file>` as `live`'s.
async fn hook(rig: &SRig, live: &Live, case: &str, file: &str) {
    post(rig, live, &own(rig, live, &fixture(case, file))).await;
}

/// Posts the captured hook `<case>/<file>` with `edit` applied to its body.
async fn hook_edited(
    rig: &SRig,
    live: &Live,
    case: &str,
    file: &str,
    edit: impl FnOnce(&mut Value),
) {
    let mut f = fixture(case, file);
    edit(&mut f.json);
    post(rig, live, &own(rig, live, &f)).await;
}

/// The text the capture sent to open `case`.
fn sent(case: &str) -> String {
    fixture(case, "UserPromptSubmit-1").meta["sent"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// The prompt `<case>/<file>` recorded.
fn recorded(case: &str, file: &str) -> String {
    fixture(case, file).json["prompt"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// Sends `case`'s opening text and waits until its unit was recorded.
async fn send_opener(rig: &SRig, live: &Live, case: &str) -> InputId {
    let id = rig.send(live, &sent(case)).await;
    rig.until_input(id, InputState::Sent).await;
    id
}

/// Opens `case`'s turn by a send acked by its captured `UserPromptSubmit-1`.
async fn open(rig: &SRig, live: &Live, case: &str) -> InputId {
    let id = send_opener(rig, live, case).await;
    hook(rig, live, case, "UserPromptSubmit-1").await;
    assert_eq!(rig.input(id).state, InputState::Acked, "{case}: the opener");
    id
}

/// The log's start marks, lowest first.
fn starts(rig: &SRig, live: &Live) -> Vec<TurnMark> {
    rig.sl(live)
        .state()
        .log
        .0
        .values()
        .filter(|(m, _)| matches!(m, TurnMark::Start { .. }))
        .map(|(m, _)| m.clone())
        .collect()
}

/// The anchor of the log's lowest start.
fn opener_anchor(rig: &SRig, live: &Live) -> Option<[u64; 2]> {
    match starts(rig, live).first() {
        Some(TurnMark::Start { anchor, .. }) => *anchor,
        other => panic!("no start: {other:?}"),
    }
}

/// The log's settle candidate now.
fn candidate(rig: &SRig, live: &Live) -> Option<Candidate> {
    let sl = rig.sl(live);
    let latest = sl.latest_intake.load(Ordering::SeqCst);
    sl.state().log.candidate(latest)
}

/// The thread's `user_message` payloads.
fn messages(rig: &SRig, live: &Live) -> Vec<Value> {
    rig.of_kind(live.t, "user_message")
}

/// `keys` as the owner's `key` command: printable characters, then Enter.
async fn type_line(rig: &SRig, live: &Live, text: &str) {
    let mut keys: Vec<Value> = text.chars().map(|c| json!({ "char": c })).collect();
    keys.push(json!("enter"));
    let args = json!({ "thread_id": live.t, "launch_id": live.l, "keys": keys });
    let r = rig
        .cmd_as(&rig.owner, "key", crate::supervisor::tests::cid(), &args)
        .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
}

/// Sends `text` and requires it written: the child's writes after `before` are its parts.
async fn next_send_written(rig: &SRig, live: &Live, text: &str) {
    let before = live.child.writes().len();
    let id = rig.send(live, text).await;
    rig.until_input(id, InputState::Sent).await;
    assert_eq!(
        live.child.writes()[before..],
        parts(Agent::Claude, HostOs::Macos, text)
    );
}

/// Sends `text` and requires it queued after a pass, with no byte written.
async fn next_send_held(rig: &SRig, live: &Live, text: &str) {
    let before = live.child.writes().len();
    let id = rig.send(live, text).await;
    rig.pass(live).await;
    assert_eq!(rig.input(id).state, InputState::Queued);
    assert_eq!(live.child.writes().len(), before, "no byte written");
}

/// C1-16: a notification (2.1.333, 2.1.341) or a hand-back taken in during a send-opened turn
/// joins the turn's start: its `Stop` settles `SETTLE` after its commit, not before, both
/// prompts stay recorded (the second with no input), and the next send is written.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn joined_prompt_settles() {
    for (case, between) in [
        (
            NOTIFIED,
            &["PostToolUse-1", "UserPromptSubmit-2", "PreToolUse-1"][..],
        ),
        (HANDED_BACK, &["UserPromptSubmit-2"][..]),
        (NOTIFIED_341, &["UserPromptSubmit-2"][..]),
    ] {
        let (rig, live) = rig().await;
        let id = open(&rig, &live, case).await;
        assert!(opener_anchor(&rig, &live).is_some(), "{case}");
        for f in between {
            hook(&rig, &live, case, f).await;
        }
        hook(&rig, &live, case, "Stop-1").await;
        assert_eq!(turn(&rig, &live), TurnState::Unknown, "{case}");
        advance(&rig, &live, SETTLE - Duration::from_millis(1)).await;
        assert_eq!(count(&rig, &live, "stop_settled"), 0, "{case}");
        advance(&rig, &live, Duration::from_millis(1)).await;
        assert_eq!(count(&rig, &live, "stop_settled"), 1, "{case}");
        assert_eq!(turn(&rig, &live), TurnState::Idle, "{case}");
        let m = messages(&rig, &live);
        assert_eq!(m.len(), 2, "{case}");
        assert_eq!(m[0]["input_id"], json!(id), "{case}");
        assert_eq!(
            m[0]["prompt"]["inline"],
            json!(recorded(case, "UserPromptSubmit-1"))
        );
        assert!(m[1]["input_id"].is_null(), "{case}");
        assert_eq!(
            m[1]["prompt"]["inline"],
            json!(recorded(case, "UserPromptSubmit-2"))
        );
        next_send_written(&rig, &live, "pong").await;
        rig.stop().await;
    }
}

/// The anchor is the opener's `[input, human]` writer positions at its intake: here the human
/// one is nonzero, from a typed turn that settled before the send.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn anchor_is_the_openers_positions() {
    use chaldea_pty_runtime::OriginClass;
    let (rig, live) = rig().await;
    type_line(&rig, &live, "hi").await;
    rig.hook(
        &live,
        "UserPromptSubmit",
        &json!({ "prompt": "hi", "prompt_id": "typed" }),
    )
    .await;
    rig.hook(&live, "Stop", &json!({ "prompt_id": "typed" }))
        .await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 1);
    open(&rig, &live, NOTIFIED).await;
    let at = rig.last_started(&live);
    let human = at[OriginClass::Human.index()];
    assert_ne!(human, 0);
    let anchor = match starts(&rig, &live).last() {
        Some(TurnMark::Start { anchor, .. }) => *anchor,
        other => panic!("no start: {other:?}"),
    };
    assert_eq!(anchor, Some([at[OriginClass::Input.index()], human]));
    rig.stop().await;
}

/// C1-16: a run of three starts with one turn id settles on its `Stop`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn three_joined_starts_settle() {
    let (rig, live) = rig().await;
    open(&rig, &live, NOTIFIED).await;
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-2").await;
    hook_edited(&rig, &live, NOTIFIED, "UserPromptSubmit-2", |j| {
        j["prompt"] =
            json!("<task-notification>\n<status>completed</status>\n</task-notification>");
    })
    .await;
    hook(&rig, &live, NOTIFIED, "Stop-1").await;
    assert_eq!(starts(&rig, &live).len(), 3);
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 1);
    next_send_written(&rig, &live, "pong").await;
    rig.stop().await;
}

/// C1-16: an opener taken in while its input shows written and its unit's record is still
/// held anchors the run; once the record commits, the joined turn's `Stop` settles.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn opener_before_its_record_settles() {
    let (rig, live) = rig().await;
    let sl = rig.sl(&live);
    let (entered, go, point) = super::gate::gate_point();
    set_hook(&sl.hooks.record_job, point);
    let id = rig.send(&live, &sent(NOTIFIED)).await;
    entered.await.unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    *lock(&sl.hooks.sampled) = Some(Box::new(move |f| {
        let _ = tx.send((f.running, f.inflight.as_ref().map(|i| i.written)));
    }));
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-1").await;
    assert_eq!(
        rx.try_recv().unwrap(),
        (true, Some(true)),
        "running, written"
    );
    assert_eq!(rig.input(id).state, InputState::Acked);
    assert!(opener_anchor(&rig, &live).is_some());
    go.send(()).unwrap();
    rig.until("the unit was recorded", || sl.state().running.is_none())
        .await;
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-2").await;
    hook(&rig, &live, NOTIFIED, "Stop-1").await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 1);
    rig.stop().await;
}

/// SB14: a start with another turn id after a send's anchored start stays apart, so the
/// `Stop` carrying that newer id ends a turn whose start followed a start with no end seen, and
/// settles nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn other_turn_id_holds() {
    let (rig, live) = rig().await;
    open(&rig, &live, NOTIFIED).await;
    assert!(opener_anchor(&rig, &live).is_some());
    let other = "subagent-idle-completion";
    hook(&rig, &live, other, "UserPromptSubmit-1").await;
    let newer = fixture(other, "UserPromptSubmit-1").json["prompt_id"].clone();
    hook_edited(&rig, &live, NOTIFIED, "Stop-1", |j| j["prompt_id"] = newer).await;
    assert_eq!(candidate(&rig, &live), None);
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    rig.stop().await;
}

/// SB14 with joined starts: after a lost start of an earlier turn, a send, and a notification
/// joined to the send's start, the earlier turn's late `Stop` carries another turn id and
/// settles nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn late_stop_of_earlier_turn_holds() {
    let (rig, live) = rig().await;
    open(&rig, &live, NOTIFIED).await;
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-2").await;
    hook_edited(&rig, &live, NOTIFIED, "Stop-1", |j| {
        j["prompt_id"] = json!("earlier-turn");
    })
    .await;
    assert_eq!(candidate(&rig, &live), None);
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    next_send_held(&rig, &live, "pong").await;
    rig.stop().await;
}

/// L-9: a prompt typed with `key` and taken in mid-turn (captured on 2.1.333) moved the human
/// writer position, so the turn's `Stop` settles nothing and the next send waits.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn typed_mid_turn_holds() {
    let (rig, live) = rig().await;
    open(&rig, &live, TYPED).await;
    type_line(&rig, &live, &recorded(TYPED, "UserPromptSubmit-2")).await;
    hook(&rig, &live, TYPED, "UserPromptSubmit-2").await;
    hook(&rig, &live, TYPED, "Stop-1").await;
    assert!(candidate(&rig, &live).is_some(), "the starts joined");
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    next_send_held(&rig, &live, "pong").await;
    rig.stop().await;
}

/// L-9: a prompt typed with `key` while the turn thinks (captured on 2.1.341) is run after the
/// first `Stop` as a turn with no `UserPromptSubmit`; neither `Stop` settles, each given a full
/// settle interval, and no send is written.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn queued_typed_prompt_holds() {
    let (rig, live) = rig().await;
    open(&rig, &live, QUEUED_TYPED).await;
    type_line(&rig, &live, &recorded(QUEUED_TYPED, "UserPromptSubmit-2")).await;
    hook(&rig, &live, QUEUED_TYPED, "UserPromptSubmit-2").await;
    hook(&rig, &live, QUEUED_TYPED, "Stop-1").await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    let id = rig.send(&live, "pong").await;
    for f in ["PreToolUse-1", "PostToolUse-1", "Stop-2"] {
        hook(&rig, &live, QUEUED_TYPED, f).await;
    }
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    assert_eq!(rig.input(id).state, InputState::Queued);
    rig.stop().await;
}

/// A shell notification or a hand-back Claude takes in after a joined turn's `Stop` (captured
/// on 2.1.341) starts its own turn before the settle: the first `Stop` settles nothing, the
/// second one does, and the queued send is written after it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn queued_notification_after_joined_stop() {
    for case in [QUEUED_NOTIFICATION, QUEUED_AGENT_MESSAGE] {
        let (rig, live) = rig().await;
        open(&rig, &live, NOTIFIED).await;
        hook(&rig, &live, NOTIFIED, "UserPromptSubmit-2").await;
        hook(&rig, &live, NOTIFIED, "Stop-1").await;
        let id = rig.send(&live, "pong").await;
        hook(&rig, &live, case, "UserPromptSubmit-2").await;
        advance(&rig, &live, SETTLE).await;
        assert_eq!(count(&rig, &live, "stop_settled"), 0, "{case}");
        let second = rig.next_ordinal(&live);
        hook(&rig, &live, case, "Stop-2").await;
        advance(&rig, &live, SETTLE).await;
        assert_eq!(count(&rig, &live, "stop_settled"), 1, "{case}");
        let key = chaldea_core::ids::IdempotencyKey(format!("settle:{}:{second}", live.l));
        let t = chaldea_core::ids::StreamId::Thread(live.t);
        assert!(
            rig.srv
                .store
                .read(move |r| r.event_by_key(t, &key))
                .is_some(),
            "{case}: the second Stop supplied the evidence"
        );
        rig.until_input(id, InputState::Sent).await;
        rig.stop().await;
    }
}

/// The anchor requires facts: an opener taken in with the launch unobservable anchors nothing,
/// so the turn's `Stop` settles nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn opener_without_facts_holds() {
    let (rig, live) = rig().await;
    send_opener(&rig, &live, NOTIFIED).await;
    let sl = rig.sl(&live);
    *lock(&sl.hooks.observe) = Some(Box::new(|_, _| LaunchObservation::Unobservable));
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-1").await;
    assert!(lock(&sl.hooks.observe).is_none(), "observed unobservable");
    assert_eq!(opener_anchor(&rig, &live), None);
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-2").await;
    hook(&rig, &live, NOTIFIED, "Stop-1").await;
    assert_eq!(candidate(&rig, &live), None);
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    rig.stop().await;
}

/// The anchor requires a reliable intake: a retried opener anchors nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn retried_opener_holds() {
    let (rig, live) = rig().await;
    send_opener(&rig, &live, NOTIFIED).await;
    let h = own(&rig, &live, &fixture(NOTIFIED, "UserPromptSubmit-1")).attempt(Some("2"));
    post(&rig, &live, &h).await;
    assert_eq!(opener_anchor(&rig, &live), None);
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-2").await;
    hook(&rig, &live, NOTIFIED, "Stop-1").await;
    assert_eq!(candidate(&rig, &live), None);
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    rig.stop().await;
}

/// The anchor requires no human unit submitted and unrecorded at the opener's intake (here one
/// registered with no write started, so no position moved).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn opener_with_human_unit_holds() {
    let (rig, live) = rig().await;
    send_opener(&rig, &live, NOTIFIED).await;
    let sl = rig.sl(&live);
    let before = rig.last_started(&live);
    sl.human_up(&mut sl.state());
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-1").await;
    sl.human_down(&mut sl.state());
    assert_eq!(rig.last_started(&live), before, "no position moved");
    assert_eq!(opener_anchor(&rig, &live), None);
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-2").await;
    hook(&rig, &live, NOTIFIED, "Stop-1").await;
    assert_eq!(candidate(&rig, &live), None);
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    rig.stop().await;
}

/// The anchor requires attribution: an attach write recorded before the opener's intake (a
/// queued prompt the opener's sample already holds) leaves the opener unattributed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn opener_after_owner_write_holds() {
    let (rig, live) = rig().await;
    send_opener(&rig, &live, TYPED).await;
    let r = rig.attach(&live, b"say pong too\r").await;
    assert!(matches!(
        r.await.unwrap(),
        super::super::KeyReport::Recorded { .. }
    ));
    hook(&rig, &live, TYPED, "UserPromptSubmit-1").await;
    assert_eq!(opener_anchor(&rig, &live), None);
    hook(&rig, &live, TYPED, "UserPromptSubmit-2").await;
    hook(&rig, &live, TYPED, "Stop-1").await;
    assert_eq!(candidate(&rig, &live), None);
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    rig.stop().await;
}

/// An opener whose send the owner resolved `--delivered` before its hook matches no input in
/// flight, so it anchors nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn opener_of_resolved_send_holds() {
    let (rig, live) = rig().await;
    let id = send_opener(&rig, &live, NOTIFIED).await;
    let sl = rig.sl(&live);
    rig.until("the window started", || {
        sl.state().sent_at.contains_key(&id)
    })
    .await;
    let t0 = sl.state().sent_at[&id];
    tick_at(&rig, &live, t0 + crate::supervisor::send::ACK_WINDOW).await;
    rig.until_input(id, InputState::Unconfirmed).await;
    rig.cmd_ok(
        "input_resolve",
        &json!({ "input_id": id, "delivered": true }),
        200,
    )
    .await;
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-1").await;
    assert_eq!(opener_anchor(&rig, &live), None);
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-2").await;
    hook(&rig, &live, NOTIFIED, "Stop-1").await;
    assert_eq!(candidate(&rig, &live), None);
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    rig.stop().await;
}

/// Step 3: a send after a mid-turn `ready` moves the input writer position, so the joined
/// turn's `Stop`, a candidate with the run's turn id, settles nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn send_mid_turn_holds_the_settle() {
    let (rig, live) = rig().await;
    open(&rig, &live, NOTIFIED).await;
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-2").await;
    rig.cmd_ok("ready", &json!({ "thread_id": live.t }), 200)
        .await;
    let x = rig.send(&live, "x").await;
    rig.until_input(x, InputState::Sent).await;
    hook(&rig, &live, NOTIFIED, "Stop-1").await;
    assert!(candidate(&rig, &live).is_some_and(|c| c.anchor.is_some()));
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    rig.stop().await;
}

/// Step 3: a key typed during the joined turn moves the human writer position; the `Stop` is
/// a candidate and settles nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn key_mid_turn_holds_the_settle() {
    let (rig, live) = rig().await;
    open(&rig, &live, NOTIFIED).await;
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-2").await;
    let k = key(&rig, &live, &["escape"], None).await;
    assert_eq!(k.0, 200, "{k:?}");
    hook(&rig, &live, NOTIFIED, "Stop-1").await;
    assert!(candidate(&rig, &live).is_some_and(|c| c.anchor.is_some()));
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    rig.stop().await;
}

/// Step 3: an attach write during the joined turn moves the human writer position.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn attach_mid_turn_holds_the_settle() {
    let (rig, live) = rig().await;
    open(&rig, &live, NOTIFIED).await;
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-2").await;
    let r = rig.attach(&live, b"x").await;
    let _ = r.await;
    hook(&rig, &live, NOTIFIED, "Stop-1").await;
    assert!(candidate(&rig, &live).is_some_and(|c| c.anchor.is_some()));
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    rig.stop().await;
}

/// Step 3: a card key during the joined turn moves the human writer position, also after its
/// card resolved `ran`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn card_key_mid_turn_holds_the_settle() {
    let (rig, live) = rig().await;
    open(&rig, &live, NOTIFIED).await;
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-2").await;
    let id = fixture(NOTIFIED, "Stop-1").json["prompt_id"].clone();
    let call = json!({ "tool_name": "Bash", "tool_input": { "command": "ls" }, "prompt_id": id });
    let h = rig.hook_of(&live, "PermissionRequest", &call);
    assert_eq!(rig.post_for(&live, &h).await.status, 200);
    let card = ApprovalId(h.emit);
    let k = key(&rig, &live, &["enter"], Some(card)).await;
    assert_eq!(k.0, 200, "{k:?}");
    let mut done = call.clone();
    done["tool_use_id"] = json!("toolu_card");
    done["tool_response"] = json!({});
    rig.hook(&live, "PostToolUse", &done).await;
    assert_eq!(outcome(&rig, card), Some(ApprovalOutcome::Ran));
    hook(&rig, &live, NOTIFIED, "Stop-1").await;
    assert!(candidate(&rig, &live).is_some_and(|c| c.anchor.is_some()));
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    rig.stop().await;
}

/// C1 D20: a joined prompt closes the launch's open card `superseded`, as any prompt hook.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn joined_start_supersedes_card() {
    let (rig, live) = rig().await;
    open(&rig, &live, NOTIFIED).await;
    let id = fixture(NOTIFIED, "Stop-1").json["prompt_id"].clone();
    let call = json!({ "tool_name": "Bash", "tool_input": { "command": "ls" }, "prompt_id": id });
    let h = rig.hook_of(&live, "PermissionRequest", &call);
    assert_eq!(rig.post_for(&live, &h).await.status, 200);
    let card = ApprovalId(h.emit);
    assert_eq!(turn(&rig, &live), TurnState::AwaitingApproval);
    assert_eq!(outcome(&rig, card), None);
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-2").await;
    assert_eq!(outcome(&rig, card), Some(ApprovalOutcome::Superseded));
    assert_eq!(starts(&rig, &live).len(), 2);
    rig.stop().await;
}

/// Step 3: an attach write recorded while the notification's job is held, whose own prompt
/// hook never arrives, still holds the joined turn's `Stop`, and no send is written.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn write_while_joined_hook_held_holds() {
    let (rig, live) = rig().await;
    open(&rig, &live, NOTIFIED).await;
    let held = hold(
        &rig,
        &live,
        own(&rig, &live, &fixture(NOTIFIED, "UserPromptSubmit-2")),
        false,
    )
    .await;
    let r = rig.attach(&live, b"run date once\r").await;
    let _ = r.await;
    assert_eq!(held.finish().await.status, 200);
    hook(&rig, &live, NOTIFIED, "Stop-1").await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    next_send_held(&rig, &live, "pong").await;
    rig.stop().await;
}

/// Step 3's evidence is its sample: an attach write that lands after the settle job's checks
/// and before its commit leaves `stop_settled` recorded, and the next send writes no byte.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn write_after_settle_sample() {
    let (rig, live) = rig().await;
    open(&rig, &live, NOTIFIED).await;
    hook(&rig, &live, NOTIFIED, "UserPromptSubmit-2").await;
    hook(&rig, &live, NOTIFIED, "Stop-1").await;
    let sl = rig.sl(&live);
    let (sup, entry, side) = (rig.sup.clone(), rig.sup.entry(live.l).unwrap(), sl.clone());
    let child = live.child.clone();
    let rt = tokio::runtime::Handle::current();
    let (report_tx, report) = std::sync::mpsc::channel();
    set_hook(&sl.hooks.settle_checked, move || {
        let not_after = sup.real(sup.now() + Duration::from_secs(60));
        let unit = chaldea_pty_runtime::WriteUnit::bytes(
            chaldea_pty_runtime::WriteOrigin::Attach,
            b"z\r".to_vec(),
        );
        let (tx, rx) = tokio::sync::oneshot::channel();
        let (submitted_tx, submitted) = std::sync::mpsc::channel();
        rt.spawn(async move {
            let deadline = sup.now() + Duration::from_secs(5);
            let r = entry
                .with_session(&sup, deadline, move |s| {
                    side.submit_human(
                        s,
                        unit,
                        chaldea_pty_runtime::Guard::until(not_after),
                        Some(tx),
                    )
                })
                .await;
            let _ = submitted_tx.send(matches!(r, Ok(Ok(_))));
        });
        assert_eq!(
            submitted.recv_timeout(Duration::from_secs(10)),
            Ok(true),
            "the attach unit was submitted"
        );
        let end = Instant::now() + Duration::from_secs(10);
        while !child.input().ends_with(b"z\r") {
            assert!(Instant::now() < end, "the attach unit was written");
            std::thread::yield_now();
        }
        let _ = report_tx.send(rx);
    });
    advance(&rig, &live, SETTLE).await;
    let report = report
        .try_recv()
        .expect("the settle job reached its checks");
    assert_eq!(count(&rig, &live, "stop_settled"), 1);
    let _ = report.await;
    next_send_held(&rig, &live, "pong").await;
    rig.stop().await;
}

/// Accepted limit (send §2.4 "Joined starts"): a send's own `UserPromptSubmit`, which Claude
/// fires with the running turn's id when it queues the prompt, taken in before the start of
/// the autonomous turn that really opened that turn, anchors the run; the late start joins it,
/// and the `Stop` settles although Claude may still have the queued prompt to run.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn limit_send_start_taken_in_before_opener_settles() {
    let (rig, live) = rig().await;
    open(&rig, &live, NOTIFIED).await;
    let id = fixture(NOTIFIED, "Stop-1").json["prompt_id"].clone();
    hook_edited(
        &rig,
        &live,
        "subagent-idle-completion",
        "UserPromptSubmit-1",
        |j| j["prompt_id"] = id,
    )
    .await;
    hook(&rig, &live, NOTIFIED, "Stop-1").await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 1);
    rig.stop().await;
}

/// C1 D20 (C4): a turn id is a non-empty `prompt_id` string of at most 128 bytes (64 two-byte
/// characters pass; one more ASCII byte does not); with the same invalid value on both starts
/// and the `Stop`, the starts stay apart, and a 128-byte id joins them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn turn_id_bounds() {
    use crate::supervisor::send::claude::turn_id;
    let long = "\u{e9}".repeat(64);
    let over = format!("{long}a");
    assert_eq!(
        turn_id(&json!({ "prompt_id": long.clone() })).as_deref(),
        Some(long.as_str())
    );
    for bad in [json!(""), json!(7), json!(over.clone()), Value::Null] {
        assert_eq!(turn_id(&json!({ "prompt_id": bad })), None, "{bad}");
    }
    assert_eq!(turn_id(&json!({})), None);
    let cases: [(Option<Value>, usize); 5] = [
        (Some(json!("")), 0),
        (Some(json!(7)), 0),
        (Some(json!(over)), 0),
        (None, 0),
        (Some(json!(long)), 1),
    ];
    for (value, settled) in cases {
        let (rig, live) = rig().await;
        send_opener(&rig, &live, NOTIFIED).await;
        let edit = |j: &mut Value| match &value {
            Some(v) => j["prompt_id"] = v.clone(),
            None => {
                j.as_object_mut().unwrap().remove("prompt_id");
            }
        };
        for f in ["UserPromptSubmit-1", "UserPromptSubmit-2", "Stop-1"] {
            hook_edited(&rig, &live, NOTIFIED, f, edit).await;
        }
        advance(&rig, &live, SETTLE).await;
        assert_eq!(count(&rig, &live, "stop_settled"), settled, "{value:?}");
        rig.stop().await;
    }
}

/// A start mark with `turn` and `anchor`.
fn start(turn: Option<&str>, anchor: Option<[u64; 2]>) -> TurnMark {
    TurnMark::Start {
        turn: turn.map(Into::into),
        anchor,
    }
}

/// An eligible end mark with `turn`.
fn stop(turn: Option<&str>) -> TurnMark {
    TurnMark::End {
        settle: true,
        turn: turn.map(Into::into),
    }
}

/// The log of `marks` inserted in the given order, each at its ordinal's instant.
fn log_of(t0: Instant, marks: &[(u64, TurnMark)]) -> TurnLog {
    let mut l = TurnLog::default();
    for (o, m) in marks {
        l.insert(*o, m.clone(), t0 + Duration::from_millis(*o));
    }
    l
}

/// Send §2.4 "Joined starts" (C3): the trim keeps the boundary below every start under the
/// highest one that carries its present turn id, anchored or not, in and out of order; the
/// candidate needs the run's opener anchored and the `Stop` carrying the run's turn id.
#[test]
fn joined_run_trim_and_candidate() {
    let t0 = Instant::now();
    let w = Some([3, 1]);
    let found = |o: u64, anchor| {
        Some(Candidate {
            ordinal: o,
            at: t0 + Duration::from_millis(o),
            anchor,
        })
    };
    let keys = |l: &TurnLog| l.0.keys().copied().collect::<Vec<_>>();
    // An earlier turn's start below an anchored run: kept, so the run's `Stop` holds.
    let in_order = [
        (1, start(Some("p0"), None)),
        (2, start(Some("p1"), w)),
        (3, start(Some("p1"), None)),
        (4, stop(Some("p1"))),
    ];
    let l = log_of(t0, &in_order);
    assert_eq!(keys(&l), [1, 2, 3, 4]);
    assert_eq!(l.candidate(4), None);
    // The opener committed after the starts above it.
    let late_opener = [
        (1, start(Some("p0"), None)),
        (3, start(Some("p1"), None)),
        (4, start(Some("p1"), None)),
        (2, start(Some("p1"), w)),
        (5, stop(Some("p1"))),
    ];
    let l = log_of(t0, &late_opener);
    assert_eq!(keys(&l), [1, 2, 3, 4, 5]);
    assert_eq!(l.candidate(5), None);
    // An end below the run: the trim keeps from that end, and the run's `Stop` settles.
    let ended = [
        (1, start(Some("p0"), None)),
        (2, stop(Some("p0"))),
        (3, start(Some("p1"), w)),
        (4, start(Some("p1"), None)),
        (5, stop(Some("p1"))),
    ];
    let l = log_of(t0, &ended);
    assert_eq!(keys(&l), [2, 3, 4, 5]);
    assert_eq!(l.candidate(5), found(5, w));
    // Equal ids under an unanchored opener stay apart.
    let unanchored = [
        (1, stop(None)),
        (2, start(Some("p1"), None)),
        (3, start(Some("p1"), None)),
        (4, stop(Some("p1"))),
    ];
    let l = log_of(t0, &unanchored);
    assert_eq!(keys(&l), [1, 2, 3, 4]);
    assert_eq!(l.candidate(4), None);
    // A run's `Stop` with another turn id or none.
    for id in [Some("p0"), None] {
        let l = log_of(
            t0,
            &[
                (1, stop(None)),
                (2, start(Some("p1"), w)),
                (3, start(Some("p1"), None)),
                (4, stop(id)),
            ],
        );
        assert_eq!(l.candidate(4), None, "{id:?}");
    }
    // A run of one keeps today's rule, with or without a turn id.
    for id in [Some("p1"), None] {
        let l = log_of(
            t0,
            &[(1, stop(None)), (2, start(id, None)), (3, stop(None))],
        );
        assert_eq!(l.candidate(3), found(3, None), "{id:?}");
    }
}
