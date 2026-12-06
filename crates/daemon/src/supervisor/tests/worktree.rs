//! `spawn --worktree` (`docs/design/o1-orchestration.md` D5 to D7; O1-C4, O1-C5, O1-C7 to
//! O1-C9), on the real `git` in a [`GitFixture`].

use std::path::{Path, PathBuf};
use std::time::Duration;

use chaldea_core::adapter::HostOs;
use chaldea_core::ids::{Actor, LaunchId, ThreadId};
use chaldea_core::payload::{WorktreeChanged, WorktreeState};
use serde_json::json;

use super::gitfix::GitFixture;
use super::restart::restart_all;
use super::support::TestStore;
use super::{Rig, cid, json};
use crate::store::TokenKind;
use crate::supervisor::Pause;

/// The state directory's worktree base inside the fixture.
fn base(fx: &GitFixture) -> PathBuf {
    let state = fx.root().join("state");
    if !state.exists() {
        std::fs::create_dir(&state).unwrap();
    }
    state.join("wt")
}

/// A rig on `store` running the fixture's real `git`, its worktree base inside the fixture.
async fn rig_on(fx: &GitFixture, store: TestStore) -> Rig {
    let tune = fx.tune();
    let b = base(fx);
    Rig::on(store, HostOs::Macos, move |c| {
        tune(c);
        c.worktree_base = Some(b);
    })
    .await
}

async fn rig(fx: &GitFixture) -> Rig {
    rig_on(fx, TestStore::new()).await
}

fn spawn_args(cwd: &Path, base_ref: Option<&str>) -> serde_json::Value {
    let mut w = json!({});
    if let Some(b) = base_ref {
        w["base_ref"] = b.into();
    }
    json!({ "agent": "codex", "cwd": cwd.to_string_lossy(), "worktree": w })
}

fn records(rig: &Rig) -> Vec<WorktreeChanged> {
    rig.srv
        .store
        .read(|r| Ok(r.worktrees()?.into_iter().map(|w| w.record).collect()))
}

fn no_threads(rig: &Rig) -> bool {
    rig.srv.store.read(|r| Ok(r.threads()?.is_empty()))
}

fn record(v: &serde_json::Value) -> WorktreeChanged {
    serde_json::from_value(v["worktree"].clone()).unwrap()
}

fn ids(v: &serde_json::Value) -> (ThreadId, LaunchId) {
    (
        serde_json::from_value(v["thread_id"].clone()).unwrap(),
        serde_json::from_value(v["launch_id"].clone()).unwrap(),
    )
}

/// A `spawn --worktree` as `secret` that answers 200: its result.
async fn spawn_ok(rig: &Rig, secret: &str, cwd: &Path) -> serde_json::Value {
    let r = rig
        .cmd_as(secret, "spawn", cid(), &spawn_args(cwd, None))
        .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    json(&r)
}

/// O1-C4 `worktree_creating_before_add`: the `creating` record is committed before
/// `git worktree add` runs; then (O1-1) the branch `chaldea/<id>` at the base commit under
/// `<state_dir>/wt/<id>`, the record `active` and owned by the new thread, which runs there in
/// the repository's workspace.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn worktree_creating_before_add() {
    let fx = GitFixture::new();
    let repo = fx.repo("repo");
    let head = fx.rev(&repo, "HEAD");
    let rig = rig(&fx).await;
    let held = rig.pauses.arm(Pause::WorktreeBeforeAdd);
    let reply = super::support::http::spawn_send(
        &rig.srv,
        &rig.srv.command(
            "spawn",
            &rig.owner,
            cid(),
            &spawn_args(&repo, None).to_string(),
        ),
    );
    held.wait();
    let before = records(&rig);
    assert_eq!(before.len(), 1, "{before:?}");
    let w = &before[0];
    assert_eq!(w.state, WorktreeState::Creating);
    assert_eq!(w.owner_thread_id, None);
    assert_eq!(w.created_by, Actor::Human);
    assert!(!Path::new(&w.path).exists(), "git has not run");
    assert_eq!(
        fx.worktree_paths(&repo),
        vec![repo.clone()],
        "only the main checkout"
    );
    assert!(no_threads(&rig), "no thread yet");
    held.go();
    let r = reply.await.unwrap();
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let v = json(&r);
    let (t, l) = ids(&v);
    let w = record(&v);
    let path = base(&fx).join(&w.worktree_id.0);
    assert_eq!(Path::new(&w.path), path);
    assert_eq!(w.branch, format!("chaldea/{}", w.worktree_id.0));
    assert_eq!(
        (w.base_ref.as_str(), w.base_commit.as_str()),
        ("HEAD", head.as_str())
    );
    assert_eq!(Path::new(&w.repo), repo);
    assert_eq!(
        (w.state, w.owner_thread_id),
        (WorktreeState::Active, Some(t))
    );
    assert_eq!(records(&rig), vec![w.clone()]);
    assert_eq!(fx.rev(&repo, &w.branch), head);
    assert!(path.join("README").exists());
    assert_eq!(fx.worktree_paths(&repo), vec![repo.clone(), path.clone()]);
    let thread = rig.thread(t);
    assert_eq!(Path::new(&thread.cwd), path);
    let repo_ws = super::super::workspace::workspace_of(&rig.sup, &repo).await;
    assert_eq!(
        (&thread.workspace_id, &w.workspace_id),
        (&repo_ws, &repo_ws)
    );
    assert_eq!(rig.launch(l).worktree_id, Some(w.worktree_id.clone()));
    assert_eq!(rig.pty.spawns()[0].cwd, path);
    rig.srv.stop().await;
}

/// The production base (`base_of`, as `SupervisorComponents::build` sets it): the canonical
/// state directory's `wt`; without a base, `spawn --worktree` answers 409 `worktree_failed`
/// with no record and no checkout.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn worktree_base_unavailable() {
    let fx = GitFixture::new();
    let repo = fx.repo("repo");
    let state = fx.root().join("state");
    std::fs::create_dir(&state).unwrap();
    assert_eq!(
        crate::supervisor::worktree::base_of(&state),
        Some(state.join("wt"))
    );
    assert_eq!(
        crate::supervisor::worktree::base_of(&fx.root().join("missing")),
        None
    );
    let tune = fx.tune();
    let rig = Rig::with(HostOs::Macos, move |c| {
        tune(c);
        c.worktree_base = None;
    })
    .await;
    let r = rig.cmd("spawn", &spawn_args(&repo, None)).await;
    assert_eq!(
        (r.status, json(&r)["code"].clone()),
        (409, json!("worktree_failed"))
    );
    assert!(records(&rig).is_empty());
    assert!(no_threads(&rig));
    assert_eq!(fx.worktree_paths(&repo), vec![repo.clone()]);
    rig.srv.stop().await;
}

/// `SupervisorComponents::build`, the production setup: a state directory whose base
/// resolves gives `<canonical state_dir>/wt`; one whose resolution fails gives no base (no
/// fallback to the path as given).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn build_sets_the_worktree_base() {
    use crate::lifecycle::{BuildCtx, Components};
    let fx = GitFixture::new();
    let state = fx.root().join("state");
    std::fs::create_dir(&state).unwrap();
    let store = TestStore::new();
    for (dir, want) in [
        (state.clone(), Some(state.join("wt"))),
        (fx.root().join("missing"), None),
    ] {
        let pty = std::sync::Arc::new(chaldea_pty_runtime::fake::FakePty::new());
        let clock = std::sync::Arc::new(super::support::http::SkewClock::default());
        let pauses = std::sync::Arc::new(super::Pauser::default());
        let mut c = crate::supervisor::SupervisorComponents::new(
            HostOs::Macos,
            super::config(&pty, &clock, &pauses),
        );
        let _built = c.build(&BuildCtx {
            store: store.store().clone(),
            gate: crate::lifecycle::test_gate(),
            sink: std::sync::Arc::new(super::support::http::RecordingSink::default()),
            port: 0,
            state_dir: dir.clone(),
            instance: uuid::Uuid::new_v4().to_string(),
        });
        let sup = c.built().unwrap();
        assert_eq!(sup.cfg.worktree_base, want, "{}", dir.display());
    }
}

/// On Windows a verbatim state directory whose plain form names another directory (a
/// trailing dot) gives no base.
#[cfg(windows)]
#[test]
fn worktree_base_refused_verbatim() {
    let fx = GitFixture::new();
    let verbatim = std::path::PathBuf::from(format!(r"\\?\{}\state.", fx.root().display()));
    std::fs::create_dir(&verbatim).unwrap();
    assert_eq!(crate::supervisor::worktree::base_of(&verbatim), None);
    std::fs::remove_dir(&verbatim).unwrap();
}

/// `--base`: the branch starts at the named commit.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn worktree_base_ref() {
    let fx = GitFixture::new();
    let repo = fx.repo("repo");
    let first = fx.rev(&repo, "HEAD");
    std::fs::write(repo.join("second"), "2\n").unwrap();
    fx.commit_all(&repo);
    let rig = rig(&fx).await;
    let r = rig.cmd("spawn", &spawn_args(&repo, Some("HEAD~1"))).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let w = record(&json(&r));
    assert_eq!(
        (w.base_ref.as_str(), w.base_commit.as_str()),
        ("HEAD~1", first.as_str())
    );
    assert_eq!(fx.rev(&repo, &w.branch), first);
    assert!(!Path::new(&w.path).join("second").exists());
    rig.srv.stop().await;
}

/// Step 1's failures (D5): `cwd` outside a repository, a base that names no commit, an
/// option-like base: 409 `worktree_failed` with no worktree, thread, or launch record; an
/// invalid `cwd` keeps its 400. Step 3's failure: the record `uncertain`, 409.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn worktree_failures() {
    let fx = GitFixture::new();
    let repo = fx.repo("repo");
    let plain = fx.root().join("plain");
    std::fs::create_dir(&plain).unwrap();
    let rig = rig(&fx).await;
    for (cwd, base_ref) in [
        (plain.as_path(), None),
        (repo.as_path(), Some("no-such-ref")),
        (repo.as_path(), Some("--output=x")),
    ] {
        let r = rig.cmd("spawn", &spawn_args(cwd, base_ref)).await;
        assert_eq!(
            (r.status, json(&r)["code"].clone()),
            (409, json!("worktree_failed")),
            "{cwd:?} {base_ref:?}"
        );
    }
    let missing = fx.root().join("missing");
    let r = rig.cmd("spawn", &spawn_args(&missing, None)).await;
    assert_eq!(
        (r.status, json(&r)["code"].clone()),
        (400, json!("bad_args"))
    );
    assert!(records(&rig).is_empty());
    assert!(no_threads(&rig));
    assert!(!repo.join("--output=x").exists() && !fx.root().join("--output=x").exists());

    // Step 3 fails: git cannot make its administrative directory.
    let admin = repo.join(".git").join("worktrees");
    std::fs::write(&admin, "not a directory\n").unwrap();
    let r = rig.cmd("spawn", &spawn_args(&repo, None)).await;
    assert_eq!(
        (r.status, json(&r)["code"].clone()),
        (409, json!("worktree_failed"))
    );
    let after = records(&rig);
    assert_eq!(after.len(), 1);
    assert_eq!(
        (after[0].state, after[0].owner_thread_id),
        (WorktreeState::Uncertain, None)
    );
    assert!(no_threads(&rig));
    assert!(rig.sup.worktree_git.idle());
    rig.srv.stop().await;
}

/// O1-C5 `worktree_crash_after_add`: the op ends at the point between `git worktree add` and
/// the reservation, so it cannot continue; a new daemon on the same store shows the record
/// `uncertain`, with the checkout, its files, and the branch intact; a second restart writes
/// nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn worktree_crash_after_add() {
    let fx = GitFixture::new();
    let repo = fx.repo("repo");
    let rig = rig(&fx).await;
    let held = rig.pauses.arm_panic(Pause::WorktreeAfterAdd);
    let reply = super::support::http::spawn_send(
        &rig.srv,
        &rig.srv.command(
            "spawn",
            &rig.owner,
            cid(),
            &spawn_args(&repo, None).to_string(),
        ),
    );
    held.wait();
    let w = records(&rig).pop().unwrap();
    assert_eq!(w.state, WorktreeState::Creating);
    held.go_and_unwind();
    let _ = reply.await;
    let (_, store) = rig.srv.into_store(Duration::from_secs(10)).await;
    drop(rig.sup);
    assert!(restart_all(&store) > 0);
    let durable = |store: &TestStore| {
        store.read(|r| {
            let host = r.events_after(chaldea_core::ids::StreamId::Host, 0, 10_000)?;
            Ok((r.worktrees()?, host.events.len()))
        })
    };
    let first = durable(&store);
    assert_eq!(restart_all(&store), 0, "a second restart writes nothing");
    assert_eq!(
        durable(&store),
        first,
        "the records and the host stream are unchanged"
    );
    let rig = rig_on(&fx, store).await;
    let r = rig
        .srv
        .send(&rig.srv.req("GET", "/api/worktrees").bearer(&rig.owner))
        .await;
    assert_eq!(r.status, 200);
    let listed: Vec<WorktreeChanged> =
        serde_json::from_value(json(&r)["worktrees"].clone()).unwrap();
    assert_eq!(
        listed,
        vec![WorktreeChanged {
            state: WorktreeState::Uncertain,
            ..w.clone()
        }]
    );
    assert_eq!(
        std::fs::read(Path::new(&w.path).join("README")).unwrap(),
        b"fixture\n"
    );
    assert_eq!(
        fx.worktree_paths(&repo),
        vec![repo.clone(), PathBuf::from(&w.path)]
    );
    assert_eq!(fx.rev(&repo, &w.branch), w.base_commit);
    assert!(no_threads(&rig));
    rig.srv.stop().await;
}

/// O1-C7 `worktree_survives_exit_close_restart`: a dirty file and a commit on `chaldea/<id>`
/// on no remote survive the launch's exit, `close`, and a restart.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn worktree_survives_exit_close_restart() {
    let fx = GitFixture::new();
    let repo = fx.repo("repo");
    let rig = rig(&fx).await;
    let owner = rig.owner.clone();
    let v = spawn_ok(&rig, &owner, &repo).await;
    let (t, l) = ids(&v);
    let w = record(&v);
    let wt = PathBuf::from(&w.path);
    std::fs::write(wt.join("committed"), "c\n").unwrap();
    fx.commit_all(&wt);
    let commit = fx.rev(&repo, &w.branch);
    assert_ne!(commit, w.base_commit);
    std::fs::write(wt.join("dirty"), "d\n").unwrap();
    let intact = |stage: &str| {
        assert_eq!(
            std::fs::read_to_string(wt.join("dirty")).unwrap(),
            "d\n",
            "{stage}"
        );
        assert!(fx.status(&wt).contains("dirty"), "{stage}");
        assert!(
            fx.worktree_paths(&repo).contains(&PathBuf::from(&w.path)),
            "{stage}"
        );
        assert_eq!(fx.rev(&repo, &w.branch), commit, "{stage}");
    };
    // Exit.
    rig.bind(t, l, "s").await;
    let r = rig.cmd("stop", &json!({ "thread_id": t })).await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    intact("exit");
    // Close.
    let r = rig
        .cmd("close", &json!({ "thread_id": t, "expected_launch_id": l }))
        .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    intact("close");
    // Restart.
    let (_, store) = rig.srv.into_store(Duration::from_secs(10)).await;
    drop(rig.sup);
    restart_all(&store);
    let rig = rig_on(&fx, store).await;
    intact("restart");
    let after = records(&rig);
    assert_eq!(
        after,
        vec![WorktreeChanged {
            owner_thread_id: None,
            ..w
        }]
    );
    rig.srv.stop().await;
}

/// O1-C8 `worktree_git_waits_for_spawn_lock`: with the spawn lock held from the point
/// before step 3, `git worktree add` does not start until the lock is released.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn worktree_git_waits_for_spawn_lock() {
    let fx = GitFixture::new();
    let repo = fx.repo("repo");
    let rig = rig(&fx).await;
    let held = rig.pauses.arm(Pause::WorktreeBeforeAdd);
    let reply = super::support::http::spawn_send(
        &rig.srv,
        &rig.srv.command(
            "spawn",
            &rig.owner,
            cid(),
            &spawn_args(&repo, None).to_string(),
        ),
    );
    held.wait();
    let admits = rig.pauses.count(Pause::GitBeforeAdmit);
    let w = records(&rig).pop().unwrap();
    let (locked_tx, locked) = std::sync::mpsc::channel();
    let (release, release_rx) = std::sync::mpsc::channel::<()>();
    let lock = std::thread::spawn(move || {
        chaldea_pty_runtime::with_spawn_lock(|| {
            locked_tx.send(()).unwrap();
            let _ = release_rx.recv_timeout(Duration::from_secs(60));
        });
    });
    locked.recv_timeout(Duration::from_secs(20)).unwrap();
    held.go();
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(
        rig.pauses.count(Pause::GitBeforeAdmit),
        admits,
        "no git admitted"
    );
    assert!(!Path::new(&w.path).exists(), "git worktree add has not run");
    assert!(!reply.is_finished());
    release.send(()).unwrap();
    lock.join().unwrap();
    let r = reply.await.unwrap();
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    assert_eq!(rig.pauses.count(Pause::GitBeforeAdmit), admits + 1);
    assert!(Path::new(&w.path).join("README").exists());
    rig.srv.stop().await;
}

/// O1-C9 `close_passes_worktree_owner`: closing a child that owns a worktree passes it to the
/// parent; closing an owner-spawned thread passes it to the human (`null`); a refused close
/// (`launch_live`) leaves the owner.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn close_passes_worktree_owner() {
    let fx = GitFixture::new();
    let repo = fx.repo("repo");
    let rig = rig(&fx).await;
    let owner = rig.owner.clone();
    // A, spawned by the owner, spawns B with a worktree.
    let (a, la) = rig.spawn_codex(None).await;
    let a_token = rig.srv.token(TokenKind::Agent, Some(a), Some(la)).await;
    let vb = spawn_ok(&rig, &a_token, &repo).await;
    let (b, lb) = ids(&vb);
    let wb = record(&vb);
    assert_eq!(wb.created_by, Actor::Thread(a));
    assert_eq!(rig.thread(b).parent_thread_id, Some(a));
    // C, spawned by the owner with a worktree.
    let vc = spawn_ok(&rig, &owner, &repo).await;
    let (c, lc) = ids(&vc);
    let wc = record(&vc);
    let owner_of = |w: &WorktreeChanged| {
        records(&rig)
            .into_iter()
            .find(|r| r.worktree_id == w.worktree_id)
            .unwrap()
            .owner_thread_id
    };
    // A refused close: B is live.
    let r = rig
        .cmd(
            "close",
            &json!({ "thread_id": b, "expected_launch_id": lb }),
        )
        .await;
    assert_eq!(
        (r.status, json(&r)["code"].clone()),
        (409, json!("launch_live"))
    );
    assert_eq!(owner_of(&wb), Some(b));
    for (t, l) in [(b, lb), (c, lc)] {
        rig.bind(t, l, &format!("s-{l}")).await;
        let r = rig.cmd("stop", &json!({ "thread_id": t })).await;
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let r = rig
            .cmd("close", &json!({ "thread_id": t, "expected_launch_id": l }))
            .await;
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    }
    assert_eq!(owner_of(&wb), Some(a), "to the parent");
    assert_eq!(owner_of(&wc), None, "to the human");
    for w in [&wb, &wc] {
        assert_eq!(
            records(&rig)
                .into_iter()
                .find(|r| r.worktree_id == w.worktree_id)
                .unwrap()
                .state,
            WorktreeState::Active
        );
    }
    rig.srv.stop().await;
}

/// A `git` that, for `worktree add`, appends its own pid to `pids` and becomes a process that
/// sleeps far beyond every bound; it runs the real `git` otherwise (`git -C <dir> <subcommand>
/// …`: the subcommand is the third argument).
#[cfg(unix)]
fn slow_add_git(pids: &Path) -> Vec<std::ffi::OsString> {
    let script = format!(
        "if [ \"$3\" = worktree ]; then echo $$ >> '{}'; exec sleep 600; fi; exec git \"$@\"",
        pids.display()
    );
    ["sh".to_owned(), "-c".to_owned(), script, "git".to_owned()]
        .into_iter()
        .map(std::ffi::OsString::from)
        .collect()
}

/// Whether every pid in `pids` is gone within 10 s (`kill -0` fails for each).
#[cfg(unix)]
fn gone(pids: &Path) -> bool {
    let text = std::fs::read_to_string(pids).unwrap();
    let list: Vec<&str> = text.lines().collect();
    assert!(!list.is_empty());
    let until = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let alive = list.iter().any(|pid| {
            let mut cmd = std::process::Command::new("kill");
            cmd.args(["-0", pid])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            crate::lifecycle::spawn_locked(&mut cmd)
                .unwrap()
                .wait()
                .unwrap()
                .success()
        });
        if !alive {
            return true;
        }
        if std::time::Instant::now() > until {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Step 3's bound and shutdown (D5, D7): a `git worktree add` past its 120 s ends the spawn
/// with 409 `worktree_failed` and the record `uncertain`, the git process killed and
/// reaped; one running at shutdown is killed and reaped by the participant, and the record
/// left `creating` becomes `uncertain` at the restart. Only the git process is killed: its own
/// descendants are not contained (`docs/design/o1-orchestration.md` §6).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn worktree_add_bounded() {
    let fx = GitFixture::new();
    let repo = fx.repo("repo");
    let tune = fx.tune();
    let b = base(&fx);
    let pids = fx.root().join("pids");
    let git = slow_add_git(&pids);
    let rig = Rig::with(HostOs::Macos, move |c| {
        tune(c);
        c.git = git;
        c.worktree_base = Some(b);
    })
    .await;
    // The deadline.
    let id = cid();
    let args = spawn_args(&repo, None);
    let reply = super::support::http::spawn_send(
        &rig.srv,
        &rig.srv.command("spawn", &rig.owner, id, &args.to_string()),
    );
    rig.until("the creating record", || records(&rig).len() == 1)
        .await;
    rig.until("git worktree add runs", || !rig.sup.worktree_git.idle())
        .await;
    let started = |n: usize| std::fs::read_to_string(&pids).is_ok_and(|t| t.lines().count() >= n);
    rig.until("the add started", || started(1)).await;
    rig.clock.advance(Duration::from_secs(125));
    // The request's own deadline has passed too: the client sends the command again with
    // its `command_id` until the outcome is known.
    let mut r = reply.await.unwrap();
    for _ in 0..200 {
        let again =
            r.status == 503 || (r.status == 409 && json(&r)["code"] == json!("in_progress"));
        if !again {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
        r = rig.cmd_as(&rig.owner, "spawn", id, &args).await;
    }
    assert_eq!(
        (r.status, json(&r)["code"].clone()),
        (409, json!("worktree_failed"))
    );
    assert_eq!(records(&rig)[0].state, WorktreeState::Uncertain);
    // Killed at once; a child not yet reaped then is reaped by a tick.
    for _ in 0..500 {
        rig.sup.tick(rig.sup.now()).await;
        if rig.sup.worktree_git.idle() {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(rig.sup.worktree_git.idle(), "the git child reaped");
    assert!(
        gone(&pids),
        "the git process killed: {:?}",
        std::fs::read_to_string(&pids)
    );
    assert_eq!(rig.sup.tracker.count(), 0);

    // Shutdown.
    let reply = super::support::http::spawn_send(
        &rig.srv,
        &rig.srv.command(
            "spawn",
            &rig.owner,
            cid(),
            &spawn_args(&repo, None).to_string(),
        ),
    );
    rig.until("the second creating record", || records(&rig).len() == 2)
        .await;
    rig.until("git worktree add runs", || !rig.sup.worktree_git.idle())
        .await;
    rig.until("the second add started", || started(2)).await;
    rig.clock.resume();
    let end = rig.sup.now() + Duration::from_secs(5);
    let ended = crate::supervisor::components::shutdown(rig.sup.clone(), end).await;
    assert!(rig.sup.worktree_git.idle(), "killed and reaped");
    assert!(
        gone(&pids),
        "both git processes killed: {:?}",
        std::fs::read_to_string(&pids)
    );
    assert_eq!(rig.sup.tracker.count(), 0);
    assert!(matches!(ended, crate::lifecycle::ParticipantEnd::Clean));
    let _ = reply.await;
    let (_, store) = rig.srv.into_store(Duration::from_secs(10)).await;
    drop(rig.sup);
    restart_all(&store);
    let rig = rig_on(&fx, store).await;
    let states: Vec<_> = records(&rig).into_iter().map(|w| w.state).collect();
    assert_eq!(states, vec![WorktreeState::Uncertain; 2]);
    rig.srv.stop().await;
}
