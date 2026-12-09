//! `role-continue` and `role-send` over SSH (`docs/design/r4-cross-host.md` D3 to D5, R4-C4 and
//! R4-C5), through `sh -c` with `skills/chaldea-role` on `PATH` and shims for `ssh` and `sftp`.
//!
//! The `ssh` shim runs its one command argument with `sh` in a login directory whose `PATH`
//! holds a `chaldea` wrapper around the real binary, against a foreground daemon whose agent
//! program is FakeCli; its host `ps-host` requires and strips the PowerShell exit guard, and
//! `sh-host` refuses it. The `sftp` shim runs `put` and `rm` batches into that login directory.
//! Each shim, the remote wrapper, and a local `chaldea` wrapper log every argv, so a case
//! counts the dispatches of each step. One-shot faults refuse a read, fail a put, or run a
//! write and lose its reply.

mod support;

#[cfg(unix)]
use support::runner::Case;
use support::runner::main as run_cases;

fn main() {
    run_cases(&[
        #[cfg(unix)]
        Case {
            name: "hosts_file",
            run: unix::hosts_file,
        },
        #[cfg(unix)]
        Case {
            name: "outcomes",
            run: unix::outcomes,
        },
    ]);
}

#[cfg(unix)]
mod unix {
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use serde_json::Value;

    use super::support::faults::Labels;
    use super::support::request_complete;
    use super::support::role::{
        Gate, chaldea, daemon, exact, prompt_of, quote, require, skill_dir, which,
    };
    use super::support::state;

    const GUARD: &str = "; if ($LASTEXITCODE -is [int]) { exit $LASTEXITCODE } else { exit 1 }";
    const SSH: &str = "ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ControlPath=none";

    /// The fixture: shims and wrappers, the remote login directory, the caller's config and
    /// `TMPDIR`, and the log of every dispatch as `[tool, argv…]` (`ssh`, `sftp`, `remote` for
    /// the remote `chaldea`, `local` for the local one).
    struct Env {
        dir: tempfile::TempDir,
        state: PathBuf,
    }

    impl Env {
        fn new(state: &Path) -> Env {
            require("jq");
            require("uuidgen");
            let dir = tempfile::tempdir().unwrap();
            let env = Env {
                dir,
                state: state.to_owned(),
            };
            for d in ["bin", "rbin", "home", "faults", "tmp", "cfg/chaldea-role"] {
                std::fs::create_dir_all(env.p(d)).unwrap();
            }
            let q = |p: PathBuf| quote(&p.to_string_lossy());
            let jq = quote(&which("jq").to_string_lossy());
            let real = quote(env!("CARGO_BIN_EXE_chaldea"));
            let log = |tool: &str| {
                format!(
                    "{jq} -cn --args '$ARGS.positional' -- {tool} \"$@\" >> {} || exit 99\n",
                    q(env.p("log"))
                )
            };
            let (home, faults, rbin) = (q(env.p("home")), q(env.p("faults")), q(env.p("rbin")));
            env.script(
                "bin/ssh",
                &format!(
                    "#!/bin/sh\n{log}\
                     diag=\nwhile [ $# -gt 0 ]; do case $1 in\n\
                     -T) shift ;; -o) shift 2 ;; -E) diag=$2; shift 2 ;;\n\
                     -*) echo \"ssh shim: unexpected $1\" >&2; exit 98 ;; *) break ;; esac; done\n\
                     dest=$1; shift\n\
                     [ $# -eq 1 ] || {{ echo \"ssh shim: $# command arguments\" >&2; exit 98; }}\n\
                     cmd=$1 guard={guard}\n\
                     if [ -n \"$diag\" ]; then echo 'ssh shim: a diagnostic' >> \"$diag\"; else echo 'ssh shim: a diagnostic' >&2; fi\n\
                     case ${{dest#*@}} in\n\
                     ps-host) case $cmd in *\"$guard\") cmd=${{cmd%\"$guard\"}} ;; *) echo 'ssh shim: no guard' >&2; exit 98 ;; esac ;;\n\
                     sh-host) case $cmd in *LASTEXITCODE*) echo 'ssh shim: a guard on sh' >&2; exit 98 ;; esac ;;\n\
                     *) echo \"ssh: Could not resolve hostname $dest\" >&2; exit 255 ;;\n\
                     esac\n\
                     verb=$(printf '%s\\n' \"$cmd\" | awk '{{print $2; exit}}')\n\
                     fault=; if [ -f {faults}/\"$verb\" ]; then fault=$(cat {faults}/\"$verb\"); rm {faults}/\"$verb\"; fi\n\
                     if [ \"$fault\" = refuse ]; then echo 'ssh: connect to host port 22: Connection refused' >&2; exit 255; fi\n\
                     cd {home} || exit 98\n\
                     export PATH={rbin}:\"$PATH\"\n\
                     if [ \"$fault\" = fake ]; then cat {faults}/fake.out; exit \"$(cat {faults}/fake.code)\"; fi\n\
                     if [ \"$fault\" = cwdlf ]; then sh -c \"$cmd\" | {jq} -c 'if .snapshot != null then .snapshot.thread.cwd += \"\\n\" else .list_entry.cwd += \"\\n\" end'; exit 0; fi\n\
                     if [ \"$fault\" = garble ]; then sh -c \"$cmd\"; c=$?; printf '\\n{{\\n'; exit $c; fi\n\
                     if [ \"$fault\" = lose ]; then sh -c \"$cmd\" > {hidden} 2> {hidden}.err; echo 'Connection reset' >&2; exit 255; fi\n\
                     exec sh -c \"$cmd\"\n",
                    log = log("ssh"),
                    guard = quote(GUARD),
                    hidden = q(env.p("hidden")),
                ),
            );
            env.script(
                "bin/sftp",
                &format!(
                    "#!/bin/sh\n[ \"$1\" = -b ] && op=$(awk 'NR == 1 {{print $1}}' \"$2\") || exit 98\n{log}\
                     batch=\nwhile [ $# -gt 0 ]; do case $1 in\n\
                     -b) batch=$2; shift 2 ;; -o) shift 2 ;;\n\
                     -*) echo \"sftp shim: unexpected $1\" >&2; exit 98 ;; *) break ;; esac; done\n\
                     [ $# -eq 1 ] && [ -n \"$batch\" ] || exit 98\n\
                     case ${{1#*@}} in sh-host | ps-host) ;; *) echo 'Connection closed' >&2; exit 255 ;; esac\n\
                     while read -r op f; do\n\
                     case $f in */*) echo 'sftp shim: a path' >&2; exit 98 ;; esac\n\
                     case $op in\n\
                     put) if [ -f {faults}/put ]; then rm {faults}/put; head -c 3 \"$f\" > {home}/\"$f\"; echo \"remote write \\\"/work/home/$f\\\": Failure\" >&2; exit 1; fi\n\
                     cp \"$f\" {home}/\"$f\" || exit 1 ;;\n\
                     rm) rm {home}/\"$f\" || exit 1 ;;\n\
                     *) exit 98 ;;\n\
                     esac; done < \"$batch\"\n",
                    log = log("sftp \"$op\""),
                ),
            );
            env.script(
                "rbin/chaldea",
                &format!("#!/bin/sh\n{}exec {real} \"$@\"\n", log("remote")),
            );
            env.script(
                "bin/chaldea",
                &format!("#!/bin/sh\n{}exec {real} \"$@\"\n", log("local")),
            );
            env
        }

        fn p(&self, rel: &str) -> PathBuf {
            self.dir.path().join(rel)
        }

        fn script(&self, rel: &str, body: &str) {
            let p = self.p(rel);
            std::fs::write(&p, body).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        /// Writes the hosts file, or removes it for `None`.
        fn hosts(&self, content: Option<&str>) {
            let p = self.p("cfg/chaldea-role/hosts");
            let _ = std::fs::remove_file(&p);
            let _ = std::fs::remove_dir(&p);
            if let Some(c) = content {
                std::fs::write(p, c).unwrap();
            }
        }

        /// Makes the next `verb` (`inspect`, `spawn`, `send`, `put`) fail as `how`: `refuse`
        /// (no connection), `lose` (run, reply lost), `garble` (run, `{` appended), `cwdlf`
        /// (run, an LF appended to the thread's `cwd`), `fail`.
        fn fault(&self, verb: &str, how: &str) {
            std::fs::write(self.p("faults").join(verb), how).unwrap();
        }

        /// Makes the next `verb` answer `out` with status `code` without running it.
        fn fake(&self, verb: &str, out: &str, code: i32) {
            std::fs::write(self.p("faults/fake.out"), out).unwrap();
            std::fs::write(self.p("faults/fake.code"), code.to_string()).unwrap();
            self.fault(verb, "fake");
        }

        /// `sh -c <line>` as the caller: exit code, stdout, stderr. No staging directory is
        /// left in the caller's `TMPDIR`.
        fn sh(&self, line: &str) -> (i32, String, String) {
            self.sh_with(line, |_| {})
        }

        /// [`Env::sh`] with `f` applied to the command.
        fn sh_with(&self, line: &str, f: impl FnOnce(&mut Command)) -> (i32, String, String) {
            let path = std::env::join_paths([skill_dir(), self.p("bin")].into_iter().chain(
                std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()),
            ))
            .unwrap();
            let mut c = Command::new("sh");
            c.args(["-c", line])
                .env("PATH", path)
                .env("XDG_CONFIG_HOME", self.p("cfg"))
                .env("TMPDIR", self.p("tmp"))
                .env(chaldea_daemon::lifecycle::STATE_DIR_ENV, &self.state)
                .env_remove("CHALDEA_AGENT_TOKEN")
                .env_remove("CHALDEA_THREAD_ID")
                .env_remove("CHALDEA_URL")
                .env_remove("CHALDEA_HOOK_URL")
                .env_remove("CHALDEA_HOOK_TOKEN")
                .stdin(std::process::Stdio::null());
            f(&mut c);
            let r = exact(&mut c);
            let left: Vec<_> = std::fs::read_dir(self.p("tmp")).unwrap().collect();
            assert!(left.is_empty(), "{line}: left in TMPDIR: {left:?}");
            r
        }

        /// `<script> <args>` through `sh -c`.
        fn run(&self, script: &str, args: &[&str]) -> (i32, String, String) {
            self.sh(&line(script, args))
        }

        /// The dispatches since the last read.
        fn calls(&self) -> Vec<Vec<String>> {
            let s = std::fs::read_to_string(self.p("log")).unwrap_or_default();
            let _ = std::fs::remove_file(self.p("log"));
            s.lines()
                .map(|l| serde_json::from_str(l).unwrap_or_else(|e| panic!("{e}: {l}")))
                .collect()
        }

        /// The dispatches since the last read as `tool verb`: `ssh inspect`, `sftp put`,
        /// `remote spawn`, `local send`, …
        fn steps(&self) -> Vec<String> {
            self.calls()
                .iter()
                .map(|c| match c[0].as_str() {
                    "ssh" => format!(
                        "ssh {}",
                        c.last().unwrap().split_whitespace().nth(1).unwrap()
                    ),
                    _ => format!("{} {}", c[0], c[1]),
                })
                .collect()
        }

        /// The staged prompt files in the login directory.
        fn staged(&self) -> Vec<String> {
            let mut v: Vec<String> = std::fs::read_dir(self.p("home"))
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            v.sort();
            v
        }

        fn clear_staged(&self) {
            for f in self.staged() {
                std::fs::remove_file(self.p("home").join(f)).unwrap();
            }
        }

        /// The remote command of the logged `ssh` call `c`.
        fn command(c: &[String]) -> &str {
            assert_eq!(c[0], "ssh", "{c:?}");
            c.last().unwrap()
        }
    }

    /// `sftp <op>` with the script's batch file and options.
    fn sftp_argv(c: &[String], op: &str, dest: &str) {
        assert_eq!(c[..3], ["sftp", op, "-b"], "{c:?}");
        assert_eq!(
            c[4..],
            [
                "-o",
                "BatchMode=yes",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                "ControlPath=none",
                dest
            ],
            "{c:?}"
        );
    }

    fn ssh_argv(c: &[String], dest: &str) {
        assert_eq!(c[0], "ssh", "{c:?}");
        assert_eq!(
            c[1..9],
            [
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                "ControlPath=none",
                "-E"
            ],
            "{c:?}"
        );
        assert_eq!(c.len(), 12, "{c:?}");
        assert_eq!(c[10], dest, "{c:?}");
    }

    /// `<script> <args>` as one shell line.
    fn line(script: &str, args: &[&str]) -> String {
        std::iter::once(script.to_owned())
            .chain(args.iter().map(|a| quote(a)))
            .collect::<Vec<_>>()
            .join(" ")
    }

    /// `ssh … <dest> '<command>'` as printed.
    fn printed(dest: &str, command: &str) -> String {
        format!("{SSH} {dest} {}", quote(command))
    }

    /// The line after `marker` on `err`.
    fn line_after(err: &str, marker: &str) -> String {
        let mut it = err.lines();
        it.find(|l| l.ends_with(marker))
            .unwrap_or_else(|| panic!("no {marker:?} in {err}"));
        it.next().unwrap().to_owned()
    }

    /// The `U` of the one write in `calls`, after checking its staged file name.
    fn command_id_of(write: &str) -> String {
        let words: Vec<&str> = write.split(' ').collect();
        let at = words.iter().position(|w| *w == "--command-id").unwrap();
        let u = words[at + 1].trim_end_matches(';').to_owned();
        let f = words[words.iter().position(|w| *w == "--prompt-file").unwrap() + 1];
        assert_eq!(f, format!("chaldea-prompt-{u}.txt"), "{write}");
        assert!(uuid::Uuid::parse_str(&u).is_ok(), "{write}");
        assert_eq!(u, u.to_lowercase(), "{write}");
        u
    }

    /// R4-C4: every invalid map fails both scripts, for a mapped and an unmapped name, with no
    /// `ssh`, `sftp`, or `chaldea` dispatch; a valid map dispatches a mapped name over `ssh` and
    /// an unmapped one to the local `chaldea`.
    pub fn hosts_file() {
        let d = state();
        let env = Env::new(&d.path);
        let long = "a".repeat(65);
        let invalid: Vec<String> = vec![
            "v1 sh-host sh\nv1 sh-host sh\n".into(),
            "v1 sh-host sh\nv1 ps-host powershell\n".into(),
            "V1 sh-host sh\n".into(),
            "-v sh-host sh\n".into(),
            "_v sh-host sh\n".into(),
            format!("{long} sh-host sh\n"),
            "v1 -oProxyCommand=x sh\n".into(),
            "v1 sh-host;id sh\n".into(),
            "v1 $(id) sh\n".into(),
            "v1 `id` sh\n".into(),
            "v1 sh-host|x sh\n".into(),
            "v1 'sh-host' sh\n".into(),
            "v1 ssh://sh-host sh\n".into(),
            "v1 sh-host bash\n".into(),
            "v1 sh-host\n".into(),
            "v1 sh-host sh extra\n".into(),
            "v1 sh-host sh\r\n".into(),
            "v1 sh-host sh\nw1 x\n".into(),
            "v1 @sh-host sh\n".into(),
            "v1 me@ sh\n".into(),
            "v1 .sh-host sh\n".into(),
            "v1 a@b@sh-host sh\n".into(),
            "v1 -u@sh-host sh\n".into(),
            "v1 u@-sh-host sh\n".into(),
        ];
        let runs: [(&str, &[&str]); 4] = [
            (
                "role-continue",
                &["v1", "--agent", "claude", "--cwd", "/work/repo"],
            ),
            (
                "role-continue",
                &["w9", "--agent", "claude", "--cwd", "/work/repo"],
            ),
            ("role-send", &["v1", "hi"]),
            ("role-send", &["w9", "hi"]),
        ];
        let check = |what: &str| {
            for (script, args) in runs {
                let (code, out, err) = env.run(script, args);
                assert_eq!(
                    (code, out.as_str()),
                    (1, ""),
                    "{what:?} {script} {args:?}: {err}"
                );
                assert!(err.ends_with("; nothing sent\n"), "{what:?}: {err}");
                assert_eq!(env.calls(), Vec::<Vec<String>>::new(), "{what:?} {script}");
            }
        };
        for map in &invalid {
            env.hosts(Some(map));
            check(map);
        }
        env.hosts(None);
        std::fs::create_dir(env.p("cfg/chaldea-role/hosts")).unwrap();
        check("a directory");

        // A config directory that exists but cannot be searched, and a NUL byte (which a shell
        // would drop, turning this line into a valid one): refused, never read as no file.
        env.hosts(Some("v1 sh-host sh\n"));
        let dir = env.p("cfg/chaldea-role");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o000)).unwrap();
        check("an unsearchable chaldea-role directory");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        env.hosts(Some("v1 sh-ho\0st sh\n"));
        check("a NUL byte");

        // A valid map with a blank and a comment line: the mapped name reads over `ssh` (and
        // finds no daemon), the unmapped one runs the local `chaldea`.
        env.hosts(Some("\n# roles\nv1 me@sh-host sh\nv2 ps-host powershell\n"));
        let (code, _, err) = env.run("role-send", &["v1", "hi"]);
        assert_eq!(code, 1, "{err}");
        assert!(
            err.ends_with("role-send: me@sh-host: nothing sent\n"),
            "{err}"
        );
        assert_eq!(env.steps(), ["ssh inspect", "remote inspect"]);
        let (code, _, err) = env.run("role-send", &["w9", "hi"]);
        assert_ne!(code, 0, "{err}");
        assert_eq!(
            env.calls(),
            [vec!["local", "send", "@w9", "--", "hi"]
                .into_iter()
                .map(str::to_owned)
                .collect::<Vec<_>>()]
        );
        let (_, _, err) = env.run("role-continue", &["w9"]);
        assert_eq!(env.steps(), ["local inspect"], "{err}");

        // Neither `XDG_CONFIG_HOME` nor `HOME`: no map, so even v1 runs locally.
        let (_, _, err) = env.sh_with("role-continue v1", |c| {
            c.env_remove("XDG_CONFIG_HOME").env_remove("HOME");
        });
        assert_eq!(env.steps(), ["local inspect"], "{err}");
    }

    /// The daemon's view: thread count, and the `input_created` texts of `t`; `stop` is
    /// FakeCli's stop gate, which ends a turn so the next input is written.
    struct View {
        port: u16,
        token: String,
        stop: PathBuf,
    }

    impl View {
        fn threads(&self) -> usize {
            let (status, body) =
                request_complete(self.port, "GET", "/api/threads", &self.token, None);
            assert_eq!(status, 200, "{body}");
            let v: Value = serde_json::from_str(&body).unwrap();
            v["threads"].as_array().unwrap().len()
        }

        fn inputs(&self, t: &str) -> Vec<(String, String)> {
            let (status, body) = request_complete(
                self.port,
                "GET",
                &format!("/api/events?stream_id=thread:{t}&limit=1000"),
                &self.token,
                None,
            );
            assert_eq!(status, 200, "{body}");
            let v: Value = serde_json::from_str(&body).unwrap();
            v["events"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|e| e["kind"] == "input_created")
                .map(|e| {
                    (
                        e["payload"]["input_id"].as_str().unwrap().to_owned(),
                        e["payload"]["text"]["inline"].as_str().unwrap().to_owned(),
                    )
                })
                .collect()
        }

        /// Reports `blocked` on `t` as the owner once input `i` reached the CLI, then runs
        /// `wait` (the printed line) through `sh -c`: it returns that report.
        fn report_and_wait(&self, env: &Env, t: &str, i: &str, wait: &str) {
            prompt_of(self.port, &self.token, t, i);
            std::fs::write(&self.stop, b"").unwrap();
            let summary = format!("D-{}: name? Options: alpha, beta.", &i[..4]);
            let (code, _, err) = chaldea(
                &env.state,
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
            let (code, out, err) = env.sh(wait);
            assert_eq!(code, 0, "{wait}: {err}");
            let v: Value =
                serde_json::from_str(out.trim()).unwrap_or_else(|e| panic!("{e}: {out}"));
            assert_eq!(v["thread_id"], t, "{v}");
            assert_eq!(v["task_state"], "blocked", "{v}");
            assert_eq!(v["task_summary"], summary.as_str(), "{v}");
            env.calls();
        }
    }

    /// The JSON on `out` and its `ids`.
    fn json(out: &str) -> Value {
        serde_json::from_str(out.trim()).unwrap_or_else(|e| panic!("{e}: {out}"))
    }

    fn s(v: &Value, k: &str) -> String {
        v[k].as_str()
            .unwrap_or_else(|| panic!("no {k}: {v}"))
            .to_owned()
    }

    /// R4-C5: the first-start miss, a failed read, a failed put, a lost reply after a write,
    /// and success, with each step's dispatches; each printed rerun, run through `sh -c`,
    /// replays the hidden first run with one effect; the PowerShell host gets the guarded
    /// commands; a path a remote command cannot hold is refused before the put.
    pub fn outcomes() {
        let labels = Labels::new();
        let d = state();
        let gate = Gate::new();
        let env = Env::new(&d.path);
        let stop = Gate::new();
        let (mut daemon, port) = daemon(&labels, &d.path, &gate, Some(&stop.file()));
        let view = View {
            port,
            token: chaldea_daemon::lifecycle::read_owner_token(&d.path).unwrap(),
            stop: stop.file(),
        };
        let repo = tempfile::tempdir().unwrap();
        let cwd = repo.path().to_string_lossy().into_owned();
        env.hosts(Some(
            "v1 sh-host sh\nv2 ps-host powershell\nv3 sh-host sh\n",
        ));
        let prompt = "v1, start: 日本語 😀 \"q\" 'a' $HOME `x` \\";
        let start = ["v1", "--agent", "claude", "--cwd", &cwd, "--prompt", prompt];

        // First-start miss without flags: the sentinel passes despite ssh's own diagnostic.
        let (code, out, err) = env.run("role-continue", &["v1"]);
        assert_eq!((code, out.as_str()), (1, ""), "{err}");
        assert_eq!(
            err,
            "role-continue: the agent and path of v1 are unknown: pass --agent and --cwd\n"
        );
        let calls = env.calls();
        ssh_argv(&calls[0], "sh-host");
        assert!(
            Path::new(&calls[0][9]).starts_with(env.p("tmp")),
            "the script's files live in the caller's TMPDIR: {calls:?}"
        );
        assert_eq!(Env::command(&calls[0]), "chaldea inspect '@v1' --json");
        assert_eq!(calls.len(), 2, "{calls:?}");
        assert_eq!(calls[1][..2], ["remote", "inspect"]);

        // A failed read (ssh 255): nothing sent, for both scripts.
        for (script, args) in [
            ("role-continue", &start[..]),
            ("role-send", &["v1", "hi"][..]),
        ] {
            env.fault("inspect", "refuse");
            let (code, out, err) = env.run(script, args);
            assert_eq!((code, out.as_str()), (1, ""), "{err}");
            assert!(err.contains("Connection refused"), "{err}");
            assert!(
                err.ends_with(&format!("{script}: sh-host: nothing sent\n")),
                "{err}"
            );
            assert_eq!(env.steps(), ["ssh inspect"], "{script}");
        }
        // role-send's read of a name with no thread fails too.
        let (code, _, err) = env.run("role-send", &["v1", "hi"]);
        assert_eq!(code, 1, "{err}");
        assert!(err.ends_with("role-send: sh-host: nothing sent\n"), "{err}");
        assert_eq!(env.steps(), ["ssh inspect", "remote inspect"]);

        // A failed put: nothing sent, the partial file not named.
        env.fault("put", "fail");
        let (code, out, err) = env.run("role-continue", &start);
        assert_eq!((code, out.as_str()), (1, ""), "{err}");
        assert!(
            err.ends_with("role-continue: sh-host: nothing sent\n"),
            "{err}"
        );
        assert!(!err.contains("chaldea-prompt-"), "{err}");
        assert!(
            err.contains("remote write \"/work/home/<the prompt file>\": Failure"),
            "{err}"
        );
        assert_eq!(env.steps(), ["ssh inspect", "remote inspect", "sftp put"]);
        assert_eq!(view.threads(), 0);
        env.clear_staged();

        // A path no remote command can hold: refused after the read, before the put.
        for bad in [
            r"C:\w\",
            "/work/it's",
            "/work/a\"b",
            "/work/it’s",
            "/work/“q”",
            "/work/a\nb",
            "/work/a\rb",
        ] {
            let (code, out, err) =
                env.run("role-continue", &["v3", "--agent", "claude", "--cwd", bad]);
            assert_eq!((code, out.as_str()), (1, ""), "{bad}: {err}");
            assert!(err.ends_with("; nothing sent\n"), "{bad}: {err}");
            assert_eq!(env.steps(), ["ssh inspect", "remote inspect"], "{bad}");
        }

        // A spawn reply that is not one the CLI prints (no outcome, status 1): unknown, exit 4,
        // the staged file kept.
        env.fake(
            "spawn",
            r#"{"thread_id":"00000000-0000-4000-8000-000000000001"}"#,
            1,
        );
        let (code, out, err) = env.run(
            "role-continue",
            &["v3", "--agent", "claude", "--cwd", "/work/repo"],
        );
        assert_eq!((code, out.as_str()), (4, ""), "{err}");
        assert!(err.contains("rerun exactly:"), "{err}");
        assert_eq!(env.staged().len(), 1, "the staged file kept");
        assert_eq!(
            env.steps(),
            ["ssh inspect", "remote inspect", "sftp put", "ssh spawn"]
        );
        env.clear_staged();

        // A spawn whose reply is lost: exit 4, the staged file kept, and the printed rerun
        // replays the hidden result with one thread.
        env.fault("spawn", "lose");
        let (code, out, err) = env.sh(&format!("umask 022; {}", line("role-continue", &start)));
        assert_eq!((code, out.as_str()), (4, ""), "{err}");
        let calls = env.calls();
        let tools: Vec<&str> = calls.iter().map(|c| c[0].as_str()).collect();
        assert_eq!(
            tools,
            ["ssh", "remote", "sftp", "ssh", "remote"],
            "{calls:?}"
        );
        sftp_argv(&calls[2], "put", "sh-host");
        ssh_argv(&calls[3], "sh-host");
        let write = Env::command(&calls[3]).to_owned();
        let u = command_id_of(&write);
        assert_eq!(
            write,
            format!(
                "chaldea spawn --name v1 --agent claude --cwd '{cwd}' --prompt-file chaldea-prompt-{u}.txt --command-id {u}"
            )
        );
        assert!(
            err.contains("role-continue: outcome unknown on sh-host; rerun exactly:\n"),
            "{err}"
        );
        let rerun = line_after(&err, "rerun exactly:");
        assert_eq!(rerun, printed("sh-host", &write));
        assert_eq!(
            line_after(&err, "then wait with the ids the rerun prints:"),
            printed(
                "sh-host",
                "chaldea wait <thread_id> --until task --input <input_id>"
            )
        );
        assert_eq!(env.staged(), [format!("chaldea-prompt-{u}.txt")]);
        let mode = std::fs::metadata(env.p("home").join(format!("chaldea-prompt-{u}.txt")))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600, "the staged prompt is the owner's only");
        let hidden = json(&std::fs::read_to_string(env.p("hidden")).unwrap());
        assert_eq!(view.threads(), 1);
        let (code, out, err) = env.sh(&rerun);
        assert_eq!(code, 0, "{err}");
        let again = json(&out);
        assert_eq!(again, hidden, "the rerun replays the hidden result");
        assert_eq!(env.steps(), ["ssh spawn", "remote spawn"]);
        assert_eq!(view.threads(), 1, "one effect");
        let (t1, i1) = (s(&again, "thread_id"), s(&again, "input_id"));
        assert_eq!(view.inputs(&t1), [(i1.clone(), prompt.to_owned())]);
        env.clear_staged();
        gate.open();
        let wait = printed(
            "sh-host",
            &format!("chaldea wait {t1} --until task --input {i1}"),
        );
        view.report_and_wait(&env, &t1, &i1, &wait);

        // Mapped and live: refused, pointing at role-send.
        let (code, out, err) = env.run("role-continue", &["v1"]);
        assert_eq!((code, out.as_str()), (1, ""), "{err}");
        assert_eq!(
            err,
            format!(
                "role-continue: v1 is running as {t1}; send it a prompt with: role-send v1 <text>\n"
            )
        );
        assert_eq!(env.steps(), ["ssh inspect", "remote inspect"]);

        // A malformed inspect reply (one object, then `{`): nothing sent, for both scripts.
        for (script, args) in [
            ("role-continue", &["v1"][..]),
            ("role-send", &["v1", "hi"][..]),
        ] {
            env.fault("inspect", "garble");
            let (code, out, err) = env.run(script, args);
            assert_eq!((code, out.as_str()), (1, ""), "{err}");
            assert!(
                err.ends_with(&format!(
                    "{script}: sh-host: inspect printed no single JSON object; nothing sent\n"
                )),
                "{err}"
            );
            assert_eq!(env.steps(), ["ssh inspect", "remote inspect"], "{script}");
        }

        // role-send's success: read, put, write, remove; the exact text arrives once.
        let text = "D-1a2b: alpha 😀 \"q\" 'a' $(id)";
        let (code, out, err) = env.run("role-send", &["v1", text]);
        assert_eq!(code, 0, "{err}");
        let sent = json(&out);
        let i2 = s(&sent, "input_id");
        let calls = env.calls();
        let tools: Vec<&str> = calls.iter().map(|c| c[0].as_str()).collect();
        assert_eq!(
            tools,
            ["ssh", "remote", "sftp", "ssh", "remote", "sftp"],
            "{calls:?}"
        );
        let write = Env::command(&calls[3]).to_owned();
        let u = command_id_of(&write);
        assert_eq!(
            write,
            format!("chaldea send {t1} --prompt-file chaldea-prompt-{u}.txt --command-id {u}")
        );
        sftp_argv(&calls[5], "rm", "sh-host");
        assert_eq!(
            env.staged(),
            Vec::<String>::new(),
            "the staged file removed"
        );
        let wait = printed(
            "sh-host",
            &format!("chaldea wait {t1} --until task --input {i2}"),
        );
        assert!(err.ends_with(&format!("{wait}\n")), "{err}");
        assert_eq!(view.inputs(&t1)[1], (i2.clone(), text.to_owned()));
        view.report_and_wait(&env, &t1, &i2, &wait);

        // role-send's lost reply: exit 4 and a rerun with one input, its bytes exact (a
        // decomposed mark included: FakeCli echoes it uncomposed, so no report follows).
        env.fault("send", "lose");
        let beta = "D-1a2b: beta か\u{3099}";
        let (code, out, err) = env.run("role-send", &["v1", beta]);
        assert_eq!((code, out.as_str()), (4, ""), "{err}");
        let calls = env.calls();
        let write = Env::command(&calls[3]).to_owned();
        let u = command_id_of(&write);
        let rerun = line_after(&err, "rerun exactly:");
        assert_eq!(rerun, printed("sh-host", &write));
        assert_eq!(
            line_after(&err, "then wait with the ids the rerun prints:"),
            printed(
                "sh-host",
                &format!("chaldea wait {t1} --until task --input <input_id>")
            )
        );
        assert_eq!(env.staged(), [format!("chaldea-prompt-{u}.txt")]);
        let hidden = json(&std::fs::read_to_string(env.p("hidden")).unwrap());
        assert_eq!(view.inputs(&t1).len(), 3);
        let (code, out, err) = env.sh(&rerun);
        assert_eq!(code, 0, "{err}");
        assert_eq!(json(&out)["input_id"], hidden["input_id"], "{out}");
        let inputs = view.inputs(&t1);
        assert_eq!(inputs.len(), 3, "one effect");
        assert_eq!(inputs[2], (s(&hidden, "input_id"), beta.to_owned()));
        env.clear_staged();
        env.calls();

        // A malformed write reply: exit 4 with the rerun, which replays one input.
        env.fault("send", "garble");
        let (code, out, err) = env.run("role-send", &["v1", "D-1a2b: gamma"]);
        assert_eq!((code, out.as_str()), (4, ""), "{err}");
        let write = Env::command(&env.calls()[3]).to_owned();
        let u = command_id_of(&write);
        let rerun = line_after(&err, "rerun exactly:");
        assert_eq!(rerun, printed("sh-host", &write));
        assert_eq!(env.staged(), [format!("chaldea-prompt-{u}.txt")]);
        let (code, out, err) = env.sh(&rerun);
        assert_eq!(code, 0, "{err}");
        let gamma = s(&json(&out), "input_id");
        let inputs = view.inputs(&t1);
        assert_eq!(inputs.len(), 4, "one effect");
        assert_eq!(inputs[3], (gamma, "D-1a2b: gamma".to_owned()));
        env.clear_staged();
        env.calls();

        // A rejected send is a known outcome: its JSON on stdout, the CLI's exit 1, the
        // staged file removed, and neither a rerun nor a wait.
        let (code, out, err) = env.run("role-send", &["v1", ""]);
        assert_eq!(code, 1, "{err}");
        let v = json(&out);
        assert_eq!(v["state"], "rejected", "{v}");
        assert_eq!(v["reject_reason"], "empty_prompt", "{v}");
        assert!(
            !err.contains("rerun") && !err.contains("chaldea wait"),
            "{err}"
        );
        assert_eq!(
            env.steps(),
            [
                "ssh inspect",
                "remote inspect",
                "sftp put",
                "ssh send",
                "remote send",
                "sftp rm"
            ]
        );
        assert_eq!(env.staged(), Vec::<String>::new());

        // Send replies that are not ones the CLI prints: an unknown state on status 0, and an
        // object without `input_id`. Both unknown, exit 4, the staged file kept.
        for reply in [
            r#"{"input_id":"00000000-0000-0000-0000-000000000009","state":"bogus","reject_reason":null}"#,
            r#"{"state":"queued","reject_reason":null}"#,
        ] {
            env.fake("send", reply, 0);
            let (code, out, err) = env.run("role-send", &["v1", "D-1a2b: delta"]);
            assert_eq!((code, out.as_str()), (4, ""), "{reply}: {err}");
            assert!(err.contains("rerun exactly:"), "{reply}: {err}");
            assert_eq!(env.staged().len(), 1, "{reply}: the staged file kept");
            assert_eq!(
                env.steps(),
                ["ssh inspect", "remote inspect", "sftp put", "ssh send"],
                "{reply}"
            );
            env.clear_staged();
        }

        // role-continue's success after the thread ended: the remote agent and path, the
        // default prompt, and the staged file removed.
        let (code, _, err) = chaldea(&d.path, &["stop", &t1]);
        assert_eq!(code, 0, "{err}");

        // An ended thread whose stored path ends in LF: refused before the put, where a
        // captured value would have lost the LF.
        env.fault("inspect", "cwdlf");
        let (code, out, err) = env.run("role-continue", &["v1"]);
        assert_eq!((code, out.as_str()), (1, ""), "{err}");
        assert_eq!(
            err,
            "role-continue: sh-host: the agent or path of v1 holds a line break; nothing sent\n"
        );
        assert_eq!(env.steps(), ["ssh inspect", "remote inspect"]);
        let (code, out, err) = env.run("role-continue", &["v1"]);
        assert_eq!(code, 0, "{err}");
        let v = json(&out);
        let (t2, i3) = (s(&v, "thread_id"), s(&v, "input_id"));
        assert_ne!(t2, t1);
        assert_eq!(
            env.steps(),
            [
                "ssh inspect",
                "remote inspect",
                "sftp put",
                "ssh spawn",
                "remote spawn",
                "sftp rm"
            ]
        );
        assert_eq!(env.staged(), Vec::<String>::new());
        assert_eq!(view.inputs(&t2), [(i3.clone(), "v1, continue".to_owned())]);
        let wait = printed(
            "sh-host",
            &format!("chaldea wait {t2} --until task --input {i3}"),
        );
        assert!(err.ends_with(&format!("{wait}\n")), "{err}");
        view.report_and_wait(&env, &t2, &i3, &wait);
        let (code, _, err) = chaldea(&d.path, &["stop", &t2]);
        assert_eq!(code, 0, "{err}");

        // The PowerShell host: each command the shim receives carries the guard, as does
        // each printed line; a lost spawn and a lost send rerun with one effect.
        let ps_start = [
            "v2",
            "--agent",
            "claude",
            "--cwd",
            &cwd,
            "--prompt",
            "v2, start",
        ];
        env.fault("spawn", "lose");
        let (code, _, err) = env.run("role-continue", &ps_start);
        assert_eq!(code, 4, "{err}");
        let calls = env.calls();
        ssh_argv(&calls[0], "ps-host");
        assert_eq!(
            Env::command(&calls[0]),
            format!("chaldea inspect '@v2' --json{GUARD}")
        );
        let write = Env::command(&calls[3]).to_owned();
        let u = command_id_of(&write);
        assert_eq!(
            write,
            format!(
                "chaldea spawn --name v2 --agent claude --cwd '{cwd}' --prompt-file chaldea-prompt-{u}.txt --command-id {u}{GUARD}"
            )
        );
        let rerun = line_after(&err, "rerun exactly:");
        assert_eq!(rerun, printed("ps-host", &write));
        assert_eq!(
            line_after(&err, "then wait with the ids the rerun prints:"),
            printed(
                "ps-host",
                &format!("chaldea wait <thread_id> --until task --input <input_id>{GUARD}")
            )
        );
        let before = view.threads();
        let hidden = json(&std::fs::read_to_string(env.p("hidden")).unwrap());
        let (code, out, err) = env.sh(&rerun);
        assert_eq!(code, 0, "{err}");
        assert_eq!(json(&out), hidden);
        assert_eq!(view.threads(), before, "one effect");
        let t3 = s(&hidden, "thread_id");
        env.clear_staged();
        env.calls();

        env.fault("send", "lose");
        let (code, _, err) = env.run("role-send", &["v2", "D-0c0d: alpha"]);
        assert_eq!(code, 4, "{err}");
        let calls = env.calls();
        let write = Env::command(&calls[3]).to_owned();
        let u = command_id_of(&write);
        assert_eq!(
            write,
            format!(
                "chaldea send {t3} --prompt-file chaldea-prompt-{u}.txt --command-id {u}{GUARD}"
            )
        );
        let rerun = line_after(&err, "rerun exactly:");
        let hidden = json(&std::fs::read_to_string(env.p("hidden")).unwrap());
        let (code, out, err) = env.sh(&rerun);
        assert_eq!(code, 0, "{err}");
        assert_eq!(json(&out)["input_id"], hidden["input_id"]);
        assert_eq!(view.inputs(&t3).len(), 2, "one effect");
        env.clear_staged();
        env.calls();

        // The PowerShell success path: the printed wait is guarded.
        let (code, out, err) = env.run("role-send", &["v2", "D-0c0d: beta"]);
        assert_eq!(code, 0, "{err}");
        let i = s(&json(&out), "input_id");
        assert!(
            err.ends_with(&format!(
                "{}\n",
                printed(
                    "ps-host",
                    &format!("chaldea wait {t3} --until task --input {i}{GUARD}")
                )
            )),
            "{err}"
        );
        assert_eq!(env.staged(), Vec::<String>::new());
        let (code, _, err) = chaldea(&d.path, &["stop", &t3]);
        assert_eq!(code, 0, "{err}");
        assert_eq!(daemon.stop_and_wait(&d.path), 0, "{}", daemon.stderr());
    }
}
