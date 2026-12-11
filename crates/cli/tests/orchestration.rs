//! The orchestration report path (`docs/design/o1-orchestration.md` D1, D4).
//!
//! O1-C11 `dispatch_launch_context`: this binary as `chaldea` with test seams
//! (`support::faults`) that log every state-directory resolution and owner-token read, run
//! with an owner token file present, `HOME` and `CHALDEA_STATE_DIR` unset, against a stub
//! daemon that records each request's `Authorization`.
//!
//! O1-C10 `wait_until_task_e2e`: a foreground daemon of this binary whose agent program is
//! FakeCli, driven through `chaldea task set` and `chaldea wait --until task`.
//!
//! R2-C7 `name_addressing_respects_grant` (`docs/design/r2-role-tag.md` D4): `@<name>`
//! through the real list route, for the owner and for a launched agent's token.
//!
//! R2-C6 `role_continue_by_agent` (`docs/design/r2-role-tag.md` D3, D4, D6): `role-continue`
//! run by a launched agent starts and continues a role as its child, and a name whose only
//! thread is outside its grant reads as unknown.

mod support;

use std::ffi::OsStr;
use std::io::Write;
use std::net::TcpListener;
use std::path::Path;
use std::sync::{Arc, Mutex};

use chaldea_daemon::lifecycle::names;
use serde_json::{Value, json};
use support::faults::{AGENT_PROGRAM, CREDENTIAL_LOG, Labels, chaldea, cmd};
use support::runner::{Case, main as run_cases};
use support::{Proc, WAIT, marked_dir, request_complete, run_to_exit, state};

/// The first argument that makes this binary the worker a daemon launches
/// ([`worker_reports_from_launch_env`]).
const WORKER: &str = "--o1-worker";
/// The first argument that makes this binary a launched agent that saves its launch
/// environment ([`name_addressing_respects_grant`]).
const ENV_SAVER: &str = "--r2-env-saver";

fn main() {
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    if args.get(1).is_some_and(|a| a == WORKER) {
        worker(&args[2..]);
    }
    if args.get(1).is_some_and(|a| a == ENV_SAVER) {
        env_saver(&args[2..]);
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
        Case {
            name: "name_addressing_respects_grant",
            run: name_addressing_respects_grant,
        },
        Case {
            name: "prompt_file_first",
            run: prompt_file_first,
        },
        #[cfg(unix)]
        Case {
            name: "role_continue_by_agent",
            run: role_continue_by_agent,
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

/// One request the stub read: its request line, every `Authorization` value, and its body
/// (the text of one that is not JSON).
type Seen = (String, Vec<String>, Value);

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
                let Some(req) = support::read_request(&mut c) else {
                    // A connection whose request could not be read still counts as sent.
                    s.lock()
                        .unwrap()
                        .push(("(unreadable)".to_owned(), Vec::new(), Value::Null));
                    continue;
                };
                let (line, auth, body) = (
                    format!("{} {} ", req.method, req.path),
                    req.authorization,
                    req.body,
                );
                let body = body.unwrap_or_else(Value::String);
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
        assert_eq!(
            auth,
            &vec![format!("Bearer {agent}")],
            "exactly the agent's bearer"
        );
        assert!(!auth.iter().any(|a| a.contains(&owner)), "{auth:?}");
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
        support::fake_cli().to_string_lossy().into_owned(),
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
    for _ in 0..chaldea_core::sync::SNAPSHOT_RECENT_EVENTS {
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

// ---- R2-C7 ------------------------------------------------------------------------------------

/// The launched agent of [`name_addressing_respects_grant`]: writes its agent token to
/// `<dir>/<CHALDEA_THREAD_ID>`, then stays alive for up to 60 s so its launch stays current.
fn env_saver(args: &[std::ffi::OsString]) -> ! {
    let (Some(dir), Ok(t), Ok(token)) = (
        args.first(),
        std::env::var("CHALDEA_THREAD_ID"),
        std::env::var("CHALDEA_AGENT_TOKEN"),
    ) else {
        std::process::exit(2);
    };
    let path = Path::new(dir).join(t);
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, token).unwrap();
    std::fs::rename(&tmp, &path).unwrap();
    std::thread::sleep(std::time::Duration::from_secs(60));
    std::process::exit(0);
}

/// A recording stand-in on `127.0.0.1` for the daemon at `daemon`: forwards
/// `GET /api/threads` with the request's bearer, answers anything else 500, and records the
/// request line of each.
struct Recorder {
    port: u16,
    seen: Arc<Mutex<Vec<String>>>,
}

impl Recorder {
    fn start(daemon: u16) -> Recorder {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        std::thread::spawn(move || {
            for c in listener.incoming() {
                let Ok(mut c) = c else { return };
                let Some(req) = support::read_request(&mut c) else {
                    s.lock().unwrap().push("(unreadable)".to_owned());
                    continue;
                };
                let line = format!("{} {}", req.method, req.path);
                s.lock().unwrap().push(line.clone());
                let token = req
                    .authorization
                    .first()
                    .and_then(|a| a.strip_prefix("Bearer "))
                    .unwrap_or_default()
                    .to_owned();
                let (status, out) = if line == "GET /api/threads" {
                    request_complete(daemon, "GET", "/api/threads", &token, None)
                } else {
                    (500, r#"{"code":"internal"}"#.to_owned())
                };
                let _ = write!(
                    c,
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}",
                    out.len()
                );
            }
        });
        Recorder { port, seen }
    }

    fn take(&self) -> Vec<String> {
        std::mem::take(&mut *self.seen.lock().unwrap())
    }
}

/// R2-C7 `name_addressing_respects_grant`: through the real list route, the owner's
/// `inspect @<name> --json` prints the named thread after an `@<name>: <id>` line; a name with
/// no thread prints exactly `chaldea: no thread named <name>` and nothing else, exit 1; a
/// launched agent's `send @<name>` for a named thread outside its grant prints the same line,
/// and only the list read reaches the daemon.
fn name_addressing_respects_grant() {
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let saved = tempfile::tempdir().unwrap();
    let argv = vec![
        std::env::current_exe()
            .unwrap()
            .to_string_lossy()
            .into_owned(),
        ENV_SAVER.to_owned(),
        saved.path().to_string_lossy().into_owned(),
    ];
    let json = serde_json::to_string(&argv).unwrap();
    let mut daemon = Proc::spawn(&mut cmd(
        &labels,
        &d.path,
        &["daemon", "run"],
        &[(AGENT_PROGRAM, OsStr::new(&json))],
    ));
    let port = daemon.serving();
    let spawn = |name: Option<&str>| {
        let mut args = vec!["spawn", "--agent", "codex", "--cwd"];
        let path = cwd.path().to_string_lossy().into_owned();
        args.push(&path);
        if let Some(n) = name {
            args.extend(["--name", n]);
        }
        let (code, v, err) = agent(&labels, &d.path, &args);
        assert_eq!(code, 0, "{err}");
        v["thread_id"].as_str().unwrap().to_owned()
    };
    let named = spawn(Some("target"));
    let other = spawn(None);

    let (code, out, err) = run_to_exit(&mut cmd(
        &labels,
        &d.path,
        &["inspect", "@target", "--json"],
        &[],
    ));
    assert_eq!(code, 0, "{err}");
    assert_eq!(err, format!("@target: {named}\n"));
    let v: Value = serde_json::from_str(out.trim()).unwrap();
    assert_eq!(v["thread_id"], named.as_str(), "{v}");
    assert_eq!(v["snapshot"]["thread"]["name"], "target", "{v}");

    let (code, out, err) = run_to_exit(&mut cmd(
        &labels,
        &d.path,
        &["inspect", "@nosuch", "--json"],
        &[],
    ));
    assert_eq!(
        (code, out.as_str(), err.as_str()),
        (1, "", "chaldea: no thread named nosuch\n")
    );

    // The other thread's agent: `target` is outside its grant.
    let token_file = saved.path().join(&other);
    let start = std::time::Instant::now();
    while !token_file.exists() {
        assert!(start.elapsed() < WAIT, "the launched agent saved no token");
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let token = std::fs::read_to_string(&token_file).unwrap();
    let recorder = Recorder::start(port);
    let url = format!("http://127.0.0.1:{}", recorder.port);
    let mut c = chaldea(
        &labels,
        &[OsStr::new("send"), OsStr::new("@target"), OsStr::new("hi")],
    );
    c.env("CHALDEA_AGENT_TOKEN", &token)
        .env("CHALDEA_URL", &url)
        .env("CHALDEA_THREAD_ID", &other);
    let (code, out, err) = run_to_exit(&mut c);
    assert_eq!(
        (code, out.as_str(), err.as_str()),
        (1, "", "chaldea: no thread named target\n")
    );
    assert_eq!(recorder.take(), vec!["GET /api/threads".to_owned()]);
    for t in [&named, &other] {
        let (code, _, err) = agent(&labels, &d.path, &["stop", t]);
        assert_eq!(code, 0, "{err}");
    }
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

/// The token a launched [`ENV_SAVER`] saved for thread `t` under `saved`.
fn saved_token(saved: &Path, t: &str) -> String {
    let file = saved.join(t);
    let start = std::time::Instant::now();
    while !file.exists() {
        assert!(start.elapsed() < WAIT, "the launched agent saved no token");
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    std::fs::read_to_string(&file).unwrap()
}

/// R2-C6 `role_continue_by_agent`: the parent's agent runs `role-continue` with only its
/// launch environment. A name whose only thread is the owner's (outside its grant) reads as
/// unknown: without flags it asks for them and spawns nothing; with flags the spawn is
/// refused `name_active` while that thread is live and starts the agent's child once it
/// ended. A role the agent started continues from its own thread's agent and path.
#[cfg(unix)]
fn role_continue_by_agent() {
    use support::role::{exact, require, skill_dir};

    require("jq");
    let labels = Labels::new();
    let d = state();
    let cwd = tempfile::tempdir().unwrap();
    let cwd_s = cwd.path().to_string_lossy().into_owned();
    let saved = tempfile::tempdir().unwrap();
    let bin = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(env!("CARGO_BIN_EXE_chaldea"), bin.path().join("chaldea")).unwrap();
    let argv = vec![
        std::env::current_exe()
            .unwrap()
            .to_string_lossy()
            .into_owned(),
        ENV_SAVER.to_owned(),
        saved.path().to_string_lossy().into_owned(),
    ];
    let json = serde_json::to_string(&argv).unwrap();
    let mut daemon = Proc::spawn(&mut cmd(
        &labels,
        &d.path,
        &["daemon", "run"],
        &[(AGENT_PROGRAM, OsStr::new(&json))],
    ));
    let port = daemon.serving();
    let owner = |args: &[&str]| {
        let (code, v, err) = agent(&labels, &d.path, args);
        assert_eq!(code, 0, "{args:?}: {err}");
        v
    };
    let spawn_args = |name: Option<&str>| {
        let mut a = vec!["spawn", "--agent", "codex", "--cwd", cwd_s.as_str()];
        if let Some(n) = name {
            a.extend(["--name", n]);
        }
        a.into_iter().map(str::to_owned).collect::<Vec<_>>()
    };
    let spawn = |name: Option<&str>| {
        let a = spawn_args(name);
        let a: Vec<&str> = a.iter().map(String::as_str).collect();
        owner(&a)["thread_id"].as_str().unwrap().to_owned()
    };
    let parent = spawn(None);
    let outside = spawn(Some("outside"));
    let token = saved_token(saved.path(), &parent);
    let path = std::env::join_paths([bin.path().to_owned(), skill_dir()].into_iter().chain(
        std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()),
    ))
    .unwrap();
    let url = format!("http://127.0.0.1:{port}");
    let run = |args: &[&str]| {
        let mut c = std::process::Command::new("sh");
        c.arg(skill_dir().join("role-continue"))
            .args(args)
            .env("PATH", &path)
            .env("CHALDEA_AGENT_TOKEN", &token)
            .env("CHALDEA_URL", &url)
            .env("CHALDEA_THREAD_ID", &parent)
            .env_remove(chaldea_daemon::lifecycle::STATE_DIR_ENV)
            .stdin(std::process::Stdio::null());
        exact(&mut c)
    };
    let started = |out: &str, err: &str| -> String {
        let v: Value = serde_json::from_str(out.trim()).unwrap_or_else(|e| panic!("{e}: {out}"));
        assert_eq!(v["outcome"], "started", "{v}");
        let t = v["thread_id"].as_str().unwrap().to_owned();
        assert_eq!(
            err,
            format!(
                "chaldea wait {t} --until task --input {}\n",
                v["input_id"].as_str().unwrap()
            )
        );
        t
    };
    let unknown =
        "role-continue: the agent and path of outside are unknown: pass --agent and --cwd\n";
    let flags = ["--agent", "codex", "--cwd", cwd_s.as_str()];
    let with_flags = |name: &'static str| {
        let mut a = vec![name];
        a.extend(flags);
        a
    };

    // The owner's live `outside`: unknown to the agent.
    assert_eq!(run(&["outside"]), (1, String::new(), unknown.to_owned()));
    let (code, out, err) = run(&with_flags("outside"));
    assert_eq!((code, out.as_str()), (1, ""), "{err}");
    assert!(err.contains("name_active"), "{err}");

    // A first start by the agent: its child, named.
    let (code, out, err) = run(&with_flags("mine"));
    assert_eq!(code, 0, "{err}");
    let mine = started(&out, &err);
    let v = owner(&["inspect", &mine, "--json"]);
    assert_eq!(v["snapshot"]["thread"]["name"], "mine", "{v}");
    assert_eq!(
        v["snapshot"]["thread"]["parent_thread_id"],
        parent.as_str(),
        "{v}"
    );
    let (code, out, err) = run(&["mine"]);
    assert_eq!((code, out.as_str()), (1, ""), "{err}");
    assert!(err.contains(&format!("mine is running as {mine}")), "{err}");

    // Ended: the name alone continues it from the child's agent and path.
    let v = owner(&["stop", &mine]);
    assert_eq!(v["death_confirmed"], true, "{v}");
    let (code, out, err) = run(&["mine"]);
    assert_eq!(code, 0, "{err}");
    let mine2 = started(&out, &err);
    assert_ne!(mine2, mine);
    let v = owner(&["inspect", &mine2, "--json"]);
    assert_eq!(
        v["snapshot"]["thread"]["parent_thread_id"],
        parent.as_str(),
        "{v}"
    );
    assert_eq!(v["snapshot"]["thread"]["cwd"], cwd_s.as_str(), "{v}");

    // The owner's `outside` ended: still unknown without flags; with them, the agent's child.
    let v = owner(&["stop", &outside]);
    assert_eq!(v["death_confirmed"], true, "{v}");
    assert_eq!(run(&["outside"]), (1, String::new(), unknown.to_owned()));
    let (code, out, err) = run(&with_flags("outside"));
    assert_eq!(code, 0, "{err}");
    let outside2 = started(&out, &err);
    let v = owner(&["inspect", &outside2, "--json"]);
    assert_eq!(v["snapshot"]["thread"]["name"], "outside", "{v}");
    assert_eq!(
        v["snapshot"]["thread"]["parent_thread_id"],
        parent.as_str(),
        "{v}"
    );

    for t in [&mine2, &outside2, &parent] {
        owner(&["stop", t]);
    }
    assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
}

// ---- R4-C3 ------------------------------------------------------------------------------------

/// R4-C3 (`docs/design/r4-cross-host.md` D2).
fn prompt_file_first() {
    let labels = Labels::new();
    let d = state();
    let logs = tempfile::tempdir().unwrap();
    let log = logs.path().join("credentials");
    let missing = logs.path().join("missing.txt");
    let missing = missing.to_str().unwrap();
    let t = "0198c0de-0000-7000-8000-00000000000a";
    let dir = d.path.to_str().unwrap();
    let contexts = [
        ("no owner token", vec!["--state-dir", dir], vec![]),
        ("no state directory", vec![], vec![]),
        (
            "incomplete launch context",
            vec!["--state-dir", dir],
            vec![("CHALDEA_THREAD_ID", t)],
        ),
    ];
    for (context, global, env) in contexts {
        for line in [
            vec!["spawn", "--agent", "claude", "--cwd", "/work/repo"],
            vec!["send", "@verifier"],
            vec!["send", t],
            vec!["resume", t],
        ] {
            let mut args = line.clone();
            args.extend(["--prompt-file", missing]);
            args.extend(&global);
            let mut c = chaldea(&labels, &[]);
            c.args(&args).env(CREDENTIAL_LOG, &log).env_remove("HOME");
            for (k, v) in &env {
                c.env(k, v);
            }
            let (code, out, err) = run_to_exit(&mut c);
            assert_eq!(code, 2, "{context}: {args:?}: {err}");
            assert!(out.is_empty(), "{context}: {args:?}: {out}");
            assert!(
                err.contains("prompt file") && err.contains("cannot be read"),
                "{context}: {args:?}: {err}"
            );
            assert_eq!(log_of(&log), "", "{context}: {args:?}: no credential step");
        }
    }
}
