//! Background subagents' tool hooks after a `Stop` (C1 D19, send §2.4).

use std::sync::Arc;
use std::time::{Duration, Instant};

use chaldea_core::adapter::HostOs;
use chaldea_core::ids::{Agent, ApprovalId};
use chaldea_core::input::InputState;
use chaldea_core::state::TurnState;
use serde_json::{Value, json};

use super::claude::{bound, claude_rig, fixture, own, post};
use super::evidence::{advance, count};
use super::flow::parts;
use super::turn_order::turn;
use super::{Live, SRig};
use crate::hook::{IntakeGuard, IntakeProbe, TurnMark};
use crate::supervisor::send::probe::SupervisorProbe;
use crate::supervisor::send::{Candidate, SETTLE, TurnLog};

const STEP: Duration = Duration::from_millis(300);

/// A bound Claude launch through `ClaudeDecoder`, the clock stopped.
async fn settle_rig() -> (SRig, Live) {
    let rig = claude_rig().await;
    let live = bound(&rig).await;
    rig.clock.stop();
    (rig, live)
}

/// Posts the captured hook `<case>/<file>` as `live`'s.
async fn hook(rig: &SRig, live: &Live, case: &str, file: &str) {
    post(rig, live, &own(rig, live, &fixture(case, file))).await;
}

/// Posts the captured hook `<case>/<file>` with `edit` applied to its body; returns the body.
async fn hook_edited(
    rig: &SRig,
    live: &Live,
    case: &str,
    file: &str,
    edit: impl FnOnce(&mut Value),
) -> Value {
    let mut f = fixture(case, file);
    edit(&mut f.json);
    post(rig, live, &own(rig, live, &f)).await;
    f.json
}

/// The captured turn of `background-subagent` up to its `Stop`: its start, the Agent call's
/// `PreToolUse` and `PostToolUse`, and the `Stop`.
async fn main_turn(rig: &SRig, live: &Live) {
    for f in [
        "UserPromptSubmit-1",
        "PreToolUse-1",
        "PostToolUse-1",
        "Stop-1",
    ] {
        hook(rig, live, "background-subagent", f).await;
    }
    assert_eq!(turn(rig, live), TurnState::Unknown);
}

/// C1-15: the captured `Stop` followed by the subagent's `PreToolUse` and `PostToolUse`
/// (each committed `STEP` apart) settles `SETTLE` after the `Stop`'s commit, not before; a
/// queued send is then written.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn settles_past_subagent_tool_hooks() {
    let (rig, live) = settle_rig().await;
    main_turn(&rig, &live).await;
    let stop_ordinal = rig.next_ordinal(&live) - 1;
    advance(&rig, &live, STEP).await;
    hook(&rig, &live, "background-subagent", "PreToolUse-2").await;
    advance(&rig, &live, STEP).await;
    hook(&rig, &live, "background-subagent", "PostToolUse-2").await;
    assert_eq!(rig.next_ordinal(&live) - 1, stop_ordinal + 2);
    let log = rig.sl(&live).state().log.clone();
    let tail: Vec<_> = log.0.values().rev().take(3).collect();
    assert_eq!(tail[0].0, TurnMark::Aside);
    assert_eq!(tail[1].0, TurnMark::Aside);
    assert!(matches!(tail[2].0, TurnMark::End { settle: true, .. }));
    assert!(tail[2].1 < tail[1].1 && tail[1].1 < tail[0].1);
    advance(&rig, &live, SETTLE - STEP * 2 - Duration::from_millis(1)).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    assert_eq!(turn(&rig, &live), TurnState::Unknown);
    advance(&rig, &live, Duration::from_millis(1)).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 1);
    assert_eq!(turn(&rig, &live), TurnState::Idle);
    let key = chaldea_core::ids::IdempotencyKey(format!("settle:{}:{stop_ordinal}", live.l));
    let t = chaldea_core::ids::StreamId::Thread(live.t);
    let keyed = rig.srv.store.read(move |r| r.event_by_key(t, &key));
    assert!(keyed.is_some(), "no settle keyed by the Stop's ordinal");
    let id = rig.send(&live, "pong").await;
    rig.until_input(id, InputState::Sent).await;
    assert_eq!(
        live.child.writes(),
        parts(Agent::Claude, HostOs::Macos, "pong")
    );
    rig.stop().await;
}

/// AC4: a main-session tool hook received after the `Stop`, alone or between subagent tool
/// hooks, keeps the settle from completing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn main_tool_hook_blocks_settle() {
    let (rig, live) = settle_rig().await;
    main_turn(&rig, &live).await;
    hook(&rig, &live, "background-subagent", "PreToolUse-1").await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    rig.stop().await;

    let (rig, live) = settle_rig().await;
    main_turn(&rig, &live).await;
    hook(&rig, &live, "background-subagent", "PreToolUse-2").await;
    hook(&rig, &live, "background-subagent", "PostToolUse-1").await;
    hook(&rig, &live, "background-subagent", "PostToolUse-2").await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    assert_eq!(turn(&rig, &live), TurnState::Unknown);
    rig.stop().await;
}

/// A later intake still unfinished, then finished without a mark (a gap), keeps the settle
/// from completing over a subagent tool hook (interior gaps: `candidate_over_aside`).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unfinished_intake_and_gap_block_settle() {
    let (rig, live) = settle_rig().await;
    main_turn(&rig, &live).await;
    hook(&rig, &live, "background-subagent", "PreToolUse-2").await;
    let p: Arc<dyn IntakeProbe> = Arc::new(SupervisorProbe {
        side: rig.sup.send.clone(),
    });
    let ord = rig.next_ordinal(&live);
    let g = IntakeGuard::new(p.clone(), live.l, ord);
    let _ = p.facts(live.l, ord, Instant::now() + Duration::from_secs(10), &g);
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    drop(g);
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    assert_eq!(turn(&rig, &live), TurnState::Unknown);
    rig.stop().await;
}

/// C1 D19 eligibility: a subagent `PreToolUse` or `PostToolUse` that does not decode
/// (`schema_mismatch`), an unregistered hook with an `agent_id`, tool hooks whose `agent_id`
/// is null, empty, or not a string, and a `Stop` with an `agent_id` each keep the settle from
/// completing; a `Stop` with an `agent_id` also ends no turn.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ineligible_hooks_block_settle() {
    fn no_input(j: &mut Value) {
        j.as_object_mut().unwrap().remove("tool_input");
    }
    fn unregistered(j: &mut Value) {
        j["hook_event_name"] = json!("Notification");
    }
    fn null_id(j: &mut Value) {
        j["agent_id"] = Value::Null;
    }
    fn empty_id(j: &mut Value) {
        j["agent_id"] = json!("");
    }
    fn number_id(j: &mut Value) {
        j["agent_id"] = json!(7);
    }
    fn subagent_id(j: &mut Value) {
        j["agent_id"] = json!("a73c738cf67016889");
    }
    type Edit = fn(&mut Value);
    let edits: [(&str, Edit); 7] = [
        ("PreToolUse-2", no_input),
        ("PostToolUse-2", no_input),
        ("Stop-1", subagent_id),
        ("PreToolUse-2", unregistered),
        ("PreToolUse-2", null_id),
        ("PostToolUse-2", empty_id),
        ("PostToolUse-2", number_id),
    ];
    for (file, edit) in edits {
        let (rig, live) = settle_rig().await;
        main_turn(&rig, &live).await;
        let body = hook_edited(&rig, &live, "background-subagent", file, edit).await;
        advance(&rig, &live, SETTLE).await;
        assert_eq!(count(&rig, &live, "stop_settled"), 0, "{file}: {body}");
        rig.stop().await;
    }

    let (rig, live) = settle_rig().await;
    hook(&rig, &live, "background-subagent", "UserPromptSubmit-1").await;
    hook_edited(&rig, &live, "background-subagent", "Stop-1", subagent_id).await;
    assert_eq!(turn(&rig, &live), TurnState::Running);
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    rig.stop().await;
}

/// A subagent's permission dialog after the main `Stop` (2.1.331 `subagent`): the card puts
/// the turn `awaiting_approval` and its `PostToolUse` resolves it `ran` (`running`); no
/// settle, and a queued send writes no byte throughout.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn subagent_card_blocks_send() {
    let (rig, live) = settle_rig().await;
    for f in [
        "UserPromptSubmit-1",
        "PreToolUse-1",
        "PostToolUse-1",
        "Stop-1",
    ] {
        hook(&rig, &live, "subagent", f).await;
    }
    hook(&rig, &live, "subagent", "PreToolUse-2").await;
    let card = own(&rig, &live, &fixture("subagent", "PermissionRequest-1"));
    post(&rig, &live, &card).await;
    assert_eq!(turn(&rig, &live), TurnState::AwaitingApproval);
    let before = live.child.input().len();
    let id = rig.send(&live, "pong").await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    assert_eq!(rig.input(id).state, InputState::Queued);
    assert_eq!(live.child.input().len(), before, "no byte");
    hook(&rig, &live, "subagent", "PostToolUse-2").await;
    assert_eq!(
        super::human::outcome(&rig, ApprovalId(card.emit)),
        Some(chaldea_core::payload::ApprovalOutcome::Ran)
    );
    {
        let sl = rig.sl(&live);
        let st = sl.state();
        assert_eq!(
            st.log.0.values().next_back().unwrap().0,
            TurnMark::Resolved {
                approval_id: ApprovalId(card.emit)
            }
        );
        assert!(st.cards.is_empty(), "{:?}", st.cards);
    }
    assert_eq!(turn(&rig, &live), TurnState::Running);
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 0);
    assert_eq!(rig.input(id).state, InputState::Queued);
    assert_eq!(live.child.input().len(), before, "no byte");
    rig.stop().await;
}

/// C1-15 (`send-during-subagent`): after the settle, a prompt sent while the subagent runs
/// is written once and acked by its captured `UserPromptSubmit`; its own `Stop`, followed by
/// the subagent's tool hooks, settles again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn send_during_subagent() {
    let (rig, live) = settle_rig().await;
    hook(&rig, &live, "background-subagent", "UserPromptSubmit-1").await;
    for f in ["Stop-1", "PreToolUse-1", "PostToolUse-1"] {
        hook(&rig, &live, "send-during-subagent", f).await;
    }
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 1);
    let sent = "Reply with exactly the word pong.";
    let id = rig.send(&live, sent).await;
    rig.until_input(id, InputState::Sent).await;
    hook(&rig, &live, "send-during-subagent", "UserPromptSubmit-1").await;
    assert_eq!(rig.input(id).state, InputState::Acked);
    for f in ["PreToolUse-2", "PostToolUse-2", "Stop-2"] {
        hook(&rig, &live, "send-during-subagent", f).await;
    }
    advance(&rig, &live, STEP).await;
    hook(&rig, &live, "send-during-subagent", "PreToolUse-3").await;
    advance(&rig, &live, SETTLE - STEP).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 2);
    assert_eq!(turn(&rig, &live), TurnState::Idle);
    assert_eq!(
        live.child.writes(),
        parts(Agent::Claude, HostOs::Macos, sent)
    );
    rig.stop().await;
}

/// Control (`subagent-idle-completion`): the `Stop` settles,
/// the subagent's hooks change nothing, and its completion starts a turn that acks no input
/// and settles after its `Stop`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn idle_completion() {
    let (rig, live) = settle_rig().await;
    hook(&rig, &live, "background-subagent", "UserPromptSubmit-1").await;
    hook(&rig, &live, "subagent-idle-completion", "Stop-1").await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 1);
    hook(&rig, &live, "subagent-idle-completion", "PreToolUse-1").await;
    hook(&rig, &live, "subagent-idle-completion", "PostToolUse-1").await;
    assert_eq!(turn(&rig, &live), TurnState::Idle);
    hook(
        &rig,
        &live,
        "subagent-idle-completion",
        "UserPromptSubmit-1",
    )
    .await;
    assert_eq!(turn(&rig, &live), TurnState::Running);
    let m = rig.of_kind(live.t, "user_message");
    assert!(m.last().unwrap()["input_id"].is_null());
    hook(&rig, &live, "subagent-idle-completion", "Stop-2").await;
    advance(&rig, &live, SETTLE).await;
    assert_eq!(count(&rig, &live, "stop_settled"), 2);
    assert_eq!(turn(&rig, &live), TurnState::Idle);
    rig.stop().await;
}

/// `TurnLog::candidate` over `Aside` entries: the `End` below them is the candidate only
/// when every ordinal above it up to `latest` is `Aside` and none is above `latest`.
#[test]
fn candidate_over_aside() {
    let t0 = Instant::now();
    let at = |k: u64| t0 + Duration::from_millis(k);
    let end = TurnMark::End {
        settle: true,
        turn: None,
    };
    let log = |marks: &[(u64, TurnMark)]| {
        let mut l = TurnLog::default();
        for (o, m) in marks {
            l.insert(*o, m.clone(), at(*o));
        }
        l
    };
    let found = |o: u64| {
        Some(Candidate {
            ordinal: o,
            at: at(o),
            anchor: None,
        })
    };
    let s = TurnMark::Start {
        turn: None,
        anchor: None,
    };
    let a = TurnMark::Aside;
    assert_eq!(
        log(&[(1, s.clone()), (2, end.clone())]).candidate(2),
        found(2)
    );
    assert_eq!(
        log(&[
            (1, s.clone()),
            (2, end.clone()),
            (3, a.clone()),
            (4, a.clone())
        ])
        .candidate(4),
        found(2)
    );
    assert_eq!(
        log(&[
            (1, s.clone()),
            (2, end.clone()),
            (3, a.clone()),
            (4, TurnMark::Other)
        ])
        .candidate(4),
        None
    );
    let card = TurnMark::Card {
        approval_id: ApprovalId(uuid::Uuid::nil()),
        human_at: None,
    };
    assert_eq!(
        log(&[(1, s.clone()), (2, end.clone()), (3, a.clone()), (4, card)]).candidate(4),
        None
    );
    // Interior and trailing gaps.
    assert_eq!(
        log(&[(1, s.clone()), (2, end.clone()), (4, a.clone())]).candidate(4),
        None
    );
    assert_eq!(
        log(&[(1, s.clone()), (2, end.clone()), (3, a.clone())]).candidate(4),
        None
    );
    // An entry above `latest`, and the end itself above it.
    assert_eq!(
        log(&[(1, s.clone()), (2, end.clone()), (3, a.clone())]).candidate(2),
        None
    );
    assert_eq!(log(&[(1, s.clone()), (2, end)]).candidate(1), None);
    // Asides alone, and asides over an end that may not settle.
    assert_eq!(log(&[(1, s.clone()), (2, a.clone())]).candidate(2), None);
    let no = TurnMark::End {
        settle: false,
        turn: None,
    };
    assert_eq!(log(&[(1, s), (2, no), (3, a)]).candidate(3), None);
}

/// C1 D19 eligibility in the decoder: only a `PreToolUse` or `PostToolUse` whose `agent_id`
/// is a non-empty string is a subagent's tool hook; a `Stop` with one reads `Other`.
#[test]
fn subagent_tool_needs_a_string_id() {
    use crate::supervisor::send::HookFact;
    use crate::supervisor::send::claude::{ClaudeDecoder, subagent_tool};
    let tool = |id: Option<Value>| {
        let mut j = json!({ "tool_name": "Bash", "tool_input": {} });
        if let Some(id) = id {
            j["agent_id"] = id;
        }
        j
    };
    for event in ["PreToolUse", "PostToolUse"] {
        assert!(subagent_tool(event, &tool(Some(json!("a1")))), "{event}");
        for id in [
            None,
            Some(Value::Null),
            Some(json!("")),
            Some(json!(7)),
            Some(json!(["a1"])),
        ] {
            assert!(!subagent_tool(event, &tool(id.clone())), "{event} {id:?}");
        }
    }
    for event in [
        "Stop",
        "PermissionRequest",
        "UserPromptSubmit",
        "SessionStart",
        "Notification",
    ] {
        assert!(!subagent_tool(event, &tool(Some(json!("a1")))), "{event}");
    }
    let d = ClaudeDecoder::default();
    assert_eq!(
        d.read("Stop", &json!({ "agent_id": "a1" })).0,
        HookFact::Other
    );
    assert_eq!(d.read("Stop", &json!({ "agent_id": "" })).0, HookFact::Stop);
    assert_eq!(
        d.read("Stop", &json!({ "agent_id": null })).0,
        HookFact::Stop
    );
}
