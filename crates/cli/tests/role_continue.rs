//! `role_continue_script` (`docs/design/r2-role-tag.md` D6, R2-1 to R2-3): the owner's exact
//! `zsh -c 'role-continue …'` with `skills/chaldea-role` on `PATH`, against the real `chaldea`
//! binary and a foreground daemon of this binary whose agent program is FakeCli.
//!
//! The `chaldea` on the script's `PATH` is a wrapper that appends its arguments to a log and
//! runs the real binary, so a case can assert that the script sent no `spawn`: the daemon's own
//! `name_active` refusal would otherwise hide a wrong branch. For the summary-only cases the
//! wrapper answers `inspect` with a prepared output instead.

mod support;

#[cfg(unix)]
use support::runner::Case;
use support::runner::main as run_cases;

fn main() {
    run_cases(&[
        #[cfg(unix)]
        Case {
            name: "role_continue_script",
            run: unix::role_continue_script,
        },
        #[cfg(unix)]
        Case {
            name: "role_continue_refusals",
            run: unix::role_continue_refusals,
        },
        #[cfg(unix)]
        Case {
            name: "role_continue_near_match",
            run: unix::role_continue_near_match,
        },
    ]);
}

#[cfg(unix)]
mod unix {
    use std::ffi::OsStr;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use serde_json::Value;

    use super::support::faults::{AGENT_PROGRAM, Labels, cmd};
    use super::support::{
        Proc, WAIT, fake_cli, kill_and_reap, request_complete, run_to_exit, state, term, wait_for,
    };

    /// The skill's directory, put on the script's `PATH`.
    fn skill_dir() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills/chaldea-role")
    }

    /// `prog` on this process's `PATH`, or a failure naming it: the test never skips.
    fn require(prog: &str) {
        let found = std::env::var_os("PATH")
            .is_some_and(|p| std::env::split_paths(&p).any(|d| d.join(prog).is_file()));
        assert!(
            found,
            "{prog} is not on PATH: role_continue_script needs it"
        );
    }

    /// `s` as one POSIX shell word.
    fn quote(s: &str) -> String {
        format!("'{}'", s.replace('\'', r"'\''"))
    }

    /// Runs `c` to its exit within [`WAIT`] (killed past it) with stdout and stderr in files:
    /// exit code and both streams byte for byte, where a line reader would add a missing
    /// final newline.
    fn exact(c: &mut Command) -> (i32, String, String) {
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

    /// `prog`'s path on this process's `PATH`.
    fn which(prog: &str) -> PathBuf {
        std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
            .map(|d| d.join(prog))
            .find(|p| p.is_file())
            .unwrap_or_else(|| panic!("{prog} is not on PATH"))
    }

    /// The script's environment: the fixture `PATH` (the skill, then the wrapper's directory,
    /// then this process's), set inside the zsh command after its startup files ran, the
    /// state directory, and the wrapper's log of every `chaldea` argv.
    struct Env {
        _dir: tempfile::TempDir,
        bin: PathBuf,
        log: PathBuf,
        canned: PathBuf,
        zdot: PathBuf,
        state: PathBuf,
    }

    /// An `inspect` answer the wrapper gives instead of the real CLI: exit code, stdout,
    /// stderr.
    type Canned<'a> = (i32, &'a str, &'a str);

    impl Env {
        fn new(state: &Path) -> Env {
            require("zsh");
            require("jq");
            let dir = tempfile::tempdir().unwrap();
            let bin = dir.path().join("bin");
            let zdot = dir.path().join("zdot");
            let canned = dir.path().join("canned");
            std::fs::create_dir(&bin).unwrap();
            std::fs::create_dir(&zdot).unwrap();
            std::fs::create_dir(&canned).unwrap();
            let log = dir.path().join("log");
            let wrapper = bin.join("chaldea");
            std::fs::write(
                &wrapper,
                format!(
                    "#!/bin/sh
{jq} -cn --args '$ARGS.positional' -- \"$@\" >> {log} || exit 99\n\
                     if [ \"$1\" = inspect ] && [ -f {canned}/code ]; then\n\
                     cat {canned}/out; cat {canned}/err >&2; exit \"$(cat {canned}/code)\"; fi\n\
                     exec {real} \"$@\"\n",
                    jq = quote(&which("jq").to_string_lossy()),
                    log = quote(&log.to_string_lossy()),
                    canned = quote(&canned.to_string_lossy()),
                    real = quote(env!("CARGO_BIN_EXE_chaldea")),
                ),
            )
            .unwrap();
            std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
            let env = Env {
                _dir: dir,
                bin,
                log,
                canned,
                zdot,
                state: state.to_owned(),
            };
            // Both commands resolve to the fixture's.
            let (code, out, err) =
                env.zsh(&env.path(), "command -v chaldea; command -v role-continue");
            assert_eq!(code, 0, "{err}");
            assert_eq!(
                out,
                format!(
                    "{}\n{}\n",
                    wrapper.display(),
                    skill_dir().join("role-continue").display()
                )
            );
            env
        }

        /// The fixture `PATH`.
        fn path(&self) -> std::ffi::OsString {
            std::env::join_paths([skill_dir(), self.bin.clone()].into_iter().chain(
                std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()),
            ))
            .unwrap()
        }

        /// `zsh -c 'export PATH=<path>; <line>'`: exit code, stdout, stderr.
        fn zsh(&self, path: &OsStr, line: &str) -> (i32, String, String) {
            let mut c = Command::new("zsh");
            c.args(["-c", &format!("export PATH=\"$ROLE_TEST_PATH\"; {line}")])
                .env("ROLE_TEST_PATH", path)
                .env("ZDOTDIR", &self.zdot)
                .env(chaldea_daemon::lifecycle::STATE_DIR_ENV, &self.state)
                .env_remove("CHALDEA_AGENT_TOKEN")
                .env_remove("CHALDEA_THREAD_ID")
                .env_remove("CHALDEA_URL")
                .stdin(std::process::Stdio::null());
            exact(&mut c)
        }

        /// `role-continue <args>` through zsh on the fixture `PATH`.
        fn run(&self, args: &[&str]) -> (i32, String, String) {
            self.run_on(&self.path(), args)
        }

        /// `role-continue <args>` through zsh on `path`.
        fn run_on(&self, path: &OsStr, args: &[&str]) -> (i32, String, String) {
            let line = std::iter::once("role-continue".to_owned())
                .chain(args.iter().map(|a| quote(a)))
                .collect::<Vec<_>>()
                .join(" ");
            self.zsh(path, &line)
        }

        /// Reports `blocked` on `t` as the owner, then runs the follow-up line the script
        /// printed on `printed` through zsh: it returns that report.
        fn report_and_wait(&self, t: &str, printed: &str) {
            let summary = format!("D-{}: name? Options: alpha, beta.", &t[..4]);
            let (code, _, err) = chaldea(
                &self.state,
                &[
                    "task",
                    "set",
                    "blocked",
                    "--thread",
                    t,
                    "--summary",
                    &summary,
                ],
            );
            assert_eq!(code, 0, "{err}");
            let (code, out, err) = self.zsh(&self.path(), printed.trim_end());
            assert_eq!(code, 0, "{printed}: {err}");
            let v: Value =
                serde_json::from_str(out.trim()).unwrap_or_else(|e| panic!("{e}: {out}"));
            assert_eq!(v["thread_id"], t, "{v}");
            assert_eq!(v["task_state"], "blocked", "{v}");
            assert_eq!(v["task_summary"], summary.as_str(), "{v}");
            self.clear();
        }

        /// Forgets the `chaldea` invocations so far.
        fn clear(&self) {
            let _ = std::fs::remove_file(&self.log);
        }

        /// The `chaldea` argv since the last read, which must exist.
        fn calls(&self) -> Vec<Vec<String>> {
            let s = std::fs::read_to_string(&self.log)
                .unwrap_or_else(|e| panic!("no chaldea invocation logged: {e}"));
            self.clear();
            s.lines()
                .map(|l| serde_json::from_str(l).unwrap_or_else(|e| panic!("{e}: {l}")))
                .collect()
        }

        /// No `chaldea` ran since the last read.
        fn no_calls(&self, what: &str) {
            assert!(
                !self.log.exists(),
                "{what}: chaldea ran: {:?}",
                self.calls()
            );
        }

        /// Exactly `chaldea inspect @<name> --json` ran: nothing was spawned.
        fn only_inspect(&self, name: &str, what: &str) {
            assert_eq!(
                self.calls(),
                [vec![
                    "inspect".to_owned(),
                    format!("@{name}"),
                    "--json".to_owned()
                ]],
                "{what}"
            );
        }

        /// Makes the wrapper answer `inspect` with `c`, or with the real CLI when `None`.
        fn canned(&self, c: Option<Canned<'_>>) {
            let code = self.canned.join("code");
            match c {
                Some((status, out, err)) => {
                    std::fs::write(self.canned.join("out"), out).unwrap();
                    std::fs::write(self.canned.join("err"), err).unwrap();
                    std::fs::write(code, status.to_string()).unwrap();
                }
                None => {
                    let _ = std::fs::remove_file(code);
                }
            }
        }

        /// Makes the wrapper answer `inspect` with the JSON `v` and exit 0.
        fn canned_json(&self, v: &Value) {
            self.canned(Some((0, &v.to_string(), "")));
        }
    }

    /// The file that holds FakeCli's first `SessionStart` until the test creates it: a launch
    /// is published before `spawn` answers, so creating it after the script returned keeps
    /// the hook after the publication (as `supervisor_e2e`'s `SessionGate`).
    struct Gate(tempfile::TempDir);

    impl Gate {
        fn file(&self) -> PathBuf {
            self.0.path().join("open")
        }
        fn open(&self) {
            std::fs::write(self.file(), b"").unwrap();
        }
        fn close(&self) {
            std::fs::remove_file(self.file()).unwrap();
        }
    }

    /// A foreground daemon whose agent program is FakeCli `echo` with the real emitter.
    fn daemon(labels: &Labels, dir: &Path, gate: &Gate) -> (Proc, u16) {
        let argv = vec![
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
            "--".to_owned(),
        ];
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
    fn chaldea(dir: &Path, args: &[&str]) -> (i32, Value, String) {
        let mut c = super::support::chaldea(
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

    fn argv(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| (*s).to_owned()).collect()
    }

    /// The `SpawnResult` the script printed, after checking its follow-up line on stderr.
    fn spawned(out: &str, err: &str) -> (String, String) {
        let v: Value = serde_json::from_str(out.trim()).unwrap_or_else(|e| panic!("{e}: {out}"));
        assert_eq!(v["outcome"], "started", "{v}");
        let t = v["thread_id"].as_str().unwrap().to_owned();
        let i = v["input_id"].as_str().unwrap().to_owned();
        assert_eq!(
            err,
            format!("chaldea wait {t} --until task --input {i}\n"),
            "the follow-up names the new thread and input"
        );
        (t, i)
    }

    /// Waits for the `user_message` of input `i` on `t` and returns its prompt text.
    fn prompt_of(port: u16, token: &str, t: &str, i: &str) -> String {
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

    /// The real `inspect <thread_ref> --json` output with its snapshot removed: what the CLI
    /// prints when only the summary was read (for `@<name>`, with its `list_entry`).
    fn summary_only(dir: &Path, thread_ref: &str) -> Value {
        let (code, mut v, err) = chaldea(dir, &["inspect", thread_ref, "--json"]);
        assert_eq!(code, 0, "{err}");
        assert!(v["summary"].is_object() || v["snapshot"].is_object(), "{v}");
        if v["summary"].is_null() {
            // `inspect` read the snapshot; its summary is the snapshot's thread and launch.
            let s = &v["snapshot"];
            v["summary"] = serde_json::json!({
                "thread_id": v["thread_id"],
                "closed": s["thread"]["closed"],
                "process_state": s["thread"]["process_state"],
                "turn_state": s["thread"]["turn_state"],
                "task_state": s["thread"]["task_state"],
                "attention_count": 0,
                "launch": s["launch"],
            });
        }
        v["snapshot"] = Value::Null;
        v
    }

    /// The main path and the refusals after a read, through one name across daemon
    /// restarts.
    pub fn role_continue_script() {
        let labels = Labels::new();
        let d = state();
        let cwd = tempfile::tempdir().unwrap();
        let cwd_s = cwd.path().to_string_lossy().into_owned();
        let gate = Gate(tempfile::tempdir().unwrap());
        let env = Env::new(&d.path);
        let (mut daemon1, port) = daemon(&labels, &d.path, &gate);
        let token = chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap();

        // The name alone with no thread: asks for the flags, through the real refusal line.
        let (code, out, err) = env.run(&["r1"]);
        assert_eq!((code, out.as_str()), (1, ""), "{err}");
        assert!(err.contains("pass --agent and --cwd"), "{err}");
        env.only_inspect("r1", "unknown name without flags");

        // First start with the flags on a clean store.
        let (code, out, err) = env.run(&[
            "r1",
            "--agent",
            "claude",
            "--cwd",
            &cwd_s,
            "--prompt",
            "r1, start: plan it",
        ]);
        assert_eq!(code, 0, "{err}");
        let (t1, i1) = spawned(&out, &err);
        assert_eq!(
            env.calls(),
            [
                argv(&["inspect", "@r1", "--json"]),
                argv(&[
                    "spawn",
                    "--name",
                    "r1",
                    "--agent=claude",
                    &format!("--cwd={cwd_s}"),
                    "--prompt=r1, start: plan it",
                ]),
            ]
        );
        gate.open();
        assert_eq!(prompt_of(port, &token, &t1, &i1), "r1, start: plan it");
        env.report_and_wait(&t1, &err);

        // Running: refused, naming it, with no spawn sent.
        let (code, out, err) = env.run(&["r1"]);
        assert_eq!((code, out.as_str()), (1, ""), "{err}");
        assert!(err.contains(&format!("r1 is running as {t1}")), "{err}");
        env.only_inspect("r1", "running");

        // Summary only, live: refused with no spawn.
        env.canned_json(&summary_only(&d.path, &t1));
        env.clear();
        let (code, out, err) = env.run(&["r1", "--agent", "claude", "--cwd", &cwd_s]);
        assert_eq!((code, out.as_str()), (1, ""), "{err}");
        assert!(err.contains(&format!("is running as {t1}")), "{err}");
        env.only_inspect("r1", "summary-only live");
        env.canned(None);

        // Stopped with its death confirmed.
        let (code, v, err) = chaldea(&d.path, &["stop", &t1]);
        assert_eq!(code, 0, "{err}");
        assert_eq!(v["death_confirmed"], true, "{v}");

        // Summary only, ended: the agent and path come from the list entry `@<name>`
        // resolved to (here a Codex thread in its own checkout), so the name alone continues
        // (as `r2`, so the store's `r1` stays as it is); with one of them or the whole list
        // entry missing they are unknown and the flags are asked for.
        let other = tempfile::tempdir().unwrap();
        let other_s = other.path().to_string_lossy().into_owned();
        let mut ended = summary_only(&d.path, "@r1");
        assert_eq!(
            ended["summary"]["launch"]["death_confirmed"], true,
            "{ended}"
        );
        assert_eq!(ended["list_entry"]["cwd"], cwd_s.as_str(), "{ended}");
        ended["list_entry"]["agent"] = Value::from("codex");
        ended["list_entry"]["cwd"] = Value::from(other_s.as_str());
        env.canned_json(&ended);
        env.clear();
        let (code, out, err) = env.run(&["r2"]);
        assert_eq!(code, 0, "{err}");
        let (tr2, _) = spawned(&out, &err);
        assert_eq!(
            env.calls(),
            [
                argv(&["inspect", "@r2", "--json"]),
                argv(&[
                    "spawn",
                    "--name",
                    "r2",
                    "--agent=codex",
                    &format!("--cwd={other_s}"),
                    "--prompt=r2, continue",
                ]),
            ]
        );
        for field in ["agent", "cwd"] {
            let mut half = ended.clone();
            half["list_entry"].as_object_mut().unwrap().remove(field);
            env.canned_json(&half);
            let (code, out, err) = env.run(&["r2"]);
            assert_eq!((code, out.as_str()), (1, ""), "{field}: {err}");
            assert!(err.contains("pass --agent and --cwd"), "{field}: {err}");
            env.only_inspect("r2", &format!("summary-only ended without {field}"));
        }
        let mut bare = ended.clone();
        bare.as_object_mut().unwrap().remove("list_entry");
        env.canned_json(&bare);
        let (code, out, err) = env.run(&["r2"]);
        assert_eq!((code, out.as_str()), (1, ""), "{err}");
        assert!(err.contains("pass --agent and --cwd"), "{err}");
        env.only_inspect("r2", "summary-only ended without a list entry");
        // With a snapshot, its thread wins over the list entry.
        let (code, mut both, err) = chaldea(&d.path, &["inspect", "@r1", "--json"]);
        assert_eq!(code, 0, "{err}");
        assert!(both["snapshot"].is_object(), "{both}");
        both["list_entry"]["cwd"] = Value::from("/work/elsewhere");
        both["list_entry"]["agent"] = Value::from("codex");
        env.canned_json(&both);
        env.clear();
        let (code, out, err) = env.run(&["r4"]);
        assert_eq!(code, 0, "{err}");
        let (tr4, _) = spawned(&out, &err);
        assert_eq!(
            env.calls()[1],
            argv(&[
                "spawn",
                "--name",
                "r4",
                "--agent=claude",
                &format!("--cwd={cwd_s}"),
                "--prompt=r4, continue",
            ])
        );
        // `closed` missing from the chosen object: unreadable, no spawn.
        let mut no_closed = ended.clone();
        no_closed["summary"]
            .as_object_mut()
            .unwrap()
            .remove("closed");
        env.canned_json(&no_closed);
        env.clear();
        let (code, out, err) = env.run(&["r3", "--agent", "claude", "--cwd", &cwd_s]);
        assert_eq!((code, out.as_str()), (1, ""), "{err}");
        assert!(err.contains("unreadable"), "{err}");
        env.only_inspect("r3", "closed missing");
        env.canned(None);
        for t in [&tr2, &tr4] {
            let (code, _, err) = chaldea(&d.path, &["stop", t]);
            assert_eq!(code, 0, "{err}");
        }

        // A daemon restart, then the name alone: a new thread, same agent and path, and the
        // default prompt.
        assert_eq!(daemon1.stop_and_wait(&d.path), 0, "{}", daemon1.stderr());

        // The daemon stopped: the inspect failure passes through exactly, flags or not.
        let (want_code, _, want_err) = chaldea(&d.path, &["inspect", "@r1", "--json"]);
        assert_ne!(want_code, 0, "{want_err}");
        assert_ne!(want_err, "chaldea: no thread named r1\n");
        env.clear();
        for args in [&["r1"][..], &["r1", "--agent", "claude", "--cwd", &cwd_s]] {
            let (code, out, err) = env.run(args);
            assert_eq!((code, out.as_str()), (want_code, ""), "{args:?}: {err}");
            assert_eq!(err, want_err, "{args:?}");
            env.only_inspect("r1", "daemon stopped");
        }

        gate.close();
        let (mut daemon2, port) = daemon(&labels, &d.path, &gate);
        env.clear();
        let (code, out, err) = env.run(&["r1"]);
        assert_eq!(code, 0, "{err}");
        let (t2, i2) = spawned(&out, &err);
        assert_ne!(t2, t1);
        assert_eq!(
            env.calls(),
            [
                argv(&["inspect", "@r1", "--json"]),
                argv(&[
                    "spawn",
                    "--name",
                    "r1",
                    "--agent=claude",
                    &format!("--cwd={cwd_s}"),
                    "--prompt=r1, continue",
                ]),
            ]
        );
        gate.open();
        assert_eq!(prompt_of(port, &token, &t2, &i2), "r1, continue");
        env.report_and_wait(&t2, &err);
        let (code, v, err) = chaldea(&d.path, &["inspect", &t2, "--json"]);
        assert_eq!(code, 0, "{err}");
        assert_eq!(v["snapshot"]["thread"]["name"], "r1", "{v}");
        assert_eq!(v["snapshot"]["thread"]["agent"], "claude", "{v}");
        assert_eq!(v["snapshot"]["thread"]["cwd"], cwd_s.as_str(), "{v}");

        // A crash with t2 running: after the restart its launch exited without confirmed
        // death, so the script prints the preview line and sends no spawn.
        term(daemon2.pid(), rustix::process::Signal::KILL);
        let _ = daemon2.wait();
        let (mut daemon3, _) = daemon(&labels, &d.path, &gate);
        let (code, v, err) = chaldea(&d.path, &["inspect", &t2, "--json"]);
        assert_eq!(code, 0, "{err}");
        assert!(!v["snapshot"]["launch"]["exit_reason"].is_null(), "{v}");
        assert_eq!(v["snapshot"]["launch"]["death_confirmed"], false, "{v}");
        env.clear();
        let (code, out, err) = env.run(&["r1"]);
        assert_eq!((code, out.as_str()), (1, ""), "{err}");
        assert!(
            err.contains(&format!(
                "{t2} exited and its end is unconfirmed: `chaldea stop {t2} --assume-dead`"
            )),
            "{err}"
        );
        env.only_inspect("r1", "exited unconfirmed");
        assert_eq!(daemon3.stop_and_wait(&d.path), 0, "{}", daemon3.stderr());
    }

    /// The usage refusals, before any `chaldea` runs and before the dependency check: a
    /// name starting with `-`, half of the flag pair, an option-shaped `--agent` or `--cwd`
    /// value, an unknown option, no name.
    pub fn role_continue_refusals() {
        let d = state();
        let env = Env::new(&d.path);
        let usage: [&[&str]; 10] = [
            &["-x"],
            &["-x", "--agent", "claude", "--cwd", "/work/repo"],
            &["r1", "--agent", "claude"],
            &["r1", "--cwd", "/work/repo"],
            &["r1", "--agent", "--cwd", "--cwd", "/work/repo"],
            &["r1", "--agent", "claude", "--cwd", "-x"],
            &["r1", "--agent=-x", "--cwd", "/work/repo"],
            &["r1", "--agent", "claude", "--cwd=--x"],
            &["r1", "--bogus"],
            &[],
        ];
        for args in usage {
            let (code, out, err) = env.run(args);
            assert_eq!((code, out.as_str()), (2, ""), "{args:?}: {err}");
            env.no_calls(&format!("{args:?}"));
        }
        // Without `chaldea` on `PATH`: still a usage error first, else the missing tool.
        let bare = std::env::join_paths([
            skill_dir(),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
        ])
        .unwrap();
        let (code, _, err) = env.run_on(&bare, &["-x"]);
        assert_eq!(code, 2, "{err}");
        let (code, _, err) = env.run_on(&bare, &["r1"]);
        assert_eq!(code, 1, "{err}");
        assert_eq!(err, "role-continue: chaldea is not on PATH\n");
    }

    /// The unknown-name line is matched byte for byte: exit 1, no stdout at all, and stderr
    /// exactly `chaldea: no thread named <name>` and one newline. A near match is a read
    /// failure, replayed unchanged with its code, as is another name's exact line; only the
    /// exact one starts with the flags.
    pub fn role_continue_near_match() {
        let d = state();
        let env = Env::new(&d.path);
        let line = "chaldea: no thread named r1\n";
        let flags = ["r1", "--agent", "claude", "--cwd", "/work/repo"];
        let extra = format!("{line}\n");
        let near: [Canned<'_>; 5] = [
            (1, "\n", line),
            (1, "", &extra),
            (1, "", "chaldea: no thread named r1"),
            (2, "", line),
            (1, "", "chaldea: no thread named r7\n"),
        ];
        for c in near {
            env.canned(Some(c));
            let (code, out, err) = env.run(&flags);
            assert_eq!((code, out.as_str()), (c.0, ""), "{c:?}: {err}");
            assert_eq!(err, c.2, "{c:?}: stderr replayed unchanged");
            env.only_inspect("r1", &format!("{c:?}"));
        }
        // The exact line, for each name: a first start, so the script spawns (here against
        // no daemon).
        for name in ["r1", "r7"] {
            env.canned(Some((1, "", &format!("chaldea: no thread named {name}\n"))));
            let _ = env.run(&[name, "--agent", "claude", "--cwd", "/work/repo"]);
            let calls = env.calls();
            assert_eq!(calls.len(), 2, "{name}: {calls:?}");
            assert_eq!(calls[1][..3], argv(&["spawn", "--name", name]), "{calls:?}");
        }
    }
}
