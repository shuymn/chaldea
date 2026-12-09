//! `chaldea hook-emit-agy` (`docs/design/a1-agy-adapter.md` D2, D8): the origin check that
//! runs before any connection, and the filter of tool rounds. agy runs one global hook entry
//! for every `agy`, so only a hook of an agy launch this daemon started may be posted.

use std::ffi::OsStr;

use chaldea_core::launch::parse_agy_gate;
use chaldea_pty_runtime::process::{Lookup, ProcessEntry};
use serde_json::Value;

use super::Body;

/// Whether the hook comes from an agy launch of the daemon named by `gate`
/// (`CHALDEA_AGY_GATE`, `<pid>:<start time>`): the parent D of `me`'s grandparent (emitter →
/// hook shell S → agy A → D) is the gate's process, pid and start time. No image name is
/// read: the chain's positions decide. After the walk S and A are read again, and either
/// one's parent having changed between the reads fails (six lookups in all); a link that is
/// gone, unreadable, at the root, or newer than its child, and an unset or malformed gate,
/// fail.
pub(crate) fn origin_ok(
    gate: Option<&OsStr>,
    me: u32,
    lookup: &mut dyn FnMut(u32) -> Lookup,
) -> bool {
    let Some((pid, start)) = gate.and_then(OsStr::to_str).and_then(parse_agy_gate) else {
        return false;
    };
    let Lookup::Live(emitter) = lookup(me) else {
        return false;
    };
    let Some(shell) = parent(&emitter, lookup) else {
        return false;
    };
    let Some(agy) = parent(&shell, lookup) else {
        return false;
    };
    let Some(daemon) = parent(&agy, lookup) else {
        return false;
    };
    daemon.identity.pid == pid
        && daemon.identity.start_time == start
        && unchanged(&shell, lookup)
        && unchanged(&agy, lookup)
}

/// Whether `entry`'s process, read again, is the same process with the same parent.
fn unchanged(entry: &ProcessEntry, lookup: &mut dyn FnMut(u32) -> Lookup) -> bool {
    matches!(lookup(entry.identity.pid), Lookup::Live(now)
        if now.identity.start_time == entry.identity.start_time && now.ppid == entry.ppid)
}

/// The live parent of `child`, when it is not newer than `child`.
fn parent(child: &ProcessEntry, lookup: &mut dyn FnMut(u32) -> Lookup) -> Option<ProcessEntry> {
    let ppid = child.ppid;
    if ppid == 0 || ppid == child.identity.pid {
        return None;
    }
    let Lookup::Live(p) = lookup(ppid) else {
        return None;
    };
    let started = |e: &ProcessEntry| e.identity.start_time.parse::<u64>().ok();
    let older = matches!((started(&p), started(child)), (Some(a), Some(b)) if a <= b);
    (p.identity.pid == ppid && older).then_some(p)
}

/// Whether `body` is a tool round, which is not posted (D8): an untruncated body that parses
/// as a whole as a JSON object whose `hookEventName` is `PreInvocation`, whose
/// `conversationId` is a non-empty string, and whose `invocationNum` is a positive integer (a
/// repeated key counts with its last value, as the daemon reads it). Any other body is posted,
/// so the daemon records it: one it cannot expand (invalid UTF-8, a lone surrogate escape),
/// and any JSON value that is not an object included.
pub(crate) fn skips(body: &Body) -> bool {
    if body.truncated {
        return false;
    }
    let Ok(Value::Object(m)) = serde_json::from_slice::<Value>(&body.bytes) else {
        return false;
    };
    m.get("hookEventName").and_then(Value::as_str) == Some("PreInvocation")
        && m.get("conversationId")
            .and_then(Value::as_str)
            .is_some_and(|c| !c.is_empty())
        && m.get("invocationNum")
            .and_then(Value::as_u64)
            .is_some_and(|n| n >= 1)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use chaldea_pty_runtime::ProcessIdentity;

    use super::*;

    const DAEMON: (u32, &str) = (100, "1000");
    const GATE: &str = "100:1000";

    fn live(pid: u32, start: &str, ppid: u32, name: &str) -> (u32, Lookup) {
        (
            pid,
            Lookup::Live(ProcessEntry {
                identity: ProcessIdentity {
                    pid,
                    start_time: start.to_owned(),
                    group: String::new(),
                },
                ppid,
                name: name.to_owned(),
            }),
        )
    }

    /// The table of a hook of an agy launch: daemon 100 → agy 200 → sh 300 → emitter 400.
    fn launch() -> HashMap<u32, Lookup> {
        HashMap::from([
            live(DAEMON.0, DAEMON.1, 1, "chaldea"),
            live(200, "2000", DAEMON.0, "agy"),
            live(300, "3000", 200, "sh"),
            live(400, "4000", 300, "chaldea"),
            live(1, "1", 0, "launchd"),
        ])
    }

    /// The decision over `table` and the number of lookups it made.
    fn check(gate: Option<&str>, table: &HashMap<u32, Lookup>) -> (bool, usize) {
        let mut n = 0;
        let ok = origin_ok(gate.map(OsStr::new), 400, &mut |pid| {
            n += 1;
            table.get(&pid).cloned().unwrap_or(Lookup::Gone)
        });
        (ok, n)
    }

    /// A launch-shaped chain passes in six lookups: the walk, then S and A again.
    #[test]
    fn launch_chain_passes() {
        assert_eq!(check(Some(GATE), &launch()), (true, 6));
    }

    /// S or A reparented between its first read and the re-read after the walk: the walk's
    /// samples alone would pass, the re-read fails.
    #[test]
    fn reparented_between_reads() {
        for (pid, start, name) in [(300, "3000", "sh"), (200, "2000", "agy")] {
            let table = launch();
            let mut seen = 0;
            let ok = origin_ok(Some(OsStr::new(GATE)), 400, &mut |p| {
                if p == pid {
                    seen += 1;
                    if seen > 1 {
                        return live(pid, start, 1, name).1;
                    }
                }
                table.get(&p).cloned().unwrap_or(Lookup::Gone)
            });
            assert!(!ok, "{name} reparented");
            assert_eq!(seen, 2, "{name} read twice");
        }
    }

    /// An unset or malformed gate, a nested agy (its D is the outer agy, not the daemon), a
    /// start-time mismatch, an extra wrapper between agy and the shell, an unreadable, gone,
    /// reparented, or newer link: nothing passes.
    #[test]
    fn broken_chains_fail() {
        assert_eq!(check(None, &launch()), (false, 0));
        for gate in ["", "100", "100:", "x:1000", "0:1000"] {
            assert_eq!(check(Some(gate), &launch()), (false, 0), "{gate:?}");
        }
        assert!(!check(Some("100:1001"), &launch()).0, "start time");
        assert!(!check(Some("101:1000"), &launch()).0, "pid");

        // Nested: daemon → outer agy 200 → sh 210 → inner agy 220 → sh 300 → emitter.
        let mut nested = launch();
        nested.extend([
            live(210, "2100", 200, "sh"),
            live(220, "2200", 210, "agy"),
            live(300, "3000", 220, "sh"),
        ]);
        assert!(!check(Some(GATE), &nested).0, "nested");
        // A renamed nested agy changes nothing: the chain is positional.
        nested.extend([live(220, "2200", 210, "node")]);
        assert!(!check(Some(GATE), &nested).0, "renamed nested");

        // A wrapper W between agy and the shell.
        let mut wrapped = launch();
        wrapped.extend([
            live(250, "2500", 200, "wrapper"),
            live(300, "3000", 250, "sh"),
        ]);
        assert!(!check(Some(GATE), &wrapped).0, "wrapper");

        // Names decide nothing: the hook shell reads as `bash` on macOS.
        let mut bash = launch();
        bash.extend([live(300, "3000", 200, "bash")]);
        assert!(check(Some(GATE), &bash).0, "shell name");

        for pid in [400, 300, 200, DAEMON.0] {
            let mut unreadable = launch();
            unreadable.insert(pid, Lookup::Unreadable);
            assert!(!check(Some(GATE), &unreadable).0, "unreadable {pid}");
            let mut gone = launch();
            gone.remove(&pid);
            assert!(!check(Some(GATE), &gone).0, "gone {pid}");
        }

        // The shell exited: the emitter was reparented to launchd.
        let mut orphan = launch();
        orphan.extend([live(400, "4000", 1, "chaldea")]);
        assert!(!check(Some(GATE), &orphan).0, "reparented emitter");
        // agy exited: the shell was reparented to launchd, whose parent is the root.
        let mut orphan = launch();
        orphan.extend([live(300, "3000", 1, "sh")]);
        assert!(!check(Some(GATE), &orphan).0, "reparented shell");

        // A pid a later process took: the parent is newer than its child.
        for (pid, start, ppid, name) in [
            (300, "4001", 200, "sh"),
            (200, "3001", DAEMON.0, "agy"),
            (DAEMON.0, "2001", 1, "chaldea"),
        ] {
            let mut reused = launch();
            reused.extend([live(pid, start, ppid, name)]);
            assert!(!check(Some(GATE), &reused).0, "newer {pid}");
        }
        let mut unparsed = launch();
        unparsed.extend([live(300, "soon", 200, "sh")]);
        assert!(!check(Some(GATE), &unparsed).0, "unparsed start");
    }

    fn body(text: &str) -> Body {
        Body {
            bytes: text.as_bytes().to_vec(),
            truncated: false,
        }
    }

    /// Only a complete tool round is skipped; every other shape is posted.
    #[test]
    fn filter() {
        let round = r#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":1,"transcriptPath":"/work/t","x":[1,{"y":null}]}"#;
        assert!(skips(&body(round)));
        assert!(skips(&body(
            r#"{"invocationNum":12,"conversationId":"c","hookEventName":"PreInvocation"}"#
        )));
        assert!(skips(&body(
            r#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":0,"invocationNum":3}"#
        )));
        let mut truncated = body(round);
        truncated.truncated = true;
        assert!(!skips(&truncated));
        for sent in [
            r#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":0}"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":-1}"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":1.5}"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":1.0}"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":"1"}"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":null}"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"c"}"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"","invocationNum":1}"#,
            r#"{"hookEventName":"PreInvocation","invocationNum":1}"#,
            r#"{"hookEventName":"PreInvocation","conversationId":7,"invocationNum":1}"#,
            r#"{"conversationId":"c","invocationNum":1}"#,
            r#"{"hookEventName":"Stop","conversationId":"c","invocationNum":1}"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":1} x"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":1"#,
            r#"[1]"#,
            "",
            r#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":1,"x":"\uD800"}"#,
            r#"["PreInvocation","c",1]"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":1,"invocationNum":0}"#,
            r#"{"hookEventName":"PreInvocation","conversationId":"c","invocationNum":1,"conversationId":""}"#,
        ] {
            assert!(!skips(&body(sent)), "{sent}");
        }
        let invalid = Body {
            bytes: b"{\"hookEventName\":\"PreInvocation\",\"conversationId\":\"c\",\"invocationNum\":1,\"x\":\"\xff\"}".to_vec(),
            truncated: false,
        };
        assert!(!skips(&invalid));
    }
}
