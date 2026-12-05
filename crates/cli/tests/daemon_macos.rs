//! macOS binary tests (`harness = false`, support/runner.rs; nothing runs on another OS).
//!
//! - PR8-CL-13: a detached daemon is in its own session; by default it is a direct child that
//!   called `setsid`, without a GUI-domain probe; with `--launchd` on a GUI host it was launched
//!   through its own launchd job (its label gone once `start` returned), and no GUI domain, a
//!   failed GUI-domain probe, a refused submission, or an unresolved one fails `start` instead
//!   of falling back to `setsid`; a timed-out `bootstrap` is resolved by its label within the
//!   reserve; only stale labels are removed. Every launchd job carries the test's own label
//!   prefix.
//! - PR8-CL-17: a process that starts with `SIGCHLD` ignored and `SIGTERM`, `SIGINT`, `SIGHUP`,
//!   `SIGCHLD` blocked gets them restored by `prepare_process`, so a child stays waitable by
//!   exact pid. std's spawn clears the child's signal mask (and only `posix_spawn`/`exec`
//!   without std would keep it), so the helper sets the inherited state on itself and then runs
//!   the same `prepare_process` call `dispatch` makes first; a control helper skips it and sees
//!   `ECHILD`.
//!
//! Literals are the design's: 15 s readiness deadline, 3 s GUI-domain probe and label reserve,
//! 60 s label staleness.

mod support;

fn main() {
    #[cfg(target_os = "macos")]
    support::runner::main(&macos::CASES);
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::OsStr;
    use std::path::Path;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    use chaldea_daemon::lifecycle::{Discovery, discover, prepare_process, spawn_locked};
    use chaldea_pty_runtime::fake;
    use chaldea_pty_runtime::host::{self, GuiDomain, SigchldDisposition, UnixSignal};
    use std::os::unix::process::CommandExt;

    use super::support::faults::{self, Labels};
    use super::support::runner::Case;
    use super::support::{Proc, get_status, report, run_helper, state, token_of};

    pub(super) const CASES: [Case; 15] = [
        Case {
            name: "inherited_signal_state_is_reset",
            run: inherited_signal_state_is_reset,
        },
        Case {
            name: "detached_child_has_its_own_session",
            run: detached_child_has_its_own_session,
        },
        Case {
            name: "launchd_flag_uses_launchd",
            run: launchd_flag_uses_launchd,
        },
        Case {
            name: "launchd_flag_without_gui_domain_fails",
            run: launchd_flag_without_gui_domain_fails,
        },
        Case {
            name: "failed_domain_probe_fails_the_start",
            run: failed_domain_probe_fails_the_start,
        },
        Case {
            name: "refused_submission_fails_the_start",
            run: refused_submission_fails_the_start,
        },
        Case {
            name: "timed_out_bootstrap_is_resolved_by_label",
            run: timed_out_bootstrap_is_resolved_by_label,
        },
        Case {
            name: "timeout_then_absent_then_present",
            run: timeout_then_absent_then_present,
        },
        Case {
            name: "timed_out_lookup_registers_nothing",
            run: timed_out_lookup_registers_nothing,
        },
        Case {
            name: "deferred_bootstrap_takes_the_lookup_deadline",
            run: deferred_bootstrap_takes_the_lookup_deadline,
        },
        Case {
            name: "completed_bootstrap_failure_is_final",
            run: completed_bootstrap_failure_is_final,
        },
        Case {
            name: "indeterminate_submission_times_out",
            run: indeterminate_submission_times_out,
        },
        Case {
            name: "stale_labels_only",
            run: stale_labels_only,
        },
        Case {
            name: "relative_tmpdir_reaches_the_job",
            run: relative_tmpdir_reaches_the_job,
        },
        Case {
            name: "invalid_launchd_invocation_exits_2",
            run: invalid_launchd_invocation_exits_2,
        },
    ];

    const READY_TIMEOUT: Duration = Duration::from_secs(15);
    const PROBE_SHARE: Duration = Duration::from_secs(3);

    // ---- PR8-CL-17 ----

    const MODE: &str = "CHALDEA_CL17_MODE";

    fn true_child() -> std::io::Result<std::process::ExitStatus> {
        let mut c = spawn_locked(
            Command::new("/usr/bin/true")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null()),
        )?;
        c.wait()
    }

    fn in_helper(mode: &str) {
        fake::ignore_sigchld().unwrap();
        fake::block_signals(&UnixSignal::ALL).unwrap();
        let before = host::signal_state().unwrap();
        assert_eq!(before.sigchld, SigchldDisposition::Ignore);
        assert_eq!(before.blocked, UnixSignal::ALL.to_vec());
        if mode == "reset" {
            prepare_process();
            let after = host::signal_state().unwrap();
            assert_eq!(after.sigchld, SigchldDisposition::Default, "{after:?}");
            assert!(!after.no_cldwait, "{after:?}");
            assert!(after.blocked.is_empty(), "{after:?}");
            let status = true_child().unwrap();
            assert!(status.success(), "{status:?}");
            report("waited");
        } else {
            let e = true_child().unwrap_err();
            assert_eq!(
                e.raw_os_error(),
                Some(rustix::io::Errno::CHILD.raw_os_error()),
                "{e}"
            );
            report("echild");
        }
    }

    fn inherited_signal_state_is_reset() {
        if let Ok(mode) = std::env::var(MODE) {
            in_helper(&mode);
            return;
        }
        for (mode, want) in [("reset", "waited"), ("control", "echild")] {
            let got = run_helper(
                "inherited_signal_state_is_reset",
                &[(MODE, OsStr::new(mode))],
                Duration::from_secs(30),
                |_| {},
            );
            assert_eq!(got, want, "{mode}");
        }
    }

    // ---- PR8-CL-13 ----

    /// `daemon start --launchd`.
    fn start_cmd(labels: &Labels, dir: &Path, env: &[(&str, &OsStr)]) -> Command {
        faults::cmd(labels, dir, &["daemon", "start", "--launchd"], env)
    }

    fn stop(labels: &Labels, dir: &Path) {
        let mut p = Proc::spawn(&mut faults::cmd(labels, dir, &["daemon", "stop"], &[]));
        assert_eq!(p.code(), 0, "{}{}", p.stdout(), p.stderr());
    }

    struct StopOnDrop<'a>(&'a Labels, &'a Path);

    impl Drop for StopOnDrop<'_> {
        fn drop(&mut self) {
            if !matches!(discover(self.1), Discovery::NotRunning) {
                let mut c = faults::cmd(self.0, self.1, &["daemon", "stop"], &[]);
                let _ = Proc::spawn(&mut c).wait_within(Duration::from_secs(30));
            }
        }
    }

    fn sid(pid: u32) -> i32 {
        let p = rustix::process::Pid::from_raw(i32::try_from(pid).unwrap()).unwrap();
        rustix::process::getsid(Some(p))
            .unwrap()
            .as_raw_nonzero()
            .get()
    }

    /// The real GUI-domain probe, printed so the log shows which branch a runner has.
    fn gui_domain() -> GuiDomain {
        let g = host::gui_domain(Instant::now() + PROBE_SHARE);
        eprintln!("gui domain of this host: {g:?}");
        g
    }

    /// The launchd cases submit real jobs: they need the user's GUI domain.
    fn require_gui() {
        let g = gui_domain();
        assert_eq!(
            g,
            GuiDomain::Available,
            "this case submits a launchd job and needs the user's GUI domain"
        );
    }

    fn label_of(stderr: &str) -> String {
        stderr
            .lines()
            .find_map(|l| l.split("detaching through launchd as ").nth(1))
            .map(|l| l.trim().to_owned())
            .unwrap_or_else(|| panic!("no launchd label in {stderr}"))
    }

    /// No daemon serves `dir` and nothing holds it.
    fn assert_no_daemon(dir: &Path) {
        assert_eq!(discover(dir), Discovery::NotRunning);
    }

    /// PR8-CL-13: the default `setsid` path, taken without a GUI-domain probe (a probe that
    /// would time out does not fail the start): the daemon leads its own session; the
    /// starter's process group, killed after the start, does not take the daemon with it.
    fn detached_child_has_its_own_session() {
        let labels = Labels::new();
        let d = state();
        let _stop = StopOnDrop(&labels, &d.path);
        let mut c = faults::cmd(
            &labels,
            &d.path,
            &["daemon", "start"],
            &[(faults::LAUNCHCTL, OsStr::new("probe-timeout"))],
        );
        c.env_remove("SSH_CONNECTION").env_remove("SSH_TTY");
        c.process_group(0);
        let mut p = Proc::spawn(&mut c);
        let starter = p.pid();
        assert_eq!(p.code(), 0, "{}{}", p.stdout(), p.stderr());
        assert!(
            p.stderr().contains("detaching through setsid"),
            "{}",
            p.stderr()
        );
        let Discovery::Serving(r) = discover(&d.path) else {
            panic!("not serving")
        };
        assert_eq!(r.detached.as_deref(), Some("setsid"));
        assert_eq!(sid(r.pid), i32::try_from(r.pid).unwrap());
        let group = rustix::process::Pid::from_raw(i32::try_from(starter).unwrap()).unwrap();
        // The starter has exited; anything still in its group is killed.
        let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
        std::thread::sleep(Duration::from_millis(200));
        assert!(matches!(discover(&d.path), Discovery::Serving(_)));
        assert_eq!(
            get_status(r.port.unwrap(), "/api/threads", Some(&token_of(&d.path))),
            200
        );
        stop(&labels, &d.path);
    }

    /// PR8-CL-13: with `--launchd` on a GUI host the daemon was launched through its own
    /// launchd job, leads its own session, and the starter removed the job's label once the
    /// verdict arrived.
    fn launchd_flag_uses_launchd() {
        require_gui();
        let labels = Labels::new();
        let d = state();
        let _stop = StopOnDrop(&labels, &d.path);
        let mut p = Proc::spawn(&mut start_cmd(&labels, &d.path, &[]));
        assert_eq!(p.code(), 0, "{}{}", p.stdout(), p.stderr());
        let err = p.stderr();
        let Discovery::Serving(r) = discover(&d.path) else {
            panic!("not serving")
        };
        assert_eq!(sid(r.pid), i32::try_from(r.pid).unwrap());
        assert_eq!(r.detached.as_deref(), Some("launchd"));
        let label = label_of(&err);
        assert!(
            err.contains(&format!("removed the launchd job {label}")),
            "{err}"
        );
        assert!(
            !labels.present().contains(&label),
            "{label} is still loaded"
        );
        stop(&labels, &d.path);
    }

    /// PR8-CL-13: `--launchd` without a GUI domain (an SSH session, or the probe's exit 112):
    /// exit 1 naming the plain start and `daemon run`, no `setsid` fallback, nothing started.
    fn launchd_flag_without_gui_domain_fails() {
        let labels = Labels::new();
        for (env, why) in [
            (
                ("SSH_CONNECTION", OsStr::new("10.0.0.1 1 10.0.0.2 22")),
                "SSH_CONNECTION is set",
            ),
            (
                (faults::LAUNCHCTL, OsStr::new("probe-absent")),
                "no GUI domain for this user",
            ),
        ] {
            let d = state();
            let _stop = StopOnDrop(&labels, &d.path);
            let mut c = start_cmd(&labels, &d.path, &[env]);
            if env.0 != "SSH_CONNECTION" {
                c.env_remove("SSH_CONNECTION").env_remove("SSH_TTY");
            }
            let mut p = Proc::spawn(&mut c);
            assert_eq!(p.code(), 1, "{why}: {}{}", p.stdout(), p.stderr());
            let err = p.stderr();
            assert!(
                err.contains("no GUI domain is available for a launchd job"),
                "{err}"
            );
            assert!(err.contains(why), "{err}");
            assert!(err.contains("without `--launchd`"), "{err}");
            assert!(err.contains("chaldea daemon run"), "{err}");
            assert!(!err.contains("detaching through"), "{err}");
            assert_no_daemon(&d.path);
            assert!(!d.path.exists(), "a child touched the state directory");
        }
    }

    /// PR8-CL-13: the probe times out: exit 1 with the `daemon run` suggestion, within the
    /// probe's 3 s share, and no daemon (no `setsid` child either).
    fn failed_domain_probe_fails_the_start() {
        let labels = Labels::new();
        let d = state();
        let _stop = StopOnDrop(&labels, &d.path);
        let t = Instant::now();
        let mut p = Proc::spawn(&mut start_cmd(
            &labels,
            &d.path,
            &[(faults::LAUNCHCTL, OsStr::new("probe-timeout"))],
        ));
        assert_eq!(p.code(), 1, "{}{}", p.stdout(), p.stderr());
        let took = t.elapsed();
        let err = p.stderr();
        assert!(
            err.contains("could not determine whether a GUI session exists"),
            "{err}"
        );
        assert!(err.contains("chaldea daemon run"), "{err}");
        assert!(!err.contains("detaching through"), "{err}");
        assert!(
            took >= PROBE_SHARE && took < PROBE_SHARE + Duration::from_secs(2),
            "{took:?}"
        );
        assert_no_daemon(&d.path);
        assert!(!d.path.exists(), "a child touched the state directory");
    }

    /// PR8-CL-13: `bootstrap` refused, the label absent: exit 1, no daemon.
    fn refused_submission_fails_the_start() {
        require_gui();
        let labels = Labels::new();
        let d = state();
        let _stop = StopOnDrop(&labels, &d.path);
        let mut p = Proc::spawn(&mut start_cmd(
            &labels,
            &d.path,
            &[(faults::LAUNCHCTL, OsStr::new("bootstrap-refused"))],
        ));
        assert_eq!(p.code(), 1, "{}{}", p.stdout(), p.stderr());
        let err = p.stderr();
        assert!(
            err.contains("launchd did not accept the daemon's job"),
            "{err}"
        );
        assert!(err.contains("chaldea daemon run"), "{err}");
        assert!(!err.contains("setsid"), "{err}");
        std::thread::sleep(Duration::from_millis(500));
        assert_no_daemon(&d.path);
        assert!(labels.present().is_empty());
    }

    /// PR8-CL-13: a non-zero `bootstrap` exit is final: one lookup, absent, exit 1 at once
    /// (well within the 3 s reserve).
    fn completed_bootstrap_failure_is_final() {
        require_gui();
        let labels = Labels::new();
        let d = state();
        let _stop = StopOnDrop(&labels, &d.path);
        let t = Instant::now();
        let mut p = Proc::spawn(&mut start_cmd(
            &labels,
            &d.path,
            &[(faults::LAUNCHCTL, OsStr::new("bootstrap-refused"))],
        ));
        assert_eq!(p.code(), 1, "{}{}", p.stdout(), p.stderr());
        let lookups = p.stderr().matches("fault: print gui/").count();
        assert_eq!(lookups, 1, "{}", p.stderr());
        assert!(t.elapsed() < Duration::from_secs(3), "{:?}", t.elapsed());
    }

    /// PR8-CL-13: `bootstrap` registers the job but outlives its share: the reserved 3 s
    /// resolve the label, the start proceeds to a verdict, one daemon serves.
    fn timed_out_bootstrap_is_resolved_by_label() {
        require_gui();
        let labels = Labels::new();
        let d = state();
        let _stop = StopOnDrop(&labels, &d.path);
        let t = Instant::now();
        let mut p = Proc::spawn(&mut start_cmd(
            &labels,
            &d.path,
            &[(faults::LAUNCHCTL, OsStr::new("bootstrap-late"))],
        ));
        assert_eq!(p.code(), 0, "{}{}", p.stdout(), p.stderr());
        // The share ends 3 s before the deadline.
        assert!(
            t.elapsed() >= READY_TIMEOUT - Duration::from_secs(3),
            "{:?}",
            t.elapsed()
        );
        assert!(p.stderr().contains("-> Some(0)"), "{}", p.stderr());
        let Discovery::Serving(r) = discover(&d.path) else {
            panic!("not serving")
        };
        assert_eq!(r.detached.as_deref(), Some("launchd"));
        stop(&labels, &d.path);
    }

    /// PR8-CL-13: `bootstrap` times out and the job registers only after the first lookup
    /// answered absent: a later lookup answers present, and the start proceeds to a verdict
    /// instead of exiting 1. The fault orders the registration by the lookups, not by time, so
    /// the daemon's readiness keeps nearly the whole deadline, as in any start.
    fn timeout_then_absent_then_present() {
        require_gui();
        let labels = Labels::new();
        let d = state();
        let _stop = StopOnDrop(&labels, &d.path);
        let mut p = Proc::spawn(&mut start_cmd(
            &labels,
            &d.path,
            &[(
                faults::LAUNCHCTL,
                OsStr::new("bootstrap-timeout-register-later"),
            )],
        ));
        assert_eq!(p.code(), 0, "{}{}", p.stdout(), p.stderr());
        let err = p.stderr();
        let lookups: Vec<&str> = err
            .lines()
            .filter(|l| l.contains("fault: print gui/"))
            .collect();
        assert!(lookups.len() >= 2, "{err}");
        assert!(lookups[0].ends_with("Some(113)"), "{err}");
        assert!(lookups.last().unwrap().ends_with("Some(0)"), "{err}");
        assert!(matches!(discover(&d.path), Discovery::Serving(_)));
        stop(&labels, &d.path);
    }

    /// Boots out its label when the test unwinds, whatever the domain listing says.
    struct BootoutOnUnwind<'a>(&'a str);

    impl Drop for BootoutOnUnwind<'_> {
        fn drop(&mut self) {
            if std::thread::panicking() {
                let code = Labels::bootout(self.0);
                eprintln!("test cleanup: booted out {} ({code:?})", self.0);
            }
        }
    }

    /// `launchctl print <service>`'s exit code (0 registered, 113 absent).
    fn lookup_code(service: &str) -> Option<i32> {
        host::launchctl(
            &[OsStr::new("print"), OsStr::new(service)],
            Instant::now() + Duration::from_secs(10),
        )
        .unwrap()
        .code
    }

    /// The `bootstrap-timeout-register-later` fault registers its job only from a lookup that
    /// answered absent: a timed-out lookup registers nothing, and the next lookup that answers
    /// absent registers the job (against the real launchd).
    fn timed_out_lookup_registers_nothing() {
        require_gui();
        let labels = Labels::new();
        let plists = tempfile::tempdir().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis();
        let label = format!("{}{now}-{}", labels.prefix, uuid::Uuid::new_v4());
        let _bootout = BootoutOnUnwind(&label);
        let plist = write_job_plist(&label, plists.path(), &[OsStr::new("/usr/bin/true")], &[]);
        let target = host::gui_domain_target();
        let service = format!("{target}/{label}");
        let fault = faults::launchctl_fault("bootstrap-timeout-register-later".to_owned());
        let within = || Instant::now() + Duration::from_secs(10);
        let boot = fault(
            &[
                OsStr::new("bootstrap"),
                OsStr::new(&target),
                plist.as_os_str(),
            ],
            within(),
        );
        assert_eq!(
            boot.map(|o| o.code).map_err(|e| e.kind()),
            Err(std::io::ErrorKind::TimedOut)
        );
        let print = [OsStr::new("print"), OsStr::new(&service)];
        // A deadline that has come: the lookup times out without running.
        let timed_out = fault(&print, Instant::now());
        assert_eq!(
            timed_out.map(|o| o.code).map_err(|e| e.kind()),
            Err(std::io::ErrorKind::TimedOut)
        );
        assert_eq!(lookup_code(&service), Some(113), "{label} was registered");
        let absent = fault(&print, within()).unwrap();
        assert_eq!(absent.code, Some(113), "{absent:?}");
        assert_eq!(lookup_code(&service), Some(0), "{label} was not registered");
        assert_eq!(
            Labels::bootout(&label),
            Some(0),
            "{label} was not booted out"
        );
    }

    /// The `bootstrap-timeout-register-later` fault's deferred `bootstrap` runs once, after the
    /// first lookup that answered absent, with that lookup's deadline and the original
    /// arguments; a timed-out lookup runs nothing (a recording stub, no launchd).
    fn deferred_bootstrap_takes_the_lookup_deadline() {
        type Calls = std::rc::Rc<std::cell::RefCell<Vec<(Vec<String>, Instant)>>>;
        let owned = |a: &[&OsStr]| -> Vec<String> {
            a.iter().map(|a| a.to_string_lossy().into_owned()).collect()
        };
        let calls = Calls::default();
        let seen = calls.clone();
        // The stub's clock: a deadline at or before this instant has come, a later one has not,
        // however long the steps between the calls take.
        let t0 = Instant::now();
        let stub = move |args: &[&OsStr], deadline: Instant| {
            seen.borrow_mut().push((owned(args), deadline));
            if deadline <= t0 {
                return Err(std::io::Error::from(std::io::ErrorKind::TimedOut));
            }
            Ok(host::LaunchctlOutput {
                code: Some(if args[0] == "print" { 113 } else { 0 }),
                stdout: String::new(),
                stderr: String::new(),
            })
        };
        let fault = faults::launchctl_fault_over(
            "bootstrap-timeout-register-later".to_owned(),
            Box::new(stub),
        );
        let boot = [
            OsStr::new("bootstrap"),
            OsStr::new("gui/501"),
            OsStr::new("/work/job.plist"),
        ];
        let print = [
            OsStr::new("print"),
            OsStr::new("gui/501/dev.chaldea.test.x"),
        ];
        assert!(fault(&boot, t0 + Duration::from_secs(60)).is_err());
        assert!(calls.borrow().is_empty(), "{:?}", calls.borrow());
        let past = t0;
        assert!(fault(&print, past).is_err());
        assert_eq!(*calls.borrow(), [(owned(&print), past)]);
        let lookup = t0 + Duration::from_secs(7);
        assert_eq!(fault(&print, lookup).unwrap().code, Some(113));
        let again = t0 + Duration::from_secs(9);
        assert_eq!(fault(&print, again).unwrap().code, Some(113));
        assert_eq!(
            *calls.borrow(),
            [
                (owned(&print), past),
                (owned(&print), lookup),
                (owned(&boot), lookup),
                (owned(&print), again),
            ]
        );
    }

    /// PR8-CL-13: `bootstrap` and every label lookup time out: exit 4 naming the label and its
    /// `bootout`, no `setsid` fallback.
    fn indeterminate_submission_times_out() {
        require_gui();
        let labels = Labels::new();
        let d = state();
        let _stop = StopOnDrop(&labels, &d.path);
        let t = Instant::now();
        let mut p = Proc::spawn(&mut start_cmd(
            &labels,
            &d.path,
            &[(faults::LAUNCHCTL, OsStr::new("all-timeout"))],
        ));
        assert_eq!(p.code(), 4, "{}{}", p.stdout(), p.stderr());
        let err = p.stderr();
        let label = label_of(&err);
        assert!(err.contains("launchctl bootout gui/"), "{err}");
        assert!(err.contains(&format!("{label}`")), "{err}");
        assert!(err.contains("may still be pending"), "{err}");
        assert!(!err.contains("setsid"), "{err}");
        assert!(t.elapsed() >= READY_TIMEOUT, "{:?}", t.elapsed());
        assert_no_daemon(&d.path);
    }

    /// Writes `<dir>/<label>.plist`, a one-shot job running `program` with `args` (the program
    /// first) and `env` under `label`, and returns its path.
    fn write_job_plist(
        label: &str,
        dir: &Path,
        args: &[&OsStr],
        env: &[(&str, &str)],
    ) -> std::path::PathBuf {
        let plist = dir.join(format!("{label}.plist"));
        let xml = |s: &str| {
            s.replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
        };
        let argv: String = args
            .iter()
            .map(|a| format!("<string>{}</string>", xml(&a.to_string_lossy())))
            .collect();
        let vars: String = env
            .iter()
            .map(|(k, v)| format!("<key>{}</key><string>{}</string>", xml(k), xml(v)))
            .collect();
        std::fs::write(
            &plist,
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\"><dict><key>Label</key><string>{label}</string><key>ProgramArguments</key><array>{argv}</array><key>EnvironmentVariables</key><dict>{vars}</dict><key>StandardOutPath</key><string>/dev/null</string><key>StandardErrorPath</key><string>/dev/null</string><key>RunAtLoad</key><true/><key>KeepAlive</key><false/></dict></plist>\n"
            ),
        )
        .unwrap();
        plist
    }

    /// Submits a one-shot job running `program` with `args` (the program first) and `env`
    /// under `label`, and waits until it ran and finished.
    fn submit_finished_job(label: &str, dir: &Path, args: &[&OsStr], env: &[(&str, &str)]) {
        let plist = write_job_plist(label, dir, args, env);
        let target = host::gui_domain_target();
        let o = host::launchctl(
            &[
                OsStr::new("bootstrap"),
                OsStr::new(&target),
                plist.as_os_str(),
            ],
            Instant::now() + Duration::from_secs(10),
        )
        .unwrap();
        assert_eq!(o.code, Some(0), "{o:?}");
        let service = format!("{target}/{label}");
        let ran = super::support::wait_for(|| {
            host::launchctl(
                &[OsStr::new("print"), OsStr::new(&service)],
                Instant::now() + Duration::from_secs(10),
            )
            .is_ok_and(|o| {
                o.code == Some(0)
                    && o.stdout.contains("\n\tstate = not running")
                    && o.stdout.contains("\n\tlast exit code = ")
            })
        });
        assert!(ran, "{label} did not finish");
    }

    /// PR8-CL-13: before submitting, a start removes only this prefix's labels proven stale:
    /// older than 60 s, shown finished, and running this binary as `daemon run --from-launchd`.
    /// A recent own label and an old label running another program are kept.
    fn stale_labels_only() {
        require_gui();
        let labels = Labels::new();
        let d = state();
        let _stop = StopOnDrop(&labels, &d.path);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis();
        let label =
            |age_ms: u128| format!("{}{}-{}", labels.prefix, now - age_ms, uuid::Uuid::new_v4());
        let (old_own, recent_own, old_foreign) = (label(120_000), label(5_000), label(120_000));
        let plists = tempfile::tempdir().unwrap();
        let exe = std::env::current_exe().unwrap();
        // This binary as `chaldea`: the invalid port exits 2 before any fork.
        let own: [&OsStr; 6] = [
            exe.as_os_str(),
            OsStr::new("daemon"),
            OsStr::new("run"),
            OsStr::new("--from-launchd"),
            OsStr::new("--port"),
            OsStr::new("not-a-port"),
        ];
        let as_chaldea = [(faults::AS_CHALDEA, "1")];
        submit_finished_job(&old_own, plists.path(), &own, &as_chaldea);
        submit_finished_job(&recent_own, plists.path(), &own, &as_chaldea);
        let mut foreign = own;
        foreign[0] = OsStr::new("/usr/bin/true");
        submit_finished_job(&old_foreign, plists.path(), &foreign, &[]);
        let mut p = Proc::spawn(&mut start_cmd(&labels, &d.path, &[]));
        assert_eq!(p.code(), 0, "{}{}", p.stdout(), p.stderr());
        let present = labels.present();
        assert!(!present.contains(&old_own), "{present:?}");
        assert!(present.contains(&recent_own), "{present:?}");
        assert!(present.contains(&old_foreign), "{present:?}");
        let err = p.stderr();
        assert!(
            err.contains(&format!("removed the stale launchd job {old_own}")),
            "{err}"
        );
        assert!(!err.contains(&old_foreign), "{err}");
        stop(&labels, &d.path);
    }

    /// PR8-CL-13: a relative `TMPDIR` is resolved once against the starter's directory, so the
    /// readiness socket and the launchd job's working directory name the same existing
    /// directory, and the start through launchd succeeds.
    fn relative_tmpdir_reaches_the_job() {
        require_gui();
        let labels = Labels::new();
        let d = state();
        let _stop = StopOnDrop(&labels, &d.path);
        let base = tempfile::tempdir().unwrap();
        std::fs::create_dir(base.path().join("rel")).unwrap();
        let mut c = start_cmd(&labels, &d.path, &[("TMPDIR", OsStr::new("rel"))]);
        c.current_dir(base.path());
        let mut p = Proc::spawn(&mut c);
        assert_eq!(p.code(), 0, "{}{}", p.stdout(), p.stderr());
        assert!(
            p.stderr().contains("detaching through launchd"),
            "{}",
            p.stderr()
        );
        stop(&labels, &d.path);
    }

    /// `daemon run --from-launchd` with arguments that do not parse, or a readiness channel
    /// `daemon run` refuses, exits 2 from the job's process itself, before any fork (a fork's
    /// parent would exit 0).
    fn invalid_launchd_invocation_exits_2() {
        let labels = Labels::new();
        let d = state();
        for (args, named) in [
            (&["--port", "not-a-port"][..], "not-a-port"),
            (&["--detached-child", "--ready", "relative"][..], "--ready"),
        ] {
            // The shape the starter writes: `daemon run --from-launchd` first.
            let mut c = faults::chaldea(&labels, &[]);
            c.args(["daemon", "run", "--from-launchd"])
                .args(args)
                .arg("--state-dir")
                .arg(&d.path);
            let mut p = Proc::spawn(&mut c);
            assert_eq!(p.code(), 2, "{args:?}: {}{}", p.stdout(), p.stderr());
            assert!(p.stderr().contains(named), "{args:?}: {}", p.stderr());
            assert_no_daemon(&d.path);
        }
    }
}
