//! Human units, cards, and keys (send §2.6): `human_write` recording, the gate after keys,
//! card lifecycle, and the card key's rule end to end through the hook route.

use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use chaldea_core::ids::ApprovalId;
use chaldea_core::input::InputState;
use chaldea_core::payload::ApprovalOutcome;
use chaldea_pty_runtime::fake::ProbePoint;
use chaldea_pty_runtime::{Guard, WriteOrigin, WriteUnit};
use serde_json::{Value, json};

use super::gate::set;
use super::{Live, SRig};
use crate::store::test_faults::CommitFault;
use crate::supervisor::send::SETTLE;
use crate::supervisor::tests::support::hook::Hook;

/// `key` as the owner: the status and the body.
pub(super) async fn key(
    rig: &SRig,
    live: &Live,
    keys: &[&str],
    card: Option<ApprovalId>,
) -> (u16, Value) {
    let mut args = json!({ "thread_id": live.t, "launch_id": live.l, "keys": keys });
    if let Some(c) = card {
        args["approval_id"] = json!(c);
    }
    let r = rig
        .cmd_as(&rig.owner, "key", crate::supervisor::tests::cid(), &args)
        .await;
    (
        r.status,
        serde_json::from_slice(&r.body).unwrap_or(Value::Null),
    )
}

fn not_written(r: &(u16, Value)) -> bool {
    r.0 == 409 && r.1["code"] == json!("key_not_written")
}

/// A `PermissionRequest` of `live` for `Bash` `ls` with `tool_use_id`.
pub(super) fn card_hook(rig: &SRig, live: &Live, tool_use_id: &str) -> Hook {
    rig.hook_of(
        live,
        "PermissionRequest",
        &json!({ "tool_name": "Bash", "tool_input": { "command": "ls" }, "tool_use_id": tool_use_id }),
    )
}

/// A `PermissionRequest` through the hook route; returns the card it opened.
async fn card(rig: &SRig, live: &Live, tool_use_id: &str) -> ApprovalId {
    let h = card_hook(rig, live, tool_use_id);
    assert_eq!(rig.post_for(live, &h).await.status, 200);
    ApprovalId(h.emit)
}

pub(super) fn outcome(rig: &SRig, id: ApprovalId) -> Option<ApprovalOutcome> {
    rig.srv
        .store
        .read(move |r| r.approval(id))
        .and_then(|a| a.outcome)
}

/// The `human_write` events' origins, in order.
fn human_writes(rig: &SRig, live: &Live) -> Vec<String> {
    rig.of_kind(live.t, "human_write")
        .into_iter()
        .map(|p| p["origin"].as_str().unwrap().to_owned())
        .collect()
}

/// Blocks a test point until released; the receiver hears it entered.
fn gate_point() -> (
    tokio::sync::oneshot::Receiver<()>,
    std::sync::mpsc::Sender<()>,
    impl FnOnce() + Send + 'static,
) {
    let (entered_tx, entered) = tokio::sync::oneshot::channel();
    let (go, wait) = std::sync::mpsc::channel::<()>();
    (entered, go, move || {
        let _ = entered_tx.send(());
        let _ = wait.recv_timeout(Duration::from_secs(30));
    })
}

/// Submits a human unit with `guard` through the session (PR 11's attach path).
async fn human_unit(rig: &SRig, live: &Live, origin: WriteOrigin, guard: Guard) {
    let sl = rig.sl(live);
    let e = rig.sup.entry(live.l).unwrap();
    e.with_session(&rig.sup, rig.sup.now() + Duration::from_secs(5), move |s| {
        sl.submit_human(s, WriteUnit::bytes(origin, b"k".to_vec()), guard, None)
    })
    .await
    .unwrap()
    .unwrap();
}

/// PR10b-CL-12: one `human_write` per `Written` or `Incomplete` human unit with its origin, none
/// for `NotStarted`, in `seq` order; `human_unsettled` returns to 0 only once every unit was
/// recorded or refused.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn human_writes_recorded() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let far = rig.sup.real(rig.sup.now() + Duration::from_secs(60));
    // Written: attach, key, card key.
    human_unit(&rig, &live, WriteOrigin::Attach, Guard::until(far)).await;
    assert!(key(&rig, &live, &["escape"], None).await.0 == 200);
    let c = card(&rig, &live, "t1").await;
    let r = key(&rig, &live, &["enter"], Some(c)).await;
    assert_eq!(r.0, 200, "{r:?}");
    assert_eq!(r.1["outcome"], json!("written"));
    rig.until("three recorded", || human_writes(&rig, &live).len() == 3)
        .await;
    assert_eq!(human_writes(&rig, &live), ["attach", "key", "card_key"]);
    let cw = rig.of_kind(live.t, "human_write").pop().unwrap();
    assert_eq!(cw["approval_id"], json!(c));
    // NotStarted (expired): none. Incomplete: recorded.
    human_unit(
        &rig,
        &live,
        WriteOrigin::Attach,
        Guard::until(Instant::now()),
    )
    .await;
    let sl = rig.sl(&live);
    rig.until("settled", || sl.state().human_unsettled == 0)
        .await;
    assert_eq!(human_writes(&rig, &live).len(), 3);
    // An arrow key (three bytes) whose write fails after one byte: `incomplete`, recorded.
    let so_far = u64::try_from(live.child.input().len()).unwrap();
    live.child
        .fail_writes_after(so_far + 1, std::io::ErrorKind::BrokenPipe);
    let r = key(&rig, &live, &["up"], None).await;
    assert_eq!(
        (r.0, r.1["outcome"].clone(), r.1["bytes_written"].clone()),
        (200, json!("incomplete"), json!(1)),
        "{r:?}"
    );
    assert_eq!(
        human_writes(&rig, &live),
        ["attach", "key", "card_key", "key"]
    );
    assert_eq!(sl.state().human_unsettled, 0);
    rig.stop().await;

    // Two human units, the first's record job held: both wait, recorded in `seq` order, and
    // no send opens meanwhile.
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let sl = rig.sl(&live);
    let (entered, go, point) = gate_point();
    set(&sl.hooks.record_job, point);
    let far = rig.sup.real(rig.sup.now() + Duration::from_secs(60));
    human_unit(&rig, &live, WriteOrigin::Attach, Guard::until(far)).await;
    entered.await.unwrap();
    human_unit(&rig, &live, WriteOrigin::Key, Guard::until(far)).await;
    rig.until("both written", || live.child.input().len() == 2)
        .await;
    assert_eq!(sl.state().human_unsettled, 2);
    let id = rig.send(&live, "waits").await;
    assert_eq!(rig.input(id).state, InputState::Queued);
    go.send(()).unwrap();
    rig.until("settled", || sl.state().human_unsettled == 0)
        .await;
    assert_eq!(human_writes(&rig, &live), ["attach", "key"]);
    rig.stop().await;
}

/// PR10b-CL-12: records the worker still holds at the exit are recorded by the exit job, once,
/// also when its first attempt rolled back after copying `exit_set`; a `NotStarted` record in
/// `exit_set` writes nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn human_writes_at_exit() {
    for rollback in [false, true] {
        let rig = SRig::new().await;
        rig.clock.resume();
        let live = rig.claude().await;
        let sl = rig.sl(&live);
        let (entered, go, point) = gate_point();
        set(&sl.hooks.record_job, point);
        let far = rig.sup.real(rig.sup.now() + Duration::from_secs(60));
        human_unit(&rig, &live, WriteOrigin::Key, Guard::until(far)).await;
        entered.await.unwrap();
        // A second unit that is refused (`NotStarted`), its record fired behind the held one.
        human_unit(&rig, &live, WriteOrigin::Key, Guard::until(Instant::now())).await;
        rig.until("both fired", || sl.outstanding.load(Ordering::SeqCst) == 0)
            .await;
        // The exit job is the next commit: its first attempt copies `exit_set`, then its
        // `COMMIT` is refused `Busy` and it is retried.
        let faults = rig.srv.store.store().faults();
        if rollback {
            *faults.commit.lock().unwrap() = Some(CommitFault::BusyBeforeCommit);
        }
        live.child.exit(chaldea_pty_runtime::ChildExit {
            code: Some(0),
            signal: None,
        });
        rig.until("the exit job committed", || {
            rig.launch(live.l).exit_reason.is_some()
        })
        .await;
        assert!(
            faults.commit.lock().unwrap().is_none(),
            "the fault was taken"
        );
        assert_eq!(human_writes(&rig, &live), ["key"], "by the exit job");
        // The removal from the live map wakes no worker: released before it, the worker
        // could park for good.
        rig.until("the launch left the live map", || {
            rig.sup.entry(live.l).is_none()
        })
        .await;
        go.send(()).unwrap();
        rig.until("the worker ended", || rig.sup.send.launch(live.l).is_none())
            .await;
        assert_eq!(
            human_writes(&rig, &live),
            ["key"],
            "once (rollback: {rollback})"
        );
        rig.stop().await;
    }
}

/// PR10b-CL-12: after a raw key, a settle of the key's turn does not reopen the gate; the next
/// turn's settle does. After a card key, the turn's next evidence reopens it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn same_turn_evidence() {
    for card_key in [false, true] {
        let rig = SRig::new().await;
        let live = rig.claude().await;
        rig.clock.stop();
        rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "turn" }))
            .await;
        if card_key {
            let c = card(&rig, &live, "t1").await;
            assert_eq!(key(&rig, &live, &["enter"], Some(c)).await.0, 200);
            rig.hook(&live, "PostToolUse", &json!({ "tool_use_id": "t1" }))
                .await;
        } else {
            assert_eq!(key(&rig, &live, &["escape"], None).await.0, 200);
        }
        rig.until("recorded", || human_writes(&rig, &live).len() == 1)
            .await;
        rig.hook(&live, "Stop", &json!({})).await;
        rig.clock.advance(SETTLE);
        rig.pass(&live).await;
        let id = rig.send(&live, "after").await;
        rig.pass(&live).await;
        if card_key {
            rig.until_input(id, InputState::Sent).await;
        } else {
            assert_eq!(rig.input(id).state, InputState::Queued, "same turn");
            // The next turn's settle reopens it.
            rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "next" }))
                .await;
            rig.hook(&live, "Stop", &json!({})).await;
            rig.clock.advance(SETTLE);
            rig.pass(&live).await;
            rig.until_input(id, InputState::Sent).await;
        }
        rig.stop().await;
    }
}

/// PR10b-CL-13: a card's basis is dropped at the card's own resolution, so cards resolved by
/// their evidence leave nothing behind.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn card_basis_dropped_at_resolution() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let sl = rig.sl(&live);
    for k in 0..10 {
        rig.hook(
            &live,
            "UserPromptSubmit",
            &json!({ "prompt": format!("t{k}") }),
        )
        .await;
        let (r, s) = (format!("r{k}"), format!("s{k}"));
        card(&rig, &live, &r).await;
        card(&rig, &live, &s).await;
        assert_eq!(sl.state().cards.len(), 2);
        rig.hook(&live, "PostToolUse", &json!({ "tool_use_id": r }))
            .await;
        assert_eq!(sl.state().cards.len(), 1, "the first resolved card's basis");
        rig.hook(&live, "PostToolUse", &json!({ "tool_use_id": s }))
            .await;
        assert_eq!(
            sl.state().cards.len(),
            0,
            "the second resolved card's basis"
        );
        rig.hook(&live, "Stop", &json!({})).await;
    }
    rig.stop().await;
}

/// PR10b-CL-13, C1-7: a card whose hook was taken in before a `Stop` but committed after it
/// is closed at open (`superseded`, no `ApprovalOpened`, no memory entry): its key answers
/// `card_closed` with no byte. Control: a card taken in after its turn's start stays open and
/// its key is written.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn card_committed_after_later_stop() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "t" }))
        .await;
    let (got, release) = rig.ingest.points.arm_job(rig.next_ordinal(&live));
    let h = card_hook(&rig, &live, "t1");
    let reply = crate::supervisor::tests::support::http::spawn_send(&rig.srv, &h.req(&rig.srv));
    got.await.unwrap();
    // The later `Stop` commits and finishes first; the card's job then commits.
    rig.hook(&live, "Stop", &json!({})).await;
    release.send(()).unwrap();
    assert_eq!(reply.await.unwrap().status, 200);
    let id = ApprovalId(h.emit);
    assert_eq!(
        outcome(&rig, id),
        Some(ApprovalOutcome::Superseded),
        "closed at open"
    );
    assert!(
        !rig.sl(&live).state().cards.contains_key(&id),
        "no memory entry"
    );
    assert_ne!(
        crate::supervisor::send::tests::turn_order::turn(&rig, &live),
        chaldea_core::state::TurnState::AwaitingApproval
    );
    let n = live.child.input().len();
    let r = key(&rig, &live, &["enter"], Some(id)).await;
    assert_eq!(
        (r.0, r.1["code"].clone()),
        (409, json!("card_closed")),
        "{r:?}"
    );
    assert_eq!(live.child.input().len(), n, "no byte");
    // Control: the next turn's card, taken in after its start.
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "u" }))
        .await;
    let h = card_hook(&rig, &live, "t2");
    assert_eq!(rig.post_for(&live, &h).await.status, 200);
    let id = ApprovalId(h.emit);
    assert_eq!(outcome(&rig, id), None, "open in the store");
    let r = key(&rig, &live, &["enter"], Some(id)).await;
    assert_eq!(
        (r.0, r.1["outcome"].clone()),
        (200, json!("written")),
        "{r:?}"
    );
    rig.stop().await;
}

/// PR10b-CL-13: `ApprovalsAllResolved` only when the last open card resolves; one `Stop`
/// supersedes every open card; cards expire at exit and at restart.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cards() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "t" }))
        .await;
    let (a, b) = (card(&rig, &live, "ta").await, card(&rig, &live, "tb").await);
    let causes = |rig: &SRig| {
        rig.of_kind(live.t, "status_changed")
            .into_iter()
            .filter(|p| p["cause"] == json!("approvals_all_resolved"))
            .count()
    };
    rig.hook(&live, "PostToolUse", &json!({ "tool_use_id": "ta" }))
        .await;
    assert_eq!(outcome(&rig, a), Some(ApprovalOutcome::Ran));
    assert_eq!(causes(&rig), 0);
    rig.hook(&live, "PostToolUse", &json!({ "tool_use_id": "tb" }))
        .await;
    assert_eq!(outcome(&rig, b), Some(ApprovalOutcome::Ran));
    assert_eq!(causes(&rig), 1);
    // One `Stop` supersedes two; a resolution after it changes nothing.
    let (c, d) = (card(&rig, &live, "tc").await, card(&rig, &live, "td").await);
    rig.hook(&live, "Stop", &json!({})).await;
    assert_eq!(outcome(&rig, c), Some(ApprovalOutcome::Superseded));
    assert_eq!(outcome(&rig, d), Some(ApprovalOutcome::Superseded));
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "u" }))
        .await;
    let e = card(&rig, &live, "te").await;
    rig.hook(&live, "PostToolUse", &json!({ "tool_use_id": "tc" }))
        .await;
    assert_eq!(outcome(&rig, e), None, "the next turn's card stays open");
    // Exit expires it.
    live.child.exit(chaldea_pty_runtime::ChildExit {
        code: Some(0),
        signal: None,
    });
    rig.until("expired at exit", || {
        outcome(&rig, e) == Some(ApprovalOutcome::Expired)
    })
    .await;
    rig.stop().await;

    // Restart expires the open cards of a launch left running.
    let rig = SRig::new().await;
    let live = rig.claude().await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "t" }))
        .await;
    let f = card(&rig, &live, "tf").await;
    let SRig { rig, .. } = rig;
    let (_, store) = rig.srv.into_store(Duration::from_secs(10)).await;
    drop(rig.sup);
    assert!(crate::supervisor::tests::restart::restart_all(&store) > 0);
    let got = store.read(move |r| r.approval(f)).and_then(|a| a.outcome);
    assert_eq!(got, Some(ApprovalOutcome::Expired));
}

/// PR10b-CL-16: a key whose launch is current and `running` in the store but whose session
/// left its slot (`with_session` → `Gone`) answers `no_live_launch` with zero bytes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn key_gone() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let entry = rig.sup.entry(live.l).unwrap();
    let taken = entry.ops.lock().await.take();
    assert!(taken.is_some());
    let n = live.child.input().len();
    let r = key(&rig, &live, &["escape"], None).await;
    assert_eq!(r.1["code"], json!("no_live_launch"), "{r:?}");
    assert_eq!(live.child.input().len(), n, "no byte");
    drop(taken);
    rig.stop().await;
}

/// PR10b-CL-13: a turn start whose observer finishes after a later card's hook finished
/// leaves that card's basis: the card is open in the store and its key is written.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn card_after_late_start() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let sl = rig.sl(&live);
    let (parked, go, point) = gate_point();
    set(&sl.hooks.finished, point);
    let h = rig.hook_of(&live, "UserPromptSubmit", &json!({ "prompt": "go" }));
    let first = crate::supervisor::tests::support::http::spawn_send(&rig.srv, &h.req(&rig.srv));
    parked.await.unwrap();
    let c = card(&rig, &live, "t1").await;
    go.send(()).unwrap();
    assert_eq!(first.await.unwrap().status, 200);
    assert_eq!(outcome(&rig, c), None, "the card is open");
    let r = key(&rig, &live, &["enter"], Some(c)).await;
    assert_eq!(
        (r.0, r.1["outcome"].clone()),
        (200, json!("written")),
        "{r:?}"
    );
    rig.stop().await;
}

/// PR10b-CL-13: the card key's rule end to end, with cards opened through the hook route.
/// Each case stops the clock before its setup, so no request's deadline passes on a slow host
/// or while another request is parked; its setup's `SessionStart` and each card are taken in
/// with the send worker parked outside the live map.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[allow(
    clippy::too_many_lines,
    reason = "one case per refusal path of send §2.6"
)]
async fn card_key_order() {
    // Written; a second card key to the same card (another `command_id`) is refused.
    let rig = SRig::new().await;
    rig.clock.stop();
    let live = rig.claude().await;
    let c = card(&rig, &live, "t1").await;
    let r = key(&rig, &live, &["down", "down", "enter"], Some(c)).await;
    assert_eq!(
        (r.0, r.1["outcome"].clone()),
        (200, json!("written")),
        "{r:?}"
    );
    let n = live.child.input().len();
    assert!(not_written(&key(&rig, &live, &["enter"], Some(c)).await));
    assert_eq!(live.child.input().len(), n, "no byte");
    // Two deciding tokens, or one before the last: 400.
    for keys in [["enter", "enter"], ["enter", "down"]] {
        let r = key(&rig, &live, &keys, Some(c)).await;
        assert_eq!(
            (r.0, r.1["code"].clone()),
            (400, json!("bad_args")),
            "{keys:?}"
        );
    }
    // A raw key between a card's observation and its card key: refused; a new card: written.
    let c2 = card(&rig, &live, "t2").await;
    assert_eq!(key(&rig, &live, &["escape"], None).await.0, 200);
    assert!(not_written(&key(&rig, &live, &["enter"], Some(c2)).await));
    let c3 = card(&rig, &live, "t3").await;
    assert_eq!(key(&rig, &live, &["enter"], Some(c3)).await.0, 200);
    rig.stop().await;

    // A `Stop` taken in while the card key is parked at its recheck, and at its boundary.
    for point in [ProbePoint::RecheckEntered, ProbePoint::Dispatching] {
        let rig = SRig::new().await;
        rig.clock.stop();
        let live = rig.claude().await;
        let c = card(&rig, &live, "t1").await;
        let probe = rig.probe(&live).await;
        let park = probe.park(point);
        let n = live.child.input().len();
        let args = json!({ "thread_id": live.t, "launch_id": live.l, "keys": ["enter"], "approval_id": c });
        let pending = crate::supervisor::tests::support::http::spawn_send(
            &rig.srv,
            &rig.srv.command(
                "key",
                &rig.owner,
                crate::supervisor::tests::cid(),
                &args.to_string(),
            ),
        );
        let p2 = probe.clone();
        assert!(
            tokio::task::spawn_blocking(move || p2.wait(
                point,
                1,
                Instant::now() + Duration::from_secs(10)
            ))
            .await
            .unwrap()
        );
        rig.hook(&live, "Stop", &json!({})).await;
        drop(park);
        let r = pending.await.unwrap();
        let v: Value = serde_json::from_slice(&r.body).unwrap();
        assert_eq!(
            (r.status, v["code"].clone()),
            (409, json!("key_not_written")),
            "{point:?}"
        );
        assert_eq!(live.child.input().len(), n, "{point:?}: no byte");
        rig.stop().await;
    }

    // A hook's intake unfinished at the effect's start.
    let rig = SRig::new().await;
    rig.clock.stop();
    let live = rig.claude().await;
    let c = card(&rig, &live, "t1").await;
    let (got, release) = rig.ingest.points.arm_intake(rig.next_ordinal(&live));
    let h = rig.hook_of(&live, "Notification", &json!({}));
    let reply = crate::supervisor::tests::support::http::spawn_send(&rig.srv, &h.req(&rig.srv));
    got.await.unwrap();
    assert!(not_written(&key(&rig, &live, &["enter"], Some(c)).await));
    release.send(()).unwrap();
    assert_eq!(reply.await.unwrap().status, 200);
    rig.stop().await;

    // A raw key held in its write when the card's hook is taken in: the card's observation
    // shows a human unit unrecorded, so its card key is refused, also after the raw key
    // completes, until a new card arrives.
    let rig = SRig::new().await;
    rig.clock.stop();
    let live = rig.claude().await;
    let hold = live.child.hold_writes();
    let raw = {
        let args = json!({ "thread_id": live.t, "launch_id": live.l, "keys": ["escape"] });
        crate::supervisor::tests::support::http::spawn_send(
            &rig.srv,
            &rig.srv.command(
                "key",
                &rig.owner,
                crate::supervisor::tests::cid(),
                &args.to_string(),
            ),
        )
    };
    assert!(hold.wait_entered(Instant::now() + Duration::from_secs(10)));
    let c = card(&rig, &live, "t1").await;
    assert!(not_written(&key(&rig, &live, &["enter"], Some(c)).await));
    drop(hold);
    let _ = raw.await;
    rig.until("recorded", || human_writes(&rig, &live).len() == 1)
        .await;
    assert!(not_written(&key(&rig, &live, &["enter"], Some(c)).await));
    let c2 = card(&rig, &live, "t2").await;
    assert_eq!(key(&rig, &live, &["enter"], Some(c2)).await.0, 200);
    rig.stop().await;

    // A card opened by a retried delivery (`intake_reliable: false`).
    let rig = SRig::new().await;
    rig.clock.stop();
    let live = rig.claude().await;
    let h = rig
        .hook_of(
            &live,
            "PermissionRequest",
            &json!({ "tool_name": "Bash", "tool_input": {}, "tool_use_id": "t1" }),
        )
        .attempt(Some("2"));
    assert_eq!(rig.post(&h).await.status, 200);
    assert!(not_written(
        &key(&rig, &live, &["enter"], Some(ApprovalId(h.emit))).await
    ));
    // A closed card: card_closed.
    rig.hook(&live, "Stop", &json!({})).await;
    let r = key(&rig, &live, &["enter"], Some(ApprovalId(h.emit))).await;
    assert_eq!((r.0, r.1["code"].clone()), (409, json!("card_closed")));
    rig.stop().await;
}

/// PR10b-CL-16: `key`'s answers: `pending` when its unit is permitted and has no record in
/// time, `key_not_written` when the writer never reached it, after a DECCKM change, or when
/// the session was busy.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn key_outcomes() {
    // Pending: held in its write.
    let rig = SRig::new().await;
    rig.clock.resume();
    let live = rig.claude().await;
    let hold = live.child.hold_writes();
    let r = key(&rig, &live, &["escape"], None).await;
    assert_eq!(
        (r.0, r.1["outcome"].clone()),
        (200, json!("pending")),
        "{r:?}"
    );
    assert!(r.1["bytes_written"].is_null());
    drop(hold);
    rig.until("recorded later", || human_writes(&rig, &live).len() == 1)
        .await;
    rig.stop().await;

    // Never reached: queued behind a held unit, cancelled.
    let rig = SRig::new().await;
    rig.clock.resume();
    let live = rig.claude().await;
    let hold = live.child.hold_writes();
    let far = rig.sup.real(rig.sup.now() + Duration::from_secs(60));
    human_unit(&rig, &live, WriteOrigin::Attach, Guard::until(far)).await;
    assert!(hold.wait_entered(Instant::now() + Duration::from_secs(10)));
    let r = key(&rig, &live, &["escape"], None).await;
    assert!(not_written(&r), "{r:?}");
    drop(hold);
    rig.stop().await;

    // DECCKM toggled between the encode and the writer reaching the unit (queued behind a
    // held input unit): the recheck refuses it.
    let rig = SRig::new().await;
    rig.clock.resume();
    let live = rig.claude().await;
    let hold = live.child.hold_writes();
    let _busy = rig.send(&live, "busy").await;
    assert!(hold.wait_entered(Instant::now() + Duration::from_secs(10)));
    let c = card(&rig, &live, "t1").await;
    let before = rig.modes(&live).await.unwrap();
    let args = json!({ "thread_id": live.t, "launch_id": live.l, "keys": ["up", "enter"], "approval_id": c });
    let pending = crate::supervisor::tests::support::http::spawn_send(
        &rig.srv,
        &rig.srv.command(
            "key",
            &rig.owner,
            crate::supervisor::tests::cid(),
            &args.to_string(),
        ),
    );
    let sl = rig.sl(&live);
    rig.until("the key unit was submitted", || {
        sl.state().human_unsettled == 1
    })
    .await;
    live.child.emit(b"\x1b[?1h");
    rig.until_async("DECCKM on", || async {
        rig.modes(&live).await.is_some_and(|m| m != before)
    })
    .await;
    drop(hold);
    let r = pending.await.unwrap();
    let v: Value = serde_json::from_slice(&r.body).unwrap();
    assert_eq!(
        (r.status, v["code"].clone()),
        (409, json!("key_not_written"))
    );
    assert!(
        live.child.input().ends_with(b"\x1b[201~\r"),
        "no card key byte"
    );
    rig.stop().await;

    // DECCKM toggled while the writer holds the key unit at its dispatch boundary: the mode
    // word waits for the queue lock, so the key is written in the form it was checked
    // against, before the change.
    let rig = SRig::new().await;
    rig.clock.resume();
    let live = rig.claude().await;
    let rx = rig.watch(&live).await;
    let probe = rig.probe(&live).await;
    let parsed = probe.count(ProbePoint::PieceParsing);
    let park = probe.park(ProbePoint::Dispatching);
    let args = json!({ "thread_id": live.t, "launch_id": live.l, "keys": ["up"] });
    let pending = crate::supervisor::tests::support::http::spawn_send(
        &rig.srv,
        &rig.srv.command(
            "key",
            &rig.owner,
            crate::supervisor::tests::cid(),
            &args.to_string(),
        ),
    );
    let p2 = probe.clone();
    assert!(
        tokio::task::spawn_blocking(move || p2.wait(
            ProbePoint::Dispatching,
            1,
            Instant::now() + Duration::from_secs(10)
        ))
        .await
        .unwrap()
    );
    live.child.emit(b"\x1b[?1h");
    let p3 = probe.clone();
    assert!(
        tokio::task::spawn_blocking(move || p3.wait(
            ProbePoint::PieceParsing,
            parsed + 1,
            Instant::now() + Duration::from_secs(10)
        ))
        .await
        .unwrap()
    );
    // Not delivered while the writer holds the queue lock (the drain waits for it).
    assert!(
        tokio::task::block_in_place(|| rx.recv_timeout(Duration::from_millis(500))).is_err(),
        "the mode change waits for the permission"
    );
    drop(park);
    let r = pending.await.unwrap();
    let v: Value = serde_json::from_slice(&r.body).unwrap();
    assert_eq!((r.status, v["outcome"].clone()), (200, json!("written")));
    assert_eq!(
        live.child.input(),
        b"\x1b[A",
        "the CSI form checked against"
    );
    SRig::delivered(&rx, b"\x1b[?1h").await;
    rig.stop().await;

    // Busy: the op lock held past the effect's wait.
    let rig = SRig::new().await;
    rig.clock.resume();
    let live = rig.claude().await;
    let entry = rig.sup.entry(live.l).unwrap();
    let g = entry.ops.clone().lock_owned().await;
    let r = key(&rig, &live, &["escape"], None).await;
    assert!(not_written(&r), "{r:?}");
    drop(g);
    rig.stop().await;
}

/// PR10b-CL-3: a human unit submitted after the worker sampled the session for the open job,
/// still unrecorded when the job runs, keeps the input `queued` (the job decides on
/// `human_unsettled` too), with none of its bytes written.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn open_waits_for_human() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let sl = rig.sl(&live);
    let hold = live.child.hold_writes();
    let (entered, go, point) = gate_point();
    set(&sl.hooks.open_job, point);
    let id = rig.send(&live, "after-key").await;
    entered.await.unwrap();
    let far = rig.sup.real(rig.sup.now() + Duration::from_secs(60));
    human_unit(&rig, &live, WriteOrigin::Key, Guard::until(far)).await;
    assert!(hold.wait_entered(Instant::now() + Duration::from_secs(10)));
    assert_eq!(sl.state().human_unsettled, 1);
    go.send(()).unwrap();
    rig.pass(&live).await;
    assert_eq!(rig.input(id).state, InputState::Queued);
    drop(hold);
    rig.until("the key recorded", || human_writes(&rig, &live).len() == 1)
        .await;
    rig.pass(&live).await;
    assert_eq!(
        rig.input(id).state,
        InputState::Queued,
        "the key closed the gate"
    );
    assert!(!live.child.input().ends_with(b"after-key\x1b[201~\r"));
    rig.stop().await;
}

/// PR10b-CL-3: a human unit registered while the open job runs, after the job's first check
/// of the human units and before its read, keeps the input `queued`: the job's decision
/// checks again, after its last read, under the state the registration takes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn open_rechecks_human() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let sl = rig.sl(&live);
    let hold = live.child.hold_writes();
    let (entered, go, point) = gate_point();
    set(&sl.hooks.open_after_flags, point);
    let id = rig.send(&live, "after-key").await;
    entered.await.unwrap();
    let far = rig.sup.real(rig.sup.now() + Duration::from_secs(60));
    human_unit(&rig, &live, WriteOrigin::Key, Guard::until(far)).await;
    assert!(hold.wait_entered(Instant::now() + Duration::from_secs(10)));
    assert_eq!(sl.state().human_unsettled, 1);
    go.send(()).unwrap();
    rig.pass(&live).await;
    assert_eq!(rig.input(id).state, InputState::Queued);
    drop(hold);
    rig.until("the key recorded", || human_writes(&rig, &live).len() == 1)
        .await;
    rig.pass(&live).await;
    assert_eq!(rig.input(id).state, InputState::Queued);
    assert!(!live.child.input().ends_with(b"after-key\x1b[201~\r"));
    rig.stop().await;
}

/// PR10b-CL-16: a key unit held at its dispatch boundary (the queue lock held) past the
/// report's deadline answers `pending` without waiting for the queue lock; released after
/// its dispatch deadline, it is refused with nothing written.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn key_past_deadline_at_boundary() {
    let rig = SRig::new().await;
    rig.clock.resume();
    let live = rig.claude().await;
    let probe = rig.probe(&live).await;
    let park = probe.park(ProbePoint::Dispatching);
    let args = json!({ "thread_id": live.t, "launch_id": live.l, "keys": ["escape"] });
    let pending = crate::supervisor::tests::support::http::spawn_send(
        &rig.srv,
        &rig.srv.command(
            "key",
            &rig.owner,
            crate::supervisor::tests::cid(),
            &args.to_string(),
        ),
    );
    // The report's wait is real time (`KEY_WAIT` + `READ_WAIT`); the answer comes while the
    // writer still holds the queue lock.
    rig.until("answered while parked", || pending.is_finished())
        .await;
    let r = pending.await.unwrap();
    let v: Value = serde_json::from_slice(&r.body).unwrap();
    assert_eq!((r.status, v["outcome"].clone()), (200, json!("pending")));
    // Released past its dispatch deadline: the writer refuses it, nothing written.
    drop(park);
    let sl = rig.sl(&live);
    rig.until("settled", || sl.state().human_unsettled == 0)
        .await;
    assert!(human_writes(&rig, &live).is_empty());
    assert!(live.child.input().is_empty());
    rig.stop().await;
}

/// SF-2: `same_turn_evidence`'s raw-key branch with the second `Stop` taken in while the PTY
/// writer is parked at its dispatch boundary (its queue lock held): the `Stop` has its facts,
/// so its mark settles, and the queued input is sent after `SETTLE`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn same_turn_evidence_beside_parked_writer() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    rig.clock.stop();
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "turn" }))
        .await;
    assert_eq!(key(&rig, &live, &["escape"], None).await.0, 200);
    rig.until("recorded", || human_writes(&rig, &live).len() == 1)
        .await;
    rig.hook(&live, "Stop", &json!({})).await;
    rig.clock.advance(SETTLE);
    rig.pass(&live).await;
    let id = rig.send(&live, "after").await;
    rig.pass(&live).await;
    assert_eq!(rig.input(id).state, InputState::Queued, "same turn");
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "next" }))
        .await;
    // The first `Stop` may have settled already; the target is one more.
    let n0 = super::evidence::count(&rig, &live, "stop_settled");
    let ord = rig.next_ordinal(&live);
    let (r, done) = rig
        .worker_parked(&live, async {
            let (park, done) = rig.writer_q_held(&live).await;
            let r = rig.post(&rig.hook_of(&live, "Stop", &json!({}))).await;
            drop(park);
            (r, done)
        })
        .await;
    assert_eq!(r.status, 200, "{r:?}");
    let sl = rig.sl(&live);
    rig.until("the Stop's mark", || sl.state().log.0.contains_key(&ord))
        .await;
    assert!(
        matches!(
            sl.state().log.0.get(&ord),
            Some((crate::hook::TurnMark::End { settle: true }, _))
        ),
        "{:?}",
        sl.state().log.0
    );
    rig.until("the parked unit was written", || {
        done.load(Ordering::SeqCst)
    })
    .await;
    rig.clock.advance(SETTLE);
    let end = Instant::now() + Duration::from_secs(10);
    while super::evidence::count(&rig, &live, "stop_settled") < n0 + 1 {
        assert!(Instant::now() < end, "the second Stop settled");
        rig.pass(&live).await;
    }
    rig.until_input(id, InputState::Sent).await;
    rig.stop().await;
}

/// The gate's decision for a bracketed-paste input of `live` now, from the store's rows with
/// DECSET 2004 on and nothing else in flight.
fn gate_now(rig: &SRig, live: &Live) -> chaldea_core::input::GateDecision {
    let (t, l) = (rig.thread(live.t), rig.launch(live.l));
    chaldea_core::input::gate(&chaldea_core::input::GateView {
        bound: l.session_id.is_some(),
        process: t.state.process,
        turn: t.state.turn,
        readiness: l.readiness,
        last_write: l.last_write_seq,
        last_human_write: l.last_human_write_seq,
        last_turn_start: l.last_turn_start_seq,
        in_flight: false,
        needs_bracketed_paste: true,
        bracketed_paste_on: true,
    })
}

/// `last_started` of `live`'s session now.
fn last_started(rig: &SRig, live: &Live) -> [u64; 3] {
    rig.sup
        .entry(live.l)
        .unwrap()
        .published()
        .unwrap()
        .observer
        .last_started_each()
}

/// CR-8 (the open job's mask): on (Claude, macOS), an attach write started after the binding
/// `SessionStart`'s intake facts and recorded before its job commits leaves the projection
/// open (the `human_write` precedes the evidence) with no human unit unsettled; the open job
/// still keeps the send `queued` with zero bytes, since `Human` is in the stored mask and its
/// position is above the basis.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn human_after_intake_before_commit() {
    use chaldea_pty_runtime::OriginClass;
    let rig = SRig::new().await;
    let (live, _) = rig.spawn(chaldea_core::ids::Agent::Claude, None).await;
    rig.paste(&live, true).await;
    let sl = rig.sl(&live);
    let (sampled_tx, sampled) = tokio::sync::oneshot::channel();
    let (go, wait) = std::sync::mpsc::channel::<()>();
    *crate::supervisor::send::lock(&sl.hooks.sampled) = Some(Box::new(move |_| {
        let _ = sampled_tx.send(());
        let _ = wait.recv_timeout(Duration::from_secs(30));
    }));
    let h = rig.hook_of(&live, "SessionStart", &json!({}));
    let reply = crate::supervisor::tests::support::http::spawn_send(&rig.srv, &h.req(&rig.srv));
    sampled.await.unwrap();
    let (recorded_tx, recorded) = tokio::sync::oneshot::channel();
    set(&sl.hooks.after_human_record, move || {
        let _ = recorded_tx.send(());
    });
    let report = rig.attach(&live, b"typed").await;
    recorded.await.unwrap();
    let _ = report.await;
    assert_eq!(human_writes(&rig, &live), ["attach"]);
    go.send(()).unwrap();
    assert_eq!(reply.await.unwrap().status, 200);
    let basis = rig
        .launch(live.l)
        .write_basis
        .expect("session_start evidence");
    assert_eq!(
        gate_now(&rig, &live),
        chaldea_core::input::GateDecision::Open,
        "the human write precedes the evidence"
    );
    assert_eq!(sl.state().human_unsettled, 0);
    assert!(
        last_started(&rig, &live)[OriginClass::Human.index()] > basis.position,
        "{basis:?}"
    );
    super::gate::stays_queued(&rig, &live, "a human write after the intake").await;
    rig.stop().await;
}

/// CR-12 (the late trust-key record, a limit): the trust prompt's key is written before the
/// binding `SessionStart`'s intake, and its `human_write` commits after `readiness_observed`.
/// The send stays `queued` (`WriteAfterEvidence`); after `ready` it is written, and the
/// matching hook leaves it `unconfirmed` (the key competes with the turn).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn trust_key_recorded_after_session_start() {
    use chaldea_core::input::{GateClosedReason, GateDecision};
    let rig = SRig::new().await;
    let (live, _) = rig.spawn(chaldea_core::ids::Agent::Claude, None).await;
    rig.paste(&live, true).await;
    let sl = rig.sl(&live);
    let (entered, go, point) = gate_point();
    set(&sl.hooks.record_job, point);
    let at = live.child.input().len();
    let rest = async {
        rig.until("the key's bytes at the child", || {
            live.child.input().len() > at
        })
        .await;
        entered.await.unwrap();
        rig.hook(&live, "SessionStart", &json!({})).await;
        assert!(
            rig.launch(live.l).readiness.is_some(),
            "session_start evidence"
        );
        assert!(
            human_writes(&rig, &live).is_empty(),
            "the key not yet recorded"
        );
        go.send(()).unwrap();
    };
    let (k, ()) = tokio::join!(key(&rig, &live, &["enter"], None), rest);
    assert_eq!(k.0, 200, "{k:?}");
    assert_eq!(k.1["outcome"], json!("written"), "{k:?}");
    assert_eq!(human_writes(&rig, &live), ["key"]);
    assert_eq!(
        gate_now(&rig, &live),
        GateDecision::Closed(GateClosedReason::WriteAfterEvidence)
    );
    let id = rig.send(&live, "first").await;
    rig.pass(&live).await;
    rig.pass(&live).await;
    assert_eq!(rig.input(id).state, InputState::Queued);
    rig.cmd_ok("ready", &json!({ "thread_id": live.t }), 200)
        .await;
    rig.until_input(id, InputState::Sent).await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "first" }))
        .await;
    assert_eq!(rig.input(id).state, InputState::Unconfirmed);
    rig.stop().await;
}

/// CR-8 (the intake point): on (Claude, macOS), an attach write started after the binding
/// `SessionStart`'s fence advance and before its counter read, recorded before its job, with
/// a reply after it: the basis is the cutoff read before the fence advance, so the attach is
/// above it and the send stays `queued`. The child's whole input is the attach and the reply:
/// no prompt byte and no paste marker.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn human_after_fence_before_read() {
    use crate::supervisor::live::LaunchObservation;
    let rig = SRig::new().await;
    let (live, _) = rig.spawn(chaldea_core::ids::Agent::Claude, None).await;
    rig.paste(&live, true).await;
    assert!(live.child.input().is_empty());
    let sl = rig.sl(&live);
    let fence = sl.fence.load(Ordering::SeqCst);
    let (parked_tx, parked) = tokio::sync::oneshot::channel();
    let (go, wait) = std::sync::mpsc::channel::<()>();
    *crate::supervisor::send::lock(&sl.hooks.observe) = Some(Box::new(move |e, f| {
        let _ = parked_tx.send(());
        let _ = wait.recv_timeout(Duration::from_secs(30));
        let o: LaunchObservation = e.observe(f);
        o
    }));
    let h = rig.hook_of(&live, "SessionStart", &json!({}));
    let reply = crate::supervisor::tests::support::http::spawn_send(&rig.srv, &h.req(&rig.srv));
    parked.await.unwrap();
    assert_ne!(
        sl.fence.load(Ordering::SeqCst),
        fence,
        "parked after the fence advance"
    );
    let report = rig.attach(&live, b"draft").await;
    let _ = report.await;
    assert_eq!(human_writes(&rig, &live), ["attach"]);
    go.send(()).unwrap();
    assert_eq!(reply.await.unwrap().status, 200);
    let basis = rig
        .launch(live.l)
        .write_basis
        .expect("session_start evidence");
    assert_eq!(
        gate_now(&rig, &live),
        chaldea_core::input::GateDecision::Open,
        "the human write precedes the evidence"
    );
    live.child.emit(b"\x1b[c");
    rig.until("the reply was written", || live.child.input().len() > 5)
        .await;
    let id = rig.send(&live, "P").await;
    rig.pass(&live).await;
    rig.pass(&live).await;
    assert_eq!(
        String::from_utf8_lossy(&live.child.input()),
        "draft\x1b[?6c",
        "the whole input"
    );
    assert_eq!(rig.input(id).state, InputState::Queued);
    assert!(
        last_started(&rig, &live)[chaldea_pty_runtime::OriginClass::Human.index()] > basis.position,
        "{basis:?}"
    );
    rig.stop().await;
}
