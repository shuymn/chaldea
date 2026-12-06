//! Git fixtures for the tests that run the real `git`: each a fresh directory under the OS
//! temporary directory, outside any repository. Every child git starts from an environment
//! built from an allowlist (never the inherited one: a git hook such as pre-push exports
//! `GIT_DIR`, `GIT_INDEX_FILE`, or `GIT_WORK_TREE`), with its own isolated configuration
//! (no system file; signing and hooks off), and touches only a directory inside the fixture.
//! Git runs only through the named helpers below, test values after `--end-of-options`.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use tempfile::TempDir;

use crate::supervisor::SupervisorConfig;
use crate::supervisor::tests::real_git;

/// `dir` canonical, without a verbatim prefix on Windows (as the daemon records paths).
fn plain(dir: &Path) -> PathBuf {
    let c = std::fs::canonicalize(dir).unwrap();
    chaldea_pty_runtime::host::child_path(&c).unwrap()
}

/// The variables a child git takes from this process; every other one is left out.
const INHERITED: &[&str] = if cfg!(windows) {
    &["PATH", "SYSTEMROOT", "TEMP", "TMP", "PATHEXT"]
} else {
    &["PATH"]
};

pub(crate) struct GitFixture {
    /// Kept for the test's lifetime: dropping it removes the fixture.
    _root: TempDir,
    /// The canonical root, every directory a git call touches inside it.
    canonical: PathBuf,
    env: Vec<(OsString, OsString)>,
}

impl GitFixture {
    pub(crate) fn new() -> GitFixture {
        let root = tempfile::tempdir().unwrap();
        let canonical = plain(root.path());
        let home = canonical.join("home");
        let hooks = canonical.join("no-hooks");
        std::fs::create_dir(&home).unwrap();
        std::fs::create_dir(&hooks).unwrap();
        let config = home.join("gitconfig");
        std::fs::write(
            &config,
            format!(
                "[init]\n\tdefaultBranch = main\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n\
                 [core]\n\thooksPath = {}\n\tautocrlf = false\n",
                hooks.to_string_lossy().replace('\\', "/")
            ),
        )
        .unwrap();
        let mut env: Vec<(OsString, OsString)> = INHERITED
            .iter()
            .filter_map(|k| std::env::var_os(k).map(|v| (OsString::from(k), v)))
            .collect();
        let parent = canonical.parent().unwrap().as_os_str().to_owned();
        for (k, v) in [
            ("HOME", home.as_os_str().to_owned()),
            ("XDG_CONFIG_HOME", home.join("config").into_os_string()),
            ("GIT_CONFIG_GLOBAL", config.into_os_string()),
            ("GIT_CONFIG_NOSYSTEM", "1".into()),
            ("GIT_CEILING_DIRECTORIES", parent),
            ("GIT_AUTHOR_NAME", "t".into()),
            ("GIT_AUTHOR_EMAIL", "t@example.invalid".into()),
            ("GIT_COMMITTER_NAME", "t".into()),
            ("GIT_COMMITTER_EMAIL", "t@example.invalid".into()),
        ] {
            env.push((OsString::from(k), v));
        }
        GitFixture {
            _root: root,
            canonical,
            env,
        }
    }

    /// The fixture's root (canonical).
    pub(crate) fn root(&self) -> &Path {
        &self.canonical
    }

    /// The environment every child git of this fixture starts from, the daemon's included.
    pub(crate) fn env(&self) -> Vec<(OsString, OsString)> {
        self.env.clone()
    }

    /// The supervisor running the real `git` from this fixture's environment.
    pub(crate) fn tune(&self) -> impl FnOnce(&mut SupervisorConfig) + use<> {
        let env = self.env();
        move |c| {
            real_git(c);
            c.git_env = Some(env);
        }
    }

    /// Panics unless `dir` is inside the fixture.
    fn inside(&self, dir: &Path) -> PathBuf {
        let d = plain(dir);
        assert!(
            d.starts_with(&self.canonical) && d != self.canonical,
            "{} is outside the fixture",
            d.display()
        );
        d
    }

    /// `git -C <dir> <args>` from the fixture's environment, `dir` inside the fixture and its
    /// git directory too; stdout on success.
    fn run(&self, dir: &Path, args: &[&OsStr]) -> String {
        let d = self.inside(dir);
        let mut cmd = Command::new("git");
        cmd.env_clear()
            .envs(self.env.iter().cloned())
            .arg("-C")
            .arg(&d)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = crate::lifecycle::spawn_locked(&mut cmd).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    }

    /// The git directory a call in `dir` would use, checked inside the fixture.
    fn git_dir_inside(&self, dir: &Path) {
        let printed = self.run(
            dir,
            &[
                OsStr::new("rev-parse"),
                OsStr::new("--path-format=absolute"),
                OsStr::new("--git-common-dir"),
            ],
        );
        let common = PathBuf::from(printed.trim_end_matches(['\n', '\r']));
        self.inside(&common);
    }

    /// A new repository `<root>/<name>` with one commit holding `README`.
    pub(crate) fn repo(&self, name: &str) -> PathBuf {
        let dir = self.canonical.join(name);
        std::fs::create_dir(&dir).unwrap();
        self.run(
            &dir,
            &[
                OsStr::new("init"),
                OsStr::new("-q"),
                OsStr::new("--end-of-options"),
                dir.as_os_str(),
            ],
        );
        std::fs::write(dir.join("README"), "fixture\n").unwrap();
        self.commit_all(&dir);
        dir
    }

    /// `git add -A` and a commit of everything in the working tree `dir`.
    pub(crate) fn commit_all(&self, dir: &Path) {
        self.git_dir_inside(dir);
        self.run(dir, &[OsStr::new("add"), OsStr::new("-A")]);
        self.run(
            dir,
            &[
                OsStr::new("commit"),
                OsStr::new("-q"),
                OsStr::new("-m"),
                OsStr::new("fixture"),
            ],
        );
    }

    /// `git worktree add -q -b <branch> <path>` of the repository `dir` (a worktree a human
    /// made).
    pub(crate) fn worktree_add(&self, dir: &Path, branch: &str, path: &Path) {
        self.git_dir_inside(dir);
        assert!(path.starts_with(&self.canonical));
        self.run(
            dir,
            &[
                OsStr::new("worktree"),
                OsStr::new("add"),
                OsStr::new("-q"),
                OsStr::new("-b"),
                OsStr::new(branch),
                OsStr::new("--end-of-options"),
                path.as_os_str(),
            ],
        );
    }

    /// The registered checkouts of the repository `dir`, from the `worktree <path>` records of
    /// `git worktree list --porcelain -z`, each as a path: canonical in the form the daemon
    /// records (Git for Windows prints `/`), or as printed when it no longer exists.
    pub(crate) fn worktree_paths(&self, dir: &Path) -> Vec<PathBuf> {
        self.git_dir_inside(dir);
        let out = self.run(
            dir,
            &[
                OsStr::new("worktree"),
                OsStr::new("list"),
                OsStr::new("--porcelain"),
                OsStr::new("-z"),
            ],
        );
        out.split('\0')
            .filter_map(|field| field.strip_prefix("worktree "))
            .map(|p| {
                let p = PathBuf::from(p);
                if p.exists() { plain(&p) } else { p }
            })
            .collect()
    }

    /// The commit `rev` names in `dir`'s repository.
    pub(crate) fn rev(&self, dir: &Path, rev: &str) -> String {
        self.git_dir_inside(dir);
        let mut spec = OsString::from(rev);
        spec.push("^{commit}");
        self.run(
            dir,
            &[
                OsStr::new("rev-parse"),
                OsStr::new("--verify"),
                OsStr::new("--end-of-options"),
                &spec,
            ],
        )
        .trim_end()
        .to_owned()
    }

    /// `git status --porcelain` of the working tree `dir`.
    pub(crate) fn status(&self, dir: &Path) -> String {
        self.git_dir_inside(dir);
        self.run(dir, &[OsStr::new("status"), OsStr::new("--porcelain")])
    }
}
