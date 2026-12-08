//! R2-C8 `no_role_word_in_surface` (`docs/design/r2-role-tag.md` D3): no route segment,
//! command name or alias, long flag or alias, CLI value or alias, or wire name (schema title,
//! definition, property, enum value, constant) spells "role", except the privilege kind
//! `ThreadRole` and its two `role` properties on `ThreadInfo` and `ThreadRegistered`.

use std::collections::BTreeSet;
use std::path::Path;

use clap::CommandFactory;
use serde_json::Value;

use crate::args::Cli;

/// A surface word: where it is, as `<kind>:<where> <word>` (a property also carries its
/// schema after a tab), and its spelling, which the check reads whole.
struct Word {
    at: String,
    spelled: String,
}

fn word(at: String, spelled: &str) -> Word {
    Word {
        at,
        spelled: spelled.to_owned(),
    }
}

/// Every subcommand name and alias, long flag and alias, and possible value and alias under
/// `c`.
fn clap_words(c: &clap::Command, at: &str, out: &mut Vec<Word>) {
    for a in c.get_arguments() {
        let flag = a.get_long().unwrap_or_else(|| a.get_id().as_str());
        for l in a
            .get_long()
            .into_iter()
            .chain(a.get_all_aliases().into_iter().flatten())
        {
            out.push(word(format!("flag:{at} --{l}"), l));
        }
        for v in a.get_possible_values() {
            for n in v.get_name_and_aliases() {
                out.push(word(format!("value:{at} --{flag} {n}"), n));
            }
        }
    }
    for s in c.get_subcommands() {
        let path = format!("{at} {}", s.get_name());
        out.push(word(format!("command:{path}"), s.get_name()));
        for a in s.get_all_aliases() {
            out.push(word(format!("command:{at} {a}"), a));
        }
        clap_words(s, &path, out);
    }
}

/// Every title, definition, property, enum value, and `const` string of a schema `v` within
/// the definition `within`, at any depth.
fn schema_words(v: &Value, within: &str, out: &mut Vec<Word>) {
    match v {
        Value::Object(m) => {
            for (k, sub) in m {
                match k.as_str() {
                    "properties" => {
                        for (p, s) in sub.as_object().into_iter().flatten() {
                            out.push(word(format!("property:{within} {p}\t{s}"), p));
                            schema_words(s, within, out);
                        }
                        continue;
                    }
                    "$defs" => {
                        for (d, s) in sub.as_object().into_iter().flatten() {
                            out.push(word(format!("definition:{d}"), d));
                            schema_words(s, d, out);
                        }
                        continue;
                    }
                    "enum" => {
                        for e in sub
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str)
                        {
                            out.push(word(format!("value:{within} {e}"), e));
                        }
                    }
                    "const" => {
                        if let Some(e) = sub.as_str() {
                            out.push(word(format!("value:{within} {e}"), e));
                        }
                    }
                    "title" => {
                        if let Some(t) = sub.as_str() {
                            out.push(word(format!("title:{within} {t}"), t));
                        }
                    }
                    _ => {}
                }
                schema_words(sub, within, out);
            }
        }
        Value::Array(a) => a.iter().for_each(|x| schema_words(x, within, out)),
        _ => {}
    }
}

/// The surface's words.
fn surface() -> Vec<Word> {
    let mut out = Vec::new();
    for r in chaldea_daemon::http::ROUTES {
        for seg in r.path.split('/').filter(|s| !s.is_empty()) {
            out.push(word(format!("route:{} {seg}", r.path), seg));
        }
    }
    for c in chaldea_core::auth::MVP_COMMANDS {
        out.push(word(format!("command_name:{}", c.name), c.name));
    }
    clap_words(&Cli::command(), "chaldea", &mut out);
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/contracts/schema");
    let mut files: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    files.sort();
    for f in files {
        let v: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        let title = v.get("title").and_then(Value::as_str).unwrap_or_default();
        schema_words(&v, title, &mut out);
    }
    out
}

/// The only words that may spell "role": the privilege kind and its two properties.
fn allowed(w: &str) -> bool {
    let typed = r##"{"$ref":"#/$defs/ThreadRole"}"##;
    w == "definition:ThreadRole"
        || w == format!("property:ThreadInfo role\t{typed}")
        || w == format!("property:ThreadRegistered role\t{typed}")
}

#[test]
fn no_role_word_in_surface() {
    let words = surface();
    let bad: BTreeSet<&str> = words
        .iter()
        .filter(|w| w.spelled.to_lowercase().contains("role") && !allowed(&w.at))
        .map(|w| w.at.as_str())
        .collect();
    assert!(bad.is_empty(), "\"role\" in the surface: {bad:#?}");
    // The scan reaches each kind of word, the exceptions included.
    let seen: BTreeSet<&str> = words.iter().map(|w| w.at.as_str()).collect();
    let typed = r##"{"$ref":"#/$defs/ThreadRole"}"##;
    for want in [
        "definition:ThreadRole",
        &format!("property:ThreadInfo role\t{typed}"),
        &format!("property:ThreadRegistered role\t{typed}"),
        "route:/api/threads threads",
        "command_name:spawn",
        "command:chaldea spawn",
        "flag:chaldea spawn --name",
        "value:chaldea spawn --agent codex",
        "title:ThreadsResponse ThreadsResponse",
        "value:ErrorCode name_active",
    ] {
        assert!(seen.contains(want), "not scanned: {want}");
    }
}
