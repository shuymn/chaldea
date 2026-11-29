//! The gate at the open job and the writer's checks before the first permission.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chaldea_core::adapter::{HostOs, ReadinessMode};
use chaldea_core::ids::{Agent, InputId};
use chaldea_core::input::InputState;
use chaldea_pty_runtime::fake::ProbePoint;
use chaldea_pty_runtime::{Guard, Refusal, WriteOrigin, WriteOutcome, WriteRecord, WriteUnit};
use serde_json::json;

use super::{Live, PASTE_OFF, PASTE_ON, SRig};
use crate::supervisor::lock;

/// Sets a test point of the launch's send side, marked running while it runs (see
/// [`super::Running`]).
pub(crate) fn set(
    slot: &Mutex<Option<Box<dyn FnOnce() + Send>>>,
    f: impl FnOnce() + Send + 'static,
) {
    let running = super::Running::of(slot);
    *lock(slot) = Some(Box::new(move || {
        let _running = running.enter();
        f();
    }));
}

/// Blocks a test point until released: `entered` hears it was reached, `go` releases it
/// (or 30 s pass).
pub(crate) fn gate_point() -> (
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

/// The gate's decision for a bracketed-paste input of `live` now, from the store's rows with
/// DECSET 2004 on and nothing else in flight.
pub(crate) fn gate_now(rig: &SRig, live: &Live) -> chaldea_core::input::GateDecision {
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

/// Two of the three rows that count VT replies against a basis, one per agent
/// (`docs/design/claude-replies.md` §2.1).
pub(crate) const REPLY_COUNTING_CASES: [(HostOs, Agent); 2] = [
    (HostOs::Macos, Agent::Codex),
    (HostOs::Windows, Agent::Claude),
];

/// The queries Claude Code 2.1.332 sends after its `SessionStart` hook: kitty keyboard
/// (`CSI ? u`) and DA1 (`CSI c`).
pub(crate) const CLAUDE_QUERIES: &[u8] = b"\x1b[?u\x1b[c";

/// Whether `input` holds the responder's kitty and DA1 replies.
fn replied_bytes(input: &[u8]) -> bool {
    [b"\x1b[?0u".as_slice(), b"\x1b[?6c"]
        .iter()
        .all(|r| input.windows(r.len()).any(|w| w == *r))
}

/// Whether the child's input holds the responder's kitty and DA1 replies.
pub(crate) fn claude_replied(live: &Live) -> bool {
    replied_bytes(&live.child.input())
}

/// How many paste starts the child's input holds.
fn pastes(live: &Live) -> usize {
    live.child
        .input()
        .windows(6)
        .filter(|w| *w == b"\x1b[200~")
        .count()
}

/// The input units' records in `live`'s writer log.
async fn input_records(rig: &SRig, live: &Live) -> Vec<WriteRecord> {
    let e = rig.sup.entry(live.l).unwrap();
    let all = e
        .with_session(&rig.sup, rig.sup.now() + Duration::from_secs(5), |s| {
            s.writes_after(0)
        })
        .await
        .unwrap()
        .unwrap();
    all.into_iter()
        .filter(|r| matches!(r.origin, WriteOrigin::Input { .. }))
        .collect()
}

/// The launch's one input record is `NotStarted(WriteSinceBasis)`.
async fn assert_since_basis(rig: &SRig, live: &Live, what: &str) {
    let r = input_records(rig, live).await;
    assert_eq!(r.len(), 1, "{what}: {r:?}");
    assert!(
        matches!(
            r[0].outcome,
            WriteOutcome::NotStarted(Refusal::WriteSinceBasis { .. })
        ),
        "{what}: {:?}",
        r[0].outcome
    );
}

/// Whether the child's input holds `text`'s bytes.
fn wrote(live: &Live, text: &str) -> bool {
    live.child
        .input()
        .windows(text.len())
        .any(|w| w == text.as_bytes())
}

/// A send that must stay `queued` with nothing written to the child while it does, after two
/// passes.
pub(crate) async fn stays_queued(rig: &SRig, live: &Live, what: &str) -> InputId {
    let before = live.child.input();
    let id = rig.send(live, "probe-text").await;
    rig.pass(live).await;
    rig.pass(live).await;
    assert_eq!(rig.input(id).state, InputState::Queued, "{what}");
    // The whole stream: no paste marker, no prefix of the text, no submit.
    assert_eq!(live.child.input(), before, "{what}: no byte");
    id
}

/// Waits on a blocking thread until the probe saw the `n`-th `p`.
async fn reached(rig: &SRig, live: &Live, p: ProbePoint, n: u64) {
    let probe = rig.probe(live).await;
    let ok = tokio::task::spawn_blocking(move || {
        probe.wait(p, n, Instant::now() + Duration::from_secs(10))
    })
    .await
    .unwrap();
    assert!(ok, "{p:?} #{n} reached");
}

/// PR10b-CL-3: from an open baseline, each missing gate condition alone keeps the input
/// `queued` with zero bytes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_condition_alone() {
    // The baseline opens.
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let id = rig.send(&live, "baseline").await;
    rig.until_input(id, InputState::Sent).await;
    rig.stop().await;

    // No evidence (Codex binds without any).
    let rig = SRig::new().await;
    let (live, _) = rig.spawn(Agent::Codex, None).await;
    rig.paste(&live, true).await;
    rig.hook(&live, "SessionStart", &json!({})).await;
    stays_queued(&rig, &live, "no evidence").await;
    rig.stop().await;

    // A human write after the evidence (a raw key).
    let rig = SRig::new().await;
    let live = rig.claude().await;
    rig.cmd_ok(
        "key",
        &json!({ "thread_id": live.t, "launch_id": live.l, "keys": ["escape"] }),
        200,
    )
    .await;
    stays_queued(&rig, &live, "human write after evidence").await;
    rig.stop().await;

    // A `Stop` inside the settle interval: the turn is unknown.
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let p1 = rig.send(&live, "p1").await;
    rig.until_input(p1, InputState::Sent).await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "p1" }))
        .await;
    rig.hook(&live, "Stop", &json!({})).await;
    stays_queued(&rig, &live, "stop inside the settle interval").await;
    rig.stop().await;

    // An interrupt (Codex).
    let rig = SRig::new().await;
    let live = rig.bound(Agent::Codex).await;
    rig.hook(&live, "Interrupt", &json!({})).await;
    stays_queued(&rig, &live, "interrupt").await;
    rig.stop().await;

    // DECSET 2004 off.
    let rig = SRig::new().await;
    let live = rig.claude().await;
    rig.paste(&live, false).await;
    stays_queued(&rig, &live, "2004 off").await;
    rig.stop().await;

    // Unbound.
    let rig = SRig::new().await;
    let (live, _) = rig.spawn(Agent::Claude, None).await;
    rig.paste(&live, true).await;
    stays_queued(&rig, &live, "unbound").await;
    rig.stop().await;

    // `OwnerOnly` without `ready`: the binding records no evidence.
    let rig = SRig::with(|c| c.readiness_mode = Some(ReadinessMode::OwnerOnly)).await;
    let (live, _) = rig.spawn(Agent::Claude, None).await;
    rig.paste(&live, true).await;
    rig.hook(&live, "SessionStart", &json!({})).await;
    assert!(rig.launch(live.l).readiness.is_none());
    let id = stays_queued(&rig, &live, "owner only").await;
    rig.cmd_ok("ready", &json!({ "thread_id": live.t }), 200)
        .await;
    rig.until_input(id, InputState::Sent).await;
    rig.stop().await;

    // A counted write after the basis with no event (a VT reply, on the rows that count
    // replies).
    for (host, agent) in REPLY_COUNTING_CASES {
        let rig = SRig::on(host, |_| {}).await;
        let live = rig.bound(agent).await;
        live.child.emit(b"\x1b[6n");
        rig.until("the reply was written", || !live.child.input().is_empty())
            .await;
        stays_queued(
            &rig,
            &live,
            &format!("reply after the basis, {agent:?} {host:?}"),
        )
        .await;
        rig.stop().await;
    }

    // An unsettled human unit (an attach unit parked before its first permission, so no
    // human write has started).
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let park = rig.probe(&live).await.park(ProbePoint::Dispatching);
    let _report = rig.attach(&live, b"typed").await;
    reached(&rig, &live, ProbePoint::Dispatching, 1).await;
    stays_queued(&rig, &live, "unsettled human unit").await;
    drop(park);
    rig.stop().await;

    // A running input unit (held in its write).
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let hold = live.child.hold_writes();
    let first = rig.send(&live, "first").await;
    assert!(hold.wait_entered(Instant::now() + Duration::from_secs(10)));
    assert!(rig.sl(&live).state().running.is_some());
    stays_queued(&rig, &live, "running input unit").await;
    drop(hold);
    rig.until_input(first, InputState::Sent).await;
    rig.stop().await;

    // An unfinished hook intake (a hook held after its intake, before its job).
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let (got, release) = rig.ingest.points.arm_intake(rig.next_ordinal(&live));
    let h = rig.hook_of(&live, "Notification", &json!({}));
    let reply = crate::supervisor::tests::support::http::spawn_send(&rig.srv, &h.req(&rig.srv));
    got.await.unwrap();
    let id = stays_queued(&rig, &live, "unfinished intake").await;
    release.send(()).unwrap();
    assert_eq!(reply.await.unwrap().status, 200);
    rig.until_input(id, InputState::Sent).await;
    rig.stop().await;
}

/// PR10b-CL-5: a hook taken in before the unit's first permission refuses it `FenceMoved`
/// with zero bytes (`cancelled`); one taken in after the permission does not.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fence() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let probe = rig.probe(&live).await;
    let park = probe.park(ProbePoint::Dispatching);
    let id = rig.send(&live, "fenced").await;
    reached(&rig, &live, ProbePoint::Dispatching, 1).await;
    // The card's hook is taken in and committed while the writer holds the queue lock.
    rig.hook(
        &live,
        "PermissionRequest",
        &json!({ "tool_name": "Bash", "tool_input": {}, "tool_use_id": "t1" }),
    )
    .await;
    drop(park);
    rig.until_input(id, InputState::Cancelled).await;
    assert!(live.child.input().is_empty(), "zero bytes");
    rig.stop().await;

    // Taken in after the permission: written.
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let probe = rig.probe(&live).await;
    let park = probe.park(ProbePoint::Permitted);
    let id = rig.send(&live, "permitted").await;
    reached(&rig, &live, ProbePoint::Permitted, 1).await;
    rig.hook(&live, "Notification", &json!({})).await;
    drop(park);
    rig.until_input(id, InputState::Sent).await;
    assert!(wrote(&live, "permitted"));
    rig.stop().await;
}

/// PR10b-CL-5: between the open job and the unit's first permission, a counted write after
/// the basis refuses it `WriteSinceBasis` and a 2004 toggle `BracketedPasteChanged`; a
/// DECCKM-only change does not refuse it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn writer_checks() {
    // A DSR answered after the open job, before the unit dequeues (the rows that count
    // replies): refused `WriteSinceBasis`, the reply's bytes the only ones written.
    for (host, agent) in REPLY_COUNTING_CASES {
        let what = format!("{agent:?} {host:?}");
        let rig = SRig::on(host, |_| {}).await;
        let live = rig.bound(agent).await;
        let child = live.child.clone();
        let at = child.input().len();
        set(&rig.sl(&live).hooks.before_submit, move || {
            child.emit(b"\x1b[6n");
            let end = Instant::now() + Duration::from_secs(10);
            while child.input().len() == at {
                assert!(Instant::now() < end, "the reply was written");
                std::thread::yield_now();
            }
        });
        let id = rig.send(&live, "after-reply").await;
        rig.until_input(id, InputState::Cancelled).await;
        assert_eq!(live.child.input()[at..], *b"\x1b[1;1R", "{what}");
        assert_since_basis(&rig, &live, &what).await;
        rig.stop().await;
    }

    // 2004 toggled between the open job and the submit.
    for (bytes, want) in [
        ([PASTE_OFF, PASTE_ON].concat(), InputState::Cancelled),
        (b"\x1b[?1h".to_vec(), InputState::Sent),
    ] {
        let rig = SRig::new().await;
        let live = rig.claude().await;
        let child = live.child.clone();
        let entry = rig.sup.entry(live.l).unwrap();
        let before = rig.modes(&live).await.unwrap();
        set(&rig.sl(&live).hooks.before_submit, move || {
            child.emit(&bytes);
            let end = Instant::now() + Duration::from_secs(10);
            loop {
                let now = entry
                    .ops
                    .try_lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|s| s.modes()));
                if now.is_some_and(|m| m != before) {
                    break;
                }
                assert!(Instant::now() < end, "the modes changed");
                std::thread::yield_now();
            }
        });
        let id = rig.send(&live, "mode-text").await;
        rig.until_input(id, want).await;
        assert_eq!(wrote(&live, "mode-text"), want == InputState::Sent);
        rig.stop().await;
    }
}

/// PR10b-CL-5 (SB1): after a zero-byte attempt the next input opens when the gate otherwise
/// holds, and stays `queued` when a reply made the basis stale (the rows that count replies).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn zero_byte_attempt() {
    let cases = [(HostOs::Macos, Agent::Claude, false)]
        .into_iter()
        .chain(REPLY_COUNTING_CASES.map(|(host, agent)| (host, agent, true)));
    for (host, agent, stale) in cases {
        let what = format!("{agent:?} {host:?} stale: {stale}");
        let rig = SRig::on(host, |_| {}).await;
        let live = rig.bound(agent).await;
        let probe = rig.probe(&live).await;
        let n = probe.count(ProbePoint::Dispatching);
        let park = probe.park(ProbePoint::Dispatching);
        let a = rig.send(&live, "a-text").await;
        reached(&rig, &live, ProbePoint::Dispatching, n + 1).await;
        rig.hook(&live, "Notification", &json!({})).await;
        drop(park);
        rig.until_input(a, InputState::Cancelled).await;
        if stale {
            live.child.emit(b"\x1b[6n");
            rig.until("the reply was written", || !live.child.input().is_empty())
                .await;
            stays_queued(&rig, &live, &what).await;
        } else {
            let b = rig.send(&live, "b-text").await;
            rig.until_input(b, InputState::Sent).await;
            assert!(wrote(&live, "b-text"), "{what}");
        }
        rig.stop().await;
    }
}

/// PR10b-CL-5: the drain publishes a mode change under the queue lock, so one that arrives
/// while the writer holds a unit at its dispatch boundary is ordered after the unit's first
/// permission: the unit is written in the mode it was checked against, and the change is
/// delivered after it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn modes_at_dispatch() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let rx = rig.watch(&live).await;
    let probe = rig.probe(&live).await;
    let parsed = probe.count(ProbePoint::PieceParsing);
    let park = probe.park(ProbePoint::Dispatching);
    let id = rig.send(&live, "日本語😀").await;
    reached(&rig, &live, ProbePoint::Dispatching, 1).await;
    live.child.emit(PASTE_OFF);
    // The drain holds the piece (its mode word waits for the queue lock).
    reached(&rig, &live, ProbePoint::PieceParsing, parsed + 1).await;
    // Not delivered while the writer holds the queue lock (the drain waits for it).
    assert!(
        tokio::task::block_in_place(|| rx.recv_timeout(Duration::from_millis(500))).is_err(),
        "the mode change waits for the permission"
    );
    drop(park);
    rig.until_input(id, InputState::Sent).await;
    assert!(
        live.child.input().starts_with(b"\x1b[200~"),
        "written as a paste"
    );
    SRig::delivered(&rx, PASTE_OFF).await;
    rig.stop().await;
}

/// CR-6: a (Claude, macOS) launch's kitty and DA1 replies written
/// after its `SessionStart` basis leave the next send open: written, then `acked`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn claude_replies_after_basis() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    live.child.emit(CLAUDE_QUERIES);
    rig.until("both replies were written", || claude_replied(&live))
        .await;
    let id = rig.send(&live, "hello").await;
    rig.pass(&live).await;
    rig.pass(&live).await;
    assert_ne!(rig.input(id).state, InputState::Queued, "opened");
    rig.until_input(id, InputState::Sent).await;
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "hello" }))
        .await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    rig.stop().await;
}

/// CR-7: `spawn --prompt` on (Claude, macOS) whose kitty and DA1
/// replies start between the open job and the unit's first permission: the unit is written
/// once and the hook acks it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn claude_replies_before_dispatch() {
    let rig = SRig::new().await;
    let (live, v) = rig.spawn(Agent::Claude, Some("hello")).await;
    let id: InputId = serde_json::from_value(v["input_id"].clone()).unwrap();
    let child = live.child.clone();
    set(&rig.sl(&live).hooks.before_submit, move || {
        child.emit(CLAUDE_QUERIES);
        let end = Instant::now() + Duration::from_secs(10);
        while !replied_bytes(&child.input()) {
            assert!(Instant::now() < end, "the replies were written");
            std::thread::yield_now();
        }
    });
    rig.paste(&live, true).await;
    rig.hook(&live, "SessionStart", &json!({})).await;
    rig.until_input(id, InputState::Sent).await;
    assert_eq!(pastes(&live), 1, "one dispatch");
    rig.hook(&live, "UserPromptSubmit", &json!({ "prompt": "hello" }))
        .await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    rig.stop().await;
}

/// CR-8 (writer): on (Claude, macOS) a `Key` unit permitted between the open job and the
/// input unit's first permission refuses the input `WriteSinceBasis` (`cancelled`); the
/// child's input since the open is the key's bytes alone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn claude_human_before_dispatch() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let sl = rig.sl(&live);
    let probe = rig.probe(&live).await;
    let n = probe.count(ProbePoint::Permitted);
    let entry = rig.sup.entry(live.l).unwrap();
    let far = rig.sup.real(rig.sup.now() + Duration::from_secs(60));
    let at = live.child.input().len();
    let me = sl.clone();
    set(&sl.hooks.before_submit, move || {
        let end = Instant::now() + Duration::from_secs(10);
        loop {
            if let Ok(g) = entry.ops.try_lock()
                && let Some(s) = g.as_ref()
            {
                me.submit_human(
                    s,
                    WriteUnit::bytes(WriteOrigin::Key, b"k".to_vec()),
                    Guard::until(far),
                    None,
                )
                .unwrap();
                break;
            }
            assert!(Instant::now() < end, "the session");
            std::thread::yield_now();
        }
        assert!(
            probe.wait(
                ProbePoint::Permitted,
                n + 1,
                Instant::now() + Duration::from_secs(10)
            ),
            "the key was permitted"
        );
    });
    let id = rig.send(&live, "after-key").await;
    rig.until_input(id, InputState::Cancelled).await;
    assert_since_basis(&rig, &live, "a key before the dispatch").await;
    assert_eq!(live.child.input()[at..], *b"k");
    rig.stop().await;
}

/// PR10b-CL-5 with the cutoff: an input unit queued behind a VT reply that the writer
/// holds in its odd publication section, and a `PermissionRequest` taken in meanwhile. The
/// schedule is enforced by test points, not timed: the production cutoff is read while the reply is odd
/// (and is present, a lower bound without the reply), the fence advances, and only then (the
/// `observe` point, after the advance) is the reply released. So the unit reaches its
/// permission after the advance: refused `FenceMoved`, `cancelled`, the reply's bytes the only
/// ones written. A cutoff that waited for an even section would find none before the release
/// and leave the hook without a cutoff.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fence_while_reply_odd() {
    let rig = SRig::new().await;
    let live = rig.claude().await;
    let sl = rig.sl(&live);
    let probe = rig.probe(&live).await;
    let n = probe.count(ProbePoint::Publishing);
    let park = probe.park(ProbePoint::Publishing);
    let (child, p2) = (live.child.clone(), probe.clone());
    set(&sl.hooks.before_submit, move || {
        child.emit(b"\x1b[6n");
        assert!(
            p2.wait(
                ProbePoint::Publishing,
                n + 1,
                Instant::now() + Duration::from_secs(10)
            ),
            "the reply parked in its odd section"
        );
    });
    let id = rig.send(&live, "behind-reply").await;
    let p3 = probe.clone();
    assert!(
        tokio::task::spawn_blocking(move || p3.wait(
            ProbePoint::Publishing,
            n + 1,
            Instant::now() + Duration::from_secs(10)
        ))
        .await
        .unwrap()
    );
    use crate::supervisor::live::LaunchObservation;
    let fence = sl.fence.load(std::sync::atomic::Ordering::SeqCst);
    // Right before the production cutoff read: the reply still odd.
    *lock(&sl.hooks.before_cutoff) = Some(Box::new(move |e| {
        assert_eq!(
            e.observe(None),
            LaunchObservation::Unobservable,
            "odd at the cutoff"
        );
    }));
    // After the fence advance, still odd: release the reply, then observe.
    let word = sl.fence.clone();
    *lock(&sl.hooks.observe) = Some(Box::new(move |e, f| {
        assert_ne!(
            word.load(std::sync::atomic::Ordering::SeqCst),
            fence,
            "fence advanced"
        );
        assert_eq!(
            e.observe(None),
            LaunchObservation::Unobservable,
            "odd at the advance"
        );
        drop(park);
        e.observe(f)
    }));
    let cutoff = Arc::new(Mutex::new(None));
    let c2 = cutoff.clone();
    *lock(&sl.hooks.sampled) = Some(Box::new(move |facts| {
        *lock(&c2) = Some(facts.cutoff);
    }));
    let h = rig.hook_of(
        &live,
        "PermissionRequest",
        &json!({ "tool_name": "Bash", "tool_input": {}, "tool_use_id": "t1" }),
    );
    let reply = crate::supervisor::tests::support::http::spawn_send(&rig.srv, &h.req(&rig.srv));
    assert_eq!(reply.await.unwrap().status, 200);
    rig.until_input(id, InputState::Cancelled).await;
    let r = input_records(&rig, &live).await;
    assert!(
        matches!(
            r.as_slice(),
            [WriteRecord {
                outcome: WriteOutcome::NotStarted(Refusal::FenceMoved),
                ..
            }]
        ),
        "{r:?}"
    );
    assert_eq!(live.child.input(), b"\x1b[1;1R");
    let c = *lock(&cutoff);
    let c = c
        .expect("sampled")
        .expect("a cutoff read while the reply was odd");
    let reply_seq = rig.last_started(&live)[chaldea_pty_runtime::OriginClass::Reply.index()];
    assert!(
        c[chaldea_pty_runtime::OriginClass::Reply.index()] < reply_seq,
        "the held reply is not in the cutoff: {c:?}, reply {reply_seq}"
    );
    rig.stop().await;
}
