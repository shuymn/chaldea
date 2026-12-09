//! The transcript tailer in the supervisor (C1 D10, A1 D5): one per Claude or agy launch,
//! reading from its binding; the final read after the exit, also at daemon shutdown (with a
//! binding that came after admission closed, a poll begun across the close, and short
//! retries); joined by the shutdown participant before the store shuts down, or reported as
//! left running.

use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use chaldea_core::adapter::HostOs;
use chaldea_core::ids::{LaunchId, ThreadId};
use serde_json::json;

use super::{Rig, json};
use crate::lifecycle::ParticipantEnd;
use crate::store::tests::support;
use crate::store::tests::support::waits::bounded;
use crate::supervisor::Pause;
use crate::supervisor::components::shutdown;
use crate::transcript::{BATCH_LINES, DROPPED_OFF_BLOCKING, FINAL_TRIES, Mode, read_probe};

const LINE: &str =
    "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}}\n";

async fn rig() -> Rig {
    let rig = Rig::with(HostOs::Macos, |c| {
        c.tail_poll = Duration::from_millis(20);
    })
    .await;
    rig.clock.resume();
    rig
}

async fn spawn_claude(rig: &Rig) -> (ThreadId, LaunchId) {
    let cwd = rig.cwd.path().to_string_lossy().into_owned();
    let r = rig
        .cmd("spawn", &json!({ "agent": "claude", "cwd": cwd }))
        .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let v = json(&r);
    (
        serde_json::from_value(v["thread_id"].clone()).unwrap(),
        serde_json::from_value(v["launch_id"].clone()).unwrap(),
    )
}

fn texts(rig: &Rig, t: ThreadId) -> Vec<String> {
    rig.events(t)
        .into_iter()
        .filter_map(|(k, p)| match k.as_str() {
            "assistant_message" => Some(p["text"]["inline"].as_str().unwrap().to_owned()),
            "raw_unknown" => Some(format!("raw:{}", p["reason"].as_str().unwrap())),
            _ => None,
        })
        .collect()
}

/// A Claude launch's tailer waits from the reservation and reads from the binding; the
/// shutdown participant stops and joins it within its budget, and the store then shuts down
/// with every reader returned.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn starts_at_binding_and_stops_at_shutdown() {
    let rig = rig().await;
    let (t, l) = spawn_claude(&rig).await;
    assert_eq!(rig.sup.tailers.launches(), [l]);
    let files = tempfile::tempdir().unwrap();
    let path = files.path().join("session.jsonl");
    std::fs::write(&path, LINE).unwrap();
    rig.srv
        .append(vec![support::bound(
            t,
            l,
            "s1",
            Some(&path.to_string_lossy()),
        )])
        .await;
    rig.until("the line is stored", || texts(&rig, t) == ["ok"])
        .await;
    let end = rig.sup.now() + Duration::from_secs(2);
    let started = Instant::now();
    assert_eq!(shutdown(rig.sup.clone(), end).await, ParticipantEnd::Clean);
    assert!(started.elapsed() < Duration::from_secs(10));
    assert!(rig.sup.tailers.launches().is_empty());
    assert!(!DROPPED_OFF_BLOCKING.lock().unwrap().contains(&l));
    let (_, mut store) = rig.srv.into_store(Duration::from_secs(10)).await;
    let report = store.shutdown();
    assert!(report.readers_returned, "{report:?}");
    assert_eq!(report.readers_abandoned, 0);
}

/// After the launch exits, the final read stores the trailing fragment as `partial_line` and
/// the tailer ends; a Codex launch has none.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_final_read_follows_the_exit() {
    let rig = rig().await;
    let (t, l) = spawn_claude(&rig).await;
    let files = tempfile::tempdir().unwrap();
    let path = files.path().join("session.jsonl");
    std::fs::write(&path, [LINE, "{\"type\""].concat()).unwrap();
    rig.srv
        .append(vec![support::bound(
            t,
            l,
            "s1",
            Some(&path.to_string_lossy()),
        )])
        .await;
    rig.until("the line is stored", || texts(&rig, t) == ["ok"])
        .await;
    let r = rig.cmd("stop", &json!({ "thread_id": t })).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    rig.until("the fragment is stored", || {
        texts(&rig, t) == ["ok", "raw:partial_line"]
    })
    .await;
    rig.until("the tailer ended", || rig.sup.tailers.launches().is_empty())
        .await;
    let (_t2, _l2) = rig.spawn_codex(None).await;
    assert!(rig.sup.tailers.launches().is_empty());
    rig.srv.stop().await;
}

/// An agy launch gets a tailer at its reservation too (`docs/design/a1-agy-adapter.md` D5),
/// which reads its bound transcript in agy's dialect and makes the final read after the exit.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agy_launch_is_tailed_in_its_dialect() {
    let rig = rig().await;
    let cwd = rig.cwd.path().to_string_lossy().into_owned();
    let r = rig
        .cmd(
            "spawn",
            &json!({ "agent": "agy", "cwd": cwd, "prompt": "hi" }),
        )
        .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let v = json(&r);
    let t: ThreadId = serde_json::from_value(v["thread_id"].clone()).unwrap();
    let l: LaunchId = serde_json::from_value(v["launch_id"].clone()).unwrap();
    assert_eq!(rig.sup.tailers.launches(), [l]);
    let _files = bind(
        &rig,
        t,
        l,
        &[
            "{\"type\":\"USER_INPUT\",\"content\":\"hi\"}\n",
            "{\"type\":\"PLANNER_RESPONSE\",\"content\":\"ok\"}\n",
            LINE,
        ]
        .concat(),
    )
    .await;
    rig.until("the lines are stored", || {
        texts(&rig, t) == ["ok", "raw:unknown_event"]
    })
    .await;
    let r = rig.cmd("stop", &json!({ "thread_id": t })).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    rig.until("the tailer ended", || rig.sup.tailers.launches().is_empty())
        .await;
    rig.srv.stop().await;
}

/// Bind `l` of `t` to a new transcript holding `body`, in a temp directory the caller keeps.
async fn bind(rig: &Rig, t: ThreadId, l: LaunchId, body: &str) -> tempfile::TempDir {
    let files = tempfile::tempdir().unwrap();
    let path = files.path().join("session.jsonl");
    std::fs::write(&path, body).unwrap();
    rig.srv
        .append(vec![support::bound(
            t,
            l,
            "s1",
            Some(&path.to_string_lossy()),
        )])
        .await;
    files
}

/// At daemon shutdown the participant records the exit, then the tailer makes its final
/// read within the budget: the trailing fragment is stored as `partial_line`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn daemon_shutdown_makes_the_final_read() {
    let rig = rig().await;
    let (t, l) = spawn_claude(&rig).await;
    let _files = bind(&rig, t, l, &[LINE, "{\"type\""].concat()).await;
    rig.until("the line is stored", || texts(&rig, t) == ["ok"])
        .await;
    let end = rig.sup.now() + Duration::from_secs(5);
    assert_eq!(shutdown(rig.sup.clone(), end).await, ParticipantEnd::Clean);
    assert!(rig.launch(l).exit_reason.is_some());
    assert_eq!(texts(&rig, t), ["ok", "raw:partial_line"]);
    assert!(rig.sup.tailers.launches().is_empty());
    rig.srv.stop().await;
}

/// A tailer holding a store reader past the participant's end: the participant answers
/// `LeftRunning` and the tailer is still there; once the read returns, the tailer ends and
/// the store shuts down with every reader returned.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_tailer_holding_a_reader_at_the_end_is_left_running() {
    let rig = rig().await;
    let read = rig.pauses.arm(Pause::TailerRead);
    let (_t, l) = spawn_claude(&rig).await;
    let read = tokio::task::spawn_blocking(move || {
        read.wait();
        read
    })
    .await
    .unwrap();
    // A budget the launch's close fits in, so only the tailer is left.
    let end = rig.sup.now() + Duration::from_secs(2);
    assert_eq!(
        shutdown(rig.sup.clone(), end).await,
        ParticipantEnd::LeftRunning
    );
    assert!(
        rig.sup
            .tracker
            .empty_before(rig.sup.now() + Duration::from_secs(1))
            .await
    );
    assert_eq!(rig.sup.tailers.launches(), [l]);
    read.go();
    rig.until("the tailer ended", || rig.sup.tailers.launches().is_empty())
        .await;
    let (_, mut store) = rig.srv.into_store(Duration::from_secs(10)).await;
    let report = store.shutdown();
    assert!(report.readers_returned, "{report:?}");
    assert_eq!(report.readers_abandoned, 0);
}

/// The binding committed after admission closed and before the final read: the tailer,
/// still waiting for its binding, reads it at the final read and stores the fragment.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_binding_after_hold_is_read_at_the_final_read() {
    let rig = rig().await;
    let (t, l) = spawn_claude(&rig).await;
    let files = tempfile::tempdir().unwrap();
    let path = files.path().join("session.jsonl");
    std::fs::write(&path, [LINE, "{\"type\""].concat()).unwrap();
    let close = rig.pauses.arm(Pause::ShutdownCloseEnd);
    let end = rig.sup.now() + Duration::from_secs(5);
    let participant = tokio::spawn(shutdown(rig.sup.clone(), end));
    let close = tokio::task::spawn_blocking(move || {
        close.wait();
        close
    })
    .await
    .unwrap();
    rig.srv
        .append(vec![support::bound(
            t,
            l,
            "s1",
            Some(&path.to_string_lossy()),
        )])
        .await;
    close.go();
    assert_eq!(participant.await.unwrap(), ParticipantEnd::Clean);
    assert_eq!(texts(&rig, t), ["ok", "raw:partial_line"]);
    rig.srv.stop().await;
}

/// A final read that keeps failing (the file is missing) under the default poll period
/// ends within the participant's default 2 s after `FINAL_TRIES` short tries.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failing_final_read_ends_within_the_default_budget() {
    let rig = Rig::with(HostOs::Macos, |_| {}).await;
    rig.clock.resume();
    let (t, l) = spawn_claude(&rig).await;
    let files = tempfile::tempdir().unwrap();
    let path = files.path().join("missing.jsonl");
    rig.srv
        .append(vec![support::bound(
            t,
            l,
            "s1",
            Some(&path.to_string_lossy()),
        )])
        .await;
    rig.until("a poll ran", || polls(&rig) > 0).await;
    let before = polls(&rig);
    let end = rig.sup.now() + Duration::from_secs(2);
    assert_eq!(shutdown(rig.sup.clone(), end).await, ParticipantEnd::Clean);
    assert!(rig.sup.tailers.launches().is_empty());
    assert_eq!(polls(&rig) - before, FINAL_TRIES);
    rig.srv.stop().await;
}

fn polls(rig: &Rig) -> u32 {
    rig.sup.tailers.polls.load(Ordering::Relaxed)
}

/// A budget too short for a wait and another try: the failing final read (a missing file)
/// ends after its first try instead of waiting past the participant's end (three tries 100 ms
/// apart would need about 200 ms). The clock is stopped from the start, so the first poll is
/// the only ordinary one and no budget passes however slowly the host runs; a wait for a
/// retry would never end on that clock, and the bound fails the test instead. The PTY closes
/// before the participant starts, by a stop under its own budget with the tailer held as at
/// shutdown, so the 180 ms are the final read's alone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_final_retry_is_not_waited_past_the_budget() {
    let rig = rig().await;
    // The tracker's last check reads real time against `end`: a minute's skew keeps that
    // check from deciding the 180 ms budget.
    rig.clock.skew(Duration::from_secs(60));
    rig.clock.stop();
    let (t, l) = spawn_claude(&rig).await;
    let files = tempfile::tempdir().unwrap();
    let path = files.path().join("missing.jsonl");
    rig.srv
        .append(vec![support::bound(
            t,
            l,
            "s1",
            Some(&path.to_string_lossy()),
        )])
        .await;
    rig.until("a poll ran", || polls(&rig) > 0).await;
    // Held, the tailer starts no poll; the one counted above had already started.
    rig.sup.tailers.set(Mode::Hold);
    let r = rig.cmd("stop", &json!({ "thread_id": t })).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    rig.until("the exit is stored", || rig.launch(l).exit_reason.is_some())
        .await;
    assert_eq!(rig.sup.tracker.count(), 0, "the close released everything");
    let before = polls(&rig);
    let end = rig.sup.now() + Duration::from_millis(180);
    let ended = bounded(Duration::from_secs(10), shutdown(rig.sup.clone(), end))
        .await
        .expect("the participant ends without a retry's wait");
    assert_eq!(ended, ParticipantEnd::Clean);
    assert!(rig.sup.tailers.launches().is_empty());
    assert_eq!(polls(&rig) - before, 1);
    rig.srv.stop().await;
}

/// At the final read, failed binding reads and a failed view are counted apart: two failed
/// binding reads, then the binding, then a failed view that is still tried again, so the
/// fragment is stored.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn binding_and_view_failures_are_counted_apart() {
    let rig = rig().await;
    let (t, l) = spawn_claude(&rig).await;
    let files = tempfile::tempdir().unwrap();
    let path = files.path().join("session.jsonl");
    std::fs::write(&path, [LINE, "{\"type\""].concat()).unwrap();
    let close = rig.pauses.arm(Pause::ShutdownCloseEnd);
    let end = rig.sup.now() + Duration::from_secs(5);
    let participant = tokio::spawn(shutdown(rig.sup.clone(), end));
    let close = tokio::task::spawn_blocking(move || {
        close.wait();
        close
    })
    .await
    .unwrap();
    rig.srv
        .append(vec![support::bound(
            t,
            l,
            "s1",
            Some(&path.to_string_lossy()),
        )])
        .await;
    rig.sup
        .tailers
        .read_faults
        .lock()
        .unwrap()
        .extend([true, true, false, true]);
    close.go();
    assert_eq!(participant.await.unwrap(), ParticipantEnd::Clean);
    assert!(rig.sup.tailers.read_faults.lock().unwrap().is_empty());
    assert_eq!(texts(&rig, t), ["ok", "raw:partial_line"]);
    rig.srv.stop().await;
}

/// A poll that read `Run` before admission closed and starts its blocking task after: it
/// reads nothing then, and the line is stored by the final read.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_poll_starting_after_hold_waits_for_the_final_read() {
    let rig = rig().await;
    let (t, l) = spawn_claude(&rig).await;
    let files = tempfile::tempdir().unwrap();
    let path = files.path().join("session.jsonl");
    std::fs::write(&path, "").unwrap();
    rig.srv
        .append(vec![support::bound(
            t,
            l,
            "s1",
            Some(&path.to_string_lossy()),
        )])
        .await;
    rig.until("a poll ran", || rig.pauses.passed(Pause::TailerPoll))
        .await;
    let poll = rig.pauses.arm(Pause::TailerPoll);
    let poll = tokio::task::spawn_blocking(move || {
        poll.wait();
        poll
    })
    .await
    .unwrap();
    // Written once the poll is parked, so no earlier poll can read it.
    std::fs::write(&path, LINE).unwrap();
    rig.sup.tailers.set(Mode::Hold);
    poll.go();
    rig.until("the poll found Hold", || {
        rig.sup.tailers.skipped.load(Ordering::Relaxed) == 1
    })
    .await;
    assert!(texts(&rig, t).is_empty());
    let end = rig.sup.now() + Duration::from_secs(5);
    assert_eq!(shutdown(rig.sup.clone(), end).await, ParticipantEnd::Clean);
    assert_eq!(texts(&rig, t), ["ok"]);
    rig.srv.stop().await;
}

/// At the final read a launch whose exit is not stored ends the tailer after the poll, even
/// when its batch closed with more to read.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_final_read_without_a_stored_exit_ends_after_one_poll() {
    let rig = rig().await;
    let (t, l) = spawn_claude(&rig).await;
    let files = tempfile::tempdir().unwrap();
    let path = files.path().join("session.jsonl");
    std::fs::write(&path, "").unwrap();
    rig.srv
        .append(vec![support::bound(
            t,
            l,
            "s1",
            Some(&path.to_string_lossy()),
        )])
        .await;
    rig.until("the empty file's generation is stored", || {
        rig.srv
            .store
            .read(move |r| r.transcript_cursor(t))
            .is_some()
    })
    .await;
    let poll = rig.pauses.arm(Pause::TailerPoll);
    let poll = tokio::task::spawn_blocking(move || {
        poll.wait();
        poll
    })
    .await
    .unwrap();
    // The held poll read `Run`; the next one reads `Final`.
    std::fs::write(&path, LINE.repeat(2 * BATCH_LINES + 10)).unwrap();
    let before = polls(&rig);
    rig.sup.tailers.set(Mode::Final);
    poll.go();
    support::http::eventually(Duration::from_secs(60), "the tailer ended", || {
        rig.sup.tailers.launches().is_empty()
    })
    .await;
    assert_eq!(texts(&rig, t).len(), 2 * BATCH_LINES);
    assert_eq!(polls(&rig) - before, 2);
    rig.srv.stop().await;
}

/// At the final read a tailer still waiting for its binding whose binding reads all fail
/// records the continuity as unverified.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn spent_binding_reads_at_the_final_read_are_unverified() {
    let rig = rig().await;
    let (_t, _l) = spawn_claude(&rig).await;
    let close = rig.pauses.arm(Pause::ShutdownCloseEnd);
    let end = rig.sup.now() + Duration::from_secs(5);
    let participant = tokio::spawn(shutdown(rig.sup.clone(), end));
    let close = tokio::task::spawn_blocking(move || {
        close.wait();
        close
    })
    .await
    .unwrap();
    rig.sup
        .tailers
        .read_faults
        .lock()
        .unwrap()
        .extend([true; FINAL_TRIES as usize]);
    close.go();
    assert_eq!(participant.await.unwrap(), ParticipantEnd::Clean);
    assert_eq!(
        rig.sup.tailers.unbound_unverified.load(Ordering::Relaxed),
        1
    );
    rig.srv.stop().await;
}

/// Past the participant's end a tailer read borrows no reader: it fails before the pool,
/// which lends a reader free at once without checking the deadline.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_reader_is_borrowed_past_the_participants_end() {
    let rig = rig().await;
    let past = rig.sup.now() - Duration::from_millis(1);
    let _ = rig.sup.window.set(crate::supervisor::Window {
        close_end: past,
        end: past,
    });
    let before = rig.sup.tailers.reads.load(Ordering::Relaxed);
    let sup = rig.sup.clone();
    let r = tokio::task::spawn_blocking(move || read_probe(&sup))
        .await
        .unwrap();
    assert!(r.is_err(), "{r:?}");
    assert_eq!(rig.sup.tailers.reads.load(Ordering::Relaxed), before);
    rig.srv.stop().await;
}

/// The participant cut at its end (dropped, as the outer deadline does) before it joined the
/// tailers: the launches whose tailers are left are logged as unverified, and the tailers
/// stop.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_participant_cut_before_the_final_reads_logs_them_unverified() {
    let rig = rig().await;
    let (_t, _l) = spawn_claude(&rig).await;
    let close = rig.pauses.arm(Pause::ShutdownCloseEnd);
    let stopped = rig.pauses.arm(Pause::TailsLeftStopped);
    let end = rig.sup.now() + Duration::from_secs(5);
    let (cut, cut_rx) = tokio::sync::oneshot::channel::<()>();
    let sup = rig.sup.clone();
    let participant = tokio::spawn(async move {
        let mut fut = Box::pin(shutdown(sup, end));
        tokio::select! {
            r = &mut fut => panic!("the participant ended: {r:?}"),
            // Handed out whole, to be dropped elsewhere.
            _ = cut_rx => Some(fut),
        }
    });
    let close = tokio::task::spawn_blocking(move || {
        close.wait();
        close
    })
    .await
    .unwrap();
    cut.send(()).unwrap();
    let fut = participant.await.unwrap().unwrap();
    // Dropped off the runtime, so the pause below holds no worker the tailer needs.
    let dropped = std::thread::spawn(move || drop(fut));
    let stopped = tokio::task::spawn_blocking(move || {
        stopped.wait();
        stopped
    })
    .await
    .unwrap();
    // Stopped before it logs: the tailer ends and leaves the list first.
    rig.until("the tailers stop", || rig.sup.tailers.launches().is_empty())
        .await;
    stopped.go();
    dropped.join().unwrap();
    assert_eq!(
        rig.sup.tailers.abandoned_unverified.load(Ordering::Relaxed),
        1
    );
    close.go();
    rig.srv.stop().await;
}

/// A writer that keeps completing lines through the final read at shutdown (a Claude that
/// outlived its recorded exit): each read finds the last line grown and the next one begun,
/// and the cursor advances line by line. The participant's end, passing on the stopped test
/// clock while a read is held, stops the tailer: the participant answers `LeftRunning`, and
/// the held read ends without a further commit.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_final_read_with_a_writer_that_keeps_writing_ends_at_the_participants_end() {
    use std::io::Write;
    let rig = rig().await;
    let (t, l) = spawn_claude(&rig).await;
    let files = bind(&rig, t, l, LINE).await;
    rig.until("the line is stored", || texts(&rig, t) == ["ok"])
        .await;
    let path = files.path().join("session.jsonl");
    let (head, rest) = LINE.split_at(LINE.len() / 2);
    let write = move |bytes: &[&str]| {
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        f.write_all(bytes.concat().as_bytes()).unwrap();
    };
    write(&[head]);
    // No deadline passes until the clock is moved below.
    rig.clock.stop();
    let budget = Duration::from_secs(2);
    let close = rig.pauses.arm(Pause::ShutdownCloseEnd);
    let join = rig.pauses.arm(Pause::ShutdownTailJoin);
    let participant = tokio::spawn(shutdown(rig.sup.clone(), rig.sup.now() + budget));
    let close = tokio::task::spawn_blocking(move || {
        close.wait();
        close
    })
    .await
    .unwrap();
    let mut read = rig.pauses.arm(Pause::TailerAfterRead);
    close.go();
    // Each held read: the line it read half of is completed and the next one begun, so the
    // read leaves its last bytes for the next and commits the lines before them (the first
    // read has none before them).
    for stored in [1, 1, 2] {
        read = tokio::task::spawn_blocking(move || {
            read.wait();
            read
        })
        .await
        .unwrap();
        assert_eq!(texts(&rig, t).len(), stored);
        write(&[rest, head]);
        let next = rig.pauses.arm(Pause::TailerAfterRead);
        read.go();
        read = next;
    }
    let read = tokio::task::spawn_blocking(move || {
        read.wait();
        read
    })
    .await
    .unwrap();
    assert_eq!(texts(&rig, t), ["ok", "ok", "ok"]);
    // The participant's end passes while the read is held: its join timer is set after it.
    let join = tokio::task::spawn_blocking(move || {
        join.wait();
        join
    })
    .await
    .unwrap();
    rig.clock.advance(budget);
    join.go();
    assert_eq!(participant.await.unwrap(), ParticipantEnd::LeftRunning);
    assert!(rig.sup.tailers.stopped());
    assert_eq!(rig.sup.tailers.launches(), [l]);
    read.go();
    rig.until("the tailer ended", || rig.sup.tailers.launches().is_empty())
        .await;
    assert_eq!(texts(&rig, t), ["ok", "ok", "ok"]);
    rig.srv.stop().await;
}
