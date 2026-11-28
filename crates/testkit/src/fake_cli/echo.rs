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
//! Two directives open a permission dialog, as Claude's does (`docs/design/t2-terminal.md`
//! §6.1, the cards of §2.6): `permission` and `permission-hold` emit a `PermissionRequest` for
//! [`DIALOG_TOOL`] with [`DIALOG_INPUT`] (ok is false without `--emitter`), print
//! `PERMISSION-DIALOG`, and then read every input chunk as the dialog's: one holding a CR, an
//! ASCII digit, Ctrl-C, or that is a lone Escape answers it and is reported as `dialog_answered`
//! (`hex`); other chunks (arrow keys, text) leave it open and reach neither the prompts nor the
//! directives. Answering `permission` emits the tool's `PostToolUse`, so the card closes as
//! `ran`; answering `permission-hold` emits nothing, so its card stays open until a turn
//! boundary (the next prompt line) supersedes it.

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
/// How long the `ticker` directive waits for its [`TICKER_GO`] file.
const TICKER_GATE: Duration = Duration::from_secs(30);
/// The file, relative to the working directory, that starts the `ticker` directive's output.
const TICKER_GO: &str = "tick-go";
/// The longest the parent awaits the nested FakeCli from its launch.
const NESTED_LIFE: Duration = Duration::from_secs(60);
const PASTE_START: &[u8] = b"\x1b[200~";
const PASTE_END: &[u8] = b"\x1b[201~";
/// The tool the permission dialogs ask about, and its input.
pub(crate) const DIALOG_TOOL: &str = "Bash";
pub(crate) const DIALOG_INPUT: &str = "echo card";

/// An open permission dialog: `ran` emits the tool's `PostToolUse` when it is answered.
struct Dialog {
    ran: bool,
}

pub(crate) fn run(o: &Opts) -> i32 {
    if o.nested_child {
        return nested_child(o);
    }
    let raw = super::enter_raw(o, true);
    let rep = super::hello(o, raw);
    bracketed_paste(true, &rep);
    let mut stdin = std::io::stdin().lock();
    if let Some(n) = o.validate_input {
        let (read, ok) = validate(&mut stdin, n);
        rep.send(&json!({"event": "validated", "bytes": read, "ok": ok}));
        return 0;
    }
    let mut prompts = match o.emitter.as_deref() {
        Some(e) => match Prompts::start(o, e, &rep) {
            Some(p) => Some(p),
            None => return 1,
        },
        None => None,
    };
    let mut buf = vec![0u8; 64 * 1024];
    let mut line = Vec::new();
    let mut dialog: Option<Dialog> = None;
    loop {
        match stdin.read(&mut buf) {
            Ok(0) | Err(_) => return 0,
            Ok(n) => {
                let chunk = &buf[..n];
                rep.send(&json!({"event": "input", "hex": hex(chunk)}));
                // An open dialog reads the chunk: it never becomes a prompt or a directive.
                if let Some(d) = dialog.take() {
                    if answers(chunk) {
                        rep.send(&json!({"event": "dialog_answered", "hex": hex(chunk)}));
                        if let (true, Some(p)) = (d.ran, &prompts) {
                            p.emit(&tool_hook(&p.session, "PostToolUse"), &rep);
                        }
                    } else {
                        dialog = Some(d);
                    }
                    continue;
                }
                if let Some(p) = &mut prompts {
                    p.feed(chunk, &rep);
                }
                if o.directives {
                    directives(chunk, &mut line, &rep, prompts.as_ref(), &mut dialog);
                }
            }
        }
    }
}

/// Whether an input chunk answers an open dialog: a CR, a digit, Ctrl-C, or a lone Escape.
fn answers(chunk: &[u8]) -> bool {
    chunk == b"\x1b"
        || chunk
            .iter()
            .any(|b| *b == b'\r' || *b == 0x03 || b.is_ascii_digit())
}

/// A Claude tool hook of the dialogs' tool (`PermissionRequest`, `PostToolUse`).
fn tool_hook(session: &str, name: &str) -> Value {
    json!({
        "hook_event_name": name,
        "session_id": session,
        "tool_name": DIALOG_TOOL,
        "tool_input": {"command": DIALOG_INPUT},
    })
}

/// Runs the `@fake` lines completed in `bytes`; `line` holds an unterminated one. A
/// permission directive opens `dialog`.
fn directives(
    bytes: &[u8],
    line: &mut Vec<u8>,
    rep: &Reporter,
    prompts: Option<&Prompts<'_>>,
    dialog: &mut Option<Dialog>,
) {
    for word in directive_words(bytes, line) {
        let (known, ok) = match word.as_str() {
            "permission" | "permission-hold" => {
                let ok = prompts.is_some_and(|p| {
                    p.emit(&tool_hook(&p.session, "PermissionRequest"), rep)
                        && write_out("PERMISSION-DIALOG\r\n")
                });
                if ok {
                    *dialog = Some(Dialog {
                        ran: word == "permission",
                    });
                }
                (true, ok)
            }
            _ => match screen(&word, rep) {
                Some(ok) => (true, ok),
                None => (false, false),
            },
        };
        rep.send(&json!({"event": "directive", "word": word, "known": known, "ok": ok}));
    }
}

/// The words of every `@fake` line completed in `bytes`, in order, its paste markers and
/// leading CSI sequences removed.
fn directive_words(bytes: &[u8], line: &mut Vec<u8>) -> Vec<String> {
    let mut words = Vec::new();
    for b in bytes {
        if *b != b'\r' && *b != b'\n' {
            line.push(*b);
            continue;
        }
        let stripped = strip_paste(&std::mem::take(line));
        let text = String::from_utf8_lossy(skip_csi(&stripped));
        if let Some(rest) = text.strip_prefix("@fake ") {
            words.extend(rest.split(' ').filter(|w| !w.is_empty()).map(str::to_owned));
        }
    }
    words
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

/// The hooks of one `echo --emitter` session.
struct Prompts<'a> {
    emitter: &'a str,
    agent: &'a str,
    session: String,
    line: Vec<u8>,
}

impl<'a> Prompts<'a> {
    /// Emits the `SessionStart` (inside the nested sequence with `--nested`), once the
    /// `--session-start-gate` file exists; `None` when the gate did not open or the nested
    /// sequence failed.
    fn start(o: &'a Opts, emitter: &'a str, rep: &Reporter) -> Option<Prompts<'a>> {
        if let Some(gate) = &o.session_start_gate {
            let end = Instant::now() + SESSION_START_GATE;
            while !gate.exists() {
                if Instant::now() >= end {
                    rep.send(&json!({"event": "session_start_gate_timeout"}));
                    return None;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        let session = o.session_id.clone().unwrap_or_else(hooks::random_uuid);
        let p = Prompts {
            emitter,
            agent: &o.agent,
            session,
            line: Vec::new(),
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

    /// Emits a `UserPromptSubmit` for every complete line in `bytes`.
    fn feed(&mut self, bytes: &[u8], rep: &Reporter) {
        for b in bytes {
            if *b == b'\r' || *b == b'\n' {
                let line = strip_paste(&std::mem::take(&mut self.line));
                if !line.is_empty() {
                    let prompt = String::from_utf8_lossy(&line).into_owned();
                    self.emit(
                        &json!({
                            "hook_event_name": "UserPromptSubmit",
                            "session_id": self.session,
                            "prompt": prompt,
                        }),
                        rep,
                    );
                }
            } else {
                self.line.push(*b);
            }
        }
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
        line: Vec::new(),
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

    #[test]
    fn directive_lines_are_split_and_unwrapped_like_prompts() {
        let mut line = Vec::new();
        // A pasted line split across reads, then a typed one; other lines are not directives.
        assert!(directive_words(b"\x1b[200~@fake cjk", &mut line).is_empty());
        assert_eq!(
            directive_words(b" dsr\x1b[201~\rhello\n@fake alt\r", &mut line),
            ["cjk", "dsr", "alt"]
        );
        assert!(directive_words(b"@fakeX\r@fake\r", &mut line).is_empty());
        // Query replies the line holds before the marker are skipped.
        assert_eq!(
            directive_words(b"\x1b[1;1R\x1b[?62c@fake alt\r", &mut line),
            ["alt"]
        );
        // Only a line that is the marker and its words: text before it, a tab, or an
        // unfinished sequence makes it an ordinary line.
        assert!(directive_words(b"hello @fake paste-off\r", &mut line).is_empty());
        assert!(directive_words(b"@fake\talt\r", &mut line).is_empty());
        assert!(directive_words(b"\x1b[1;1\x01@fake alt\r", &mut line).is_empty());
        assert!(directive_words(b"x\x1b[1;1R@fake alt\r", &mut line).is_empty());
        assert!(directive_words(b" @fake alt\r", &mut line).is_empty());
        assert!(line.is_empty());
    }

    #[test]
    fn a_dialog_is_answered_by_a_deciding_key_only() {
        for chunk in [&b"\r"[..], b"1", b"\x1b[B\x1b[B3", b"\x03", b"\x1b"] {
            assert!(answers(chunk), "{chunk:?}");
        }
        for chunk in [&b"\x1b[B"[..], b"\x1bOA", b"x", b"\t", b""] {
            assert!(!answers(chunk), "{chunk:?}");
        }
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
