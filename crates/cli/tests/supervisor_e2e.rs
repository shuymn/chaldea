//! The supervisor end to end (`docs/design/supervisor.md` §6): a foreground `daemon run` of
//! this binary as `chaldea` with test seams, whose agent program is FakeCli, driven through
//! the agent commands of the real `chaldea` binary.

mod support;

use std::ffi::OsStr;
use std::io::{BufRead, BufReader, ErrorKind};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::Value;
use support::faults::{
    AGENT_PROGRAM, CLAUDE_DECODER_PANIC, FAKE_PTY_HOLD_WAITER, Gate, Labels, SUPERVISOR_GATE,
    SUPERVISOR_PAUSE, cmd,
};
use support::runner::{Case, main as run_cases};
use support::{Proc, WAIT, fake_cli, request_complete, run_to_exit, state, wait_for};

fn main() {
    run_cases(&[
        Case {
            name: "wait_until_exited",
            run: wait_until_exited,
        },
        Case {
            name: "decoder_panic",
            run: decoder_panic,
        },
        Case {
            name: "claude_hooks_bind",
            run: claude_hooks_bind,
        },
        Case {
            name: "claude_resume_rebinds",
            run: claude_resume_rebinds,
        },
        Case {
            name: "claude_stall",
            run: claude_stall,
        },
        Case {
            name: "claude_session_switch",
            run: claude_session_switch,
        },
        Case {
            name: "send_then_wait_turn",
            run: send_then_wait_turn,
        },
        Case {
            name: "subagent_tool_hooks_settle",
            run: subagent_tool_hooks_settle,
        },
        Case {
            name: "wait_needs_owner_on_card",
            run: wait_needs_owner_on_card,
        },
        Case {
            name: "wait_task_after_input",
            run: wait_task_after_input,
        },
        Case {
            name: "banner_changes_nothing",
            run: banner_changes_nothing,
        },
        Case {
            name: "inspect_reads_thread",
            run: inspect_reads_thread,
        },
        Case {
            name: "stop_kills_tree",
            run: stop_kills_tree,
        },
        Case {
            name: "command_id_rerun_replays",
            run: command_id_rerun_replays,
        },
        Case {
            name: "retry_after_crash_is_unknown",
            run: retry_after_crash_is_unknown,
        },
        Case {
            name: "crash_after_child_created",
            run: crash_after_child_created,
        },
        Case {
            name: "left_running_exit",
            run: left_running_exit,
        },
        Case {
            name: "second_crash_before_probe",
            run: second_crash_before_probe,
        },
        #[cfg(target_os = "macos")]
        Case {
            name: "unrecorded_member_after_crash",
            run: unrecorded_member_after_crash,
        },
        #[cfg(windows)]
        Case {
            name: "a29_child_suspended",
            run: a29_child_suspended,
        },
        #[cfg(windows)]
        Case {
            name: "assign_failure_child_probed",
            run: assign_failure_child_probed,
        },
    ]);
}

/// A foreground daemon whose agent program is FakeCli with `args` (then `--`, so the
/// launch's own arguments are ignored).
fn daemon(labels: &Labels, dir: &Path, args: &[&str]) -> (Proc, u16) {
    daemon_with(labels, dir, args, &[])
}

/// [`daemon`] with more environment for its seams.
fn daemon_with(labels: &Labels, dir: &Path, args: &[&str], env: &[(&str, &OsStr)]) -> (Proc, u16) {
    let mut argv = vec![fake_cli().to_string_lossy().into_owned()];
    argv.extend(args.iter().map(|a| (*a).to_owned()));
    argv.push("--".to_owned());
    let json = serde_json::to_string(&argv).unwrap();
    let mut all = vec![(AGENT_PROGRAM, OsStr::new(&json))];
    all.extend_from_slice(env);
    // `cmd` gives the first start the directory's reserved port; a restart takes the saved one.
    let p = Proc::spawn(&mut cmd(labels, dir, &["daemon", "run"], &all));
    let port = p.serving();
    (p, port)
}

/// `chaldea --state-dir <dir> <args>`: its exit code and stdout as JSON (or `Null`).
fn agent(labels: &Labels, dir: &Path, args: &[&str]) -> (i32, Value, String) {
    let (code, out, err) = run_to_exit(&mut cmd(labels, dir, args, &[]));
    (
        code,
        serde_json::from_str(out.trim()).unwrap_or(Value::Null),
        err,
    )
}

fn spawn_codex(labels: &Labels, dir: &Path, cwd: &Path) -> String {
    let (code, v, err) = agent(
        labels,
        dir,
        &["spawn", "--agent", "codex", "--cwd", &cwd.to_string_lossy()],
    );
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["outcome"], "started", "{v}");
    v["thread_id"].as_str().unwrap().to_owned()
}

/// PR10a1-CL-26: `wait` returns the summary once the launch exited, and at once when it
/// already has.
fn wait_until_exited() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let (mut daemon, _) = daemon(
        &labels,
        &d.path,
        &["--mode", "banner", "--max-life-secs", "120"],
    );
    let t = spawn_codex(&labels, &d.path, cwd.path());
    let mut waiting = Proc::spawn(&mut cmd(
        &labels,
        &d.path,
        &["wait", &t, "--until", "exited", "--timeout", "60s"],
        &[],
    ));
    let (code, v, err) = agent(&labels, &d.path, &["stop", &t]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["death_confirmed"], true, "{v}");
    assert_eq!(waiting.code(), 0, "{}", waiting.stderr());
    let summary: Value = serde_json::from_str(waiting.stdout().trim()).unwrap();
    assert_eq!(summary["process_state"], "exited");
    // Already exited: at once.
    let (code, v, err) = agent(&labels, &d.path, &["wait", &t, "--timeout", "5s"]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["process_state"], "exited");
    // `idle` on an exited launch: exit 1.
    let (code, _, err) = agent(
        &labels,
        &d.path,
        &["wait", &t, "--until", "idle", "--timeout", "5s"],
    );
    assert_eq!(code, 1, "{err}");
    assert!(err.contains("the launch exited"), "{err}");
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

/// The `raw_unknown` reasons of thread `t`.
fn raw_reasons(port: u16, token: &str, t: &str) -> Vec<String> {
    of_kind(&envelopes(port, token, t), "raw_unknown")
        .iter()
        .map(|e| e["payload"]["reason"].as_str().unwrap().to_owned())
        .collect()
}

/// C1-4 under the production panic hook, with FakeCli `echo` emitting Claude's hooks through
/// the real emitter: a panic in the Claude decoder's payload parser keeps the
/// `UserPromptSubmit` as `raw_unknown` `schema_mismatch` and the daemon keeps serving until
/// stopped (exit 0); a panic in the decoder after its parser returned stops the daemon.
fn decoder_panic() {
    let labels = Labels::new();
    for at in ["in_parse", "after_parse"] {
        let d = state();
        let cwd = tempfile::tempdir().unwrap();
        let gate = SessionGate::new();
        let [flag, path] = gate.args();
        let (mut daemon, port) = daemon_with(
            &labels,
            &d.path,
            &[
                "--mode",
                "echo",
                "--emitter",
                env!("CARGO_BIN_EXE_chaldea"),
                "--agent",
                "claude",
                "--max-life-secs",
                "120",
                &flag,
                &path,
            ],
            &[(CLAUDE_DECODER_PANIC, OsStr::new(at))],
        );
        let (code, v, err) = agent(
            &labels,
            &d.path,
            &[
                "spawn",
                "--agent",
                "claude",
                "--cwd",
                &cwd.path().to_string_lossy(),
            ],
        );
        assert_eq!(code, 0, "{at}: {err}");
        gate.open();
        let t = v["thread_id"].as_str().unwrap().to_owned();
        let l = v["launch_id"].as_str().unwrap().to_owned();
        let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
        assert!(
            wait_for(|| !of_kind(&envelopes(port, &token, &t), "readiness_observed").is_empty()),
            "{at}: bound by its SessionStart: {:?}",
            envelopes(port, &token, &t)
        );
        let (code, _, err) = agent(&labels, &d.path, &["send", &t, "hello"]);
        assert_eq!(code, 0, "{at}: {err}");
        if at == "in_parse" {
            assert!(
                wait_for(|| raw_reasons(port, &token, &t) == ["schema_mismatch"]),
                "{:?}",
                raw_reasons(port, &token, &t)
            );
            // The body FakeCli sent, kept byte for byte.
            let sent = serde_json::json!({
                "hook_event_name": "UserPromptSubmit",
                "session_id": l,
                "prompt": "hello",
            })
            .to_string();
            let events = envelopes(port, &token, &t);
            let raw = of_kind(&events, "raw_unknown")[0]["payload"]["raw"].clone();
            assert_eq!(raw["inline"], sent.as_str(), "{raw}");
            let (status, body) = request_complete(port, "GET", "/api/threads", &token, None);
            assert_eq!(status, 200, "still serving: {body}");
            assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
            assert!(daemon.stderr().contains("panic in"), "{}", daemon.stderr());
        } else {
            let status = daemon.wait_within(WAIT);
            assert!(!status.success(), "{status:?}: {}", daemon.stderr());
            assert!(daemon.stderr().contains("panic in"), "{}", daemon.stderr());
        }
    }
}

// ---- C1: Claude launches of FakeCli through the real emitter ----

/// The file that holds FakeCli's first `SessionStart` (`echo --session-start-gate`, or a
/// `hooks` script's first `wait_file` step) until the test opens it. A launch is published
/// before its `spawn` or `resume` answers, so opening it after that answer puts the launch's
/// publication before the hook's intake; FakeCli, emitting at once, would otherwise race it,
/// and a hook taken in before the publication has no intake facts and records no readiness
/// (sup §2.11 "Observation"). A lock contended at the intake can still leave the facts missing
/// (supervisor-send L-12).
struct SessionGate {
    dir: tempfile::TempDir,
}

impl SessionGate {
    fn new() -> SessionGate {
        SessionGate {
            dir: tempfile::tempdir().unwrap(),
        }
    }

    fn path(&self) -> PathBuf {
        self.dir.path().join("open")
    }

    /// The FakeCli flag and its value.
    fn args(&self) -> [String; 2] {
        [
            "--session-start-gate".to_owned(),
            self.path().to_string_lossy().into_owned(),
        ]
    }

    fn open(&self) {
        std::fs::write(self.path(), b"").unwrap();
    }

    fn close(&self) {
        std::fs::remove_file(self.path()).unwrap();
    }
}

/// Every JSON line FakeCli processes send to `report`, from every connection, on a channel.
fn reports(report: TcpListener) -> std::sync::mpsc::Receiver<Value> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for conn in report.incoming() {
            let Ok(conn) = conn else { return };
            let tx = tx.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(conn).lines() {
                    let Ok(line) = line else { return };
                    if let Ok(v) = serde_json::from_str::<Value>(&line) {
                        let _ = tx.send(v);
                    }
                }
            });
        }
    });
    rx
}

/// The next report matching `pred` within [`WAIT`].
fn next_report(
    rx: &std::sync::mpsc::Receiver<Value>,
    what: &str,
    pred: impl Fn(&Value) -> bool,
) -> Value {
    let end = std::time::Instant::now() + WAIT;
    loop {
        let left = end.saturating_duration_since(std::time::Instant::now());
        match rx.recv_timeout(left) {
            Ok(v) if pred(&v) => return v,
            Ok(_) => {}
            Err(_) => panic!("no report {what} within {WAIT:?}"),
        }
    }
}

/// The value after `flag` in a `hello`'s argv.
fn argv_after(hello: &Value, flag: &str) -> Option<String> {
    let argv: Vec<&str> = hello["argv"]
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let i = argv.iter().position(|a| *a == flag)?;
    argv.get(i + 1).map(|v| (*v).to_owned())
}

/// The `emitted` report of FakeCli's `event` hook, requiring the emitter to have exited 0.
fn emitted_ok(rx: &std::sync::mpsc::Receiver<Value>, event: &str) {
    let v = next_report(rx, &format!("emitted {event}"), |v| {
        v["event"] == "emitted" && v["step"] == event
    });
    assert_eq!(v["code"], 0, "{v}");
}

/// A Claude launch's daemon: FakeCli with `mode_args`, reporting to a listener of its own.
fn claude_daemon(
    labels: &Labels,
    dir: &Path,
    mode_args: &[&str],
) -> (Proc, u16, std::sync::mpsc::Receiver<Value>) {
    let report = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = format!("127.0.0.1:{}", report.local_addr().unwrap().port());
    let mut args: Vec<&str> = mode_args.to_vec();
    args.extend(["--report", &addr, "--max-life-secs", "120"]);
    let (daemon, port) = daemon(labels, dir, &args);
    (daemon, port, reports(report))
}

fn spawn_claude(labels: &Labels, dir: &Path, cwd: &Path, prompt: Option<&str>) -> (String, String) {
    let cwd = cwd.to_string_lossy();
    let mut args = vec!["spawn", "--agent", "claude", "--cwd", &cwd];
    if let Some(p) = prompt {
        args.extend(["--prompt", p]);
    }
    let (code, v, err) = agent(labels, dir, &args);
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["outcome"], "started", "{v}");
    (
        v["thread_id"].as_str().unwrap().to_owned(),
        v["launch_id"].as_str().unwrap().to_owned(),
    )
}

/// Waits until thread `t` has `n` events of `kind`; returns them.
fn events_of(port: u16, token: &str, t: &str, kind: &str, n: usize) -> Vec<Value> {
    assert!(
        wait_for(|| of_kind(&envelopes(port, token, t), kind).len() >= n),
        "{n} {kind}: {:?}",
        envelopes(port, token, t)
    );
    of_kind(&envelopes(port, token, t), kind)
        .into_iter()
        .cloned()
        .collect()
}

/// Sends `text` and waits for the `user_message` that acknowledged it.
fn sent_and_acked(
    labels: &Labels,
    dir: &Path,
    port: u16,
    token: &str,
    t: &str,
    text: &str,
    n: usize,
) {
    let (code, v, err) = agent(labels, dir, &["send", t, text]);
    assert_eq!(code, 0, "{err}");
    let input = v["input_id"].clone();
    let msgs = events_of(port, token, t, "user_message", n);
    let m = msgs.last().unwrap();
    assert_eq!(m["payload"]["input_id"], input, "{m}");
}

/// C1-2: a Claude launch of FakeCli `echo` gets `--settings <state dir>/claude-settings.json`
/// and `--session-id <launch>`; its `SessionStart`, through the real emitter (exit 0), binds
/// the launch to that session with `session_start` readiness, and a sent prompt's
/// `UserPromptSubmit` acknowledges it.
fn claude_hooks_bind() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let emitter = env!("CARGO_BIN_EXE_chaldea");
    let gate = SessionGate::new();
    let [flag, path] = gate.args();
    let (mut daemon, port, rx) = claude_daemon(
        &labels,
        &d.path,
        &[
            "--mode",
            "echo",
            "--emitter",
            emitter,
            "--agent",
            "claude",
            &flag,
            &path,
        ],
    );
    let (t, l) = spawn_claude(&labels, &d.path, cwd.path(), None);
    gate.open();
    let hello = next_report(&rx, "hello", |v| v["event"] == "hello");
    assert_eq!(
        argv_after(&hello, "--session-id").as_deref(),
        Some(l.as_str()),
        "{hello}"
    );
    let settings = PathBuf::from(argv_after(&hello, "--settings").unwrap());
    assert_eq!(
        settings.canonicalize().unwrap(),
        d.path.join("claude-settings.json").canonicalize().unwrap(),
        "{hello}"
    );
    emitted_ok(&rx, "SessionStart");
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    let bound = events_of(port, &token, &t, "session_bound", 1);
    assert_eq!(bound[0]["payload"]["session_id"], l.as_str());
    let ready = events_of(port, &token, &t, "readiness_observed", 1);
    assert_eq!(
        ready[0]["payload"]["evidence"], "session_start",
        "{}",
        ready[0]
    );
    sent_and_acked(&labels, &d.path, port, &token, &t, "hello", 1);
    emitted_ok(&rx, "UserPromptSubmit");
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

/// R4-C2 (`docs/design/r4-cross-host.md` D1): a rerun of `spawn` or `send` with the same
/// `--command-id` and arguments prints the first run's result and makes no second thread or
/// input; the same id with other valid arguments is refused with `conflict` (exit 1).
fn command_id_rerun_replays() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let (mut daemon, port) = daemon(
        &labels,
        &d.path,
        &["--mode", "banner", "--max-life-secs", "120"],
    );
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    let threads = || {
        let (status, body) = request_complete(port, "GET", "/api/threads", &token, None);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        v["threads"].as_array().unwrap().len()
    };
    let spawn_id = uuid_v4();
    let dir = cwd.path().to_string_lossy().into_owned();
    let spawn = [
        "spawn",
        "--agent",
        "codex",
        "--cwd",
        &dir,
        "--command-id",
        &spawn_id,
    ];
    let (code, first, err) = agent(&labels, &d.path, &spawn);
    assert_eq!(code, 0, "{err}");
    assert_eq!(first["outcome"], "started", "{first}");
    let (code, again, err) = agent(&labels, &d.path, &spawn);
    assert_eq!(code, 0, "{err}");
    assert_eq!(again, first, "the rerun replays the result");
    assert_eq!(threads(), 1, "one thread");
    let moved = other.path().to_string_lossy().into_owned();
    let (code, _, err) = agent(
        &labels,
        &d.path,
        &[
            "spawn",
            "--agent",
            "codex",
            "--cwd",
            &moved,
            "--command-id",
            &spawn_id,
        ],
    );
    assert_eq!(code, 1, "{err}");
    assert!(err.contains("conflict"), "{err}");
    assert_eq!(threads(), 1, "no thread for the conflict");

    let t = first["thread_id"].as_str().unwrap().to_owned();
    let send_id = uuid_v4();
    let send = ["send", &t, "hello", "--command-id", &send_id];
    let (code, first, err) = agent(&labels, &d.path, &send);
    assert_eq!(code, 0, "{err}");
    assert!(first["input_id"].is_string(), "{first}");
    let (code, again, err) = agent(&labels, &d.path, &send);
    assert_eq!(code, 0, "{err}");
    assert_eq!(again["input_id"], first["input_id"], "{again}");
    let created = |n| of_kind(&envelopes(port, &token, &t), "input_created").len() == n;
    assert!(created(1), "one input: {:?}", envelopes(port, &token, &t));
    let (code, _, err) = agent(
        &labels,
        &d.path,
        &["send", &t, "hello again", "--command-id", &send_id],
    );
    assert_eq!(code, 1, "{err}");
    assert!(err.contains("conflict"), "{err}");
    assert!(created(1), "no input for the conflict");
    let (code, _, err) = agent(&labels, &d.path, &["stop", &t]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

/// The thread summary `GET /api/threads/{t}` answers.
fn thread_summary(port: u16, token: &str, t: &str) -> Value {
    let (status, body) = request_complete(port, "GET", &format!("/api/threads/{t}"), token, None);
    assert_eq!(status, 200, "{body}");
    serde_json::from_str(&body).unwrap()
}

/// wait-turn AC-1: `wait --input` after `send` does not return while the input waits or its
/// turn runs (FakeCli holds the turn's `Stop` until the test releases it), and returns the
/// `idle` summary once the turn ended.
fn send_then_wait_turn() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let emitter = env!("CARGO_BIN_EXE_chaldea");
    let gate = SessionGate::new();
    let [flag, path] = gate.args();
    let stop = tempfile::tempdir().unwrap();
    let stop_gate = stop.path().join("stop");
    let stop_arg = stop_gate.to_string_lossy().into_owned();
    let (mut daemon, port, rx) = claude_daemon(
        &labels,
        &d.path,
        &[
            "--mode",
            "echo",
            "--emitter",
            emitter,
            "--agent",
            "claude",
            &flag,
            &path,
            "--stop-gate",
            &stop_arg,
        ],
    );
    let (t, _) = spawn_claude(&labels, &d.path, cwd.path(), None);
    gate.open();
    emitted_ok(&rx, "SessionStart");
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    events_of(port, &token, &t, "readiness_observed", 1);
    let (code, v, err) = agent(&labels, &d.path, &["send", &t, "hello"]);
    assert_eq!(code, 0, "{err}");
    let input = v["input_id"].as_str().unwrap().to_owned();
    let mut wait = Proc::spawn(&mut cmd(
        &labels,
        &d.path,
        &["wait", &t, "--input", &input, "--timeout", "60s"],
        &[],
    ));
    assert!(
        wait_for(|| {
            of_kind(&envelopes(port, &token, &t), "input_state_changed")
                .iter()
                .any(|e| {
                    e["payload"]["input_id"] == input.as_str() && e["payload"]["to"] == "acked"
                })
                && thread_summary(port, &token, &t)["turn_state"] == "running"
        }),
        "acked and running: {:?}",
        envelopes(port, &token, &t)
    );
    // Past several of the wait's 250 ms polls: still waiting for the turn's end.
    std::thread::sleep(Duration::from_secs(1));
    assert!(wait.running(), "returned early: {}", wait.stdout());
    std::fs::write(&stop_gate, b"").unwrap();
    emitted_ok(&rx, "Stop");
    let status = wait.wait_within(WAIT);
    assert!(status.success(), "{status:?}: {}", wait.stderr());
    let out: Value = serde_json::from_str(wait.stdout().trim()).unwrap();
    assert_eq!(out["turn_state"], "idle", "{out}");
    assert_eq!(out["process_state"], "running", "{out}");
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

/// C1-15: a turn whose `Stop` is followed by a background subagent's tool hooks, through the
/// real emitter, settles, and the live launch then takes the next prompt.
fn subagent_tool_hooks_settle() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let emitter = env!("CARGO_BIN_EXE_chaldea");
    let gate = SessionGate::new();
    let [flag, path] = gate.args();
    let stop = tempfile::tempdir().unwrap();
    let stop_gate = stop.path().join("stop");
    let stop_arg = stop_gate.to_string_lossy().into_owned();
    let (mut daemon, port, rx) = claude_daemon(
        &labels,
        &d.path,
        &[
            "--mode",
            "echo",
            "--emitter",
            emitter,
            "--agent",
            "claude",
            "--directives",
            &flag,
            &path,
            "--stop-gate",
            &stop_arg,
        ],
    );
    let (t, _) = spawn_claude(&labels, &d.path, cwd.path(), None);
    gate.open();
    emitted_ok(&rx, "SessionStart");
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    events_of(port, &token, &t, "readiness_observed", 1);
    std::fs::write(&stop_gate, b"").unwrap();
    sent_and_acked(&labels, &d.path, port, &token, &t, "@fake subagent", 1);
    for e in ["UserPromptSubmit", "Stop", "PreToolUse", "PostToolUse"] {
        emitted_ok(&rx, e);
    }
    let ready = events_of(port, &token, &t, "readiness_observed", 2);
    assert_eq!(
        ready[1]["payload"]["evidence"], "stop_settled",
        "{}",
        ready[1]
    );
    let all = envelopes(port, &token, &t);
    let seq = |e: &Value| e["seq"].as_u64().unwrap();
    let stopped = of_kind(&all, "status_changed")
        .into_iter()
        .find(|e| e["payload"]["cause"] == "turn_stopped")
        .map(seq)
        .unwrap();
    let activity: Vec<u64> = of_kind(&all, "tool_activity")
        .into_iter()
        .map(seq)
        .collect();
    assert_eq!(activity.len(), 2, "{all:?}");
    assert!(
        activity.iter().all(|&s| stopped < s && s < seq(&ready[1])),
        "{all:?}"
    );
    std::fs::write(&stop_gate, b"").unwrap();
    sent_and_acked(&labels, &d.path, port, &token, &t, "again", 2);
    emitted_ok(&rx, "UserPromptSubmit");
    emitted_ok(&rx, "Stop");
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

/// wait-turn AC-2 and AC-3: before any card, `wait --until needs-owner` times out saying the
/// condition was not reached (exit 4); once a permission card is open with no attention cause,
/// it returns that summary.
fn wait_needs_owner_on_card() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let emitter = env!("CARGO_BIN_EXE_chaldea");
    let gate = SessionGate::new();
    let [flag, path] = gate.args();
    let (mut daemon, port, rx) = claude_daemon(
        &labels,
        &d.path,
        &[
            "--mode",
            "echo",
            "--emitter",
            emitter,
            "--agent",
            "claude",
            "--directives",
            &flag,
            &path,
        ],
    );
    let (t, _) = spawn_claude(&labels, &d.path, cwd.path(), None);
    gate.open();
    emitted_ok(&rx, "SessionStart");
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    events_of(port, &token, &t, "readiness_observed", 1);
    let (code, _, err) = agent(
        &labels,
        &d.path,
        &["wait", &t, "--until", "needs-owner", "--timeout", "1s"],
    );
    assert_eq!(code, 4, "{err}");
    assert!(
        err.contains("the wait's condition (needs-owner) was not reached within 1s"),
        "{err}"
    );
    // The directive typed as raw keys: a human write, which raises no attention.
    let mut keys = vec!["key", t.as_str()];
    let line = "@fake permission-hold";
    let chars: Vec<String> = line.chars().map(String::from).collect();
    keys.extend(chars.iter().map(String::as_str));
    keys.push("enter");
    let (code, _, err) = agent(&labels, &d.path, &keys);
    assert_eq!(code, 0, "{err}");
    let (code, v, err) = agent(
        &labels,
        &d.path,
        &["wait", &t, "--until", "needs-owner", "--timeout", "30s"],
    );
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["turn_state"], "awaiting_approval", "{v}");
    assert_eq!(v["attention_count"], 0, "{v}");
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

/// R2-C8 `wait_task_after_input` (e2e, `docs/design/r2-role-tag.md` D5): with an earlier
/// `blocked` report visible, `wait --until task --input` for the answer's input reads that
/// history and polls again (seen in the daemon's request log) while FakeCli holds the input's
/// turn at its `Stop`; then it returns the report made after the input while the turn is still
/// running.
fn wait_task_after_input() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let emitter = env!("CARGO_BIN_EXE_chaldea");
    let gate = SessionGate::new();
    let [flag, path] = gate.args();
    let stop = tempfile::tempdir().unwrap();
    let stop_gate = stop.path().join("stop");
    let stop_arg = stop_gate.to_string_lossy().into_owned();
    let (mut daemon, port, rx) = claude_daemon(
        &labels,
        &d.path,
        &[
            "--mode",
            "echo",
            "--emitter",
            emitter,
            "--agent",
            "claude",
            &flag,
            &path,
            "--stop-gate",
            &stop_arg,
        ],
    );
    let (t, _) = spawn_claude(&labels, &d.path, cwd.path(), None);
    gate.open();
    emitted_ok(&rx, "SessionStart");
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    events_of(port, &token, &t, "readiness_observed", 1);
    let report = |summary: &str| {
        let (code, v, err) = agent(
            &labels,
            &d.path,
            &[
                "task",
                "set",
                "blocked",
                "--summary",
                summary,
                "--thread",
                &t,
            ],
        );
        assert_eq!(code, 0, "{err}");
        assert_eq!(v["task_state"], "blocked", "{v}");
    };
    report("D-0001: alpha or beta?");
    let (code, v, err) = agent(&labels, &d.path, &["send", &t, "D-0001: alpha"]);
    assert_eq!(code, 0, "{err}");
    let input = v["input_id"].as_str().unwrap().to_owned();
    assert!(
        wait_for(|| {
            of_kind(&envelopes(port, &token, &t), "input_state_changed")
                .iter()
                .any(|e| {
                    e["payload"]["input_id"] == input.as_str() && e["payload"]["to"] == "acked"
                })
                && thread_summary(port, &token, &t)["turn_state"] == "running"
        }),
        "acked and running: {:?}",
        envelopes(port, &token, &t)
    );
    // The daemon logs each request's route as it finishes; only the waiter reads from here on.
    let logged = daemon.stderr().len();
    let mut wait = Proc::spawn(&mut cmd(
        &labels,
        &d.path,
        &[
            "wait",
            &t,
            "--until",
            "task",
            "--input",
            &input,
            "--timeout",
            "60s",
        ],
        &[],
    ));
    // Summary, snapshot, history pages (the stale report), then a summary again: the waiter
    // passed over the stale report and polls on.
    let reads = || -> String {
        daemon.stderr()[logged..]
            .lines()
            .filter(|l| l.contains("request finished") && l.contains("method=\"GET\""))
            .filter_map(|l| {
                if l.contains("route=/api/threads/{thread_id} ") {
                    Some('S')
                } else if l.contains("route=/api/events ") {
                    Some('E')
                } else {
                    None
                }
            })
            .collect()
    };
    assert!(
        wait_for(|| {
            let r = reads();
            r.find("SEE").is_some_and(|i| r[i + 3..].contains('S')) || !wait.running()
        }),
        "no re-poll after the history read: {}",
        reads()
    );
    assert!(
        wait.running(),
        "returned on the stale report: {} {}",
        wait.stdout(),
        wait.stderr()
    );
    report("D-0002: gamma or delta?");
    let status = wait.wait_within(WAIT);
    assert!(status.success(), "{status:?}: {}", wait.stderr());
    let out: Value = serde_json::from_str(wait.stdout().trim()).unwrap();
    assert_eq!(out["task_state"], "blocked", "{out}");
    assert_eq!(out["task_summary"], "D-0002: gamma or delta?", "{out}");
    assert_eq!(out["turn_state"], "running", "{out}");
    std::fs::write(&stop_gate, b"").unwrap();
    emitted_ok(&rx, "Stop");
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

/// C1-10 (hook half): after a stop, `resume` starts FakeCli with `--resume <session>`; its
/// `SessionStart` of that session binds the new launch, with readiness, and a sent prompt is
/// acknowledged.
fn claude_resume_rebinds() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let emitter = env!("CARGO_BIN_EXE_chaldea");
    let gate = SessionGate::new();
    let [flag, path] = gate.args();
    let (mut daemon, port, rx) = claude_daemon(
        &labels,
        &d.path,
        &[
            "--mode",
            "echo",
            "--emitter",
            emitter,
            "--agent",
            "claude",
            &flag,
            &path,
        ],
    );
    let (t, l) = spawn_claude(&labels, &d.path, cwd.path(), None);
    gate.open();
    emitted_ok(&rx, "SessionStart");
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    events_of(port, &token, &t, "readiness_observed", 1);
    let (code, _, err) = agent(&labels, &d.path, &["stop", &t]);
    assert_eq!(code, 0, "{err}");
    gate.close();
    let (code, v, err) = agent(&labels, &d.path, &["resume", &t]);
    assert_eq!(code, 0, "{err}");
    gate.open();
    let l2 = v["launch_id"].as_str().unwrap().to_owned();
    assert_ne!(l2, l);
    let hello = next_report(&rx, "the resumed hello", |v| {
        v["event"] == "hello" && argv_after(v, "--resume").is_some()
    });
    assert_eq!(
        argv_after(&hello, "--resume").as_deref(),
        Some(l.as_str()),
        "{hello}"
    );
    assert_eq!(argv_after(&hello, "--session-id"), None, "{hello}");
    emitted_ok(&rx, "SessionStart");
    let bound = events_of(port, &token, &t, "session_bound", 2);
    assert_eq!(bound[1]["payload"]["launch_id"], l2.as_str());
    assert_eq!(bound[1]["payload"]["session_id"], l.as_str());
    let ready = events_of(port, &token, &t, "readiness_observed", 2);
    assert_eq!(ready[1]["payload"]["launch_id"], l2.as_str());
    sent_and_acked(&labels, &d.path, port, &token, &t, "again", 1);
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

/// C1-13: a Claude launch whose CLI never sends `SessionStart` (FakeCli `echo` with DECSET
/// 2004 on and no emitter) carries `session_start_timeout`, and its first prompt never enters
/// the write path. The daemon is its own process here, so its 20 s passes in real time; the
/// version on a controlled clock, with the daemon's own view of DECSET 2004 and the PTY's
/// bytes, is `stall_before_session_start` (daemon unit tests).
fn claude_stall() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let (mut daemon, port, rx) = claude_daemon(&labels, &d.path, &["--mode", "echo"]);
    let (t, _) = spawn_claude(&labels, &d.path, cwd.path(), Some("first"));
    next_report(&rx, "hello", |v| v["event"] == "hello");
    next_report(&rx, "DECSET 2004 written", |v| {
        v["event"] == "bracketed_paste_on"
    });
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    // The timeout is 20 s from the launch's start; the tick raises it.
    let end = std::time::Instant::now() + std::time::Duration::from_secs(45);
    while !envelopes(port, &token, &t)
        .iter()
        .any(|e| e["payload"].to_string().contains("session_start_timeout"))
    {
        assert!(
            std::time::Instant::now() < end,
            "no session_start_timeout within 45 s"
        );
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    // The write path moves an input to `sending` before its first byte (mvp §2.3): the first
    // prompt still `queued`, with no state change, wrote nothing.
    let evs = envelopes(port, &token, &t);
    let created = of_kind(&evs, "input_created");
    assert_eq!(created.len(), 1, "{evs:?}");
    assert_eq!(created[0]["payload"]["initial_state"], "queued");
    assert!(of_kind(&evs, "input_state_changed").is_empty(), "{evs:?}");
    assert!(of_kind(&evs, "user_message").is_empty());
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

/// C1-14 (D5): FakeCli `hooks` binds its launch, then sends another session's `SessionStart`
/// (`clear`) and `UserPromptSubmit`, then its own session's: the other session's are
/// `foreign_session`, the binding stays, and the own prompt is a `user_message`.
fn claude_session_switch() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let emitter = env!("CARGO_BIN_EXE_chaldea");
    let other = "11111111-1111-4111-8111-111111111111";
    let gate = SessionGate::new();
    let script = serde_json::json!([
        { "wait_file": gate.path() },
        { "emit": { "hook_event_name": "SessionStart", "session_id": "$SESSION", "transcript_path": null, "source": "startup" } },
        { "emit": { "hook_event_name": "SessionStart", "session_id": other, "transcript_path": null, "source": "clear" } },
        { "emit": { "hook_event_name": "UserPromptSubmit", "session_id": other, "prompt": "other" } },
        { "emit": { "hook_event_name": "UserPromptSubmit", "session_id": "$SESSION", "prompt": "own" } },
    ])
    .to_string();
    let (mut daemon, port, rx) = claude_daemon(
        &labels,
        &d.path,
        &[
            "--mode",
            "hooks",
            "--emitter",
            emitter,
            "--agent",
            "claude",
            "--script",
            &script,
        ],
    );
    let (t, l) = spawn_claude(&labels, &d.path, cwd.path(), None);
    gate.open();
    let hello = next_report(&rx, "hello", |v| v["event"] == "hello");
    assert_eq!(
        argv_after(&hello, "--session-id").as_deref(),
        Some(l.as_str()),
        "{hello}"
    );
    let waited = next_report(&rx, "wait_file step 0", |v| v["event"] == "wait_file");
    assert_eq!(waited["found"], true, "the gate expired: {waited}");
    for step in 1..5 {
        let v = next_report(&rx, &format!("emitted step {step}"), |v| {
            v["event"] == "emitted" && v["step"] == step
        });
        assert_eq!(v["code"], 0, "{v}");
    }
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    let msgs = events_of(port, &token, &t, "user_message", 1);
    assert_eq!(msgs.len(), 1, "{msgs:?}");
    assert_eq!(msgs[0]["payload"]["prompt"]["inline"], "own", "{}", msgs[0]);
    let events = envelopes(port, &token, &t);
    let reasons: Vec<&Value> = of_kind(&events, "raw_unknown")
        .iter()
        .map(|e| &e["payload"]["reason"])
        .collect();
    assert_eq!(reasons, [&Value::from("foreign_session"); 2], "{events:?}");
    let bound = of_kind(&events, "session_bound");
    assert_eq!(bound.len(), 1, "{events:?}");
    assert_eq!(bound[0]["payload"]["session_id"], l.as_str());
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

/// C1-12: `chaldea inspect` through the binary, with the owner token read from the state
/// directory: the snapshot and the live screen of the same launch (exit 0), a plain output
/// that ends with the screen, and an unknown thread (exit 1).
fn inspect_reads_thread() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let report = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = format!("127.0.0.1:{}", report.local_addr().unwrap().port());
    let (mut daemon, _) = daemon(
        &labels,
        &d.path,
        &[
            "--mode",
            "banner",
            "--report",
            &addr,
            "--max-life-secs",
            "120",
        ],
    );
    let t = spawn_codex(&labels, &d.path, cwd.path());
    // FakeCli's report connection, within `WAIT`.
    report.set_nonblocking(true).unwrap();
    let end = Instant::now() + WAIT;
    let conn = loop {
        match report.accept() {
            Ok((c, _)) => break c,
            Err(e) if e.kind() == ErrorKind::WouldBlock && Instant::now() < end => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(e) => panic!("FakeCli opened no report connection: {e}"),
        }
    };
    conn.set_nonblocking(false).unwrap();
    conn.set_read_timeout(Some(WAIT)).unwrap();
    let written = BufReader::new(conn)
        .lines()
        .any(|l| l.is_ok_and(|l| l.contains("banner_written")));
    assert!(written, "FakeCli wrote its output");
    let (code, v, err) = agent(&labels, &d.path, &["inspect", &t, "--json"]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["thread_id"], t.as_str(), "{v}");
    assert_eq!(v["snapshot"]["thread"]["thread_id"], t.as_str(), "{v}");
    assert_eq!(
        (&v["summary"], &v["snapshot_error"]),
        (&Value::Null, &Value::Null)
    );
    assert_eq!(v["screen_error"], Value::Null, "{v}");
    assert_eq!(
        v["screen"]["launch_id"], v["snapshot"]["launch"]["launch_id"],
        "{v}"
    );
    let rows = v["screen"]["rows"].as_u64().unwrap();
    assert_eq!(v["screen"]["lines"].as_array().unwrap().len() as u64, rows);
    let (code, out, err) = run_to_exit(&mut cmd(&labels, &d.path, &["inspect", &t], &[]));
    assert_eq!(code, 0, "{err}");
    assert!(
        out.starts_with(&format!("thread {t}: process running")),
        "{out}"
    );
    assert!(out.contains("\nscreen: "), "{out}");
    let (code, _, err) = agent(
        &labels,
        &d.path,
        &["inspect", "00000000-0000-0000-0000-00000000dead"],
    );
    assert_eq!(code, 1, "{err}");
    assert!(err.contains("no such thread"), "{err}");
    let (code, _, _) = agent(&labels, &d.path, &["stop", &t]);
    assert_eq!(code, 0);
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

/// The thread's events with what differs between runs removed: ids, stamps, positions, and
/// process identities.
fn shape(port: u16, token: &str, thread: &str) -> Vec<Value> {
    let (status, body) = request_complete(
        port,
        "GET",
        &format!("/api/events?stream_id=thread:{thread}&limit=1000"),
        token,
        None,
    );
    assert_eq!(status, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    v["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            let mut p = e["payload"].clone();
            if let Some(o) = p.as_object_mut() {
                for k in [
                    "launch_id",
                    "input_id",
                    "argv_digest",
                    "pid",
                    "start_time",
                    "pgid_or_job",
                    "sent_after_seq",
                    "expected_previous",
                    "thread_id",
                    "worktree_id",
                ] {
                    o.remove(k);
                }
            }
            serde_json::json!({ "kind": e["kind"], "payload": p })
        })
        .collect()
}

/// PR10a1-CL-18: what the CLI prints changes no state: a launch that printed state-shaped
/// text and a silent one, each stopped after its output was written (the stop's close
/// finishes the drain before the exit is recorded), record the same events.
fn banner_changes_nothing() {
    let labels = Labels::new();
    let mut runs = Vec::new();
    for role in ["banner", "silent"] {
        let d = state();
        let cwd = tempfile::tempdir().unwrap();
        let report = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = format!("127.0.0.1:{}", report.local_addr().unwrap().port());
        let (mut daemon, port) = daemon(
            &labels,
            &d.path,
            &[
                "--mode",
                "banner",
                "--role",
                role,
                "--report",
                &addr,
                "--max-life-secs",
                "120",
            ],
        );
        let t = spawn_codex(&labels, &d.path, cwd.path());
        report.set_nonblocking(false).unwrap();
        let (conn, _) = report.accept().unwrap();
        conn.set_read_timeout(Some(WAIT)).unwrap();
        let mut lines = BufReader::new(conn).lines();
        let written = lines.any(|l| l.is_ok_and(|l| l.contains("banner_written")));
        assert!(written, "{role}: FakeCli wrote its output");
        let (code, _, err) = agent(&labels, &d.path, &["stop", &t]);
        assert_eq!(code, 0, "{err}");
        let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
        runs.push(shape(port, &token, &t));
        assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
    }
    assert_eq!(runs[0], runs[1]);
}

/// Every `hello` FakeCli processes send to `report`, as `(role, pid)`, on a channel.
fn hellos(report: TcpListener) -> std::sync::mpsc::Receiver<(String, u32)> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for conn in report.incoming() {
            let Ok(conn) = conn else { return };
            let tx = tx.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(conn).lines() {
                    let Ok(line) = line else { return };
                    let Ok(v) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    if v["event"] == "hello"
                        && let (Some(role), Some(pid)) = (v["role"].as_str(), v["pid"].as_u64())
                    {
                        let _ = tx.send((role.to_owned(), u32::try_from(pid).unwrap()));
                    }
                }
            });
        }
    });
    rx
}

fn gone(pid: u32) -> bool {
    matches!(
        chaldea_pty_runtime::process::lookup(pid),
        chaldea_pty_runtime::process::Lookup::Gone
    )
}

/// PR10a1-CL-11 `stop_kills_tree`, P-2: a launch's leader with a sleeper child, and an
/// unrelated sleeper: within `RequestStart` + 5 s every pid of the tree is gone and the
/// unrelated one lives; the reply has `confirmed_within_deadline: true`; on macOS the
/// leader's exit shows a signal, on Windows an exit code and no signal.
fn stop_kills_tree() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let report = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = format!("127.0.0.1:{}", report.local_addr().unwrap().port());
    let seen = hellos(report);
    let mut unrelated = Proc::spawn(
        std::process::Command::new(fake_cli())
            .args([
                "--mode",
                "sleeper",
                "--role",
                "unrelated",
                "--report",
                &addr,
                "--max-life-secs",
                "120",
            ])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped()),
    );
    let (mut daemon, _) = daemon(
        &labels,
        &d.path,
        &[
            "--mode",
            "spawn-tree",
            "--roles",
            "plain",
            "--report",
            &addr,
            "--max-life-secs",
            "120",
        ],
    );
    let t = spawn_codex(&labels, &d.path, cwd.path());
    let mut pids = std::collections::HashMap::new();
    while !["unrelated", "spawn-tree", "plain"]
        .iter()
        .all(|r| pids.contains_key(*r))
    {
        let (role, pid) = seen.recv_timeout(WAIT).expect("every hello");
        pids.insert(role, pid);
    }
    let started = std::time::Instant::now();
    let (code, v, err) = agent(&labels, &d.path, &["stop", &t]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["confirmed_within_deadline"], true, "{v}");
    for role in ["spawn-tree", "plain"] {
        assert!(
            support::wait_for(|| gone(pids[role])),
            "{role} {} is gone",
            pids[role]
        );
    }
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    assert!(!gone(pids["unrelated"]), "the unrelated sleeper lives");
    if cfg!(windows) {
        assert!(v["exit_code"].is_number() && v["signal"].is_null(), "{v}");
    } else {
        assert!(v["signal"].is_number(), "{v}");
    }
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
    let _ = unrelated.child.kill();
}

/// The owner's `POST /api/commands/spawn` with `command_id`, on its own thread (it may
/// never be answered).
fn spawn_request(port: u16, token: String, body: String) -> std::thread::JoinHandle<(u16, String)> {
    std::thread::spawn(move || {
        request_complete(port, "POST", "/api/commands/spawn", &token, Some(&body))
    })
}

/// The one thread's events, as kinds and payloads.
fn thread_events(port: u16, token: &str) -> (String, Vec<(String, Value)>) {
    let (status, body) = request_complete(port, "GET", "/api/threads", token, None);
    assert_eq!(status, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    let threads = v["threads"].as_array().unwrap();
    assert_eq!(threads.len(), 1, "{v}");
    let t = threads[0]["thread_id"].as_str().unwrap().to_owned();
    let (status, body) = request_complete(
        port,
        "GET",
        &format!("/api/events?stream_id=thread:{t}&limit=1000"),
        token,
        None,
    );
    assert_eq!(status, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    let events = v["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| (e["kind"].as_str().unwrap().to_owned(), e["payload"].clone()))
        .collect();
    (t, events)
}

/// A daemon held at `pause` while a spawn runs, then, after `before_kill`, killed by its
/// PID.
fn crash_at(
    labels: &Labels,
    dir: &Path,
    args: &[&str],
    pause: &str,
    body: &str,
    before_kill: impl FnOnce(),
) {
    let gate = Gate::new();
    let (mut d, port) = daemon_with(
        labels,
        dir,
        args,
        &[
            (SUPERVISOR_PAUSE, OsStr::new(pause)),
            (SUPERVISOR_GATE, gate.path().as_os_str()),
        ],
    );
    let token = chaldea_daemon::lifecycle::read_owner_token(dir).unwrap();
    // The daemon dies before it answers: the reply is not read.
    let request = format!(
        "POST /api/commands/spawn HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut conn = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    std::io::Write::write_all(&mut conn, request.as_bytes()).unwrap();
    assert!(gate.reached(WAIT), "the supervisor reached {pause}");
    before_kill();
    d.child.kill().unwrap();
    let _ = d.wait();
    gate.waiter_killed();
    drop(conn);
}

/// PR10a1-CL-8 `retry_after_crash_is_unknown`: a crash after the reservation committed;
/// after the restart the same `command_id` is 409 `unknown_after_crash`, with one
/// `launch_reserved` and the launch `unknown_after_crash`.
fn retry_after_crash_is_unknown() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let body = serde_json::json!({
        "command_id": uuid_v4(),
        "args": { "agent": "codex", "cwd": cwd.path().to_string_lossy() }
    })
    .to_string();
    let args = ["--mode", "sleeper", "--max-life-secs", "120"];
    crash_at(&labels, &d.path, &args, "after_reserve", &body, || {});
    let (mut daemon, port) = daemon(&labels, &d.path, &args);
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    let (status, reply) = spawn_request(port, token.clone(), body).join().unwrap();
    assert_eq!(status, 409, "{reply}");
    assert!(reply.contains("unknown_after_crash"), "{reply}");
    let (_, events) = thread_events(port, &token);
    let reserved = events
        .iter()
        .filter(|(k, _)| k == "launch_reserved")
        .count();
    assert_eq!(reserved, 1, "{events:?}");
    let exited = &events.iter().find(|(k, _)| k == "launch_exited").unwrap().1;
    assert_eq!(exited["reason"], "unknown_after_crash");
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

/// PR10a1-CL-8 `crash_after_child_created`: a crash after `Session::spawn` returned, with
/// the real child created (its `hello` seen): after the restart the launch is
/// `unknown_after_crash`, death unconfirmed.
fn crash_after_child_created() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let report = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = format!("127.0.0.1:{}", report.local_addr().unwrap().port());
    let seen = hellos(report);
    let body = serde_json::json!({
        "command_id": uuid_v4(),
        "args": { "agent": "codex", "cwd": cwd.path().to_string_lossy() }
    })
    .to_string();
    let args = [
        "--mode",
        "sleeper",
        "--report",
        &addr,
        "--max-life-secs",
        "120",
    ];
    let mut child = 0;
    crash_at(&labels, &d.path, &args, "after_spawn", &body, || {
        child = seen.recv_timeout(WAIT).expect("the child was created").1;
    });
    let (mut daemon, port) = daemon(&labels, &d.path, &args);
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    let (_, events) = thread_events(port, &token);
    assert!(
        !events.iter().any(|(k, _)| k == "launch_started"),
        "{events:?}"
    );
    let exited = &events.iter().find(|(k, _)| k == "launch_exited").unwrap().1;
    assert_eq!(exited["reason"], "unknown_after_crash");
    assert_eq!(exited["death_confirmed"], false);
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
    // The crashed daemon's child: ended by the test that caused it.
    #[cfg(unix)]
    if !gone(child) {
        support::term(child, rustix::process::Signal::KILL);
    }
    assert!(support::wait_for(|| gone(child)));
}

/// PR10a1-CL-36 `left_running_exit`: a daemon whose launch's close abandons `pty-wait`
/// keeps that token counted: `chaldea daemon stop` prints `stopped` and exits 0, while the
/// daemon exits 1 with `lock_held_at_exit`.
fn left_running_exit() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let (mut daemon, _) = daemon_with(
        &labels,
        &d.path,
        &["--mode", "sleeper"],
        &[(FAKE_PTY_HOLD_WAITER, OsStr::new("1"))],
    );
    let _t = spawn_codex(&labels, &d.path, cwd.path());
    let (code, out, err) = run_to_exit(&mut cmd(&labels, &d.path, &["daemon", "stop"], &[]));
    assert_eq!(code, 0, "{err}");
    assert!(out.contains("stopped"), "{out}");
    assert_eq!(daemon.code(), 1, "{}", daemon.stderr());
    assert!(
        daemon.stderr().contains("lock_held_at_exit"),
        "{}",
        daemon.stderr()
    );
}

fn uuid_v4() -> String {
    chaldea_core::ids::CommandId(uuid::Uuid::new_v4()).to_string()
}

/// The thread stream `t`'s envelopes.
fn envelopes(port: u16, token: &str, t: &str) -> Vec<Value> {
    let (status, body) = request_complete(
        port,
        "GET",
        &format!("/api/events?stream_id=thread:{t}&limit=1000"),
        token,
        None,
    );
    assert_eq!(status, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    v["events"].as_array().unwrap().clone()
}

fn of_kind<'a>(events: &'a [Value], kind: &str) -> Vec<&'a Value> {
    events.iter().filter(|e| e["kind"] == kind).collect()
}

/// A daemon held at `prober_start` on `gate`.
fn held_at_probe(labels: &Labels, dir: &Path, args: &[&str], gate: &Gate) -> (Proc, u16) {
    let (d, port) = daemon_with(
        labels,
        dir,
        args,
        &[
            (SUPERVISOR_PAUSE, OsStr::new("prober_start")),
            (SUPERVISOR_GATE, gate.path().as_os_str()),
        ],
    );
    assert!(gate.reached(WAIT), "the prober reached prober_start");
    (d, port)
}

/// PR10a2-CL-4 `second_crash_before_probe`: daemon 1 is killed with a live leader and a
/// positional input `sent`; daemon 2 is killed at `prober_start` after its reconcilers
/// committed; daemon 3's probe, once released, records the leader with the host's unchecked
/// scope. On macOS the leader outlives the crashes and the probe ends it (`gone`); on Windows
/// daemon 1's kill already ended it (its kill-on-close job), so the probe finds it `gone`, or
/// `replaced` once another process holds its freed pid, or `invalid` when that process is
/// daemon 3 itself (the daemon's own pid is never read or signalled). Either way the recorded
/// leader is not live after the probe. No command is sent, death stays unconfirmed, daemon 1's
/// events stay a prefix of the stream, and the one input change is the restart's
/// `sent -> unconfirmed`.
fn second_crash_before_probe() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let report = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = format!("127.0.0.1:{}", report.local_addr().unwrap().port());
    let seen = hellos(report);
    // macOS: a leader that survives the hangup of its terminal, so only the probe ends it.
    #[cfg(unix)]
    let (role, args) = (
        "ignore-term",
        [
            "--mode",
            "sleeper",
            "--role",
            "ignore-term",
            "--report",
            &addr,
            "--max-life-secs",
            "120",
        ],
    );
    #[cfg(windows)]
    let (role, args) = (
        "plain",
        [
            "--mode",
            "sleeper",
            "--role",
            "plain",
            "--report",
            &addr,
            "--max-life-secs",
            "120",
        ],
    );
    let (mut d1, port) = daemon(&labels, &d.path, &args);
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    let (code, v, err) = agent(
        &labels,
        &d.path,
        &[
            "spawn",
            "--agent",
            "codex",
            "--cwd",
            &cwd.path().to_string_lossy(),
            "--prompt",
            "hello",
        ],
    );
    assert_eq!(code, 0, "{err}");
    let t = v["thread_id"].as_str().unwrap().to_owned();
    let before = envelopes(port, &token, &t);
    let started = &of_kind(&before, "launch_started")[0]["payload"];
    let leader = u32::try_from(started["pid"].as_u64().unwrap()).unwrap();
    // Its hello: the leader's handlers are in place.
    assert_eq!(
        seen.recv_timeout(WAIT).expect("the leader's hello"),
        (role.to_owned(), leader)
    );
    let start = started["start_time"].as_str().unwrap().to_owned();
    assert!(
        of_kind(&before, "input_state_changed")
            .iter()
            .any(|e| e["payload"]["to"] == "sent"),
        "{before:?}"
    );
    d1.child.kill().unwrap();
    let _ = d1.wait();
    // Daemon 2: its reconcilers committed, killed before its probe.
    let gate = Gate::new();
    let (mut d2, _) = held_at_probe(&labels, &d.path, &args, &gate);
    d2.child.kill().unwrap();
    let _ = d2.wait();
    gate.waiter_killed();
    // Daemon 3: the leader is still live with its recorded start (macOS), then the probe.
    let gate = Gate::new();
    let (mut d3, port) = held_at_probe(&labels, &d.path, &args, &gate);
    let serving = support::serving_record(&d.path);
    let instance = serving.instance.clone();
    #[cfg(unix)]
    match chaldea_pty_runtime::process::lookup(leader) {
        chaldea_pty_runtime::process::Lookup::Live(e) => {
            assert_eq!(e.identity.start_time, start);
        }
        other => panic!("the leader before the probe: {other:?}"),
    }
    gate.release();
    let mut leader_at_probe = None;
    assert!(
        support::wait_for(|| {
            if of_kind(&envelopes(port, &token, &t), "launch_evidence").is_empty() {
                return false;
            }
            leader_at_probe = Some(leader_lookup(leader));
            true
        }),
        "the probe's evidence"
    );
    let after = envelopes(port, &token, &t);
    #[cfg(not(windows))]
    assert_eq!(
        leader_at_probe,
        Some(chaldea_pty_runtime::process::Lookup::Gone)
    );
    // Windows reuses freed pids: the leader is gone, or a later process holds its pid.
    #[cfg(windows)]
    assert!(
        match &leader_at_probe {
            Some(chaldea_pty_runtime::process::Lookup::Gone) => true,
            Some(chaldea_pty_runtime::process::Lookup::Live(e)) => e.identity.start_time != start,
            _ => false,
        },
        "the leader after the probe: {leader_at_probe:?}"
    );
    assert_eq!(after[..before.len()], before[..], "an unchanged prefix");
    let evidence = of_kind(&after, "launch_evidence");
    assert_eq!(evidence.len(), 1, "{after:?}");
    let scope = if cfg!(windows) {
        "unrecorded_job_and_outside_job"
    } else {
        "unrecorded_session_members"
    };
    // Windows: the kill-on-close job ended the leader at daemon 1's kill, and Windows reuses
    // freed pids, so the probe may find another process holding the leader's pid
    // (`replaced`), or daemon 3 may hold it, and the daemon's own pid is `invalid`
    // (supervisor-recovery §2.2 "Validation"). macOS: the leader lives until the probe ends it.
    let observed = evidence[0]["payload"]["identities"][0]["observed"].clone();
    #[cfg(windows)]
    assert!(
        observed == "gone"
            || observed == "replaced"
            || (observed == "invalid" && leader == serving.pid),
        "{observed}: leader {leader}, daemon 3 {}",
        serving.pid
    );
    #[cfg(not(windows))]
    assert_eq!(observed, "gone");
    assert_eq!(
        evidence[0]["payload"],
        serde_json::json!({
            "launch_id": started["launch_id"],
            "source": "probe",
            "identities": [{ "pid": leader, "start_time": start, "observed": observed }],
            "unchecked": [scope],
            "probe_run": instance,
        })
    );
    let tail = &after[before.len()..];
    let inputs = of_kind(tail, "input_state_changed");
    assert_eq!(inputs.len(), 1, "{tail:?}");
    assert_eq!(inputs[0]["payload"]["from"], "sent");
    assert_eq!(inputs[0]["payload"]["to"], "unconfirmed");
    assert!(of_kind(&after, "launch_death_confirmed").is_empty());
    assert!(tail.iter().all(|e| e["command_id"].is_null()), "{tail:?}");
    let (status, body) = request_complete(port, "GET", &format!("/api/threads/{t}"), &token, None);
    assert_eq!(status, 200, "{body}");
    let summary: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(summary["launch"]["exit_reason"], "daemon_restart");
    assert_eq!(summary["launch"]["death_confirmed"], false);
    assert_eq!(d3.stop_and_wait(&d.path), 0, "{}", d3.stderr());
}

/// `process::lookup` of `pid`; on Windows read again, at most 20 times 50 ms apart, while it
/// is `Unreadable` (a process created around the table's snapshot).
fn leader_lookup(pid: u32) -> chaldea_pty_runtime::process::Lookup {
    let mut l = chaldea_pty_runtime::process::lookup(pid);
    if cfg!(windows) {
        for _ in 0..20 {
            if !matches!(l, chaldea_pty_runtime::process::Lookup::Unreadable) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
            l = chaldea_pty_runtime::process::lookup(pid);
        }
    }
    l
}

/// The documentation test of RD9's exception (`docs/design/supervisor-recovery.md` §6): a
/// spawn-tree's `ignore-term` sleeper stays in the crashed launch's session with no recorded
/// identity; the restart's probe names `unrecorded_session_members`. The sleeper's fate is
/// printed, not asserted, and the test ends it.
#[cfg(target_os = "macos")]
fn unrecorded_member_after_crash() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let report = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = format!("127.0.0.1:{}", report.local_addr().unwrap().port());
    let seen = hellos(report);
    let args = [
        "--mode",
        "spawn-tree",
        "--roles",
        "ignore-term",
        "--report",
        &addr,
        "--max-life-secs",
        "120",
    ];
    let (mut d1, _) = daemon(&labels, &d.path, &args);
    let t = spawn_codex(&labels, &d.path, cwd.path());
    let sleeper = loop {
        let (role, pid) = seen.recv_timeout(WAIT).expect("the sleeper's hello");
        if role == "ignore-term" {
            break pid;
        }
    };
    d1.child.kill().unwrap();
    let _ = d1.wait();
    let (mut d2, port) = daemon(&labels, &d.path, &args);
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    let mut evidence = Value::Null;
    assert!(
        support::wait_for(|| {
            let events = envelopes(port, &token, &t);
            match of_kind(&events, "launch_evidence").first() {
                Some(e) => {
                    evidence = e["payload"].clone();
                    true
                }
                None => false,
            }
        }),
        "the probe's evidence"
    );
    assert_eq!(
        evidence["unchecked"],
        serde_json::json!(["unrecorded_session_members"])
    );
    eprintln!(
        "the unrecorded sleeper {sleeper} after the probe: {:?}",
        chaldea_pty_runtime::process::lookup(sleeper)
    );
    assert_eq!(d2.stop_and_wait(&d.path), 0, "{}", d2.stderr());
    if !gone(sleeper) {
        support::term(sleeper, rustix::process::Signal::KILL);
    }
    assert!(support::wait_for(|| gone(sleeper)));
}

/// PR10a2-CL-10 `a29_child_suspended` (Windows): the helper daemon runs inside a test job
/// from its first instruction; its first spawn is held after the suspended create, before
/// the assignment, and the helper is killed there. After a restart the launch is
/// `unknown_after_crash`, and the child is still suspended in the test's job, which ends it.
#[cfg(windows)]
fn a29_child_suspended() {
    use std::os::windows::process::CommandExt;

    use chaldea_pty_runtime::fake::{self, TestJob};
    use chaldea_pty_runtime::host::JobLimits;
    use support::faults::A29_GATE;

    /// `CREATE_SUSPENDED` (`winbase.h`).
    const CREATE_SUSPENDED: u32 = 0x0000_0004;

    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    // FakeCli under the agent's image name, so the child's image is the one PR 21 looks for.
    let bin = tempfile::tempdir().unwrap();
    let codex = bin.path().join("codex.exe");
    std::fs::copy(fake_cli(), &codex).unwrap();
    let args = ["--mode", "sleeper", "--max-life-secs", "120"];
    let mut argv = vec![codex.to_string_lossy().into_owned()];
    argv.extend(args.iter().map(|a| (*a).to_owned()));
    argv.push("--".to_owned());
    let json = serde_json::to_string(&argv).unwrap();
    let gate = Gate::new();
    let job = TestJob::new(JobLimits {
        kill_on_close: true,
        breakaway_ok: false,
        silent_breakaway_ok: false,
    })
    .unwrap();
    // `cmd` gives a `daemon run` without `--port` this state dir's reserved port.
    let run = ["daemon", "run"];
    let mut c = cmd(
        &labels,
        &d.path,
        &run,
        &[
            (AGENT_PROGRAM, OsStr::new(&json)),
            (A29_GATE, gate.path().as_os_str()),
        ],
    );
    c.creation_flags(CREATE_SUSPENDED);
    let mut helper = Proc::spawn(&mut c);
    job.assign(helper.pid()).unwrap();
    assert!(job.contains(helper.pid()).unwrap());
    assert!(fake::resume_process(helper.pid()).unwrap() >= 1);
    let port = helper.serving();
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    let body = serde_json::json!({
        "command_id": uuid_v4(),
        "args": { "agent": "codex", "cwd": cwd.path().to_string_lossy() }
    })
    .to_string();
    let request = format!(
        "POST /api/commands/spawn HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut conn = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    std::io::Write::write_all(&mut conn, request.as_bytes()).unwrap();
    assert!(gate.reached(WAIT), "the suspended create");
    let child: u32 = std::fs::read_to_string(gate.path().join("pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    helper.child.kill().unwrap();
    let _ = helper.wait();
    gate.waiter_killed();
    drop(conn);
    let (mut d2, port) = daemon(&labels, &d.path, &args);
    let (t, events) = thread_events(port, &token);
    let exited = &events.iter().find(|(k, _)| k == "launch_exited").unwrap().1;
    assert_eq!(exited["reason"], "unknown_after_crash");
    assert_eq!(exited["death_confirmed"], false);
    let suspended = fake::suspend_count(child).unwrap() >= 1;
    assert!(suspended, "the child runs");
    assert!(
        job.contains(child).unwrap(),
        "the child is in the test's job"
    );
    // PR 21's predicate on the real child: its image, its creation time, and the
    // reservation's `recorded_at`; the running daemon holds no job of it.
    let all = envelopes(port, &token, &t);
    let reserved = of_kind(&all, "launch_reserved")[0]["recorded_at"]
        .as_str()
        .unwrap()
        .to_owned();
    let reserved_ms = chaldea_core::launch::stamp_ms(&reserved).expect("a recorded_at stamp");
    let image = fake::image_path(child).unwrap();
    let created: u64 = fake::identify(child)
        .unwrap()
        .expect("the child's identity")
        .start_time
        .parse()
        .unwrap();
    let process = chaldea_core::launch::A29Process {
        suspended,
        in_daemon_job: false,
        image_path: &image.to_string_lossy(),
        created_filetime: created,
    };
    assert!(
        chaldea_core::launch::a29_candidate(chaldea_core::ids::Agent::Codex, reserved_ms, &process),
        "{image:?} created {created}, reserved {reserved}"
    );
    assert_eq!(d2.stop_and_wait(&d.path), 0, "{}", d2.stderr());
    // Closing the kill-on-close job ends the child the test caused.
    job.close();
    assert!(support::wait_for(|| matches!(
        chaldea_pty_runtime::process::lookup(child),
        chaldea_pty_runtime::process::Lookup::Gone
    )));
    drop(bin);
}

/// PR10a2-CL-3 on Windows: a spawn whose job assignment and then termination fail ends
/// `spawn_failed` with its suspended child alive and recorded in `failed_start`; after a
/// crash, the child is still alive with that identity when the next start reaches its probe,
/// and that probe signals it by its recorded identity and records it `gone`, with this run
/// as `probe_run`. Daemon 1 runs in a kill-on-close job the test owns from before it starts,
/// so its child is in that job too, and is held at `prober_start`, so only daemon 2 probes.
#[cfg(windows)]
fn assign_failure_child_probed() {
    use std::os::windows::process::CommandExt;

    use chaldea_pty_runtime::fake::{self, TestJob};
    use chaldea_pty_runtime::host::JobLimits;
    use chaldea_pty_runtime::process::{Lookup, lookup};
    use support::faults::WINDOWS_FAULT;

    /// `CREATE_SUSPENDED` (`winbase.h`).
    const CREATE_SUSPENDED: u32 = 0x0000_0004;

    /// Ends the failed start's child by its recorded identity when the test ends, a failed
    /// assertion included.
    struct EndChild(u32, String);

    impl Drop for EndChild {
        fn drop(&mut self) {
            if lookup(self.0) != Lookup::Gone && !fake::kill_verified(self.0, &self.1) {
                eprintln!("the failed start's child {} was not ended", self.0);
            }
        }
    }

    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let args = ["--mode", "sleeper", "--max-life-secs", "120"];
    let mut argv = vec![fake_cli().to_string_lossy().into_owned()];
    argv.extend(args.iter().map(|a| (*a).to_owned()));
    argv.push("--".to_owned());
    let json = serde_json::to_string(&argv).unwrap();
    let job = TestJob::new(JobLimits {
        kill_on_close: true,
        breakaway_ok: false,
        silent_breakaway_ok: false,
    })
    .unwrap();
    let gate = Gate::new();
    // `cmd` gives a `daemon run` without `--port` this state dir's reserved port.
    let run = ["daemon", "run"];
    let mut c = cmd(
        &labels,
        &d.path,
        &run,
        &[
            (AGENT_PROGRAM, OsStr::new(&json)),
            (WINDOWS_FAULT, OsStr::new("assign_terminate_denied")),
            (SUPERVISOR_PAUSE, OsStr::new("prober_start")),
            (SUPERVISOR_GATE, gate.path().as_os_str()),
        ],
    );
    c.creation_flags(CREATE_SUSPENDED);
    let mut d1 = Proc::spawn(&mut c);
    job.assign(d1.pid()).unwrap();
    assert!(fake::resume_process(d1.pid()).unwrap() >= 1);
    let port = d1.serving();
    assert!(gate.reached(WAIT), "daemon 1 held before its probe");
    let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();
    let (_, v, err) = agent(
        &labels,
        &d.path,
        &[
            "spawn",
            "--agent",
            "codex",
            "--cwd",
            &cwd.path().to_string_lossy(),
        ],
    );
    let (t, events) = thread_events(port, &token);
    let exited = &events
        .iter()
        .find(|(k, _)| k == "launch_exited")
        .unwrap_or_else(|| panic!("{v} {err} {events:?}"))
        .1;
    assert_eq!(exited["reason"], "spawn_failed", "{exited}");
    assert_eq!(exited["death_confirmed"], false);
    let child = u32::try_from(exited["failed_start"]["pid"].as_u64().unwrap()).unwrap();
    let start = exited["failed_start"]["start_time"]
        .as_str()
        .unwrap()
        .to_owned();
    let _end = EndChild(child, start.clone());
    assert!(
        job.contains(child).unwrap(),
        "the child is in the test's job"
    );
    d1.child.kill().unwrap();
    let _ = d1.wait();
    gate.waiter_killed();
    // Daemon 2, held before its probe: the child outlived daemon 1 with its recorded start.
    let gate = Gate::new();
    let (mut d2, port) = held_at_probe(&labels, &d.path, &args, &gate);
    let instance = support::serving_record(&d.path).instance;
    match lookup(child) {
        Lookup::Live(e) => assert_eq!(e.identity.start_time, start),
        other => panic!("the failed start's child before the probe: {other:?}"),
    }
    gate.release();
    let probes = |port| -> Vec<Value> {
        envelopes(port, &token, &t)
            .into_iter()
            .filter(|e| e["kind"] == "launch_evidence" && e["payload"]["source"] == "probe")
            .map(|e| e["payload"].clone())
            .collect()
    };
    assert!(
        support::wait_for(|| !probes(port).is_empty()),
        "the probe's evidence"
    );
    assert_eq!(
        probes(port),
        vec![serde_json::json!({
            "launch_id": exited["launch_id"],
            "source": "probe",
            "identities": [{ "pid": child, "start_time": start, "observed": "gone" }],
            "unchecked": ["unrecorded_job_and_outside_job"],
            "probe_run": instance,
        })]
    );
    assert_eq!(lookup(child), Lookup::Gone);
    assert_eq!(d2.stop_and_wait(&d.path), 0, "{}", d2.stderr());
}
