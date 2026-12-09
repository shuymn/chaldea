//! `@<name>` (`docs/design/r2-role-tag.md` D4) and the `name_active` diagnostics against a
//! stub that answers the thread list from a script.

use chaldea_core::http::ThreadsResponse;
use chaldea_core::ids::{Agent, Epoch, LaunchId, Open, ThreadId, ThreadName, WorkspaceId};
use chaldea_core::payload::{ExitReason, ThreadRole};
use chaldea_core::state::{ProcessState, TaskState, TurnState};
use chaldea_core::sync::ThreadInfo;
use chaldea_daemon::lifecycle::ExitCode;

use super::super::{ThreadRef, thread_ref};
use super::{Client, Reply, Stub, error, ok, run, summary};

const LIST: &str = "/api/threads";

fn info(n: u128, name: Option<&str>, process: ProcessState) -> ThreadInfo {
    ThreadInfo {
        thread_id: ThreadId::from_u128(n),
        agent: Open::Known(Agent::Claude),
        cwd: "/work/repo".into(),
        workspace_id: WorkspaceId("ws".into()),
        parent_thread_id: None,
        role: ThreadRole::Standard,
        name: name.map(|s| s.parse().unwrap()),
        closed: false,
        process_state: process,
        turn_state: TurnState::Unknown,
        task_state: TaskState::None,
        attention: Vec::new(),
    }
}

fn list_body(threads: Vec<ThreadInfo>, live: &[u128]) -> String {
    serde_json::to_string(&ThreadsResponse {
        epoch: Epoch("e".into()),
        threads,
        live_named: live.iter().map(|n| ThreadId::from_u128(*n)).collect(),
    })
    .unwrap()
}

fn list(threads: Vec<ThreadInfo>, live: &[u128]) -> Reply {
    ok(list_body(threads, live))
}

fn name(s: &str) -> ThreadName {
    s.parse().unwrap()
}

/// Resolves `@<n>` against `stub`: the exit code, stdout, and stderr; stdout holds the id on
/// success.
fn resolve(stub: &Stub, n: &str) -> (ExitCode, String, String) {
    run(stub, |c: &Client<'_>, o, e| {
        match c.resolve(ThreadRef::Name(name(n)), e) {
            Ok(t) => {
                use std::io::Write;
                let _ = write!(o, "{t}");
                ExitCode::Ok
            }
            Err(code) => code,
        }
    })
}

/// R2-C7 `thread_ref_resolution`: with one list request, a live older thread (in
/// `live_named`) wins over a newer ended one, an exited-unconfirmed one in `live_named` is
/// chosen, the newest registration when none is live, also among 200; a missing name prints
/// exactly `chaldea: no thread named <name>` and nothing on stdout, exit 1; a UUID-shaped name
/// is a name only with `@`.
#[test]
fn thread_ref_resolution() {
    let cases: Vec<(&str, Vec<ThreadInfo>, Vec<u128>, u128)> = vec![
        (
            "a live older thread",
            vec![
                info(1, Some("n"), ProcessState::Running),
                info(2, Some("n"), ProcessState::Exited),
            ],
            vec![1],
            1,
        ),
        (
            "an exited-unconfirmed thread in live_named",
            vec![
                info(1, Some("n"), ProcessState::Exited),
                info(2, Some("n"), ProcessState::Exited),
                info(3, Some("m"), ProcessState::Running),
            ],
            vec![1, 3],
            1,
        ),
        (
            "the newest with none live",
            vec![
                info(1, Some("n"), ProcessState::Exited),
                info(2, Some("n"), ProcessState::Exited),
                info(3, None, ProcessState::Running),
                info(4, Some("m"), ProcessState::Running),
            ],
            vec![4],
            2,
        ),
        (
            "200 ended registrations",
            (1..=200)
                .map(|n| info(n, Some("n"), ProcessState::Exited))
                .collect(),
            vec![],
            200,
        ),
    ];
    for (case, threads, live, want) in cases {
        let stub = Stub::start(vec![list(threads, &live)]);
        let (code, out, err) = resolve(&stub, "n");
        let want = ThreadId::from_u128(want);
        assert_eq!(code, ExitCode::Ok, "{case}: {err}");
        assert_eq!(out, want.to_string(), "{case}");
        assert_eq!(err, format!("@n: {want}\n"), "{case}");
        let seen = stub.seen();
        assert_eq!(seen.len(), 1, "{case}: one request");
        assert_eq!(
            (seen[0].method.as_str(), seen[0].path.as_str()),
            ("GET", LIST)
        );
    }
    // No thread of the name: one line, nothing on stdout.
    let stub = Stub::start(vec![list(
        vec![info(1, Some("other"), ProcessState::Running)],
        &[1],
    )]);
    let (code, out, err) = resolve(&stub, "n");
    assert_eq!(code, ExitCode::Failed);
    assert_eq!(out, "");
    assert_eq!(err, "chaldea: no thread named n\n");
    // A failed list read reports that failure instead.
    let stub = Stub::start(vec![Reply::Json(500, error("internal"))]);
    let (code, out, err) = resolve(&stub, "n");
    assert_eq!(code, ExitCode::Failed);
    assert_eq!(out, "");
    assert!(err.contains("500 internal"), "{err}");
    assert!(!err.contains("no thread named"), "{err}");
    // A UUID-shaped name.
    let uuid = "00000000-0000-0000-0000-000000000007";
    assert_eq!(thread_ref(uuid), Ok(ThreadRef::Id(ThreadId::from_u128(7))));
    assert_eq!(
        thread_ref(&format!("@{uuid}")),
        Ok(ThreadRef::Name(name(uuid)))
    );
    assert!(thread_ref("@Bad").is_err());
    assert!(thread_ref("orchestrator").is_err());
}

/// `name_active` of `spawn` and `resume`: the live thread found at diagnostic time with its
/// process state; for an exit without confirmed death, the `stop --assume-dead` preview line;
/// for `resume`, the name read from the target's entry. Exit 1.
#[test]
fn name_active_diagnostics() {
    let blocker = ThreadId::from_u128(1);
    let l = LaunchId::from_u128(0x11);
    // Running.
    let stub = Stub::start(vec![list(
        vec![info(1, Some("n"), ProcessState::Running)],
        &[1],
    )]);
    let (code, out, err) = run(&stub, |c, _, e| c.name_active(Some(&name("n")), None, e));
    assert_eq!(code, ExitCode::Failed);
    assert_eq!(out, "");
    assert!(err.contains("409 name_active"), "{err}");
    assert!(
        err.contains(&format!(
            "found at diagnostic time: {blocker} is the live thread named n (process_state running)"
        )),
        "{err}"
    );
    assert!(!err.contains("--assume-dead"), "{err}");
    // Exited without confirmed death, as a resume's target names it.
    let target = ThreadId::from_u128(2);
    let stub = Stub::start(vec![
        list(
            vec![
                info(1, Some("n"), ProcessState::Exited),
                info(2, Some("n"), ProcessState::Exited),
            ],
            &[1],
        ),
        ok(summary(
            ProcessState::Exited,
            TurnState::Unknown,
            0,
            Some((l, Some(ExitReason::Exit), false)),
        )),
    ]);
    let (code, _, err) = run(&stub, |c, _, e| c.name_active(None, Some(target), e));
    assert_eq!(code, ExitCode::Failed);
    assert!(
        err.contains(&format!("{blocker} is the live thread named n")),
        "{err}"
    );
    assert!(
        err.contains(&format!("`chaldea stop {blocker} --assume-dead`")),
        "{err}"
    );
    // A failed read: the code only.
    let stub = Stub::start(vec![Reply::Json(500, error("internal"))]);
    let (code, _, err) = run(&stub, |c, _, e| c.name_active(Some(&name("n")), None, e));
    assert_eq!(code, ExitCode::Failed);
    assert_eq!(
        err,
        "chaldea: the daemon refused the command: 409 name_active\n"
    );
}

/// `wait @<name>` takes one cutoff for the name's list read and the wait: a list answered
/// after `--timeout` is not adopted, so the wait exits 4 without reading the thread; a list
/// in time resolves the name and the wait runs on its thread. `@<name>` parses with
/// `--until task --input`.
#[test]
fn named_wait_shares_the_timeout() {
    use std::time::Duration;

    use super::super::Until;

    let late = Stub::start(vec![
        Reply::Late(
            2_000,
            200,
            list_body(vec![info(7, Some("n"), ProcessState::Exited)], &[]),
        ),
        Reply::Eof,
    ]);
    let (code, out, err) = run(&late, |c, o, e| {
        c.wait(
            ThreadRef::Name(name("n")),
            Until::Exited,
            None,
            Duration::from_secs(1),
            o,
            e,
        )
    });
    assert_eq!(code, ExitCode::Timeout, "{out} {err}");
    assert_eq!(out, "");
    assert_eq!(late.gets(), 1, "the thread was read after the timeout");

    // An on-time list does not start the timeout again: a summary past the first cutoff is
    // not adopted either.
    let late_summary = Stub::start(vec![
        Reply::Late(
            600,
            200,
            list_body(vec![info(7, Some("n"), ProcessState::Exited)], &[]),
        ),
        Reply::Late(
            600,
            200,
            summary(ProcessState::Exited, TurnState::Unknown, 0, None),
        ),
    ]);
    let (code, out, err) = run(&late_summary, |c, o, e| {
        c.wait(
            ThreadRef::Name(name("n")),
            Until::Exited,
            None,
            Duration::from_secs(1),
            o,
            e,
        )
    });
    assert_eq!(code, ExitCode::Timeout, "{out} {err}");
    assert_eq!(out, "");

    let in_time = Stub::start(vec![
        list(vec![info(7, Some("n"), ProcessState::Exited)], &[]),
        ok(summary(ProcessState::Exited, TurnState::Unknown, 0, None)),
    ]);
    let (code, out, err) = run(&in_time, |c, o, e| {
        c.wait(
            ThreadRef::Name(name("n")),
            Until::Exited,
            None,
            Duration::from_secs(10),
            o,
            e,
        )
    });
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert!(
        err.starts_with(&format!("@n: {}\n", ThreadId::from_u128(7))),
        "{err}"
    );
    assert!(out.contains("\"process_state\":\"exited\""), "{out}");
    let paths: Vec<String> = in_time.seen().into_iter().map(|s| s.path).collect();
    assert_eq!(paths[0], LIST);
    assert!(
        paths[1].ends_with(&ThreadId::from_u128(7).to_string()),
        "{paths:?}"
    );

    let parsed = crate::check_args(
        &[
            "chaldea",
            "wait",
            "@n",
            "--until",
            "task",
            "--input",
            &ThreadId::from_u128(9).to_string(),
        ]
        .map(std::ffi::OsString::from),
    );
    assert!(
        parsed.as_ref().is_ok_and(|p| p.contains("Name")),
        "{parsed:?}"
    );
}

/// `ready @<name>` resolves as `send @<name>` does: after the `@<name>: <id>` line it sends
/// the same summary read and the same command arguments as `ready <id>`; a name with no
/// thread fails exactly as `send @<name>` does, with only the list read sent. `@<name>`
/// parses with `--launch` and `--dismiss-card`.
#[test]
fn named_ready() {
    use super::super::{Verb, run_verb};
    use super::{L, T, running};

    let ready = |thread: ThreadRef| Verb::Ready {
        thread,
        launch: None,
        dismiss: Vec::new(),
    };
    let result = || ok(format!(r#"{{"launch_id":"{L}"}}"#));

    let by_id = Stub::start(vec![ok(running()), result()]);
    let (code, out_id, err) = run(&by_id, |c, o, e| {
        run_verb(c, None, ready(ThreadRef::Id(T)), o, e)
    });
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(err, "");

    let by_name = Stub::start(vec![
        list(
            vec![
                info(1, Some("other"), ProcessState::Running),
                info(7, Some("n"), ProcessState::Running),
            ],
            &[1, 7],
        ),
        ok(running()),
        result(),
    ]);
    let (code, out_name, err) = run(&by_name, |c, o, e| {
        run_verb(c, None, ready(ThreadRef::Name(name("n"))), o, e)
    });
    assert_eq!(code, ExitCode::Ok, "{err}");
    assert_eq!(err, format!("@n: {T}\n"));
    assert_eq!(out_name, out_id);

    let requests = |s: &Stub| -> Vec<(String, String, serde_json::Value)> {
        s.seen()
            .into_iter()
            .map(|r| (r.method, r.path, r.body["args"].clone()))
            .collect()
    };
    let named = requests(&by_name);
    assert_eq!((named[0].0.as_str(), named[0].1.as_str()), ("GET", LIST));
    assert_eq!(named[1..], requests(&by_id)[..]);
    assert_eq!(by_name.posts()[0].path, "/api/commands/ready");
    assert_eq!(
        by_name.posts()[0].body["args"]["thread_id"],
        serde_json::to_value(T).unwrap()
    );

    let unknown = || {
        Stub::start(vec![list(
            vec![info(1, Some("other"), ProcessState::Running)],
            &[1],
        )])
    };
    let ready_stub = unknown();
    let ready_end = run(&ready_stub, |c, o, e| {
        run_verb(c, None, ready(ThreadRef::Name(name("nosuch"))), o, e)
    });
    let send_stub = unknown();
    let send_end = run(&send_stub, |c, o, e| {
        let send = Verb::Send {
            thread: ThreadRef::Name(name("nosuch")),
            text: "hi".to_owned(),
            command_id: None,
        };
        run_verb(c, None, send, o, e)
    });
    assert_eq!(ready_end, send_end);
    assert_eq!(
        ready_end,
        (
            ExitCode::Failed,
            String::new(),
            "chaldea: no thread named nosuch\n".to_owned()
        )
    );
    assert_eq!(requests(&ready_stub), requests(&send_stub));
    assert_eq!(ready_stub.seen().len(), 1);

    let parsed = crate::check_args(
        &[
            "chaldea",
            "ready",
            "@n",
            "--launch",
            &L.to_string(),
            "--dismiss-card",
            &ThreadId::from_u128(9).to_string(),
        ]
        .map(std::ffi::OsString::from),
    );
    assert!(
        parsed.as_ref().is_ok_and(|p| p.contains("Name")),
        "{parsed:?}"
    );
}
