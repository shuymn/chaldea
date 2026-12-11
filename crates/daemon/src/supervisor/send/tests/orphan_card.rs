//! The Esc orphan card (`docs/design/esc-orphan-card.md`): Claude answers an Esc on its
//! permission dialog with no hook, so the card stays open and the turn `awaiting_approval`.
//! A plain `ready` refuses with `card_open`; a `ready` naming the launch's open cards
//! closes them and asserts readiness in one job, ordered against card keys by the card
//! fence. SB14 still asks one more `ready` after the next turn.

use std::sync::atomic::Ordering;

use chaldea_core::adapter::HostOs;
use chaldea_core::ids::{Agent, ApprovalId, LaunchId, StreamId};
use chaldea_core::input::{GateDecision, InputState};
use chaldea_core::payload::ApprovalOutcome;
use chaldea_core::state::TurnState;
use chaldea_pty_runtime::fake::ProbePoint;
use serde_json::{Value, json};

use super::evidence::{advance, count};
use super::gate::{gate_now, gate_point, set};
use super::human::{key, outcome};
use super::{Live, SRig};
use crate::store::TokenKind;
use crate::store::test_faults::CommitFault;
use crate::supervisor::Pause;
use crate::supervisor::send::SETTLE;
use crate::supervisor::tests::cid;
use crate::supervisor::tests::support::http::{Reply, reached_sync, spawn_send};

fn body(r: &Reply) -> Value {
    serde_json::from_slice(&r.body).unwrap_or(Value::Null)
}

/// The status and the error code of a refusal.
fn refusal(r: &Reply) -> (u16, Value) {
    (r.status, body(r)["code"].clone())
}

async fn human_writes(rig: &SRig, live: &Live, n: usize) {
    rig.until("the human writes recorded", || {
        rig.of_kind(live.t, "human_write").len() >= n
    })
    .await;
}

/// An uncorrelated `PermissionRequest` (as Claude's) for `Bash` `command`; returns its card.
async fn card(rig: &SRig, live: &Live, command: &str) -> ApprovalId {
    let h = rig.hook_of(
        live,
        "PermissionRequest",
        &json!({ "tool_name": "Bash", "tool_input": { "command": command } }),
    );
    assert_eq!(rig.post_for(live, &h).await.status, 200);
    let c = ApprovalId(h.emit);
    assert_eq!(outcome(rig, c), None);
    c
}

/// The uncorrelated `PostToolUse` of `Bash` `command`.
async fn completion(rig: &SRig, live: &Live, command: &str) {
    rig.hook(
        live,
        "PostToolUse",
        &json!({ "tool_name": "Bash", "tool_input": { "command": command } }),
    )
    .await;
}

/// A sent prompt's turn reaches a permission dialog; returns the card.
async fn turn_to_card(rig: &SRig, live: &Live, prompt: &str) -> ApprovalId {
    let p = rig.send(live, prompt).await;
    rig.until_input(p, InputState::Sent).await;
    rig.hook(live, "UserPromptSubmit", &json!({ "prompt": prompt }))
        .await;
    assert_eq!(rig.input(p).state, InputState::Acked);
    let c = card(rig, live, &format!("echo {prompt}")).await;
    assert_eq!(rig.thread(live.t).state.turn, TurnState::AwaitingApproval);
    c
}

/// Esc as a raw key: a gate-closing human write, no hook follows.
async fn raw_esc(rig: &SRig, live: &Live) {
    let n = rig.of_kind(live.t, "human_write").len();
    let r = key(rig, live, &["escape"], None).await;
    assert_eq!(r.0, 200, "{r:?}");
    human_writes(rig, live, n + 1).await;
}

/// Esc as the card's key: written, no hook follows.
async fn card_esc(rig: &SRig, live: &Live, c: ApprovalId) {
    let n = rig.of_kind(live.t, "human_write").len();
    let r = key(rig, live, &["escape"], Some(c)).await;
    assert_eq!(
        (r.0, r.1["outcome"].clone()),
        (200, json!("written")),
        "{r:?}"
    );
    human_writes(rig, live, n + 1).await;
}

fn dismiss_args(live: &Live, ids: &[ApprovalId]) -> Value {
    json!({ "thread_id": live.t, "expected_launch_id": live.l, "dismiss_approval_ids": ids })
}

async fn dismiss(rig: &SRig, live: &Live, ids: &[ApprovalId]) -> Reply {
    rig.cmd("ready", &dismiss_args(live, ids)).await
}

/// `ready` with `args` and `id` sent in the background.
fn ready_in_background(
    rig: &SRig,
    id: chaldea_core::ids::CommandId,
    args: &Value,
) -> tokio::task::JoinHandle<Reply> {
    spawn_send(
        &rig.srv,
        &rig.srv.command("ready", &rig.owner, id, &args.to_string()),
    )
}

/// `key` with `card` sent in the background.
fn key_in_background(rig: &SRig, live: &Live, card: ApprovalId) -> tokio::task::JoinHandle<Reply> {
    let args = json!({ "thread_id": live.t, "launch_id": live.l, "keys": ["escape"], "approval_id": card });
    spawn_send(
        &rig.srv,
        &rig.srv.command("key", &rig.owner, cid(), &args.to_string()),
    )
}

/// EC-1: a plain `ready` with an open card answers `card_open`, appends nothing, writes
/// nothing; the card and the turn stay and the queued input is not dispatched.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plain_ready_refused_with_card_open() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let c = turn_to_card(&rig, &live, "m2").await;
    raw_esc(&rig, &live).await;
    let id = rig.send(&live, "OK").await;
    rig.pass(&live).await;
    let (events, bytes) = (rig.events(live.t).len(), live.child.input());
    for args in [
        json!({ "thread_id": live.t }),
        json!({ "thread_id": live.t, "expected_launch_id": live.l }),
    ] {
        let r = rig.cmd("ready", &args).await;
        assert_eq!(r.status, 409);
        assert_eq!(body(&r), json!({ "code": "card_open" }));
    }
    rig.pass(&live).await;
    rig.pass(&live).await;
    assert_eq!(rig.events(live.t).len(), events, "no event");
    assert_eq!(live.child.input(), bytes, "no byte");
    assert_eq!(outcome(&rig, c), None, "the card stays open");
    assert_eq!(rig.thread(live.t).state.turn, TurnState::AwaitingApproval);
    assert!(matches!(gate_now(&rig, &live), GateDecision::Closed(_)));
    assert_eq!(rig.input(id).state, InputState::Queued);
    rig.stop().await;
}

/// The dismissal's events, the last ones of the thread: one `superseded` per card, the
/// owner's readiness, and the turn's one `status_changed`.
fn assert_dismissal_tail(rig: &SRig, live: &Live, cards: &[ApprovalId]) {
    let ev = rig.events(live.t);
    let tail = &ev[ev.len() - cards.len() - 2..];
    for (i, c) in cards.iter().enumerate() {
        assert_eq!(tail[i].0, "approval_resolved", "{tail:?}");
        assert_eq!(tail[i].1["approval_id"], json!(c));
        assert_eq!(tail[i].1["outcome"], json!("superseded"));
    }
    let n = cards.len();
    assert_eq!(tail[n].0, "readiness_observed", "{tail:?}");
    assert_eq!(tail[n].1["evidence"], json!("owner_asserted"));
    assert_eq!(tail[n].1["by"], json!("human"));
    assert_eq!(tail[n + 1].0, "status_changed", "{tail:?}");
    assert_eq!(
        tail[n + 1].1,
        json!({ "field": "turn_state", "from": "awaiting_approval", "to": "idle", "cause": "readiness_observed" })
    );
}

/// The commits naming `live`'s thread received on `commits`, the last at its head now.
/// Called after a command's reply: the store writer published those commits before it ran
/// the reply's receipt completion.
fn thread_commits(
    rig: &SRig,
    live: &Live,
    commits: &mut tokio::sync::broadcast::Receiver<crate::store::Committed>,
) -> usize {
    let head = u64::try_from(rig.events(live.t).len()).unwrap();
    let mut seen = Vec::new();
    while let Ok(c) = commits.try_recv() {
        seen.extend(
            c.heads
                .iter()
                .filter(|h| h.stream_id == StreamId::Thread(live.t))
                .map(|h| h.head_seq),
        );
    }
    assert_eq!(seen.last(), Some(&head), "{seen:?}");
    seen.len()
}

/// EC-2: a dismissal naming both open cards closes them `superseded` and asserts readiness
/// in one transaction: a `COMMIT` refused after the job ran leaves the thread's head, both
/// cards, the turn, and the readiness as they were until the retry, which appends each
/// event once in one commit.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_closes_confirmed_cards() {
    for fault in [false, true] {
        let rig = SRig::new().await;
        let live = rig.claude().await;
        let a = turn_to_card(&rig, &live, "m2").await;
        let b = card(&rig, &live, "echo two").await;
        let sl = rig.sl(&live);
        let events = rig.events(live.t).len();
        let readiness = rig.launch(live.l).readiness;
        let store = rig.srv.store.store().clone();
        let backoff = fault.then(|| rig.pauses.arm(Pause::RecordBackoff));
        if fault {
            let s = store.clone();
            set(&sl.hooks.ready_before_job, move || {
                *s.faults().commit.lock().unwrap() = Some(CommitFault::BusyBeforeCommit);
            });
        }
        let mut commits = rig.sup.store.subscribe();
        let reply = ready_in_background(&rig, cid(), &dismiss_args(&live, &[b, a]));
        if let Some(armed) = backoff {
            reached_sync(armed.reached).await;
            assert!(
                store.faults().commit.lock().unwrap().is_none(),
                "the fault was taken"
            );
            assert_eq!(rig.events(live.t).len(), events, "the thread's head");
            assert_eq!((outcome(&rig, a), outcome(&rig, b)), (None, None));
            assert_eq!(rig.thread(live.t).state.turn, TurnState::AwaitingApproval);
            assert_eq!(rig.launch(live.l).readiness, readiness);
            rig.clock.resume();
            armed.release.send(()).unwrap();
        }
        let r = reply.await.unwrap();
        assert_eq!(r.status, 200, "{:?}", body(&r));
        assert_eq!(body(&r), json!({ "launch_id": live.l }));
        assert_eq!(thread_commits(&rig, &live, &mut commits), 1, "one commit");
        let mut cards = [a, b];
        cards.sort_unstable();
        assert_dismissal_tail(&rig, &live, &cards);
        assert_eq!(rig.of_kind(live.t, "approval_resolved").len(), 2);
        assert_eq!(count(&rig, &live, "owner_asserted"), 1);
        assert_eq!(rig.thread(live.t).state.turn, TurnState::Idle);
        assert_eq!(outcome(&rig, a), Some(ApprovalOutcome::Superseded));
        assert_eq!(outcome(&rig, b), Some(ApprovalOutcome::Superseded));
        rig.stop().await;
    }
}

/// EC-3: after a card-key Esc the released send is written once and acked by its hook.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_after_card_esc_acked() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let c = turn_to_card(&rig, &live, "m2").await;
    card_esc(&rig, &live, c).await;
    let id = rig.send(&live, "OK").await;
    rig.pass(&live).await;
    assert_eq!(rig.input(id).state, InputState::Queued);
    let before = live.child.input().len();
    assert_eq!(dismiss(&rig, &live, &[c]).await.status, 200);
    rig.until_input(id, InputState::Sent).await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "OK" }))
        .await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    rig.pass(&live).await;
    assert_eq!(
        live.child.input()[before..],
        *b"\x1b[200~OK\x1b[201~\r",
        "the one paste and its Enter"
    );
    rig.stop().await;
}

/// How many times `needle` occurs in the child's input.
fn occurrences(live: &Live, needle: &[u8]) -> usize {
    live.child
        .input()
        .windows(needle.len())
        .filter(|w| *w == needle)
        .count()
}

/// EC-3: after a raw Esc the released send is written once and ends `unconfirmed` (the Esc
/// competes), never resent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_after_raw_esc_unconfirmed() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let c = turn_to_card(&rig, &live, "m2").await;
    raw_esc(&rig, &live).await;
    let id = rig.send(&live, "OKAY-1").await;
    assert_eq!(dismiss(&rig, &live, &[c]).await.status, 200);
    rig.until_input(id, InputState::Sent).await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "OKAY-1" }))
        .await;
    assert_eq!(rig.input(id).state, InputState::Unconfirmed);
    rig.pass(&live).await;
    rig.pass(&live).await;
    assert_eq!(occurrences(&live, b"OKAY-1"), 1, "written once");
    rig.stop().await;
}

/// EC-3: while DECSET 2004 is off the released input stays `queued` with no byte; turning it
/// on releases the same input.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_paste_off_then_on() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let c = turn_to_card(&rig, &live, "m2").await;
    card_esc(&rig, &live, c).await;
    rig.paste(&live, false).await;
    let id = rig.send(&live, "OKAY-2").await;
    assert_eq!(dismiss(&rig, &live, &[c]).await.status, 200);
    rig.pass(&live).await;
    rig.pass(&live).await;
    assert_eq!(rig.input(id).state, InputState::Queued);
    assert_eq!(occurrences(&live, b"OKAY-2"), 0);
    rig.paste(&live, true).await;
    rig.pass(&live).await;
    rig.until_input(id, InputState::Sent).await;
    assert_eq!(occurrences(&live, b"OKAY-2"), 1);
    rig.stop().await;
}

/// EC-4: a set that is not the launch's open cards at the job answers `card_open` from the
/// job and appends nothing of the dismissal: changed while the effect waits before its job
/// (a card opened, the last card resolved, or one of two named cards resolved so the set
/// became a superset), or already wrong at the fresh read (a superset, a disjoint set, none
/// open), which then only skips the fence.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_set_mismatch_refused() {
    for change in ["opened", "resolved", "superset"] {
        let rig = SRig::new().await;
        let live = rig.claude().await;
        let a = turn_to_card(&rig, &live, "m2").await;
        let mut ids = vec![a];
        if change == "superset" {
            ids.push(card(&rig, &live, "echo b").await);
        }
        let sl = rig.sl(&live);
        let (entered, go, p) = gate_point();
        set(&sl.hooks.ready_before_job, p);
        let reply = ready_in_background(&rig, cid(), &dismiss_args(&live, &ids));
        entered.await.unwrap();
        match change {
            "opened" => {
                card(&rig, &live, "echo late").await;
            }
            "resolved" => {
                completion(&rig, &live, "echo m2").await;
                assert_eq!(outcome(&rig, a), Some(ApprovalOutcome::Ran));
            }
            _ => {
                completion(&rig, &live, "echo b").await;
                assert_eq!(outcome(&rig, ids[1]), Some(ApprovalOutcome::Ran));
            }
        }
        let events = rig.events(live.t).len();
        go.send(()).unwrap();
        let r = reply.await.unwrap();
        assert_eq!(refusal(&r), (409, json!("card_open")), "{change}");
        assert_eq!(
            rig.events(live.t).len(),
            events,
            "{change}: nothing appended"
        );
        assert_eq!(count(&rig, &live, "owner_asserted"), 0, "{change}");
        rig.stop().await;
    }
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let other = ApprovalId(uuid::Uuid::new_v4());
    let r = dismiss(&rig, &live, &[other]).await;
    assert_eq!(refusal(&r), (409, json!("card_open")), "none open");
    let a = turn_to_card(&rig, &live, "m2").await;
    let events = rig.events(live.t).len();
    for ids in [vec![a, other], vec![other]] {
        let r = dismiss(&rig, &live, &ids).await;
        assert_eq!(refusal(&r), (409, json!("card_open")), "{ids:?}");
    }
    assert_eq!(rig.events(live.t).len(), events);
    assert_eq!(outcome(&rig, a), None);
    rig.stop().await;
}

/// EC-5: invalid dismissal arguments are `bad_args`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_args_refused() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let a = turn_to_card(&rig, &live, "m2").await;
    for args in [
        json!({ "thread_id": live.t, "dismiss_approval_ids": [a] }),
        json!({ "thread_id": live.t, "expected_launch_id": live.l, "dismiss_approval_ids": [] }),
        json!({ "thread_id": live.t, "expected_launch_id": live.l, "dismiss_approval_ids": [a, a] }),
    ] {
        let r = rig.cmd("ready", &args).await;
        assert_eq!(refusal(&r), (400, json!("bad_args")), "{args}");
    }
    assert_eq!(outcome(&rig, a), None);
    rig.stop().await;
}

/// EC-5: a stale pin is `launch_changed` at intent, before any card check.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_stale_pin_at_intent() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let a = turn_to_card(&rig, &live, "m2").await;
    let stale = LaunchId(uuid::Uuid::new_v4());
    for ids in [vec![a], vec![ApprovalId(uuid::Uuid::new_v4())]] {
        let args = json!({ "thread_id": live.t, "expected_launch_id": stale, "dismiss_approval_ids": ids });
        let r = rig.cmd("ready", &args).await;
        assert_eq!(refusal(&r), (409, json!("launch_changed")));
    }
    assert_eq!(outcome(&rig, a), None);
    rig.stop().await;
}

/// EC-6: receipts. A completed dismissal and a recorded `card_open` replay their results
/// after the state changed; the same id with other arguments is `conflict`, and while its
/// first request is pending `in_progress`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_receipts() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let a = turn_to_card(&rig, &live, "m2").await;
    let first = cid();
    let done = rig
        .cmd_as(&rig.owner, "ready", first, &dismiss_args(&live, &[a]))
        .await;
    assert_eq!(done.status, 200);
    let b = card(&rig, &live, "echo b").await;
    let again = rig
        .cmd_as(&rig.owner, "ready", first, &dismiss_args(&live, &[a]))
        .await;
    assert_eq!((again.status, body(&again)), (200, body(&done)), "replayed");
    assert_eq!(outcome(&rig, b), None, "the replay closed nothing");
    // A recorded refusal, replayed after its set became the open one: `c` opens after it.
    let hc = rig.hook_of(
        &live,
        "PermissionRequest",
        &json!({ "tool_name": "Bash", "tool_input": { "command": "echo c" } }),
    );
    let c = ApprovalId(hc.emit);
    let refused = cid();
    let mut ids = vec![b, c];
    ids.sort_unstable();
    let r = rig
        .cmd_as(&rig.owner, "ready", refused, &dismiss_args(&live, &ids))
        .await;
    assert_eq!(refusal(&r), (409, json!("card_open")));
    assert_eq!(rig.post_for(&live, &hc).await.status, 200);
    assert_eq!(outcome(&rig, c), None, "the named set is now the open one");
    let r = rig
        .cmd_as(&rig.owner, "ready", refused, &dismiss_args(&live, &ids))
        .await;
    assert_eq!(refusal(&r), (409, json!("card_open")), "replayed refusal");
    assert_eq!((outcome(&rig, b), outcome(&rig, c)), (None, None));
    // The set's order has no meaning: the same set in another order is the same request.
    let reversed: Vec<ApprovalId> = ids.iter().rev().copied().collect();
    let r = rig
        .cmd_as(
            &rig.owner,
            "ready",
            refused,
            &dismiss_args(&live, &reversed),
        )
        .await;
    assert_eq!(refusal(&r), (409, json!("card_open")), "the same request");
    let r = rig
        .cmd_as(&rig.owner, "ready", refused, &dismiss_args(&live, &[b]))
        .await;
    assert_eq!(refusal(&r), (409, json!("conflict")));
    // Pending.
    let sl = rig.sl(&live);
    let (entered, go, p) = gate_point();
    set(&sl.hooks.ready_before_job, p);
    let pending = cid();
    let reply = ready_in_background(&rig, pending, &dismiss_args(&live, &ids));
    entered.await.unwrap();
    let r = rig
        .cmd_as(&rig.owner, "ready", pending, &dismiss_args(&live, &ids))
        .await;
    assert_eq!(refusal(&r), (409, json!("in_progress")));
    go.send(()).unwrap();
    assert_eq!(reply.await.unwrap().status, 200);
    assert_eq!(outcome(&rig, b), Some(ApprovalOutcome::Superseded));
    assert_eq!(outcome(&rig, c), Some(ApprovalOutcome::Superseded));
    rig.stop().await;
}

/// EC-7: a card key whose unit is submitted and not yet recorded makes the dismissal answer
/// `unit_running`; once recorded, the dismissal goes through.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_vs_card_key_in_write() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let a = turn_to_card(&rig, &live, "m2").await;
    let sl = rig.sl(&live);
    let (entered, go, p) = gate_point();
    set(&sl.hooks.completion, p);
    let k = key_in_background(&rig, &live, a);
    entered.await.unwrap();
    assert!(sl.human_flag.load(Ordering::SeqCst) > 0);
    let r = dismiss(&rig, &live, &[a]).await;
    assert_eq!(refusal(&r), (409, json!("unit_running")));
    assert_eq!(outcome(&rig, a), None);
    go.send(()).unwrap();
    let k = k.await.unwrap();
    assert_eq!(body(&k)["outcome"], json!("written"), "{:?}", body(&k));
    rig.until("the key recorded", || {
        sl.human_flag.load(Ordering::SeqCst) == 0
    })
    .await;
    assert_eq!(dismiss(&rig, &live, &[a]).await.status, 200);
    rig.stop().await;
}

/// EC-7: a card key past its fresh reads when the dismissal advances and commits writes
/// zero bytes once released; the same key with no dismissal (the control) writes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_vs_card_key_parked() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let a = turn_to_card(&rig, &live, "m2").await;
    let sl = rig.sl(&live);
    // The control.
    let (entered, go, p) = gate_point();
    set(&sl.hooks.key_after_reads, p);
    let k = key_in_background(&rig, &live, a);
    entered.await.unwrap();
    go.send(()).unwrap();
    let k = k.await.unwrap();
    assert_eq!(body(&k)["outcome"], json!("written"), "{:?}", body(&k));
    human_writes(&rig, &live, 1).await;
    // Parked across the dismissal.
    let b = card(&rig, &live, "echo b").await;
    let (entered, go, p) = gate_point();
    set(&sl.hooks.key_after_reads, p);
    let k = key_in_background(&rig, &live, b);
    entered.await.unwrap();
    let r = dismiss(&rig, &live, &[a, b]).await;
    assert_eq!(r.status, 200, "{:?}", body(&r));
    let bytes = live.child.input();
    go.send(()).unwrap();
    let k = k.await.unwrap();
    assert_eq!(refusal(&k), (409, json!("key_not_written")));
    assert_eq!(live.child.input(), bytes, "zero bytes");
    rig.stop().await;
}

/// EC-7: a card key admitted while a dismissal holds the card fence writes zero bytes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn card_key_during_dismissal() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let a = turn_to_card(&rig, &live, "m2").await;
    let sl = rig.sl(&live);
    let (entered, go, p) = gate_point();
    set(&sl.hooks.ready_before_job, p);
    let reply = ready_in_background(&rig, cid(), &dismiss_args(&live, &[a]));
    entered.await.unwrap();
    let bytes = live.child.input();
    let k = key(&rig, &live, &["escape"], Some(a)).await;
    assert_eq!((k.0, k.1["code"].clone()), (409, json!("key_not_written")));
    assert_eq!(live.child.input(), bytes, "zero bytes");
    go.send(()).unwrap();
    assert_eq!(reply.await.unwrap().status, 200);
    rig.stop().await;
}

/// EC-7, competing refusals: a set mismatch while a card key's unit is unrecorded answers
/// `unit_running` (the job's order), and `card_open` once the unit is recorded.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_unit_running_before_card_open() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let a = turn_to_card(&rig, &live, "m2").await;
    let stale = ApprovalId(uuid::Uuid::new_v4());
    let sl = rig.sl(&live);
    let (entered, go, p) = gate_point();
    set(&sl.hooks.completion, p);
    let k = key_in_background(&rig, &live, a);
    entered.await.unwrap();
    let r = dismiss(&rig, &live, &[a, stale]).await;
    assert_eq!(refusal(&r), (409, json!("unit_running")));
    go.send(()).unwrap();
    assert_eq!(body(&k.await.unwrap())["outcome"], json!("written"));
    rig.until("the key recorded", || {
        sl.human_flag.load(Ordering::SeqCst) == 0
    })
    .await;
    let r = dismiss(&rig, &live, &[a, stale]).await;
    assert_eq!(refusal(&r), (409, json!("card_open")), "the control");
    assert_eq!(outcome(&rig, a), None);
    rig.stop().await;
}

/// The fresh read answers nothing: a dismissal naming a stale set, its read taken after
/// `StopRequested` committed (the stop held before its exit job), reaches the point before
/// its job, and ends `no_live_launch`. That code may come from the effect's basis sample
/// after the stop goes on (the session gone), so this does not show the job's own order.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_read_silent_while_stopping() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let sl = rig.sl(&live);
    let (entered, go, p) = gate_point();
    set(&sl.hooks.ready_before_read, p);
    let stale = ApprovalId(uuid::Uuid::new_v4());
    let reply = ready_in_background(&rig, cid(), &dismiss_args(&live, &[stale]));
    entered.await.unwrap();
    let written = rig.pauses.arm(Pause::StopWritten);
    let stop = spawn_send(
        &rig.srv,
        &rig.srv.command(
            "stop",
            &rig.owner,
            cid(),
            &json!({ "thread_id": live.t }).to_string(),
        ),
    );
    reached_sync(written.reached).await;
    // The fresh read runs while the stop is held; the effect then reaches its job's point.
    let (job_in, job_go, p) = gate_point();
    set(&sl.hooks.ready_before_job, p);
    go.send(()).unwrap();
    let mut reply = reply;
    let early = tokio::select! {
        r = &mut reply => Some(refusal(&r.unwrap())),
        _ = job_in => None,
    };
    assert_eq!(early, None, "answered by the fresh read");
    job_go.send(()).unwrap();
    written.release.send(()).unwrap();
    let r = reply.await.unwrap();
    assert_eq!(refusal(&r), (409, json!("no_live_launch")));
    assert_eq!(stop.await.unwrap().status, 200);
    rig.stop().await;
}

/// A fresh read that cannot complete in time (every reader held past `READ_WAIT`) with the
/// exact set skips the card fence, so the job answers `card_open`: no event, no byte. Its
/// replay answers the stored 409; a fresh command once reads recover dismisses the card.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_read_timeout_refused() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let a = turn_to_card(&rig, &live, "m2").await;
    let sl = rig.sl(&live);
    let (events, bytes) = (rig.events(live.t).len(), live.child.input());
    let (entered, go, p) = gate_point();
    set(&sl.hooks.ready_before_read, p);
    let first = cid();
    let reply = ready_in_background(&rig, first, &dismiss_args(&live, &[a]));
    entered.await.unwrap();
    let readers = rig.srv.hold_readers(4);
    rig.clock.resume();
    go.send(()).unwrap();
    let r = reply.await.unwrap();
    drop(readers);
    assert_eq!(refusal(&r), (409, json!("card_open")));
    assert_eq!(rig.events(live.t).len(), events, "no event");
    assert_eq!(live.child.input(), bytes, "no byte");
    assert_eq!(outcome(&rig, a), None);
    let again = rig
        .cmd_as(&rig.owner, "ready", first, &dismiss_args(&live, &[a]))
        .await;
    assert_eq!(refusal(&again), (409, json!("card_open")), "replayed");
    assert_eq!(outcome(&rig, a), None);
    assert_eq!(dismiss(&rig, &live, &[a]).await.status, 200);
    assert_eq!(outcome(&rig, a), Some(ApprovalOutcome::Superseded));
    rig.stop().await;
}

/// The unit comes before the set: an input unit that starts after the effect's first unit
/// check, while a dismissal naming a stale set waits before its fresh read, makes it answer
/// `unit_running`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_unit_started_before_card_open() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let sl = rig.sl(&live);
    let (entered, go, p) = gate_point();
    set(&sl.hooks.ready_before_read, p);
    let stale = ApprovalId(uuid::Uuid::new_v4());
    let reply = ready_in_background(&rig, cid(), &dismiss_args(&live, &[stale]));
    entered.await.unwrap();
    let (held, release, q) = gate_point();
    set(&sl.hooks.completion, q);
    let id = rig.send(&live, "OKAY-4").await;
    held.await.unwrap();
    assert!(sl.running_flag.load(Ordering::SeqCst));
    go.send(()).unwrap();
    let r = reply.await.unwrap();
    assert_eq!(refusal(&r), (409, json!("unit_running")));
    release.send(()).unwrap();
    rig.until_input(id, InputState::Sent).await;
    rig.stop().await;
}

/// E5: a set that became exact only after the fresh read (the card opened meanwhile) is
/// refused: holding no card fence, the job never commits.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_set_exact_after_read_refused() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let a = turn_to_card(&rig, &live, "m2").await;
    let hb = rig.hook_of(
        &live,
        "PermissionRequest",
        &json!({ "tool_name": "Bash", "tool_input": { "command": "echo b" } }),
    );
    let b = ApprovalId(hb.emit);
    let sl = rig.sl(&live);
    let word = sl.card_fence.load(Ordering::SeqCst);
    let (entered, go, p) = gate_point();
    set(&sl.hooks.ready_before_job, p);
    let reply = ready_in_background(&rig, cid(), &dismiss_args(&live, &[a, b]));
    entered.await.unwrap();
    assert_eq!(sl.card_fence.load(Ordering::SeqCst), word, "no advance");
    assert_eq!(rig.post_for(&live, &hb).await.status, 200);
    let events = rig.events(live.t).len();
    go.send(()).unwrap();
    assert_eq!(refusal(&reply.await.unwrap()), (409, json!("card_open")));
    assert_eq!(rig.events(live.t).len(), events);
    assert_eq!((outcome(&rig, a), outcome(&rig, b)), (None, None));
    rig.stop().await;
}

/// EC-7: the card fence stays held from the advance to the job's outcome. A card key admitted
/// while the dismissal waits before its job, and released while the job (past its human
/// check) waits at its `COMMIT`, writes zero bytes, whether that `COMMIT` goes through or
/// is refused and retried. Were the fence released early, the key would read the card still
/// open and its writer, held at dispatch, would write after the commit.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn card_key_while_dismissal_commits() {
    for rollback in [false, true] {
        let rig = SRig::new().await;
        let live = rig.claude().await;
        let a = turn_to_card(&rig, &live, "m2").await;
        let sl = rig.sl(&live);
        let probe = rig.probe(&live).await;
        let (d_in, d_go, p) = gate_point();
        set(&sl.hooks.ready_before_job, p);
        let reply = ready_in_background(&rig, cid(), &dismiss_args(&live, &[a]));
        d_in.await.unwrap();
        let (k_in, k_go, p) = gate_point();
        set(&sl.hooks.key_before_card_fence, p);
        let k = key_in_background(&rig, &live, a);
        k_in.await.unwrap();
        let store = rig.srv.store.store().clone();
        let (c_in, c_go, p) = gate_point();
        *store.faults().before_commit.lock().unwrap() = Some(Box::new(p));
        if rollback {
            *store.faults().commit.lock().unwrap() = Some(CommitFault::BusyBeforeCommit);
        }
        d_go.send(()).unwrap();
        c_in.await.unwrap();
        // The key's effect ends with its receipt's completion attempt (queued behind the
        // held `COMMIT`), or its writer waits at dispatch.
        let shared = crate::http::tests::shared(&rig.srv);
        let ended = shared.faults.completion_attempts().len();
        let n = probe.count(ProbePoint::Dispatching);
        let park = probe.park(ProbePoint::Dispatching);
        let bytes = live.child.input();
        k_go.send(()).unwrap();
        rig.until("the key ended or reached its dispatch", || {
            shared.faults.completion_attempts().len() > ended
                || probe.count(ProbePoint::Dispatching) > n
        })
        .await;
        if rollback {
            rig.clock.resume();
        }
        c_go.send(()).unwrap();
        let r = reply.await.unwrap();
        assert_eq!(r.status, 200, "{rollback}: {:?}", body(&r));
        drop(park);
        let k = k.await.unwrap();
        assert_eq!(refusal(&k), (409, json!("key_not_written")), "{rollback}");
        assert_eq!(live.child.input(), bytes, "{rollback}: zero bytes");
        assert_eq!(outcome(&rig, a), Some(ApprovalOutcome::Superseded));
        rig.stop().await;
    }
}

/// F5: a plain `ready` never moves the card fence.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plain_ready_leaves_card_fence() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let sl = rig.sl(&live);
    let word = sl.card_fence.load(Ordering::SeqCst);
    let (entered, go, p) = gate_point();
    set(&sl.hooks.ready_before_job, p);
    let reply = ready_in_background(&rig, cid(), &json!({ "thread_id": live.t }));
    entered.await.unwrap();
    assert_eq!(sl.card_fence.load(Ordering::SeqCst), word, "before its job");
    go.send(()).unwrap();
    assert_eq!(reply.await.unwrap().status, 200);
    assert_eq!(sl.card_fence.load(Ordering::SeqCst), word, "after it");
    rig.stop().await;
}

/// EC-8: a send opened and not yet submitted is still written across a refused dismissal
/// (the dismissal never touches the launch fence).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_keeps_open_send() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let sl = rig.sl(&live);
    let (entered, go, p) = gate_point();
    set(&sl.hooks.before_submit, p);
    let id = rig.send(&live, "OKAY-3").await;
    entered.await.unwrap();
    assert_eq!(rig.input(id).state, InputState::Sending);
    let r = dismiss(&rig, &live, &[ApprovalId(uuid::Uuid::new_v4())]).await;
    assert_eq!(refusal(&r), (409, json!("card_open")));
    go.send(()).unwrap();
    rig.until_input(id, InputState::Sent).await;
    assert_eq!(occurrences(&live, b"OKAY-3"), 1);
    rig.stop().await;
}

/// EC-9: the dismissal's commit wakes the worker: with the clock stopped (no tick), after
/// the pass that saw the queued input (held in its open job) ended and the worker slept, with
/// no pass asked for, the queued input is written.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_wakes_worker() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let c = turn_to_card(&rig, &live, "m2").await;
    card_esc(&rig, &live, c).await;
    rig.clock.stop();
    let sl = rig.sl(&live);
    let (entered, go, p) = gate_point();
    set(&sl.hooks.open_job, p);
    let send = spawn_send(
        &rig.srv,
        &rig.srv.command(
            "send",
            &rig.owner,
            cid(),
            &json!({ "thread_id": live.t, "text": "OK" }).to_string(),
        ),
    );
    entered.await.unwrap();
    let slept = sl.slept.load(Ordering::SeqCst);
    go.send(()).unwrap();
    rig.until("the worker sleeps", || {
        sl.slept.load(Ordering::SeqCst) > slept
    })
    .await;
    let r = send.await.unwrap();
    assert_eq!(r.status, 200);
    let id: chaldea_core::ids::InputId =
        serde_json::from_value(body(&r)["input_id"].clone()).unwrap();
    assert_eq!(rig.input(id).state, InputState::Queued);
    assert_eq!(dismiss(&rig, &live, &[c]).await.status, 200);
    rig.until_input(id, InputState::Sent).await;
    rig.stop().await;
}

/// EC-10: a card key naming a dismissed card is `card_closed` with zero bytes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn card_key_after_dismiss() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let c = turn_to_card(&rig, &live, "m2").await;
    assert_eq!(dismiss(&rig, &live, &[c]).await.status, 200);
    let bytes = live.child.input();
    let k = key(&rig, &live, &["enter"], Some(c)).await;
    assert_eq!((k.0, k.1["code"].clone()), (409, json!("card_closed")));
    assert_eq!(live.child.input(), bytes);
    rig.stop().await;
}

/// EC-11: a matching `PostToolUse` after the dismissal leaves the card `superseded` and the
/// turn `idle`; the control resolves an open card `ran`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn post_tool_use_after_dismiss() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let a = turn_to_card(&rig, &live, "m2").await;
    completion(&rig, &live, "echo m2").await;
    assert_eq!(outcome(&rig, a), Some(ApprovalOutcome::Ran), "the control");
    let b = card(&rig, &live, "echo b").await;
    assert_eq!(dismiss(&rig, &live, &[b]).await.status, 200);
    completion(&rig, &live, "echo b").await;
    assert_eq!(outcome(&rig, b), Some(ApprovalOutcome::Superseded));
    assert_eq!(rig.thread(live.t).state.turn, TurnState::Idle);
    rig.stop().await;
}

/// EC-11 (E8, both intake orders): the dismissed call's late `PostToolUse` taken in before
/// the next turn's identical card and committed after it resolves nothing; taken in after
/// it, it marks the newer card `ran` (C1 D15's recorded limit).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn late_completion_vs_new_card() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let a = turn_to_card(&rig, &live, "m2").await;
    card_esc(&rig, &live, a).await;
    assert_eq!(dismiss(&rig, &live, &[a]).await.status, 200);
    let p = rig.send(&live, "m3").await;
    rig.until_input(p, InputState::Sent).await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "m3" }))
        .await;
    // Taken in before the newer card, committed after it.
    let (got, release) = rig.ingest.points.arm_job(rig.next_ordinal(&live));
    let h = rig.hook_of(
        &live,
        "PostToolUse",
        &json!({ "tool_name": "Bash", "tool_input": { "command": "echo m2" } }),
    );
    let late = spawn_send(&rig.srv, &h.req(&rig.srv));
    got.await.unwrap();
    let b = card(&rig, &live, "echo m2").await;
    release.send(()).unwrap();
    assert_eq!(late.await.unwrap().status, 200);
    assert_eq!(outcome(&rig, b), None, "below the card");
    // Taken in after it.
    completion(&rig, &live, "echo m2").await;
    assert_eq!(
        outcome(&rig, b),
        Some(ApprovalOutcome::Ran),
        "the recorded limit"
    );
    rig.stop().await;
}

/// Seeds an open card of another launch of `live`'s thread (exit expires such cards; this
/// stands for one the store still holds).
async fn old_card(rig: &SRig, live: &Live) -> ApprovalId {
    use chaldea_core::event::TypedEvent;
    use chaldea_core::ids::StreamId;
    use chaldea_core::payload::{ApprovalRequested, Content, Encoding};
    let id = ApprovalId(uuid::Uuid::new_v4());
    rig.srv
        .append(vec![crate::supervisor::tests::support::event(
            StreamId::Thread(live.t),
            &format!("test:old-card:{id}"),
            TypedEvent::ApprovalRequested(ApprovalRequested {
                approval_id: id,
                launch_id: LaunchId(uuid::Uuid::new_v4()),
                turn_ref: None,
                tool_name: "Bash".into(),
                tool_input: Content::Inline {
                    inline: "{}".into(),
                    encoding: Encoding::Utf8,
                },
                correlation: None,
            }),
        )])
        .await;
    assert_eq!(outcome(rig, id), None);
    id
}

/// EC-12: another launch's open card is neither counted nor closed: a plain `ready` goes
/// through; a dismissal naming it is refused; one naming only the current card succeeds.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn old_launch_card_ignored() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let old = old_card(&rig, &live).await;
    rig.cmd_ok("ready", &json!({ "thread_id": live.t }), 200)
        .await;
    let a = turn_to_card(&rig, &live, "m2").await;
    for ids in [vec![old], vec![a, old]] {
        let r = dismiss(&rig, &live, &ids).await;
        assert_eq!(refusal(&r), (409, json!("card_open")), "{ids:?}");
    }
    assert_eq!(dismiss(&rig, &live, &[a]).await.status, 200);
    assert_eq!(outcome(&rig, a), Some(ApprovalOutcome::Superseded));
    assert_eq!(outcome(&rig, old), None, "the old card stays open");
    rig.stop().await;
}

/// EC-13 (E7): after a dismissal the released turn's `Stop` does not settle (its start
/// follows the Esc'd turn's start), so the next send waits; one `ready` releases it. The
/// control: a hooked turn settles.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_then_sb14_ready() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    rig.clock.stop();
    let p0 = rig.send(&live, "p0").await;
    rig.until_input(p0, InputState::Sent).await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "p0" }))
        .await;
    rig.hook(&live, "Stop", &json!({})).await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 1, "the control settles");
    let c = turn_to_card(&rig, &live, "m2").await;
    card_esc(&rig, &live, c).await;
    let id = rig.send(&live, "OK").await;
    assert_eq!(dismiss(&rig, &live, &[c]).await.status, 200);
    rig.until_input(id, InputState::Sent).await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "OK" }))
        .await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    rig.hook(&live, "Stop", &json!({})).await;
    advance(&rig, &live, SETTLE).await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 1, "no settle");
    let next = rig.send(&live, "next").await;
    rig.pass(&live).await;
    assert_eq!(rig.input(next).state, InputState::Queued);
    rig.cmd_ok("ready", &json!({ "thread_id": live.t }), 200)
        .await;
    rig.until_input(next, InputState::Sent).await;
    rig.stop().await;
}

/// EC-13, the raw leg: after a raw Esc the released send ends `unconfirmed`; the owner
/// resolves it delivered, its turn's `Stop` does not settle, and one more pinned `ready`
/// releases the next send.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_after_raw_esc_resolved_then_ready() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    rig.clock.stop();
    let c = turn_to_card(&rig, &live, "m2").await;
    raw_esc(&rig, &live).await;
    let id = rig.send(&live, "OKAY-1").await;
    assert_eq!(dismiss(&rig, &live, &[c]).await.status, 200);
    rig.until_input(id, InputState::Sent).await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "OKAY-1" }))
        .await;
    assert_eq!(rig.input(id).state, InputState::Unconfirmed);
    rig.cmd_ok(
        "input_resolve",
        &json!({ "input_id": id, "delivered": true }),
        200,
    )
    .await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    rig.hook(&live, "Stop", &json!({})).await;
    advance(&rig, &live, SETTLE).await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0, "no settle");
    let next = rig.send(&live, "next").await;
    rig.pass(&live).await;
    assert_eq!(rig.input(next).state, InputState::Queued);
    rig.cmd_ok(
        "ready",
        &json!({ "thread_id": live.t, "expected_launch_id": live.l }),
        200,
    )
    .await;
    rig.until_input(next, InputState::Sent).await;
    assert_eq!(occurrences(&live, b"OKAY-1"), 1, "never resent");
    rig.stop().await;
}

/// EC-14: a prompt typed after the Esc supersedes the card, but its `Stop` does not settle
/// (the log holds `Start` `m2`, `Start` `ok`, `End`); one `ready` releases the queued input.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn typed_prompt_after_orphan_card_does_not_settle() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    rig.clock.stop();
    let c = turn_to_card(&rig, &live, "m2").await;
    raw_esc(&rig, &live).await;
    let id = rig.send(&live, "OK").await;
    let args = json!({
        "thread_id": live.t, "launch_id": live.l,
        "keys": [{ "char": "o" }, { "char": "k" }, "enter"],
    });
    rig.cmd_ok("key", &args, 200).await;
    human_writes(&rig, &live, 2).await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "ok" }))
        .await;
    assert_eq!(outcome(&rig, c), Some(ApprovalOutcome::Superseded));
    assert_eq!(rig.thread(live.t).state.turn, TurnState::Running);
    rig.hook(&live, "Stop", &json!({})).await;
    advance(&rig, &live, SETTLE).await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(rig.thread(live.t).state.turn, TurnState::Unknown);
    assert_eq!(count(&rig, &live, "stop_settled"), 0, "no settle");
    assert_eq!(rig.input(id).state, InputState::Queued, "stuck");
    rig.cmd_ok("ready", &json!({ "thread_id": live.t }), 200)
        .await;
    rig.until_input(id, InputState::Sent).await;
    rig.stop().await;
}

/// EC-14 (SB14 limit): a turn that ends with no hook (Claude registers no interrupt event),
/// then a typed prompt's turn with its `Stop`: the missing end keeps it from settling.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn typed_prompt_after_unhooked_end_does_not_settle() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    rig.clock.stop();
    // The control: a hooked turn settles on this row.
    let p0 = rig.send(&live, "p0").await;
    rig.until_input(p0, InputState::Sent).await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "p0" }))
        .await;
    rig.hook(&live, "Stop", &json!({})).await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 1, "the control settles");
    let p = rig.send(&live, "p1").await;
    rig.until_input(p, InputState::Sent).await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "p1" }))
        .await;
    // Esc while the turn runs: no hook.
    raw_esc(&rig, &live).await;
    let args = json!({
        "thread_id": live.t, "launch_id": live.l,
        "keys": [{ "char": "o" }, { "char": "k" }, "enter"],
    });
    rig.cmd_ok("key", &args, 200).await;
    human_writes(&rig, &live, 2).await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "ok" }))
        .await;
    rig.hook(&live, "Stop", &json!({})).await;
    advance(&rig, &live, SETTLE).await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(rig.thread(live.t).state.turn, TurnState::Unknown);
    assert_eq!(count(&rig, &live, "stop_settled"), 1, "no second settle");
    rig.stop().await;
}

/// EC-15: EC-1, EC-2, and EC-4 on both Codex rows (bound and asserted ready, FakeDecoder).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_codex_rows() {
    for host in [HostOs::Macos, HostOs::Windows] {
        let rig = SRig::on(host, |_| {}).await;
        let live = rig.bound(Agent::Codex).await;
        rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "p" }))
            .await;
        let a = card(&rig, &live, "ls").await;
        assert_eq!(rig.thread(live.t).state.turn, TurnState::AwaitingApproval);
        let r = rig.cmd("ready", &json!({ "thread_id": live.t })).await;
        assert_eq!(refusal(&r), (409, json!("card_open")), "{host:?}");
        let r = dismiss(&rig, &live, &[ApprovalId(uuid::Uuid::new_v4())]).await;
        assert_eq!(refusal(&r), (409, json!("card_open")), "{host:?}");
        assert_eq!(dismiss(&rig, &live, &[a]).await.status, 200, "{host:?}");
        assert_dismissal_tail(&rig, &live, &[a]);
        assert_eq!(rig.thread(live.t).state.turn, TurnState::Idle);
        rig.stop().await;
    }
}

/// EC-16: another thread's agent token dismisses a card through the router, writing no
/// byte; the evidence names that agent's thread.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dismiss_by_agent_token() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let a = turn_to_card(&rig, &live, "m2").await;
    let other = rig.claude().await;
    let agent = rig
        .srv
        .token(TokenKind::Agent, Some(other.t), Some(other.l))
        .await;
    let bytes = live.child.input();
    let r = rig
        .cmd_as(&agent, "ready", cid(), &dismiss_args(&live, &[a]))
        .await;
    assert_eq!(r.status, 200, "{:?}", body(&r));
    assert_eq!(live.child.input(), bytes);
    assert_eq!(outcome(&rig, a), Some(ApprovalOutcome::Superseded));
    assert_readiness_by(&rig, &live, &other);
    rig.stop().await;
}

/// EC-16: another thread's agent token asserts readiness with a plain `ready`; the evidence
/// names that agent's thread.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ready_by_agent_token() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let other = rig.claude().await;
    let agent = rig
        .srv
        .token(TokenKind::Agent, Some(other.t), Some(other.l))
        .await;
    let bytes = live.child.input();
    let r = rig
        .cmd_as(&agent, "ready", cid(), &json!({ "thread_id": live.t }))
        .await;
    assert_eq!(r.status, 200, "{:?}", body(&r));
    assert_eq!(live.child.input(), bytes);
    assert_readiness_by(&rig, &live, &other);
    rig.stop().await;
}

/// The thread's last `readiness_observed` is the owner-asserted evidence by `by`'s thread.
fn assert_readiness_by(rig: &SRig, live: &Live, by: &Live) {
    let ev = rig.events(live.t);
    let (_, p) = ev
        .iter()
        .rev()
        .find(|(k, _)| k == "readiness_observed")
        .expect("a readiness_observed");
    assert_eq!(p["evidence"], json!("owner_asserted"), "{p}");
    assert_eq!(
        p["by"],
        json!(chaldea_core::ids::Actor::Thread(by.t)),
        "{p}"
    );
}
