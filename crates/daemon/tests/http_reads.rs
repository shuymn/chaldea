//! Reads (`docs/design/http-surface.md` PR7-CL-12): owner, agent, and rescue tokens read
//! every stream, thread, and worktree, human-owned worktrees included.

mod support;

use std::collections::BTreeSet;

use chaldea_core::auth::TokenKind;
use chaldea_core::event::TypedEvent;
use chaldea_core::http::{ThreadsResponse, WorktreesResponse};
use chaldea_core::ids::{Actor, LaunchId, StreamId, ThreadId, WorkspaceId, WorktreeId};
use chaldea_core::payload::{WorktreeChanged, WorktreeState};
use chaldea_core::sync::{EventsResponse, StreamSnapshot};
use chaldea_daemon::http::Mounts;
use chaldea_daemon::store::prepare_content;
use support::http::TestServer;
use support::{event, raw_unknown, registered_under, reserved, started};

/// The tree: parent ⟶ me ⟶ child ⟶ grandchild, and parent ⟶ sibling.
struct Tree {
    parent: ThreadId,
    me: ThreadId,
    child: ThreadId,
    grandchild: ThreadId,
    sibling: ThreadId,
}

impl Tree {
    fn all(&self) -> [ThreadId; 5] {
        [
            self.parent,
            self.me,
            self.child,
            self.grandchild,
            self.sibling,
        ]
    }
}

fn worktree(n: u8, owner: Option<ThreadId>) -> WorktreeChanged {
    WorktreeChanged {
        worktree_id: WorktreeId(format!("{n:08x}")),
        repo: "/work/repo".into(),
        workspace_id: WorkspaceId("ws".into()),
        path: format!("/work/wt{n}"),
        branch: format!("chaldea/{n}"),
        base_ref: "main".into(),
        base_commit: "0".repeat(40),
        owner_thread_id: owner,
        created_by: Actor::Human,
        state: WorktreeState::Active,
    }
}

/// The tree, a worktree owned by each thread and one by the human, a blob referenced by
/// each thread stream, and an agent token for `me`. Returns the blob hashes per thread.
async fn fixture(srv: &TestServer) -> (Tree, String, Vec<(ThreadId, String)>) {
    let id = |n: u128| ThreadId::from_u128(0xC000 + n);
    let tree = Tree {
        parent: id(1),
        me: id(2),
        child: id(3),
        grandchild: id(4),
        sibling: id(5),
    };
    srv.append(vec![
        registered_under(tree.parent, None),
        registered_under(tree.me, Some(tree.parent)),
        registered_under(tree.child, Some(tree.me)),
        registered_under(tree.grandchild, Some(tree.child)),
        registered_under(tree.sibling, Some(tree.parent)),
    ])
    .await;
    let l = LaunchId::from_u128(0xD002);
    srv.append(vec![reserved(tree.me, l), started(tree.me, l)])
        .await;
    let agent = srv.token(TokenKind::Agent, Some(tree.me), Some(l)).await;
    let mut wts = Vec::new();
    for (i, t) in tree.all().iter().enumerate() {
        wts.push(event(
            StreamId::Host,
            &format!("wt:{i}"),
            TypedEvent::WorktreeChanged(worktree(u8::try_from(i).unwrap(), Some(*t))),
        ));
    }
    wts.push(event(
        StreamId::Host,
        "wt:human",
        TypedEvent::WorktreeChanged(worktree(9, None)),
    ));
    srv.append(wts).await;
    let mut blobs = Vec::new();
    for t in tree.all() {
        let p = prepare_content(
            format!("{t}:{}", "b".repeat(70_000)).into_bytes(),
            "application/json",
        )
        .unwrap();
        let chaldea_core::payload::Content::Blob { blob, .. } = &p.content else {
            panic!("a blob")
        };
        let sha = blob.sha256.clone();
        let mut e = raw_unknown(StreamId::Thread(t), &format!("blob:{t}"), p.content.clone());
        e.blobs = p.blob.into_iter().collect();
        srv.append(vec![e]).await;
        blobs.push((t, sha));
    }
    (tree, agent, blobs)
}

async fn threads(srv: &TestServer, token: &str) -> BTreeSet<ThreadId> {
    let r = srv
        .send(&srv.req("GET", "/api/threads").bearer(token))
        .await;
    assert_eq!(r.status, 200, "{r:?}");
    let body: ThreadsResponse = serde_json::from_slice(&r.body).unwrap();
    assert_eq!(&body.epoch, srv.store.store().epoch());
    body.threads.into_iter().map(|t| t.thread_id).collect()
}

async fn worktree_owners(srv: &TestServer, token: &str) -> BTreeSet<Option<ThreadId>> {
    let r = srv
        .send(&srv.req("GET", "/api/worktrees").bearer(token))
        .await;
    assert_eq!(r.status, 200, "{r:?}");
    let body: WorktreesResponse = serde_json::from_slice(&r.body).unwrap();
    assert_eq!(&body.epoch, srv.store.store().epoch());
    body.worktrees
        .into_iter()
        .map(|w| w.owner_thread_id)
        .collect()
}

async fn events_status(srv: &TestServer, token: &str, s: StreamId) -> u16 {
    srv.send(
        &srv.req("GET", &format!("/api/events?stream_id={s}"))
            .bearer(token),
    )
    .await
    .status
}

async fn blob_status(srv: &TestServer, token: &str, s: StreamId, sha: &str) -> u16 {
    srv.send(
        &srv.req("GET", &format!("/api/blobs/{sha}?stream_id={s}"))
            .bearer(token),
    )
    .await
    .status
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_reader_sees_all() {
    let srv = TestServer::start(Mounts::mvp()).await;
    let (tree, agent, blobs) = fixture(&srv).await;
    let all: BTreeSet<ThreadId> = tree.all().into_iter().collect();
    let mut owners: BTreeSet<Option<ThreadId>> = all.iter().map(|t| Some(*t)).collect();
    owners.insert(None);
    let owner = srv.token(TokenKind::Owner, None, None).await;
    let rescue = srv.token(TokenKind::Rescue, None, None).await;
    for (kind, tok) in [("owner", owner), ("rescue", rescue), ("agent", agent)] {
        assert_eq!(threads(&srv, &tok).await, all, "{kind}");
        assert_eq!(worktree_owners(&srv, &tok).await, owners, "{kind}");
        assert_eq!(events_status(&srv, &tok, StreamId::Host).await, 200);
        for (t, sha) in &blobs {
            assert_eq!(events_status(&srv, &tok, StreamId::Thread(*t)).await, 200);
            assert_eq!(
                blob_status(&srv, &tok, StreamId::Thread(*t), sha).await,
                200
            );
            // A stream that does not reference the blob: 404.
            if *t != tree.me {
                assert_eq!(
                    blob_status(&srv, &tok, StreamId::Thread(tree.me), sha).await,
                    404,
                    "{kind} {t}"
                );
            }
        }
    }
    srv.stop().await;
}

/// A thread snapshot carries its launch's worktree for every reader, an agent token included,
/// whoever owns the worktree now.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn snapshot_worktree_for_every_reader() {
    let srv = TestServer::start(Mounts::mvp()).await;
    let id = |n: u128| ThreadId::from_u128(0xC100 + n);
    let (parent, me, child, sibling) = (id(1), id(2), id(3), id(4));
    srv.append(vec![
        registered_under(parent, None),
        registered_under(me, Some(parent)),
        registered_under(child, Some(me)),
        registered_under(sibling, Some(parent)),
    ])
    .await;
    // `me`'s launch runs in a worktree the sibling owns now; the child's in its own.
    let foreign = worktree(1, Some(sibling));
    let own = worktree(2, Some(child));
    srv.append(vec![
        event(
            StreamId::Host,
            "wt:foreign",
            TypedEvent::WorktreeChanged(foreign.clone()),
        ),
        event(
            StreamId::Host,
            "wt:own",
            TypedEvent::WorktreeChanged(own.clone()),
        ),
    ])
    .await;
    let (lm, lc) = (LaunchId::from_u128(0xD101), LaunchId::from_u128(0xD102));
    srv.append(vec![
        reserved_in(me, lm, &foreign),
        started(me, lm),
        reserved_in(child, lc, &own),
        started(child, lc),
    ])
    .await;
    let agent = srv.token(TokenKind::Agent, Some(me), Some(lm)).await;
    let owner = srv.token(TokenKind::Owner, None, None).await;
    let rescue = srv.token(TokenKind::Rescue, None, None).await;
    for tok in [agent, owner, rescue] {
        assert_eq!(
            snapshot_worktree(&srv, &tok, me).await,
            Some(foreign.clone())
        );
        assert_eq!(
            snapshot_worktree(&srv, &tok, child).await,
            Some(own.clone())
        );
    }
    srv.stop().await;
}

fn reserved_in(t: ThreadId, l: LaunchId, w: &WorktreeChanged) -> chaldea_daemon::store::NewEvent {
    let mut e = reserved(t, l);
    if let TypedEvent::LaunchReserved(r) = &mut e.event {
        r.worktree_id = Some(w.worktree_id.clone());
    }
    e
}

/// The `worktree` of `t`'s thread snapshot as `token` reads it.
async fn snapshot_worktree(srv: &TestServer, token: &str, t: ThreadId) -> Option<WorktreeChanged> {
    let r = srv
        .send(
            &srv.req(
                "GET",
                &format!(
                    "/api/events?stream_id={}&after_seq=999999",
                    StreamId::Thread(t)
                ),
            )
            .bearer(token),
        )
        .await;
    assert_eq!(r.status, 200, "{r:?}");
    match serde_json::from_slice(&r.body).unwrap() {
        EventsResponse::Snapshot {
            snapshot: StreamSnapshot::Thread(s),
            ..
        } => s.worktree,
        other => panic!("a thread snapshot: {other:?}"),
    }
}

/// `docs/design/r2-role-tag.md` D2, D4: `GET /api/threads`' `live_named` holds the named
/// threads that are live (running, or exited without confirmed death, or with no launch),
/// not one exited with its death confirmed or closed, nor an unnamed one; an agent token
/// reads the same list as the owner.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_named_follows_liveness() {
    use chaldea_core::payload::{ThreadClosed, ThreadRegistered};
    use support::exited;

    let srv = TestServer::start(Mounts::mvp()).await;
    let id = |n: u128| ThreadId::from_u128(0xE000 + n);
    let (parent, me, running, unconfirmed, confirmed, closed, sibling) =
        (id(1), id(2), id(3), id(4), id(5), id(6), id(7));
    let named = |t: ThreadId, parent: ThreadId, name: Option<&str>| {
        let mut e = registered_under(t, Some(parent));
        if let TypedEvent::ThreadRegistered(ThreadRegistered { name: n, .. }) = &mut e.event {
            *n = name.map(|s| s.parse().unwrap());
        }
        e
    };
    srv.append(vec![
        registered_under(parent, None),
        named(me, parent, None),
        named(running, me, Some("running")),
        named(unconfirmed, me, Some("unconfirmed")),
        named(confirmed, me, Some("confirmed")),
        named(closed, me, Some("closed")),
        named(sibling, parent, Some("sibling")),
    ])
    .await;
    let launch = |n: u128| LaunchId::from_u128(0xF000 + n);
    let mut unconfirmed_exit = exited(unconfirmed, launch(4));
    if let TypedEvent::LaunchExited(x) = &mut unconfirmed_exit.event {
        x.death_confirmed = false;
    }
    for (t, n) in [(me, 2), (running, 3), (unconfirmed, 4), (confirmed, 5)] {
        srv.append(vec![reserved(t, launch(n)), started(t, launch(n))])
            .await;
    }
    srv.append(vec![unconfirmed_exit, exited(confirmed, launch(5))])
        .await;
    srv.append(vec![event(
        StreamId::Host,
        "close",
        TypedEvent::ThreadClosed(ThreadClosed {
            thread_id: closed,
            by: Actor::Human,
        }),
    )])
    .await;
    let owner = srv.token(TokenKind::Owner, None, None).await;
    let agent = srv.token(TokenKind::Agent, Some(me), Some(launch(2))).await;
    let live = |token: String| {
        let srv = &srv;
        async move {
            let r = srv
                .send(&srv.req("GET", "/api/threads").bearer(&token))
                .await;
            assert_eq!(r.status, 200, "{r:?}");
            let body: ThreadsResponse = serde_json::from_slice(&r.body).unwrap();
            body.live_named
        }
    };
    assert_eq!(live(owner).await, vec![running, unconfirmed, sibling]);
    assert_eq!(live(agent).await, vec![running, unconfirmed, sibling]);
    srv.stop().await;
}
