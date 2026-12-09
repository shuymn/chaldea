//! `echo`: enables bracketed paste and, once that write and its flush succeed, reports
//! `bracketed_paste_on`; then it reports every stdin
//! chunk as hex; with `--validate-input <n>` it reads exactly `n` bytes instead and reports
//! whether byte `i` is `b'a' + (i % 26)`.
//!
//! With `--emitter <path>` (`docs/design/hook-ingest.md` §2.14) it also runs the emitter as a
//! CLI's hooks do: a `SessionStart` at start (session `--session-id`, else a random UUID),
//! then a `UserPromptSubmit` per input line (split at CR or LF, bracketed-paste markers
//! removed, empty lines skipped) with the line as `prompt`. `--nested` first starts a nested
//! FakeCli (`echo --nested-child`, this binary, inheriting the environment and the
//! arguments of `inherited_args`), which emits a `SessionStart` of another session before
//! and after this process's own.
//!
//! The order is a handshake of exact lines, each counted only with its LF or CRLF: the child
//! writes `sent` after its first hook, the parent writes `go` after its own. A side that gets
//! EOF (an unterminated line included), another line, or nothing within [`HANDSHAKE`]
//! reports `handshake_failed` (`side`, `reason`), emits no further hook, and exits 1; so does
//! a side whose emitter could not be started (reported as `emitted` with `spawn_failed`),
//! before it writes its line. The parent ends the child first.
//!
//! With `--directives`, an input line (split and stripped as for the prompts, then any leading
//! CSI sequences removed: a terminal's query replies may precede the typed text) that is
//! exactly `@fake <word>...` runs each word as a screen fixture, in order, and reports it as
//! `directive` (`docs/design/t2-terminal.md` §6.1), with or without `--emitter`: `dsr` writes
//! `ESC[6n` and `ESC[c`, then `DSR-DONE`; `paste-off` and `paste-on` toggle DECSET 2004
//! (reporting `bracketed_paste_off` or `bracketed_paste_on`); `alt` enters the alternate
//! screen (1049) and prints `ALT-SCREEN`; `cjk` prints CJK, a wide emoji, and decomposed
//! text; `modes` sets DECCKM, DECKPAM, Kitty flags 5, and hides the cursor; `scroll` prints
//! `LINE-0` to `LINE-199`; `ticker`, from another thread, waits until a `tick-go` file exists
//! in the working directory, then prints `TICK-0` to `TICK-49` 100 ms apart (after
//! [`TICKER_GATE`] without the file it prints `TICK-GATE-TIMEOUT` instead). The report's
//! `known` is false for an unknown word, and its `ok` is whether the word's output was
//! written and flushed (always true for `ticker`, whose output comes later).
//!
//! Three directives open a permission dialog, as Claude's does (`docs/design/t2-terminal.md`
//! §6.1, the cards of §2.6): `permission`, `permission-hold`, and `permission-wide` emit a
//! `PermissionRequest` for [`DIALOG_TOOL`] with [`DIALOG_INPUT`] (`permission-wide` with
//! [`DIALOG_WIDE_INPUT`], one long word; ok is false without `--emitter`, and no dialog
//! opens), print `PERMISSION-DIALOG`, and open the dialog at the end of their line. Input is routed byte
//! by byte, whatever the read boundaries and the gaps between reads: the dialog reads keys (an
//! escape sequence split across reads waits for its rest and stays one key; an Escape answers
//! nothing) until a CR, an ASCII digit, or Ctrl-C answers it, reported as `dialog_answered`
//! (`hex`: every byte it read, the answer last); none of them reaches the prompts or the
//! directives. Answering `permission` emits the tool's `PostToolUse`, so the card closes as
//! `ran`; answering `permission-hold` or `permission-wide` emits nothing, so its card stays
//! open until a turn boundary (the next prompt line) supersedes it.
//!
//! `subagent` emits a background subagent's `PreToolUse` and `PostToolUse` (Claude's
//! [`SUBAGENT_ID`] as `agent_id`) for the dialogs' tool, after the line's `UserPromptSubmit`
//! and `Stop` (ok is false without `--emitter`).

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::Opts;
use super::hooks;
use super::watch::{self, Watched};
use crate::report::Reporter;

/// How long either side of the nested handshake waits for the other's line (one emitter run,
/// at most 11 s with its reap, comes before each).
const HANDSHAKE: Duration = Duration::from_secs(20);
/// How long `--session-start-gate` is waited for.
const SESSION_START_GATE: Duration = Duration::from_secs(60);
/// How long `--stop-gate` is waited for after a prompt.
const STOP_GATE: Duration = Duration::from_secs(60);
/// How long the `ticker` directive waits for its [`TICKER_GO`] file.
const TICKER_GATE: Duration = Duration::from_secs(30);
/// The file, relative to the working directory, that starts the `ticker` directive's output.
const TICKER_GO: &str = "tick-go";
/// The longest the parent awaits the nested FakeCli from its launch.
const NESTED_LIFE: Duration = Duration::from_secs(60);
const PASTE_START: &[u8] = b"\x1b[200~";
const PASTE_END: &[u8] = b"\x1b[201~";
/// The tool the permission dialogs ask about, and its input.
const DIALOG_TOOL: &str = "Bash";
const DIALOG_INPUT: &str = "echo card";
/// The `agent_id` of the `subagent` directive's hooks.
const SUBAGENT_ID: &str = "fake-subagent";
/// `permission-wide`'s input: one word wider than a 390 px screen.
const DIALOG_WIDE_INPUT: &str = "echo wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww";

pub(crate) fn run(o: &Opts) -> i32 {
    if o.nested_child {
        return nested_child(o);
    }
    let raw = super::enter_raw(o, true);
    let rep = super::hello(o, raw);
    bracketed_paste(true, &rep);
    if let Some(n) = o.validate_input {
        let (read, ok) = validate(&mut std::io::stdin().lock(), n);
        rep.send(&json!({"event": "validated", "bytes": read, "ok": ok}));
        return 0;
    }
    let prompts = match o.emitter.as_deref() {
        Some(e) => match Prompts::start(o, e, &rep) {
            Some(p) => Some(p),
            None => return 1,
        },
        None => None,
    };
    let mut router = Router::new(o.directives);
    let mut handle = |step: Step| act(step, prompts.as_ref(), &rep);
    pump(
        &mut std::io::stdin().lock(),
        &mut router,
        &mut handle,
        &mut |chunk| {
            rep.send(&json!({"event": "input", "hex": hex(chunk)}));
        },
    );
    0
}

/// Reads input until EOF, reporting each read and routing it; whatever the gaps between reads,
/// an escape sequence split across them waits for its rest.
fn pump(
    r: &mut impl Read,
    router: &mut Router,
    act: &mut impl FnMut(Step) -> bool,
    input: &mut impl FnMut(&[u8]),
) {
    let mut buf = vec![0u8; 64 * 1024];
    while let Ok(n @ 1..) = r.read(&mut buf) {
        input(&buf[..n]);
        router.feed(&buf[..n], act);
    }
}

/// What the input asks of the CLI, in input order.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Step {
    /// A complete prompt line (paste markers removed), not empty.
    Prompt(String),
    /// One `@fake` word.
    Directive(String),
    /// A dialog was answered; `read` is every byte it read, the answer last.
    Answered { ran: bool, read: Vec<u8> },
}

/// Runs one step: a `UserPromptSubmit`, a directive's output and report, or a dialog's answer.
/// For a directive, true when it opened a dialog.
fn act(step: Step, prompts: Option<&Prompts<'_>>, rep: &Reporter) -> bool {
    match step {
        Step::Prompt(prompt) => {
            if let Some(p) = prompts {
                p.emit(
                    &json!({
                        "hook_event_name": "UserPromptSubmit",
                        "session_id": p.session,
                        "prompt": prompt,
                    }),
                    rep,
                );
                p.stop(rep);
            }
            false
        }
        Step::Directive(word) => {
            let (known, ok, dialog) = match word.as_str() {
                "permission" | "permission-hold" | "permission-wide" => {
                    let input = if word == "permission-wide" {
                        DIALOG_WIDE_INPUT
                    } else {
                        DIALOG_INPUT
                    };
                    let ok = prompts.is_some_and(|p| {
                        p.emit(&tool_hook(&p.session, "PermissionRequest", input), rep)
                            && write_out("PERMISSION-DIALOG\r\n")
                    });
                    (true, ok, ok)
                }
                "subagent" => {
                    let ok = prompts.is_some_and(|p| {
                        ["PreToolUse", "PostToolUse"].into_iter().all(|name| {
                            let mut h = tool_hook(&p.session, name, DIALOG_INPUT);
                            h["agent_id"] = SUBAGENT_ID.into();
                            h["agent_type"] = "general-purpose".into();
                            h["tool_use_id"] = "toolu_fake_subagent".into();
                            p.emit(&h, rep)
                        })
                    });
                    (true, ok, false)
                }
                _ => match screen(&word, rep) {
                    Some(ok) => (true, ok, false),
                    None => (false, false, false),
                },
            };
            rep.send(&json!({"event": "directive", "word": word, "known": known, "ok": ok}));
            dialog
        }
        Step::Answered { ran, read } => {
            rep.send(&json!({"event": "dialog_answered", "hex": hex(&read)}));
            if let (true, Some(p)) = (ran, prompts) {
                p.emit(&tool_hook(&p.session, "PostToolUse", DIALOG_INPUT), rep);
            }
            false
        }
    }
}

/// A Claude tool hook of the dialogs' tool (`PermissionRequest`, `PostToolUse`).
fn tool_hook(session: &str, name: &str, input: &str) -> Value {
    json!({
        "hook_event_name": name,
        "session_id": session,
        "tool_name": DIALOG_TOOL,
        "tool_input": {"command": input},
    })
}

/// An open permission dialog: `ran` emits the tool's `PostToolUse` when it is answered.
struct Dialog {
    ran: bool,
    /// The bytes it has read so far.
    read: Vec<u8>,
}

/// Where an escape sequence inside a dialog stands, across reads: its parameter bytes (digits
/// included) answer nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Esc {
    None,
    /// After an Escape: `[` or `O` starts a sequence; any other byte is a key of its own.
    Pending,
    /// Inside `ESC [` … final byte, or after `ESC O` (one final byte).
    Csi,
    Ss3,
}

/// Routes input byte by byte, whatever the read boundaries: outside a dialog into lines (a
/// prompt, then its directives, at each CR or LF); inside one, into keys, until a CR, a digit,
/// or Ctrl-C outside an escape sequence answers it. A dialog opens at its directive's line end, so the
/// bytes after that line are the dialog's.
struct Router {
    directives: bool,
    line: Vec<u8>,
    dialog: Option<Dialog>,
    esc: Esc,
}

impl Router {
    fn new(directives: bool) -> Router {
        Router {
            directives,
            line: Vec::new(),
            dialog: None,
            esc: Esc::None,
        }
    }

    fn feed(&mut self, bytes: &[u8], act: &mut impl FnMut(Step) -> bool) {
        for &b in bytes {
            if self.dialog.is_some() {
                self.key(b, act);
            } else if b == b'\r' || b == b'\n' {
                self.line_end(act);
            } else {
                self.line.push(b);
            }
        }
    }

    /// One byte inside the dialog.
    fn key(&mut self, b: u8, act: &mut impl FnMut(Step) -> bool) {
        if let Some(d) = &mut self.dialog {
            d.read.push(b);
        }
        // After an Escape, a byte other than `[` or `O` is a key of its own.
        self.esc = match (self.esc, b) {
            (Esc::Pending, b'[') => Esc::Csi,
            (Esc::Pending, b'O') => Esc::Ss3,
            (Esc::Csi, 0x40..=0x7e) | (Esc::Ss3, _) => Esc::None,
            (Esc::Csi, _) => Esc::Csi,
            (Esc::None | Esc::Pending, 0x1b) => Esc::Pending,
            (Esc::None | Esc::Pending, b'\r' | 0x03 | b'0'..=b'9') => {
                self.answer(act);
                Esc::None
            }
            (Esc::None | Esc::Pending, _) => Esc::None,
        };
    }

    fn answer(&mut self, act: &mut impl FnMut(Step) -> bool) {
        if let Some(d) = self.dialog.take() {
            act(Step::Answered {
                ran: d.ran,
                read: d.read,
            });
        }
    }

    /// A complete line: its prompt, then its directives (paste markers and leading CSI
    /// sequences removed: a terminal's query replies may precede the typed text).
    fn line_end(&mut self, act: &mut impl FnMut(Step) -> bool) {
        let line = strip_paste(&std::mem::take(&mut self.line));
        if line.is_empty() {
            return;
        }
        act(Step::Prompt(String::from_utf8_lossy(&line).into_owned()));
        if !self.directives {
            return;
        }
        let text = String::from_utf8_lossy(skip_csi(&line)).into_owned();
        let Some(rest) = text.strip_prefix("@fake ") else {
            return;
        };
        for word in rest.split(' ').filter(|w| !w.is_empty()) {
            if act(Step::Directive(word.to_owned())) {
                // `esc` is `None` here: only an answer closes a dialog, and it leaves `None`.
                self.dialog = Some(Dialog {
                    ran: word == "permission",
                    read: Vec::new(),
                });
            }
        }
    }
}

/// `s` after its leading CSI sequences (`ESC [`, parameter and intermediate bytes, one final
/// byte), as a terminal's query replies are.
fn skip_csi(mut s: &[u8]) -> &[u8] {
    while let Some(rest) = s.strip_prefix(b"\x1b[") {
        let body = rest
            .iter()
            .take_while(|b| (0x20..=0x3f).contains(*b))
            .count();
        match rest.get(body) {
            Some(f) if (0x40..=0x7e).contains(f) => s = &rest[body + 1..],
            _ => break,
        }
    }
    s
}

/// Writes one directive's output: `None` for an unknown word, else whether it was written.
fn screen(word: &str, rep: &Reporter) -> Option<bool> {
    let text: String = match word {
        "dsr" => "\x1b[6n\x1b[cDSR-DONE\r\n".to_owned(),
        "paste-off" | "paste-on" => return Some(bracketed_paste(word == "paste-on", rep)),
        "alt" => "\x1b[?1049h\x1b[2J\x1b[HALT-SCREEN\r\n".to_owned(),
        // A wide emoji, and か + U+3099 and e + U+0301 decomposed.
        "cjk" => "日本語の画面 🎌 か\u{3099} e\u{301}\r\n".to_owned(),
        "modes" => "\x1b[?1h\x1b=\x1b[>5u\x1b[?25l".to_owned(),
        "scroll" => (0..200).map(|i| format!("LINE-{i}\r\n")).collect(),
        "ticker" => {
            std::thread::spawn(|| {
                let end = Instant::now() + TICKER_GATE;
                while !std::path::Path::new(TICKER_GO).exists() {
                    if Instant::now() >= end {
                        write_out("TICK-GATE-TIMEOUT\r\n");
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                for i in 0..50 {
                    if i > 0 {
                        std::thread::sleep(Duration::from_millis(100));
                    }
                    write_out(&format!("TICK-{i}\r\n"));
                }
            });
            return Some(true);
        }
        _ => return None,
    };
    Some(write_out(&text))
}

/// Sets or resets DECSET 2004 and, once that write and its flush succeed, reports
/// `bracketed_paste_on` or `bracketed_paste_off`; whether they succeeded.
fn bracketed_paste(on: bool, rep: &Reporter) -> bool {
    let ok = write_out(if on { "\x1b[?2004h" } else { "\x1b[?2004l" });
    if ok {
        let event = if on {
            "bracketed_paste_on"
        } else {
            "bracketed_paste_off"
        };
        rep.send(&json!({ "event": event }));
    }
    ok
}

/// One write and flush of `s` to stdout under its lock; false when either failed.
fn write_out(s: &str) -> bool {
    let mut out = std::io::stdout().lock();
    out.write_all(s.as_bytes())
        .and_then(|()| out.flush())
        .is_ok()
}

/// Whether `gate` exists within `within`, checked every 5 ms.
fn gate_opened(gate: &std::path::Path, within: Duration) -> bool {
    let end = Instant::now() + within;
    while !gate.exists() {
        if Instant::now() >= end {
            return false;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    true
}

/// The hooks of one `echo --emitter` session.
struct Prompts<'a> {
    emitter: &'a str,
    agent: &'a str,
    session: String,
    stop_gate: Option<&'a std::path::Path>,
}

impl<'a> Prompts<'a> {
    /// With `--stop-gate`: once its file exists, removes it and emits the turn's `Stop`; after
    /// [`STOP_GATE`] without it, reports `stop_gate_timeout` and emits nothing.
    fn stop(&self, rep: &Reporter) {
        let Some(gate) = self.stop_gate else {
            return;
        };
        if !gate_opened(gate, STOP_GATE) {
            rep.send(&json!({"event": "stop_gate_timeout"}));
            return;
        }
        let _ = std::fs::remove_file(gate);
        self.emit(
            &json!({"hook_event_name": "Stop", "session_id": self.session}),
            rep,
        );
    }

    /// Emits the `SessionStart` (inside the nested sequence with `--nested`), once the
    /// `--session-start-gate` file exists; `None` when the gate did not open or the nested
    /// sequence failed.
    fn start(o: &'a Opts, emitter: &'a str, rep: &Reporter) -> Option<Prompts<'a>> {
        if let Some(gate) = &o.session_start_gate
            && !gate_opened(gate, SESSION_START_GATE)
        {
            rep.send(&json!({"event": "session_start_gate_timeout"}));
            return None;
        }
        let session = o.session_id.clone().unwrap_or_else(hooks::random_uuid);
        let p = Prompts {
            emitter,
            agent: &o.agent,
            session,
            stop_gate: o.stop_gate.as_deref(),
        };
        if o.nested {
            if !p.nested(o, rep) {
                return None;
            }
        } else {
            p.emit(&session_start(&p.session), rep);
        }
        Some(p)
    }

    /// Runs the emitter with `payload` and reports it; false when it could not be started.
    fn emit(&self, payload: &Value, rep: &Reporter) -> bool {
        let name = payload["hook_event_name"].clone();
        let r = hooks::emit_all(self.emitter, self.agent, std::slice::from_ref(payload)).pop();
        let r = r.flatten();
        let started = r.is_some();
        hooks::report_emitted(rep, &name, r.as_ref());
        started
    }

    /// The nested sequence (B-11): the nested FakeCli emits its `SessionStart`, this process
    /// emits its own, then the nested one emits again and exits. False when it failed.
    fn nested(&self, o: &Opts, rep: &Reporter) -> bool {
        let mut cmd = Command::new(std::env::current_exe().unwrap_or_default());
        cmd.args(["--mode", "echo", "--nested-child", "--role", "nested-child"])
            .args(["--emitter", self.emitter, "--agent", self.agent])
            .args(super::inherited_args(o))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let launched = Instant::now();
        let Ok(mut child) = cmd.spawn() else {
            rep.send(&json!({"event": "nested", "code": null, "spawn_failed": true}));
            return false;
        };
        let lines = lines_of(child.stdout.take());
        let mut stdin = child.stdin.take();
        let mut w = Watched::new(child, launched, NESTED_LIFE);
        let ok = match expect_line(&lines, "sent", launched + HANDSHAKE) {
            Err(b) => {
                rep.send(
                    &json!({"event": "handshake_failed", "side": "parent", "reason": b.name()}),
                );
                false
            }
            Ok(()) => self.emit(&session_start(&self.session), rep),
        };
        if ok {
            if let Some(mut stdin) = stdin.take() {
                let _ = stdin.write_all(b"go\n");
            }
        } else {
            w.end_now();
        }
        let code = watch::settle(vec![w]).remove(0).code;
        // Closed only once the child has ended: a failing parent kills it before it can see
        // EOF and start another report line.
        drop(stdin);
        rep.send(&json!({"event": "nested", "code": code}));
        ok && code == Some(0)
    }
}

fn session_start(session: &str) -> Value {
    json!({
        "hook_event_name": "SessionStart",
        "session_id": session,
        "transcript_path": null,
    })
}

/// `line` without the bracketed-paste markers.
fn strip_paste(line: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(line.len());
    let mut i = 0;
    while i < line.len() {
        let rest = &line[i..];
        if let Some(m) = [PASTE_START, PASTE_END]
            .iter()
            .find(|m| rest.starts_with(m))
        {
            i += m.len();
        } else {
            out.push(line[i]);
            i += 1;
        }
    }
    out
}

/// `echo --nested-child`: emits a `SessionStart` of its own session, writes `sent` to stdout,
/// waits for the `go` line on stdin, and emits it again.
fn nested_child(o: &Opts) -> i32 {
    let rep = super::hello(o, false);
    let Some(emitter) = o.emitter.as_deref() else {
        return 2;
    };
    let p = Prompts {
        emitter,
        agent: &o.agent,
        session: hooks::random_uuid(),
        stop_gate: None,
    };
    if !p.emit(&session_start(&p.session), &rep) {
        return 1;
    }
    let mut out = std::io::stdout();
    let _ = out.write_all(b"sent\n");
    let _ = out.flush();
    let lines = lines_of(Some(std::io::stdin()));
    if let Err(b) = expect_line(&lines, "go", Instant::now() + HANDSHAKE) {
        rep.send(&json!({"event": "handshake_failed", "side": "child", "reason": b.name()}));
        return 1;
    }
    if !p.emit(&session_start(&p.session), &rep) {
        return 1;
    }
    0
}

/// How a handshake line failed to arrive.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Broken {
    Eof,
    Timeout,
    Unexpected,
}

impl Broken {
    fn name(self) -> &'static str {
        match self {
            Broken::Eof => "eof",
            Broken::Timeout => "timeout",
            Broken::Unexpected => "unexpected",
        }
    }
}

/// A complete handshake line, without its terminator, and when the reader had decoded it.
type Frame = (String, Instant);

/// The LF- or CRLF-terminated lines of `r`, read on a thread, each stamped after it is
/// decoded and then published;
/// the channel closes at EOF or a read error, and an unterminated last line is not sent.
fn lines_of(r: Option<impl Read + Send + 'static>) -> Receiver<Frame> {
    let (tx, rx) = mpsc::channel();
    if let Some(r) = r {
        std::thread::spawn(move || {
            let mut r = BufReader::new(r);
            loop {
                let mut line = Vec::new();
                match r.read_until(b'\n', &mut line) {
                    Ok(_) if line.ends_with(b"\n") => {}
                    _ => return,
                }
                line.pop();
                if line.ends_with(b"\r") {
                    line.pop();
                }
                let frame = (String::from_utf8_lossy(&line).into_owned(), Instant::now());
                if tx.send(frame).is_err() {
                    return;
                }
            }
        });
    }
    rx
}

/// Takes the next line of `lines`, which must be exactly `want` and stamped before `until`
/// (a line stamped at or after it is late, even when it is already queued). The decision is
/// about the frames observed and published: a line stamped before `until` but published
/// after it, its reader paused in between, is late when the receive has already timed out,
/// and in time when this receive is itself late and still finds it queued.
fn expect_line(lines: &Receiver<Frame>, want: &str, until: Instant) -> Result<(), Broken> {
    match lines.recv_timeout(until.saturating_duration_since(Instant::now())) {
        Ok((_, at)) if at >= until => Err(Broken::Timeout),
        Ok((l, _)) if l == want => Ok(()),
        Ok(_) => Err(Broken::Unexpected),
        Err(RecvTimeoutError::Disconnected) => Err(Broken::Eof),
        Err(RecvTimeoutError::Timeout) => Err(Broken::Timeout),
    }
}

/// Reads up to `n` bytes (until EOF or an error); how many, and whether all were present
/// and followed the pattern.
fn validate(r: &mut impl Read, n: usize) -> (usize, bool) {
    let mut buf = vec![0u8; 64 * 1024];
    let mut read = 0usize;
    let mut ok = true;
    while read < n {
        let want = (n - read).min(buf.len());
        match r.read(&mut buf[..want]) {
            Ok(0) | Err(_) => return (read, false),
            Ok(k) => {
                for (j, b) in buf[..k].iter().enumerate() {
                    let i = read + j;
                    let expected = b'a' + u8::try_from(i % 26).unwrap_or(0);
                    ok &= *b == expected;
                }
                read += k;
            }
        }
    }
    (read, ok)
}

pub(crate) fn hex(b: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut s = String::with_capacity(b.len() * 2);
    for x in b {
        let _ = write!(s, "{x:02x}");
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Feeds each read to a router whose permission directives open dialogs; the steps, in order.
    /// Records each step into `steps`; a permission directive opens its dialog.
    fn recorder(steps: &mut Vec<Step>) -> impl FnMut(Step) -> bool + '_ {
        |s: Step| {
            let opens = matches!(&s, Step::Directive(w) if w.starts_with("permission"));
            steps.push(s);
            opens
        }
    }

    fn route(reads: &[&[u8]]) -> Vec<Step> {
        let mut r = Router::new(true);
        let mut steps = Vec::new();
        let mut act = recorder(&mut steps);
        for read in reads {
            r.feed(read, &mut act);
        }
        drop(act);
        steps
    }

    fn words(steps: &[Step]) -> Vec<String> {
        steps
            .iter()
            .filter_map(|s| match s {
                Step::Directive(w) => Some(w.clone()),
                _ => None,
            })
            .collect()
    }

    fn prompt(s: &str) -> Step {
        Step::Prompt(s.to_owned())
    }

    fn answered(ran: bool, read: &[u8]) -> Step {
        Step::Answered {
            ran,
            read: read.to_vec(),
        }
    }

    #[test]
    fn directive_lines_are_split_and_unwrapped_like_prompts() {
        // A pasted line split across reads, then a typed one; other lines are not directives.
        let s = route(&[b"\x1b[200~@fake cjk", b" dsr\x1b[201~\rhello\n@fake alt\r"]);
        assert_eq!(words(&s), ["cjk", "dsr", "alt"]);
        assert_eq!(s[0], prompt("@fake cjk dsr"));
        assert_eq!(s[3], prompt("hello"));
        assert!(words(&route(&[b"@fakeX\r@fake\r"])).is_empty());
        // Query replies the line holds before the marker are skipped.
        assert_eq!(words(&route(&[b"\x1b[1;1R\x1b[?62c@fake alt\r"])), ["alt"]);
        // Only a line that is the marker and its words: text before it, a tab, or an
        // unfinished sequence makes it an ordinary line.
        for line in [
            &b"hello @fake paste-off\r"[..],
            b"@fake\talt\r",
            b"\x1b[1;1\x01@fake alt\r",
            b"x\x1b[1;1R@fake alt\r",
            b" @fake alt\r",
        ] {
            assert!(words(&route(&[line])).is_empty(), "{line:?}");
        }
    }

    #[test]
    fn a_dialog_is_answered_by_a_deciding_key_only() {
        for keys in [
            &b"\r"[..],
            b"1",
            b"\x1b[B\x1b[B3",
            b"\x03",
            // A digit inside a sequence's parameters answers nothing; the CR after does.
            b"\x1b[1;5A\x1b\r",
        ] {
            let s = route(&[b"@fake permission\r", keys]);
            assert_eq!(s.last(), Some(&answered(true, keys)), "{keys:?}");
        }
        for keys in [
            &b"\x1b[B"[..],
            b"\x1bOA",
            b"\x1b",
            b"\x1b[1;5A",
            b"x",
            b"\t",
            b"",
        ] {
            let s = route(&[b"@fake permission-hold\r", keys]);
            assert!(
                !s.iter().any(|x| matches!(x, Step::Answered { .. })),
                "{keys:?}"
            );
        }
    }

    #[test]
    fn a_coalesced_read_opens_the_dialog_at_the_directive_line() {
        // One read: the dialog opens at the first line's end, `1` answers it, and only the
        // last line is a prompt and a directive again.
        let s = route(&[b"@fake permission\r1\r@fake alt\r"]);
        assert_eq!(
            s,
            [
                prompt("@fake permission"),
                Step::Directive("permission".to_owned()),
                answered(true, b"1"),
                prompt("@fake alt"),
                Step::Directive("alt".to_owned()),
            ]
        );
    }

    #[test]
    fn an_arrow_split_after_its_escape_stays_one_key() {
        // `ESC` then `[B` in the next read is a Down arrow, not an Escape answer; nothing is
        // left over for the prompt line.
        let s = route(&[
            b"@fake permission-hold\r",
            b"\x1b",
            b"[B",
            b"\r",
            b"after\r",
        ]);
        assert_eq!(&s[2..], [answered(false, b"\x1b[B\r"), prompt("after")]);
        // An Escape followed by a non-sequence byte is a key of its own; the CR answers.
        let s = route(&[b"@fake permission-hold\r", b"\x1b", b"x\r"]);
        assert_eq!(&s[2..], [answered(false, b"\x1bx\r")]);
    }

    /// The receive loop over reads that arrive `gap` apart; the steps, in order.
    fn received(reads: &[&[u8]], gap: Duration) -> Vec<Step> {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let reads: Vec<Vec<u8>> = reads.iter().map(|r| r.to_vec()).collect();
        let sender = std::thread::spawn(move || {
            for r in reads {
                tx.send(r).unwrap();
                std::thread::sleep(gap);
            }
        });
        let mut router = Router::new(true);
        let mut steps = Vec::new();
        let mut act = recorder(&mut steps);
        /// Blocks on the next read, as stdin does.
        struct Reads(Receiver<Vec<u8>>);
        impl Read for Reads {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let Ok(r) = self.0.recv() else { return Ok(0) };
                buf[..r.len()].copy_from_slice(&r);
                Ok(r.len())
            }
        }
        pump(&mut Reads(rx), &mut router, &mut act, &mut |_| {});
        drop(act);
        sender.join().unwrap();
        steps
    }

    #[test]
    fn a_split_arrow_stays_one_key_however_late_its_rest_arrives() {
        let gap = Duration::from_millis(250);
        let s = received(&[b"@fake permission-hold\r", b"\x1b", b"[B", b"\r"], gap);
        assert_eq!(&s[2..], [answered(false, b"\x1b[B\r")]);
        // An Escape alone never answers: only a CR, a digit, or Ctrl-C does.
        let s = received(&[b"@fake permission-hold\r", b"\x1b", b"x"], gap);
        assert!(
            !s.iter().any(|x| matches!(x, Step::Answered { .. })),
            "{s:?}"
        );
    }

    #[test]
    fn a_handshake_token_queued_after_its_deadline_is_rejected() {
        let (tx, rx) = mpsc::channel();
        let deadline = Instant::now() - Duration::from_millis(1);
        tx.send(("go".to_owned(), Instant::now())).unwrap();

        assert_eq!(expect_line(&rx, "go", deadline), Err(Broken::Timeout));
        // Completed before the deadline and read after it: in time.
        let deadline = Instant::now();
        tx.send(("go".to_owned(), deadline - Duration::from_millis(1)))
            .unwrap();
        assert_eq!(expect_line(&rx, "go", deadline), Ok(()));
    }

    #[test]
    fn a_handshake_line_must_be_exact_and_in_time() {
        let until = || Instant::now() + Duration::from_secs(5);
        let (tx, rx) = mpsc::channel();
        for l in ["go", "gone", "go ", ""] {
            tx.send((l.to_owned(), Instant::now())).unwrap();
        }
        assert_eq!(expect_line(&rx, "go", until()), Ok(()));
        for _ in 0..3 {
            assert_eq!(expect_line(&rx, "go", until()), Err(Broken::Unexpected));
        }
        // Nothing by the bound.
        let t = Instant::now();
        let soon = t + Duration::from_millis(50);
        assert_eq!(expect_line(&rx, "go", soon), Err(Broken::Timeout));
        assert!(t.elapsed() >= Duration::from_millis(50));
        drop(tx);
        assert_eq!(expect_line(&rx, "go", until()), Err(Broken::Eof));
        // CRLF and LF lines are the same line; an unterminated line is EOF.
        let rx = lines_of(Some(std::io::Cursor::new(b"sent\r\ngo\ngo".to_vec())));
        assert_eq!(expect_line(&rx, "sent", until()), Ok(()));
        assert_eq!(expect_line(&rx, "go", until()), Ok(()));
        assert_eq!(expect_line(&rx, "go", until()), Err(Broken::Eof));
    }
}
