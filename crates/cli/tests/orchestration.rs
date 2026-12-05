//! The orchestration report path (`docs/design/o1-orchestration.md` D1, D4).
//!
//! O1-C11 `dispatch_launch_context`: this binary as `chaldea` with test seams
//! (`support::faults`) that log every state-directory resolution and owner-token read, run
//! with an owner token file present, `HOME` and `CHALDEA_STATE_DIR` unset, against a stub
//! daemon that records each request's `Authorization`.
//!
//! O1-C10 `wait_until_task_e2e`: a foreground daemon of this binary whose agent program is
//! FakeCli, driven through `chaldea task set` and `chaldea wait --until task`.

mod support;

use std::ffi::OsStr;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use chaldea_daemon::lifecycle::names;
use serde_json::{Value, json};
use support::faults::{AGENT_PROGRAM, CREDENTIAL_LOG, Labels, chaldea, cmd};
use support::runner::{Case, main as run_cases};
use support::{Proc, WAIT, marked_dir, request_complete, run_to_exit, state};

/// The first argument that makes this binary the worker a daemon launches
/// ([`worker_reports_from_launch_env`]).
const WORKER: &str = "--o1-worker";

fn main() {
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    if args.get(1).is_some_and(|a| a == WORKER) {
        worker(&args[2..]);
    }
    run_cases(&[
        Case {
            name: "dispatch_launch_context",
            run: dispatch_launch_context,
        },
        Case {
            name: "wait_until_task_e2e",
            run: wait_until_task_e2e,
        },
        Case {
            name: "worker_reports_from_launch_env",
            run: worker_reports_from_launch_env,
        },
    ]);
}

/// The launched worker: `<chaldea> task set completed --summary <summary>` with only the
/// environment its launch gave it, its outcome on stdout (the PTY), then alive for up to
/// 60 s so its launch stays current. The launch's own arguments after these are ignored.
fn worker(args: &[std::ffi::OsString]) -> ! {
    let (Some(chaldea), Some(summary)) = (args.first(), args.get(1)) else {
        std::process::exit(2);
    };
    let mut c = std::process::Command::new(chaldea);
    c.args([
        OsStr::new("task"),
        OsStr::new("set"),
        OsStr::new("completed"),
    ])
    .arg("--summary")
    .arg(summary)
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::piped());
    let (code, out, err) = run_to_exit(&mut c);
    println!("task set: {code} {} {}", out.trim(), err.trim());
    std::thread::sleep(std::time::Duration::from_secs(60));
    std::process::exit(0);
}

// ---- O1-C11 -----------------------------------------------------------------------------------

/// One request the stub read: its request line and `Authorization` value, and its body.
type Seen = (String, Option<String>, Value);

/// A daemon stand-in on `127.0.0.1` that answers `POST /api/commands/task_set` with a
/// `TaskSetResult` of its own arguments, every other request 404, and records each one.
struct Stub {
    port: u16,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl Stub {
    fn start() -> Stub {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        std::thread::spawn(move || {
            for c in listener.incoming() {
                let Ok(mut c) = c else { return };
                let Some((line, auth, body)) = read_request(&mut c) else {
                    continue;
                };
                let (status, out) = if line.starts_with("POST /api/commands/task_set ") {
                    let a = &body["args"];
                    (
                        "200 OK",
                        json!({ "thread_id": a["thread_id"], "task_state": a["to"] }).to_string(),
                    )
                } else {
                    ("404 Not Found", r#"{"code":"not_found"}"#.to_owned())
                };
                s.lock().unwrap().push((line, auth, body));
                let _ = write!(
                    c,
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}",
                    out.len()
                );
            }
        });
        Stub { port, seen }
    }

    fn take(&self) -> Vec<Seen> {
        std::mem::take(&mut *self.seen.lock().unwrap())
    }
}

fn read_request(c: &mut std::net::TcpStream) -> Option<(String, Option<String>, Value)> {
    c.set_read_timeout(Some(WAIT)).ok()?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        let n = c.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..end]).into_owned();
    let line = head.lines().next()?.to_owned();
    let header = |name: &str| {
        head.lines().find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case(name).then(|| v.trim().to_owned())
        })
    };
    let len: usize = header("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    while buf.len() < end + 4 + len {
        let n = c.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let body = serde_json::from_slice(&buf[end + 4..end + 4 + len]).unwrap_or_default();
    Some((line, header("authorization"), body))
}

/// A state directory with an owner token file and no daemon.
fn owner_state() -> (support::Dir, String) {
    let d = state();
    marked_dir(&d.path);
    let token = support::unknown_token();
    support::write_private(
        &d.path.join(names::OWNER_TOKEN),
        format!("{token}\n").as_bytes(),
    );
    (d, token)
}

/// `chaldea <args> --state-dir <dir>` with the credential log, `HOME` unset, and `env` set.
fn run_logged(
    labels: &Labels,
    dir: &Path,
    log: &Path,
    args: &[&str],
    env: &[(&str, &str)],
) -> (i32, String, String) {
    // `--state-dir` last: the launchd job's form must start `daemon run --from-launchd`.
    let mut c = chaldea(labels, &[]);
    c.args(args)
        .arg("--state-dir")
        .arg(dir)
        .env(CREDENTIAL_LOG, log)
        .env_remove("HOME");
    for (k, v) in env {
        c.env(k, v);
    }
    run_to_exit(&mut c)
}

fn log_of(log: &Path) -> String {
    std::fs::read_to_string(log).unwrap_or_default()
}

/// A refused run: its name, arguments, environment, exit code, and the line it prints.
type Refusal<'a> = (&'a str, Vec<&'a str>, Vec<(&'a str, &'a str)>, i32, &'a str);

/// O1-C11: in launch context the CLI uses the agent token and never resolves the state
/// directory or reads the owner token file; it fails naming the variable without a complete
/// agent configuration, and refuses `open` and `daemon`.
fn dispatch_launch_context() {
    let labels = Labels::new();
    let (d, owner) = owner_state();
    let stub = Stub::start();
    let logs = tempfile::tempdir().unwrap();
    let log = logs.path().join("credentials");
    let url = format!("http://127.0.0.1:{}", stub.port);
    let agent = format!("chd_{}", "B".repeat(43));
    let thread = "0198c0de-0000-7000-8000-00000000000a";
    let all = [
        ("CHALDEA_AGENT_TOKEN", agent.as_str()),
        ("CHALDEA_URL", url.as_str()),
        ("CHALDEA_THREAD_ID", thread),
    ];

    // The seams observe the owner path: both lines, then no daemon.
    let (code, _, err) = run_logged(
        &labels,
        &d.path,
        &log,
        &["task", "set", "completed", "--thread", thread],
        &[],
    );
    assert_eq!(code, 1, "{err}");
    assert_eq!(log_of(&log), "state_dir\nowner_token\n");
    std::fs::remove_file(&log).unwrap();

    // Launch context: the agent token, the launch's thread, neither seam.
    for url in [url.clone(), format!("http://localhost:{}", stub.port)] {
        let env = [all[0], ("CHALDEA_URL", url.as_str()), all[2]];
        let (code, out, err) = run_logged(
            &labels,
            &d.path,
            &log,
            &["task", "set", "completed", "--summary", "done"],
            &env,
        );
        assert_eq!(code, 0, "{err}");
        let v: Value = serde_json::from_str(out.trim()).unwrap();
        assert_eq!(v, json!({ "thread_id": thread, "task_state": "completed" }));
        let seen = stub.take();
        assert_eq!(seen.len(), 1, "{seen:?}");
        let (line, auth, body) = &seen[0];
        assert!(line.starts_with("POST /api/commands/task_set "), "{line}");
        assert_eq!(auth.as_deref(), Some(format!("Bearer {agent}").as_str()));
        assert_ne!(auth.as_deref(), Some(format!("Bearer {owner}").as_str()));
        assert_eq!(
            body["args"],
            json!({ "thread_id": thread, "to": "completed", "summary": "done" })
        );
        assert_eq!(log_of(&log), "", "a seam was reached");
    }

    // Each refusal: exit code, the variable or command its message names, and nothing sent.
    let refusals: Vec<Refusal<'_>> = vec![
        (
            "no thread",
            vec!["task", "set", "completed"],
            vec![all[0], all[1]],
            2,
            "CHALDEA_THREAD_ID is not set to a thread id",
        ),
        (
            "not a thread id",
            vec!["task", "set", "completed"],
            vec![all[0], all[1], ("CHALDEA_THREAD_ID", "t-1")],
            2,
            "CHALDEA_THREAD_ID is not set to a thread id",
        ),
        (
            "token alone",
            vec!["task", "set", "completed", "--thread", thread],
            vec![all[0]],
            1,
            "CHALDEA_URL is not http://127.0.0.1:<port> or http://localhost:<port>",
        ),
        (
            "markers without the token",
            vec!["task", "set", "completed", "--thread", thread],
            vec![all[1], all[2]],
            1,
            "CHALDEA_AGENT_TOKEN is not set",
        ),
        (
            "thread marker alone",
            vec!["task", "set", "completed", "--thread", thread],
            vec![all[2]],
            1,
            "CHALDEA_AGENT_TOKEN is not set",
        ),
    ];
    let with_path = format!("{url}/api");
    let other_host = format!("http://example.com:{}", stub.port);
    let mut refusals = refusals;
    for bad in [with_path.as_str(), other_host.as_str()] {
        refusals.push((
            "url",
            vec!["task", "set", "completed"],
            vec![all[0], ("CHALDEA_URL", bad), all[2]],
            1,
            "CHALDEA_URL is not http://127.0.0.1:<port> or http://localhost:<port>",
        ));
    }
    // The launchd job's form is refused before its fork: the fork's parent would exit 0.
    let ready = logs.path().join("ready.sock");
    let ready = ready.to_str().unwrap();
    let ready = if cfg!(windows) { "stdout" } else { ready };
    for args in [
        vec!["open", "--print-url"],
        vec!["daemon", "start"],
        vec!["daemon", "stop"],
        vec!["daemon", "run"],
        vec![
            "daemon",
            "run",
            "--from-launchd",
            "--detached-child",
            "--ready",
            ready,
        ],
    ] {
        refusals.push((
            "refused command",
            args,
            all.to_vec(),
            1,
            "`chaldea daemon` and `chaldea open` are not available inside a launched agent",
        ));
    }
    for (name, args, env, want, line) in refusals {
        let (code, out, err) = run_logged(&labels, &d.path, &log, &args, &env);
        assert_eq!(code, want, "{name} {args:?}: {err}");
        assert!(out.is_empty(), "{name}: {out}");
        assert!(err.contains(line), "{name} {args:?}: {err}");
        assert_eq!(log_of(&log), "", "{name} {args:?}: a seam was reached");
        assert!(stub.take().is_empty(), "{name}: a request was sent");
    }
}

// ---- O1-C10 -----------------------------------------------------------------------------------

/// FakeCli, built by `cargo test --workspace` (testkit's binary) next to the test binaries'
/// `deps/` directory.
fn fake_cli() -> PathBuf {
    let exe = std::env::current_exe().unwrap();
    let dir = exe.parent().unwrap().parent().unwrap();
    let p = dir.join(format!("chaldea-fake-cli{}", std::env::consts::EXE_SUFFIX));
    assert!(
        p.is_file(),
        "{} is missing: build with cargo test --workspace",
        p.display()
    );
    p
}

/// `chaldea --state-dir <dir> <args>`: its exit code, stdout as JSON (or `Null`), and stderr.
fn agent(labels: &Labels, dir: &Path, args: &[&str]) -> (i32, Value, String) {
    let (code, out, err) = run_to_exit(&mut cmd(labels, dir, args, &[]));
    (
        code,
        serde_json::from_str(out.trim()).unwrap_or(Value::Null),
        err,
    )
}

/// The thread snapshot's recent event kinds.
fn recent_kinds(port: u16, token: &str, t: &str) -> Vec<String> {
    let path = format!("/api/events?stream_id=thread:{t}&after_seq=9007199254740991");
    let (status, body) = request_complete(port, "GET", &path, token, None);
    assert_eq!(status, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    v["snapshot"]["recent_events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["kind"].as_str().unwrap().to_owned())
        .collect()
}

/// O1-C10 `wait_until_task_e2e`: a `task set` with a summary returns a waiting
/// `wait --until task` with that `task_summary`; it is still read once later events push the
/// `task_set` out of the snapshot's recent events; a `task_set` without a summary prints
/// `task_summary: null`.
fn wait_until_task_e2e() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let argv = vec![
        fake_cli().to_string_lossy().into_owned(),
        "--mode".to_owned(),
        "banner".to_owned(),
        "--max-life-secs".to_owned(),
        "120".to_owned(),
        "--".to_owned(),
    ];
    let json = serde_json::to_string(&argv).unwrap();
    let mut daemon = Proc::spawn(&mut cmd(
        &labels,
        &d.path,
        &["daemon", "run"],
        &[(AGENT_PROGRAM, OsStr::new(&json))],
    ));
    let port = daemon.serving();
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
            "--task",
            "report",
        ],
    );
    assert_eq!(code, 0, "{err}");
    let t = v["thread_id"].as_str().unwrap().to_owned();
    let l = v["launch_id"].as_str().unwrap().to_owned();

    // A waiting `wait` returns on the report.
    let mut waiting = Proc::spawn(&mut cmd(
        &labels,
        &d.path,
        &["wait", &t, "--until", "task", "--timeout", "60s"],
        &[],
    ));
    std::thread::sleep(std::time::Duration::from_millis(500));
    assert!(waiting.running(), "returned early: {}", waiting.stdout());
    let (code, v, err) = agent(
        &labels,
        &d.path,
        &[
            "task",
            "set",
            "completed",
            "--summary",
            "V=7 the first report",
            "--thread",
            &t,
        ],
    );
    assert_eq!(code, 0, "{err}");
    assert_eq!(v, json!({ "thread_id": t, "task_state": "completed" }));
    let status = waiting.wait_within(WAIT);
    assert!(status.success(), "{status:?}: {}", waiting.stderr());
    let out: Value = serde_json::from_str(waiting.stdout().trim()).unwrap();
    assert_eq!(out["task_state"], "completed", "{out}");
    assert_eq!(out["task_summary"], "V=7 the first report", "{out}");
    assert_eq!(out["process_state"], "running", "{out}");

    // Later events (one `human_write` per `key`) push it out of the recent events.
    for _ in 0..60 {
        let body = json!({
            "command_id": uuid::Uuid::new_v4(),
            "args": { "thread_id": t, "launch_id": l, "keys": [{ "char": "a" }] },
        })
        .to_string();
        let (status, body) =
            request_complete(port, "POST", "/api/commands/key", &token, Some(&body));
        assert_eq!(status, 200, "{body}");
    }
    let kinds = recent_kinds(port, &token, &t);
    assert!(!kinds.iter().any(|k| k == "task_set"), "{kinds:?}");
    let (code, v, err) = agent(
        &labels,
        &d.path,
        &["wait", &t, "--until", "task", "--timeout", "10s"],
    );
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["task_summary"], "V=7 the first report", "{v}");

    // No summary: `null`.
    let (code, _, err) = agent(
        &labels,
        &d.path,
        &["task", "set", "blocked", "--thread", &t],
    );
    assert_eq!(code, 0, "{err}");
    let (code, v, err) = agent(
        &labels,
        &d.path,
        &["wait", &t, "--until", "task", "--timeout", "10s"],
    );
    assert_eq!(code, 0, "{err}");
    assert_eq!(v["task_state"], "blocked", "{v}");
    assert_eq!(v["task_summary"], Value::Null, "{v}");
    assert!(v.as_object().unwrap().contains_key("task_summary"), "{v}");

    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

/// The real worker path: a PTY child the daemon launches runs `chaldea task set completed
/// --summary <unique>` with only its inherited launch environment (no `--thread`, no owner
/// token, no state directory), and the owner's `wait --until task` returns that summary,
/// recorded as set by the thread itself.
fn worker_reports_from_launch_env() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let unique = format!("V={}", uuid::Uuid::new_v4());
    let argv = vec![
        std::env::current_exe()
            .unwrap()
            .to_string_lossy()
            .into_owned(),
        WORKER.to_owned(),
        env!("CARGO_BIN_EXE_chaldea").to_owned(),
        unique.clone(),
    ];
    let json = serde_json::to_string(&argv).unwrap();
    let mut daemon = Proc::spawn(&mut cmd(
        &labels,
        &d.path,
        &["daemon", "run"],
        &[(AGENT_PROGRAM, OsStr::new(&json))],
    ));
    let port = daemon.serving();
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
        ],
    );
    assert_eq!(code, 0, "{err}");
    let t = v["thread_id"].as_str().unwrap().to_owned();
    let (code, v, err) = agent(
        &labels,
        &d.path,
        &["wait", &t, "--until", "task", "--timeout", "15s"],
    );
    let screen = request_complete(
        port,
        "GET",
        &format!("/api/threads/{t}/screen"),
        &token,
        None,
    )
    .1;
    assert_eq!(code, 0, "{err}\nscreen: {screen}");
    assert_eq!(v["task_state"], "completed", "{v}");
    assert_eq!(v["task_summary"], unique.as_str(), "{v}");
    let path = format!("/api/events?stream_id=thread:{t}&after_seq=0&limit=200");
    let (status, body) = request_complete(port, "GET", &path, &token, None);
    assert_eq!(status, 200, "{body}");
    let page: Value = serde_json::from_str(&body).unwrap();
    let set: Vec<&Value> = page["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["kind"] == "task_set")
        .collect();
    assert_eq!(set.len(), 1, "{set:?}");
    assert_eq!(set[0]["payload"]["by"], format!("thread:{t}"));
    let (code, _, err) = agent(&labels, &d.path, &["stop", &t]);
    assert_eq!(code, 0, "{err}");
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}
