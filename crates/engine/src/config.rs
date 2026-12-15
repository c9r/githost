//! `.githost/config` (program project/product notebooks/hooks-2026-12-12.md, "the format"): a
//! strict subset of YAML. Top-level `key: value` lines, where a value is a string (bare or quoted)
//! or a list of strings (`[a, b]` or `- a` lines below the key), plus one nested level of the same
//! under `projects:`, `board:` and `builtins:`. Comments (`#`) and blank lines are skipped. No
//! anchors, aliases, tags or multiple documents: those, and anything else this doesn't read, are an
//! error naming the line.
//!
//! The parsed form is JSON: `{"keys": {key: string|[string]|{key: string|[string]}}, "builtins":
//! {…}, "warnings": [..]}` (`builtins` mirrors `keys.builtins`), or `{"error": "line N: …"}`.
//! Known keys with a wrong type are errors; unknown keys are kept, with a warning. The old
//! `projects: [folders/]` is kept out, with a warning: projects are directories now.

use serde_json::{Map, Value, json};

/// Keys that hold one nested level of keys.
const NESTED: [&str; 3] = ["projects", "board", "builtins"];
/// Known top-level keys that take a string or a list.
const PLACES: [&str; 5] = ["status", "plan", "issues", "decisions", "branch"];
/// Known top-level keys whose values their readers judge (the repo Worker's record-config.ts).
const SETTINGS: [&str; 3] = ["transcripts", "transcripts_days", "roles"];

pub fn parse(text: &str) -> Value {
    match parse_inner(text) {
        Ok(v) => v,
        Err(e) => json!({"error": e}),
    }
}

fn parse_inner(text: &str) -> Result<Value, String> {
    let mut keys = Map::new();
    let mut warnings: Vec<String> = Vec::new();
    // The top-level key whose value continues below (a block list, or nested keys), and the nested
    // key whose block list continues below.
    let mut open: Option<String> = None;
    let mut open_nested: Option<String> = None;
    let mut started = false;
    for (i, raw) in text.lines().enumerate() {
        let n = i + 1;
        let err = |m: &str| format!("line {n}: {m}");
        let line = strip_comment(raw);
        if line.trim().is_empty() {
            continue;
        }
        // A document start is allowed before the first key (front matter style), once.
        if !started && line.trim() == "---" {
            started = true;
            continue;
        }
        started = true;
        if line.trim() == "---" || line.trim() == "..." {
            return Err(err("one document only"));
        }
        let indent = line.len() - line.trim_start().len();
        if line[..indent].contains('\t') {
            return Err(err("indent with spaces, not tabs"));
        }
        let body = line.trim();
        if let Some(item) = body.strip_prefix("- ").or(if body == "-" { Some("") } else { None }) {
            let v = Value::String(scalar(item.trim()).map_err(|m| err(&m))?);
            let push = |slot: &mut Value| match slot {
                Value::Array(a) => {
                    a.push(v.clone());
                    Ok(())
                }
                _ => Err(err("a list item where keys were expected")),
            };
            match (&open, &open_nested) {
                (Some(k), Some(nk)) => push(keys.get_mut(k).and_then(|m| m.get_mut(nk)).ok_or_else(|| err("a list item with no key above it"))?)?,
                (Some(k), None) => {
                    let slot = keys.get_mut(k).ok_or_else(|| err("a list item with no key above it"))?;
                    if slot.as_object().is_some_and(|m| m.is_empty()) {
                        *slot = json!([]);
                    }
                    push(slot)?
                }
                _ => return Err(err("a list item with no key above it")),
            }
            continue;
        }
        let Some((k, v)) = body.split_once(':') else {
            return Err(err("expected `key: value`"));
        };
        let k = k.trim();
        if k.is_empty() || !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return Err(err("a key is letters, digits, - and _"));
        }
        let v = v.trim();
        if indent > 0 {
            // A nested key, under the open top-level key, which must take them.
            let Some(top) = open.clone().filter(|t| NESTED.contains(&t.as_str())) else {
                return Err(err("only projects:, board: and builtins: have nested keys"));
            };
            let map = keys.get_mut(&top).and_then(Value::as_object_mut).ok_or_else(|| err(&format!("{top}: a list, then keys")))?;
            if map.contains_key(k) {
                return Err(err(&format!("{top}.{k} is given twice")));
            }
            if v.is_empty() {
                map.insert(k.to_string(), json!([]));
                open_nested = Some(k.to_string());
            } else {
                map.insert(k.to_string(), value(v).map_err(|m| err(&m))?);
                open_nested = None;
            }
            continue;
        }
        open_nested = None;
        if keys.contains_key(k) {
            return Err(err(&format!("{k} is given twice")));
        }
        if v.is_empty() {
            // A block list or nested keys follow (or nothing). Nested-capable keys start as maps.
            keys.insert(k.to_string(), if NESTED.contains(&k) { json!({}) } else { json!([]) });
            open = Some(k.to_string());
            continue;
        }
        open = None;
        keys.insert(k.to_string(), value(v).map_err(|m| err(&m))?);
    }
    let mut out = Map::new();
    for (k, v) in keys {
        if NESTED.contains(&k.as_str()) {
            if k == "projects" && v.is_array() {
                warnings.push("projects: a list of folders is the old form, ignored: any directory with a status: or plan: file is a project".into());
                continue;
            }
            if !v.is_object() {
                return Err(format!("{k}: takes keys on the lines below"));
            }
            if k == "board" {
                warnings.push(
                    "board: is the old form, read until v0.8.0 and only where an issue folder has no schema file: a board's columns are its schema's state values, so write the schema out (GET /api/repos/:repo/record/schema hands out the default) as <issues folder>/schema.yaml with your columns as the state enum, then remove board:"
                        .into(),
                );
            }
        } else if PLACES.contains(&k.as_str()) {
            if v.is_object() {
                return Err(format!("{k}: a name or a list of names"));
            }
        } else if !SETTINGS.contains(&k.as_str()) {
            warnings.push(format!("unknown key {k}: ignored"));
        }
        out.insert(k, v);
    }
    let builtins = out.get("builtins").cloned().unwrap_or_else(|| json!({}));
    Ok(json!({"keys": out, "builtins": builtins, "warnings": warnings}))
}

fn value(v: &str) -> Result<Value, String> {
    if let Some(inner) = v.strip_prefix('[') {
        let inner = inner.strip_suffix(']').ok_or("a list closes with ] on the same line")?;
        let items: Result<Vec<String>, String> = if inner.trim().is_empty() { Ok(vec![]) } else { inner.split(',').map(|s| scalar(s.trim())).collect() };
        Ok(json!(items?))
    } else if v.starts_with('{') {
        Err("write nested keys on the lines below, not { }".into())
    } else {
        Ok(Value::String(scalar(v)?))
    }
}

/// A line without its comment (a `#` at the start or after a space, outside quotes).
fn strip_comment(line: &str) -> &str {
    let mut quote: Option<char> = None;
    let mut prev = ' ';
    for (i, c) in line.char_indices() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => {}
            None if c == '"' || c == '\'' => quote = Some(c),
            None if c == '#' && prev.is_whitespace() => return &line[..i],
            None => {}
        }
        prev = c;
    }
    line
}

/// One string: bare, or in matching quotes. YAML's own syntax is refused rather than misread.
fn scalar(s: &str) -> Result<String, String> {
    if s.len() >= 2 && ((s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\''))) {
        return Ok(s[1..s.len() - 1].to_string());
    }
    if s.is_empty() {
        return Err("an empty value".into());
    }
    if let Some(c) = s.chars().next().filter(|c| "&*!|>{[]}@`%\"'".contains(*c)) {
        return Err(format!("a value can't start with {c} (quote it)"));
    }
    if s.contains(": ") {
        return Err("a value with \": \" must be quoted".into());
    }
    Ok(s.to_string())
}

/// A key's value as a list (a string is a list of one); None when the key is absent or not a
/// string or list. `key` may be `top.nested`.
pub fn list(parsed: &Value, key: &str) -> Option<Vec<String>> {
    let keys = parsed.get("keys")?;
    let v = match key.split_once('.') {
        Some((a, b)) => keys.get(a)?.get(b)?,
        None => keys.get(key)?,
    };
    match v {
        Value::String(s) => Some(vec![s.clone()]),
        Value::Array(a) => Some(a.iter().filter_map(Value::as_str).map(str::to_string).collect()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_programs_config() {
        let v = parse("status: STATUS.md\nplan: PLAN.md\nbranch: project/{name}\n");
        assert_eq!(v, json!({"keys": {"status": "STATUS.md", "plan": "PLAN.md", "branch": "project/{name}"}, "builtins": {}, "warnings": []}));
        assert_eq!(list(&v, "status"), Some(vec!["STATUS.md".to_string()]));
        assert_eq!(list(&v, "issues"), None);
    }

    #[test]
    fn reads_block_lists_nested_keys_comments_and_quotes() {
        let v = parse(
            "# Places\n---\nstatus: [STATUS.md, README.md]\nissues:\n  - issues/\n  - \"tasks/\" # two\nprojects:\n  include: [\"**\"]\n  exclude:\n    - design/system\nbuiltins:\n  keep-comments: [issues/**]\n  other: 'x: y'\nfuture: yes\n",
        );
        assert_eq!(list(&v, "issues"), Some(vec!["issues/".to_string(), "tasks/".to_string()]), "{v}");
        assert_eq!(list(&v, "status"), Some(vec!["STATUS.md".to_string(), "README.md".to_string()]));
        assert_eq!(list(&v, "projects.exclude"), Some(vec!["design/system".to_string()]));
        assert_eq!(list(&v, "projects.include"), Some(vec!["**".to_string()]));
        assert_eq!(v["builtins"], json!({"keep-comments": ["issues/**"], "other": "x: y"}));
        assert_eq!(v["warnings"], json!(["unknown key future: ignored"]));
    }

    #[test]
    fn the_sessions_settings_are_known_and_every_value_is_a_string() {
        let v = parse("transcripts: off\ntranscripts_days: 30\nroles: team\n");
        assert_eq!(v, json!({"keys": {"transcripts": "off", "transcripts_days": "30", "roles": "team"}, "builtins": {}, "warnings": []}));
    }

    #[test]
    fn the_old_projects_list_is_a_warning() {
        let v = parse("status: STATUS.md\nprojects: [projects/]\n");
        assert_eq!(v["keys"].get("projects"), None);
        assert_eq!(v["warnings"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn refuses_what_it_does_not_read_naming_the_line() {
        assert_eq!(parse("status: a\nstatus: b\n")["error"], "line 2: status is given twice");
        assert_eq!(parse("status: *anchor\n")["error"], "line 1: a value can't start with * (quote it)");
        assert_eq!(parse("a: x\n---\nb: y\n")["error"], "line 2: one document only");
        assert_eq!(parse("  nested: x\n")["error"], "line 1: only projects:, board: and builtins: have nested keys");
        assert_eq!(parse("status:\n  nested: x\n")["error"], "line 2: only projects:, board: and builtins: have nested keys");
        assert_eq!(parse("just words\n")["error"], "line 1: expected `key: value`");
        assert_eq!(parse("issues: [a/, b/\n")["error"], "line 1: a list closes with ] on the same line");
        assert_eq!(parse("board: todo\n")["error"], "board: takes keys on the lines below");
    }
}
