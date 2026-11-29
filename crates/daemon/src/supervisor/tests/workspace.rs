//! The workspace probe (design §2.3 step 1; PR10a1-CL-28).

use std::path::Path;
use std::process::{Command, Stdio};

use chaldea_core::adapter::HostOs;

use super::{Rig, real_git};
use crate::supervisor::workspace::workspace_of;

/// Runs git on a fixture repository. Every inherited `GIT_*` variable is removed: a
/// git hook (e.g. pre-push running the tests) exports `GIT_DIR`, which would point
/// these commands at the enclosing repository instead of `dir`.
fn git(dir: &Path, args: &[&str]) {
    let mut cmd = Command::new("git");
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("GIT_") {
            cmd.env_remove(key);
        }
    }
    cmd.arg("-C")
        .arg(dir)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let status = crate::lifecycle::spawn_locked(&mut cmd)
        .unwrap()
        .wait()
        .unwrap();
    assert!(status.success(), "git {args:?}");
}

/// A repository and its worktree share one id (git's common directory), also reached
/// through a symlink; a plain directory gets its own, from its canonical path.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ids() {
    let rig = Rig::with(HostOs::Macos, real_git).await;
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(
        &repo,
        &[
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.invalid",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "x",
        ],
    );
    let wt = root.path().join("wt");
    git(
        &repo,
        &["worktree", "add", "-q", &wt.to_string_lossy(), "-b", "w"],
    );
    let plain = root.path().join("plain");
    std::fs::create_dir(&plain).unwrap();

    let id_repo = workspace_of(&rig.sup, &repo).await;
    let id_wt = workspace_of(&rig.sup, &wt).await;
    assert_eq!(id_repo, id_wt, "a repository and its worktree");
    let id_plain = workspace_of(&rig.sup, &plain).await;
    assert_ne!(id_plain, id_repo);
    let canonical = std::fs::canonicalize(&plain).unwrap();
    assert_eq!(
        id_plain,
        chaldea_core::launch::workspace_id(&canonical.to_string_lossy())
    );
    #[cfg(unix)]
    {
        let link = root.path().join("link");
        std::os::unix::fs::symlink(&repo, &link).unwrap();
        assert_eq!(
            workspace_of(&rig.sup, &link).await,
            id_repo,
            "through a symlink"
        );
    }
    rig.srv.stop().await;
}

/// PR10a1-CL-28: a daemon environment with `GIT_DIR` naming a repository: a plain
/// directory still gets its own id from its canonical path, and the repository its own
/// (discovery from the cwd alone).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn git_env_ignored() {
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    let plain = root.path().join("plain");
    std::fs::create_dir(&plain).unwrap();
    let rig = Rig::with(HostOs::Macos, real_git).await;
    let id_repo = workspace_of(&rig.sup, &repo).await;
    rig.srv.stop().await;
    let git_dir = std::fs::canonicalize(repo.join(".git")).unwrap();
    let rig = Rig::with(HostOs::Macos, move |c| {
        real_git(c);
        let mut env: Vec<_> = std::env::vars_os().collect();
        env.push(("GIT_DIR".into(), git_dir.into_os_string()));
        c.git_env = Some(env);
    })
    .await;
    assert_eq!(workspace_of(&rig.sup, &plain).await, canonical_id(&plain));
    assert_eq!(workspace_of(&rig.sup, &repo).await, id_repo);
    rig.srv.stop().await;
}

/// PR10a1-CL-28: git's output loses only its line end: a path ending in a space, holding a
/// newline, or on Unix ending in a CR, is kept whole.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn git_path_kept_whole() {
    use crate::supervisor::workspace::common_dir;
    use std::time::Duration;
    let cr: &[&str] = if cfg!(windows) { &[] } else { &["/work/a\r\n"] };
    for printed in ["/work/a b \n", "/work/a\nb\n"].iter().chain(cr) {
        let printed = *printed;
        let path = printed.strip_suffix('\n').unwrap().to_owned();
        let rig = Rig::with(chaldea_core::adapter::HostOs::Macos, move |c| {
            c.git = printing_git(printed);
        })
        .await;
        // Stopped: the probe's deadline never passes, however slowly the shell starts.
        rig.clock.stop();
        let (sup, cwd) = (rig.sup.clone(), std::env::temp_dir());
        let got = tokio::task::spawn_blocking(move || {
            common_dir(&sup, &cwd, sup.now() + Duration::from_secs(10))
        })
        .await
        .unwrap();
        assert_eq!(got, Ok(std::path::PathBuf::from(&path)), "{printed:?}");
        rig.srv.stop().await;
    }
}

/// PR10a1-CL-28: the probe's `git` runs without `GIT_DIR` and
/// `GIT_DISCOVERY_ACROSS_FILESYSTEM` from the daemon's environment, and with
/// `GIT_CEILING_DIRECTORIES`: a `git` that prints which of the three it sees.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn git_discovery_env() {
    use crate::supervisor::workspace::common_dir;
    use std::time::Duration;
    let rig = Rig::with(chaldea_core::adapter::HostOs::Macos, |c| {
        c.git = env_git(&NAMES);
        let mut env: Vec<_> = std::env::vars_os().collect();
        env.extend(NAMES.map(|n| (n.into(), "/work".into())));
        c.git_env = Some(env);
    })
    .await;
    // Stopped: the probe's deadline never passes, however slowly the shell starts.
    rig.clock.stop();
    let (sup, cwd) = (rig.sup.clone(), std::env::temp_dir());
    let got = tokio::task::spawn_blocking(move || {
        common_dir(&sup, &cwd, sup.now() + Duration::from_secs(10))
    })
    .await
    .unwrap();
    assert_eq!(
        got,
        Ok(std::path::PathBuf::from(
            "/work/probe+GIT_CEILING_DIRECTORIES"
        ))
    );
    rig.srv.stop().await;
}

const NAMES: [&str; 3] = [
    "GIT_DIR",
    "GIT_DISCOVERY_ACROSS_FILESYSTEM",
    "GIT_CEILING_DIRECTORIES",
];

/// A `git` that ignores its arguments and prints `/work/probe`, then `+NAME` for each of
/// `names` set in its environment, then a line end.
fn env_git(names: &[&str]) -> Vec<std::ffi::OsString> {
    let argv: Vec<String> = if cfg!(windows) {
        let list: Vec<String> = names.iter().map(|n| format!("'{n}'")).collect();
        vec![
            "powershell".into(),
            "-NoProfile".into(),
            "-Command".into(),
            format!(
                "$p = '/work/probe'; foreach ($n in @({})) {{ if (Test-Path \"env:$n\") {{ $p += \"+$n\" }} }}; [Console]::Out.Write($p + [char]10); #",
                list.join(",")
            ),
        ]
    } else {
        vec![
            "sh".into(),
            "-c".into(),
            format!(
                "p=/work/probe; for n in {}; do env | grep -q \"^$n=\" && p=\"$p+$n\"; done; printf '%s\\n' \"$p\"",
                names.join(" ")
            ),
        ]
    };
    argv.into_iter().map(std::ffi::OsString::from).collect()
}

/// A `git` that ignores its arguments and prints `text` exactly (the probe adds no line end).
fn printing_git(text: &str) -> Vec<std::ffi::OsString> {
    let argv: Vec<String> = if cfg!(windows) {
        let chars: Vec<String> = text
            .chars()
            .map(|c| format!("[char]{}", c as u32))
            .collect();
        vec![
            "powershell".into(),
            "-NoProfile".into(),
            "-Command".into(),
            format!("[Console]::Out.Write(-join @({})); #", chars.join(",")),
        ]
    } else {
        vec![
            "sh".into(),
            "-c".into(),
            "printf '%s' \"$0\"".into(),
            text.to_owned(),
        ]
    };
    argv.into_iter().map(std::ffi::OsString::from).collect()
}

/// A `git` that ignores its arguments and sleeps far beyond every bound of these tests.
pub(super) fn sleeping_git() -> Vec<std::ffi::OsString> {
    let argv: &[&str] = if cfg!(windows) {
        &["powershell", "-NoProfile", "-Command", "Start-Sleep 30; #"]
    } else {
        &["sh", "-c", "exec sleep 30", "sh"]
    };
    argv.iter().map(std::ffi::OsString::from).collect()
}

fn canonical_id(dir: &Path) -> chaldea_core::ids::WorkspaceId {
    chaldea_core::launch::workspace_id(&std::fs::canonicalize(dir).unwrap().to_string_lossy())
}

/// PR10a1-CL-19 `probe_bounded`: a git that outlives the probe's 5 s: the canonical cwd at
/// the deadline, the child killed and left with its token in `left`; a probe meanwhile
/// uses the canonical cwd at once; a tick reaps the child, and the slot is free again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn probe_bounded() {
    use std::time::{Duration, Instant};
    let rig = Rig::with(chaldea_core::adapter::HostOs::Macos, |c| {
        c.git = sleeping_git();
    })
    .await;
    rig.clock.resume();
    let dir = tempfile::tempdir().unwrap();
    let started = Instant::now();
    assert_eq!(
        workspace_of(&rig.sup, dir.path()).await,
        canonical_id(dir.path())
    );
    let took = started.elapsed();
    assert!(took >= crate::supervisor::GIT_PROBE, "{took:?}");
    assert!(
        took < crate::supervisor::GIT_PROBE + Duration::from_secs(2),
        "{took:?}"
    );
    assert_eq!(rig.sup.tracker.count(), 1, "the left child keeps its token");
    assert!(!rig.sup.git.idle());
    // Meanwhile: no second git, the canonical cwd at once.
    let started = Instant::now();
    assert_eq!(
        workspace_of(&rig.sup, dir.path()).await,
        canonical_id(dir.path())
    );
    assert!(started.elapsed() < Duration::from_secs(1));
    assert_eq!(rig.sup.tracker.count(), 1);
    // The tick reaps it.
    rig.until("the tick reaped the child", || {
        futures_util::FutureExt::now_or_never(rig.sup.tick(rig.sup.now()));
        rig.sup.git.idle()
    })
    .await;
    assert_eq!(rig.sup.tracker.count(), 0);
    assert!(rig.sup.git.lease().is_some(), "a probe may run git again");
    rig.srv.stop().await;
}

/// PR10a1-CL-19 `admission_at_spawn`: admission closed while a probe holds the spawn lock
/// before its admit: no token, no git, the canonical cwd. A probe held after its admit
/// until past its deadline: no git, the token released.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn admission_at_spawn() {
    use crate::supervisor::Pause;
    use crate::supervisor::workspace::common_dir;
    use std::time::{Duration, Instant};
    const NOT_CREATED: &str = "git was not created (spawn lock, admission, or deadline)";
    let dir = tempfile::tempdir().unwrap();
    // Admission closed before the admit.
    let rig = Rig::with(HostOs::Macos, real_git).await;
    rig.clock.resume();
    let held = rig.pauses.arm(Pause::GitBeforeAdmit);
    let (sup, cwd) = (rig.sup.clone(), dir.path().to_path_buf());
    let probe =
        std::thread::spawn(move || common_dir(&sup, &cwd, sup.now() + Duration::from_secs(5)));
    held.wait();
    rig.sup.tracker.close_admission();
    held.go();
    assert_eq!(probe.join().unwrap(), Err(NOT_CREATED));
    assert_eq!(rig.sup.tracker.count(), 0);
    rig.srv.stop().await;
    // Held after the admit until past the deadline.
    let rig = Rig::with(HostOs::Macos, real_git).await;
    rig.clock.resume();
    let held = rig.pauses.arm(Pause::GitAfterAdmit);
    // The probe takes the shared spawn lock within this budget, and only real time passes
    // it (its check reads `Instant::now()`): long enough for a slow host to reach the gate,
    // short enough to wait out.
    let deadline = rig.sup.now() + Duration::from_secs(2);
    let real = rig.sup.real(deadline);
    let (sup, cwd) = (rig.sup.clone(), dir.path().to_path_buf());
    let probe = std::thread::spawn(move || common_dir(&sup, &cwd, deadline));
    held.wait();
    assert_eq!(rig.sup.tracker.count(), 1, "admitted");
    rig.until("past the probe's deadline", || Instant::now() > real)
        .await;
    held.go();
    assert_eq!(probe.join().unwrap(), Err(NOT_CREATED));
    assert_eq!(rig.sup.tracker.count(), 0, "the token released");
    assert!(rig.sup.git.idle());
    rig.srv.stop().await;
}

/// PR10a1-CL-19 `probe_panic`: a panic right after a sleeping git was created: the lease's
/// drop kills it and leaves it with its token in `left`, the lease free; the tick reaps it,
/// and a later graceful stop is `Clean`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn probe_panic() {
    use crate::lifecycle::ParticipantEnd;
    use crate::supervisor::Pause;
    use crate::supervisor::workspace::common_dir;
    use std::time::Duration;
    let rig = Rig::with(chaldea_core::adapter::HostOs::Macos, |c| {
        c.git = sleeping_git();
    })
    .await;
    rig.clock.resume();
    let dir = tempfile::tempdir().unwrap();
    let fault = rig.pauses.arm_panic(Pause::GitAfterCreate);
    let (sup, cwd) = (rig.sup.clone(), dir.path().to_path_buf());
    let probe =
        std::thread::spawn(move || common_dir(&sup, &cwd, sup.now() + Duration::from_secs(5)));
    fault.wait();
    fault.go();
    assert!(probe.join().is_err(), "the probe panicked");
    assert_eq!(
        rig.sup.tracker.count(),
        1,
        "the child in `left` keeps its token"
    );
    assert!(!rig.sup.git.idle());
    rig.until("the tick reaped the child", || {
        futures_util::FutureExt::now_or_never(rig.sup.tick(rig.sup.now()));
        rig.sup.git.idle()
    })
    .await;
    assert_eq!(rig.sup.tracker.count(), 0);
    let end = rig.sup.now() + Duration::from_secs(1);
    assert_eq!(
        crate::supervisor::components::shutdown(rig.sup.clone(), end).await,
        ParticipantEnd::Clean
    );
    rig.srv.stop().await;
}
