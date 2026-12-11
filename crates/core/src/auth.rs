//! Authorization policy (`docs/mvp-design.md` §2.5, `docs/design/http-surface.md` §2.5):
//! token kinds, actions, the action table, the command list, and the object-scope functions.
//!
//! Pure functions over ids the caller passes in; the daemon reads the stored objects in the
//! transaction that uses them and asks these functions.

use serde::{Deserialize, Serialize};

use crate::ids::{ThreadId, WorkspaceId};
use crate::payload::SurfaceScope;

/// The kind of a token (mvp §2.5 "Token kinds"); the store keeps it in `tokens.kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenKind {
    Owner,
    Agent,
    Rescue,
    Hook,
    Extension,
}

impl TokenKind {
    pub const ALL: [TokenKind; 5] = [
        TokenKind::Owner,
        TokenKind::Agent,
        TokenKind::Rescue,
        TokenKind::Hook,
        TokenKind::Extension,
    ];

    /// The public name, as stored and as serialized.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            TokenKind::Owner => "owner",
            TokenKind::Agent => "agent",
            TokenKind::Rescue => "rescue",
            TokenKind::Hook => "hook",
            TokenKind::Extension => "extension",
        }
    }
}

/// What a request does, for the action table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Action {
    ReadStream,
    ReadBlob,
    ReadThreadList,
    ReadWorktrees,
    ReadAdapters,
    ReadDoctor,
    Spawn,
    Send,
    Stop,
    Resume,
    Close,
    TaskSet,
    InputCancel,
    Key,
    Attach,
    Ready,
    InputResolve,
    MailboxSend,
    WorktreeRemove,
    PostEvents,
    SurfaceAction,
    DoctorRun,
}

impl Action {
    pub const ALL: [Action; 22] = [
        Action::ReadStream,
        Action::ReadBlob,
        Action::ReadThreadList,
        Action::ReadWorktrees,
        Action::ReadAdapters,
        Action::ReadDoctor,
        Action::Spawn,
        Action::Send,
        Action::Stop,
        Action::Resume,
        Action::Close,
        Action::TaskSet,
        Action::InputCancel,
        Action::Key,
        Action::Attach,
        Action::Ready,
        Action::InputResolve,
        Action::MailboxSend,
        Action::WorktreeRemove,
        Action::PostEvents,
        Action::SurfaceAction,
        Action::DoctorRun,
    ];
}

/// The objects a granted action may touch. The handler evaluates it against the object.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Grant {
    /// Any object.
    All,
    /// Mailbox send: the recipient is the token thread's parent or one of its children.
    ParentAndChildren,
    /// Worktree remove: the worktree's current owner is the token's thread, no flags.
    OwnWorktree,
    /// `POST /events`: the token's configured scope (PR 20).
    ExtensionScope,
    /// `surface_action`: the surface's scope contains the target (PR 20).
    SurfaceScopeContains,
}

/// The action table, mvp §2.5 "Actions" cell by cell; `None` refuses.
#[must_use]
pub fn grant(kind: TokenKind, action: Action) -> Option<Grant> {
    use Action as A;
    match kind {
        TokenKind::Owner => Some(match action {
            A::SurfaceAction => Grant::SurfaceScopeContains,
            _ => Grant::All,
        }),
        TokenKind::Agent => match action {
            A::ReadStream
            | A::ReadBlob
            | A::ReadThreadList
            | A::ReadWorktrees
            | A::ReadAdapters
            | A::Spawn
            | A::Send
            | A::Stop
            | A::Resume
            | A::Close
            | A::TaskSet
            | A::InputCancel
            | A::Ready
            | A::InputResolve => Some(Grant::All),
            A::MailboxSend => Some(Grant::ParentAndChildren),
            A::WorktreeRemove => Some(Grant::OwnWorktree),
            A::ReadDoctor
            | A::Key
            | A::Attach
            | A::PostEvents
            | A::SurfaceAction
            | A::DoctorRun => None,
        },
        TokenKind::Rescue => match action {
            A::ReadStream
            | A::ReadBlob
            | A::ReadThreadList
            | A::ReadWorktrees
            | A::ReadAdapters
            | A::ReadDoctor
            | A::PostEvents => Some(Grant::All),
            _ => None,
        },
        TokenKind::Extension => match action {
            A::PostEvents => Some(Grant::ExtensionScope),
            _ => None,
        },
        // The hook token's only route is `/hook`, which checks no action.
        TokenKind::Hook => None,
    }
}

/// One command of `POST /api/commands/{name}` with its fixed action and the PR that
/// implements it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommandSpec {
    /// The wire name (snake_case).
    pub name: &'static str,
    pub action: Action,
    pub owner_pr: u8,
}

/// The commands of mvp §2.4, each with its action from the start, so the guard decides
/// kind and action for every name before any handler exists.
pub static MVP_COMMANDS: &[CommandSpec] = &[
    CommandSpec {
        name: "spawn",
        action: Action::Spawn,
        owner_pr: 10,
    },
    CommandSpec {
        name: "resume",
        action: Action::Resume,
        owner_pr: 10,
    },
    CommandSpec {
        name: "send",
        action: Action::Send,
        owner_pr: 10,
    },
    CommandSpec {
        name: "ready",
        action: Action::Ready,
        owner_pr: 10,
    },
    CommandSpec {
        name: "key",
        action: Action::Key,
        owner_pr: 10,
    },
    CommandSpec {
        name: "stop",
        action: Action::Stop,
        owner_pr: 10,
    },
    CommandSpec {
        name: "close",
        action: Action::Close,
        owner_pr: 10,
    },
    CommandSpec {
        name: "input_resolve",
        action: Action::InputResolve,
        owner_pr: 10,
    },
    CommandSpec {
        name: "input_cancel",
        action: Action::InputCancel,
        owner_pr: 10,
    },
    CommandSpec {
        name: "task_set",
        action: Action::TaskSet,
        owner_pr: 16,
    },
    CommandSpec {
        name: "mailbox_send",
        action: Action::MailboxSend,
        owner_pr: 16,
    },
    CommandSpec {
        name: "worktree_remove",
        action: Action::WorktreeRemove,
        owner_pr: 16,
    },
    CommandSpec {
        name: "doctor_run",
        action: Action::DoctorRun,
        owner_pr: 21,
    },
    CommandSpec {
        name: "surface_action",
        action: Action::SurfaceAction,
        owner_pr: 20,
    },
];

/// The command named `name`, if it is one of [`MVP_COMMANDS`].
#[must_use]
pub fn command(name: &str) -> Option<&'static CommandSpec> {
    MVP_COMMANDS.iter().find(|c| c.name == name)
}

/// Whether a token whose thread is `me` may remove a worktree whose current owner is
/// `owner_thread_id` (`None`: the human owner) under `grant`.
#[must_use]
pub fn may_remove_worktree(
    me: Option<ThreadId>,
    grant: Grant,
    owner_thread_id: Option<ThreadId>,
) -> bool {
    match grant {
        Grant::All => true,
        Grant::OwnWorktree => me.is_some() && owner_thread_id == me,
        _ => false,
    }
}

/// Whether a stored surface with scope `surface` is in the caller's scope under `grant`:
/// `All` contains every scope; `ExtensionScope` contains what the token's configured scope
/// (`configured`, PR 20; `None` until then) contains: `Host` every scope, `Workspace` that
/// workspace and its threads, `Thread` that thread. `workspace_of` gives a thread's
/// workspace.
pub fn surface_in_scope(
    grant: Grant,
    configured: Option<&SurfaceScope>,
    surface: &SurfaceScope,
    workspace_of: impl Fn(ThreadId) -> Option<WorkspaceId>,
) -> bool {
    match grant {
        Grant::All => true,
        Grant::ExtensionScope => {
            configured.is_some_and(|c| scope_contains(c, surface, workspace_of))
        }
        _ => false,
    }
}

fn scope_contains(
    outer: &SurfaceScope,
    inner: &SurfaceScope,
    workspace_of: impl Fn(ThreadId) -> Option<WorkspaceId>,
) -> bool {
    match (outer, inner) {
        (SurfaceScope::Host, _) => true,
        (
            SurfaceScope::Workspace { workspace_id: w },
            SurfaceScope::Workspace { workspace_id: v },
        ) => w == v,
        (SurfaceScope::Workspace { workspace_id: w }, SurfaceScope::Thread { thread_id }) => {
            workspace_of(*thread_id).as_ref() == Some(w)
        }
        (SurfaceScope::Thread { thread_id: a }, SurfaceScope::Thread { thread_id: b }) => a == b,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;

    fn t(n: u128) -> ThreadId {
        ThreadId::from_u128(n)
    }

    /// mvp §2.5 "Actions", transcribed again: (action, owner, agent, rescue, extension, hook).
    #[test]
    fn grant_table_matches_mvp() {
        use Action as A;
        use Grant as G;
        let all = Some(G::All);
        let table: &[(Action, [Option<Grant>; 5])] = &[
            (A::ReadStream, [all, all, all, None, None]),
            (A::ReadBlob, [all, all, all, None, None]),
            (A::ReadThreadList, [all, all, all, None, None]),
            (A::ReadWorktrees, [all, all, all, None, None]),
            (A::ReadAdapters, [all, all, all, None, None]),
            (A::ReadDoctor, [all, None, all, None, None]),
            (A::Spawn, [all, all, None, None, None]),
            (A::Send, [all, all, None, None, None]),
            (A::Stop, [all, all, None, None, None]),
            (A::Resume, [all, all, None, None, None]),
            (A::Close, [all, all, None, None, None]),
            (A::TaskSet, [all, all, None, None, None]),
            (A::InputCancel, [all, all, None, None, None]),
            (A::Key, [all, None, None, None, None]),
            (A::Attach, [all, None, None, None, None]),
            (A::Ready, [all, all, None, None, None]),
            (A::InputResolve, [all, all, None, None, None]),
            (
                A::MailboxSend,
                [all, Some(G::ParentAndChildren), None, None, None],
            ),
            (
                A::WorktreeRemove,
                [all, Some(G::OwnWorktree), None, None, None],
            ),
            (
                A::PostEvents,
                [all, None, all, Some(G::ExtensionScope), None],
            ),
            (
                A::SurfaceAction,
                [Some(G::SurfaceScopeContains), None, None, None, None],
            ),
            (A::DoctorRun, [all, None, None, None, None]),
        ];
        let kinds = [
            TokenKind::Owner,
            TokenKind::Agent,
            TokenKind::Rescue,
            TokenKind::Extension,
            TokenKind::Hook,
        ];
        assert_eq!(table.len(), Action::ALL.len());
        let listed: BTreeSet<Action> = table.iter().map(|r| r.0).collect();
        assert_eq!(listed, Action::ALL.into_iter().collect());
        for (action, cells) in table {
            for (kind, want) in kinds.iter().zip(cells) {
                assert_eq!(grant(*kind, *action), *want, "{kind:?} × {action:?}");
            }
        }
    }

    #[test]
    fn mvp_commands_match() {
        use Action as A;
        let want: &[(&str, Action, u8)] = &[
            ("spawn", A::Spawn, 10),
            ("resume", A::Resume, 10),
            ("send", A::Send, 10),
            ("ready", A::Ready, 10),
            ("key", A::Key, 10),
            ("stop", A::Stop, 10),
            ("close", A::Close, 10),
            ("input_resolve", A::InputResolve, 10),
            ("input_cancel", A::InputCancel, 10),
            ("task_set", A::TaskSet, 16),
            ("mailbox_send", A::MailboxSend, 16),
            ("worktree_remove", A::WorktreeRemove, 16),
            ("doctor_run", A::DoctorRun, 21),
            ("surface_action", A::SurfaceAction, 20),
        ];
        let got: Vec<(&str, Action, u8)> = MVP_COMMANDS
            .iter()
            .map(|c| (c.name, c.action, c.owner_pr))
            .collect();
        assert_eq!(got, want);
        assert!(command("open").is_none());
        assert_eq!(command("key").map(|c| c.action), Some(A::Key));
    }

    #[test]
    fn token_kind_names() {
        for k in TokenKind::ALL {
            assert_eq!(serde_json::to_value(k).unwrap(), k.as_str());
        }
    }

    #[test]
    fn own_worktree_only() {
        let (a, b) = (t(1), t(2));
        // A-owned: allowed. B-owned (B a child of A): refused. After B's close the owner
        // passes to A: allowed.
        assert!(may_remove_worktree(Some(a), Grant::OwnWorktree, Some(a)));
        assert!(!may_remove_worktree(Some(a), Grant::OwnWorktree, Some(b)));
        assert!(may_remove_worktree(Some(a), Grant::OwnWorktree, Some(a)));
        // Human-owned, or no thread: refused; the owner grant removes anything.
        assert!(!may_remove_worktree(Some(a), Grant::OwnWorktree, None));
        assert!(!may_remove_worktree(None, Grant::OwnWorktree, None));
        assert!(may_remove_worktree(None, Grant::All, Some(b)));
        assert!(!may_remove_worktree(
            Some(a),
            Grant::ParentAndChildren,
            Some(a)
        ));
    }

    #[test]
    fn surface_scopes() {
        let w = WorkspaceId::from("w1");
        let other = WorkspaceId::from("w2");
        let ws = |t: ThreadId| (t == ThreadId::from_u128(1)).then(|| WorkspaceId::from("w1"));
        let host = SurfaceScope::Host;
        let wsp = SurfaceScope::Workspace {
            workspace_id: w.clone(),
        };
        let th1 = SurfaceScope::Thread { thread_id: t(1) };
        let th2 = SurfaceScope::Thread { thread_id: t(2) };
        for s in [&host, &wsp, &th1] {
            assert!(surface_in_scope(Grant::All, None, s, ws));
            assert!(!surface_in_scope(Grant::ExtensionScope, None, s, ws));
            assert!(surface_in_scope(Grant::ExtensionScope, Some(&host), s, ws));
            assert!(!surface_in_scope(Grant::OwnWorktree, Some(&host), s, ws));
        }
        assert!(surface_in_scope(
            Grant::ExtensionScope,
            Some(&wsp),
            &th1,
            ws
        ));
        assert!(!surface_in_scope(
            Grant::ExtensionScope,
            Some(&wsp),
            &th2,
            ws
        ));
        assert!(!surface_in_scope(
            Grant::ExtensionScope,
            Some(&wsp),
            &host,
            ws
        ));
        let other_ws = SurfaceScope::Workspace {
            workspace_id: other,
        };
        assert!(!surface_in_scope(
            Grant::ExtensionScope,
            Some(&wsp),
            &other_ws,
            ws
        ));
        assert!(surface_in_scope(
            Grant::ExtensionScope,
            Some(&th1),
            &th1,
            ws
        ));
        assert!(!surface_in_scope(
            Grant::ExtensionScope,
            Some(&th1),
            &th2,
            ws
        ));
    }
}
