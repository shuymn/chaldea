//! Shared helpers of the `chaldea-role` script tests (`role_continue`, `role_remote`): the
//! skill's directory, exact runs, and a foreground daemon whose agent program is FakeCli.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;

use super::faults::{AGENT_PROGRAM, Labels, cmd};
use super::{Proc, WAIT, fake_cli, kill_and_reap, request_complete, run_to_exit, wait_for};

/// The skill's directory, put on the script's `PATH`.
pub fn skill_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills/chaldea-role")
}

/// `prog` on this process's `PATH`, or a failure naming it: the test never skips.
pub fn require(prog: &str) {
    let found = std::env::var_os("PATH")
        .is_some_and(|p| std::env::split_paths(&p).any(|d| d.join(prog).is_file()));
    assert!(
        found,
        "{prog} is not on PATH: the role script tests need it"
    );
}

/// `prog`'s path on this process's `PATH`.
pub fn which(prog: &str) -> PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .map(|d| d.join(prog))
        .find(|p| p.is_file())
        .unwrap_or_else(|| panic!("{prog} is not on PATH"))
}

/// `s` as one POSIX shell word.
pub fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// Runs `c` to its exit within [`WAIT`] (killed past it) with stdout and stderr in files:
/// exit code and both streams byte for byte, where a line reader would add a missing
/// final newline.
pub fn exact(c: &mut Command) -> (i32, String, String) {
    let dir = tempfile::tempdir().unwrap();
    let (o, e) = (dir.path().join("out"), dir.path().join("err"));
    c.stdout(std::fs::File::create(&o).unwrap())
        .stderr(std::fs::File::create(&e).unwrap());
    let mut child = chaldea_daemon::lifecycle::spawn_locked(c).unwrap();
    let end = std::time::Instant::now() + WAIT;
    let status = loop {
        if let Some(s) = child.try_wait().unwrap() {
            break s;
        }
        if std::time::Instant::now() >= end {
            kill_and_reap(&mut child);
            panic!("{c:?} did not exit within {WAIT:?}");
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    let read = |p: &Path| String::from_utf8(std::fs::read(p).unwrap()).unwrap();
    (
        status.code().expect("exited by a signal"),
        read(&o),
        read(&e),
    )
}

/// The file that holds FakeCli's first `SessionStart` until the test creates it: a launch
/// is published before `spawn` answers, so creating it after the script returned keeps
/// the hook after the publication (as `supervisor_e2e`'s `SessionGate`).
pub struct Gate(pub tempfile::TempDir);

impl Gate {
    pub fn new() -> Gate {
        Gate(tempfile::tempdir().unwrap())
    }
    pub fn file(&self) -> PathBuf {
        self.0.path().join("open")
    }
    pub fn open(&self) {
        std::fs::write(self.file(), b"").unwrap();
    }
    pub fn close(&self) {
        std::fs::remove_file(self.file()).unwrap();
    }
}

/// A foreground daemon whose agent program is FakeCli `echo` with the real emitter, and with
/// `stop_gate`, a `Stop` after each prompt once that file exists.
pub fn daemon(labels: &Labels, dir: &Path, gate: &Gate, stop_gate: Option<&Path>) -> (Proc, u16) {
    let mut argv = vec![
        fake_cli().to_string_lossy().into_owned(),
        "--mode".to_owned(),
        "echo".to_owned(),
        "--emitter".to_owned(),
        env!("CARGO_BIN_EXE_chaldea").to_owned(),
        "--agent".to_owned(),
        "claude".to_owned(),
        "--session-start-gate".to_owned(),
        gate.file().to_string_lossy().into_owned(),
        "--max-life-secs".to_owned(),
        "120".to_owned(),
    ];
    if let Some(p) = stop_gate {
        argv.extend(["--stop-gate".to_owned(), p.to_string_lossy().into_owned()]);
    }
    argv.push("--".to_owned());
    let json = serde_json::to_string(&argv).unwrap();
    let p = Proc::spawn(&mut cmd(
        labels,
        dir,
        &["daemon", "run"],
        &[(AGENT_PROGRAM, OsStr::new(&json))],
    ));
    let port = p.serving();
    (p, port)
}

/// The real `chaldea <args>` on the state directory: exit code, stdout as JSON, stderr.
pub fn chaldea(dir: &Path, args: &[&str]) -> (i32, Value, String) {
    let mut c = super::chaldea(
        args,
        &[(chaldea_daemon::lifecycle::STATE_DIR_ENV, dir.as_os_str())],
    );
    let (code, out, err) = run_to_exit(&mut c);
    (
        code,
        serde_json::from_str(out.trim()).unwrap_or(Value::Null),
        err,
    )
}

/// Waits for the `user_message` of input `i` on `t` and returns its prompt text.
pub fn prompt_of(port: u16, token: &str, t: &str, i: &str) -> String {
    let find = || {
        let (status, body) = request_complete(
            port,
            "GET",
            &format!("/api/events?stream_id=thread:{t}&limit=1000"),
            token,
            None,
        );
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        v["events"].as_array().unwrap().iter().find_map(|e| {
            (e["kind"] == "user_message" && e["payload"]["input_id"] == i).then(|| {
                e["payload"]["prompt"]["inline"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
        })
    };
    assert!(
        wait_for(|| find().is_some()),
        "no user_message for {i} on {t}"
    );
    find().unwrap()
}
