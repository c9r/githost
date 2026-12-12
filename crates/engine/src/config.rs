//! `.githost/config` (program project/product notebooks/hooks-2026-12-12.md, "the format"): a
//! strict subset of YAML. Top-level `key: value` lines, where a value is a string (bare or quoted)
//! or a list of strings (`[a, b]` or `- a` lines below the key), plus one nested level of the same
//! under `builtins:`. Comments (`#`) and blank lines are skipped. No anchors, aliases, tags or
//! multiple documents: those, and anything else this doesn't read, are an error naming the line.
//!
//! The parsed form is JSON: `{"keys": {key: string|[string]}, "builtins": {key: string|[string]},
//! "warnings": [..]}`, or `{"error": "line N: …"}`. Known keys with a wrong type are errors;
//! unknown keys are kept, with a warning.

use serde_json::{Map, Value, json};

/// Keys this host knows, and whether each takes a list (true) or a string or a list (false).
const KNOWN: [(&str, bool); 3] = [("status", false), ("projects", true), ("issues", true)];

pub fn parse(text: &str) -> Value {
    match parse_inner(text) {
        Ok(v) => v,
        Err(e) => json!({"error": e}),
    }
}

fn parse_inner(text: &str) -> Result<Value, String> {
    let mut keys = Map::new();
    let mut builtins = Map::new();
    let mut warnings: Vec<String> = Vec::new();
    // The key whose value continues on following lines (`- item`, or under `builtins:` nested keys).
    let mut open: Option<(String, bool)> = None; // (key, nested under builtins)
    let mut in_builtins = false;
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
            // A block list item, for the key open above.
            let Some((key, nested)) = &open else { return Err(err("a list item with no key above it")) };
            let v = scalar(item.trim()).map_err(|m| err(&m))?;
            let map = if *nested { &mut builtins } else { &mut keys };
            match map.get_mut(key) {
                Some(Value::Array(a)) => a.push(Value::String(v)),
                _ => {
                    map.insert(key.clone(), json!([v]));
                }
            }
            continue;
        }
        let Some((k, v)) = body.split_once(':') else { return Err(err("expected `key: value`")) };
        let k = k.trim();
        if k.is_empty() || !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return Err(err("a key is letters, digits, - and _"));
        }
        let v = v.trim();
        let nested = indent > 0;
        if nested && !in_builtins {
            return Err(err("only builtins: has nested keys"));
        }
        if !nested {
            in_builtins = false;
        }
        if !nested && k == "builtins" {
            if !v.is_empty() {
                return Err(err("builtins: takes nested keys on the lines below"));
            }
            in_builtins = true;
            open = None;
            continue;
        }
        let map = if nested { &mut builtins } else { &mut keys };
        if map.contains_key(k) {
            return Err(err(&format!("{k} is given twice")));
        }
        if v.is_empty() {
            // A block list follows (or nothing: an empty list).
            map.insert(k.to_string(), json!([]));
            open = Some((k.to_string(), nested));
            continue;
        }
        open = None;
        let value = if let Some(inner) = v.strip_prefix('[') {
            let inner = inner.strip_suffix(']').ok_or_else(|| err("a list closes with ] on the same line"))?;
            let items: Result<Vec<String>, String> = if inner.trim().is_empty() { Ok(vec![]) } else { inner.split(',').map(|s| scalar(s.trim())).collect() };
            json!(items.map_err(|m| err(&m))?)
        } else {
            Value::String(scalar(v).map_err(|m| err(&m))?)
        };
        map.insert(k.to_string(), value);
    }
    for (k, v) in &keys {
        match KNOWN.iter().find(|(name, _)| name == k) {
            Some((_, true)) if !v.is_array() => return Err(format!("{k}: a list, like {k}: [{k}/]")),
            Some(_) => {}
            None => warnings.push(format!("unknown key {k}: ignored")),
        }
    }
    Ok(json!({"keys": keys, "builtins": builtins, "warnings": warnings}))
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

/// A key's value as a list (a string is a list of one); None when the key is absent.
pub fn list(parsed: &Value, key: &str) -> Option<Vec<String>> {
    match parsed.get("keys")?.get(key)? {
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
        let v = parse("status: STATUS.md\nprojects: [projects/]\n");
        assert_eq!(v, json!({"keys": {"status": "STATUS.md", "projects": ["projects/"]}, "builtins": {}, "warnings": []}));
        assert_eq!(list(&v, "status"), Some(vec!["STATUS.md".to_string()]));
        assert_eq!(list(&v, "issues"), None);
    }

    #[test]
    fn reads_block_lists_builtins_comments_and_quotes() {
        let v = parse("# Places\n---\nstatus: [STATUS.md, README.md]\nprojects:\n  - projects/\n  - \"work/teams/\" # two\nbuiltins:\n  keep-comments: [issues/**]\n  other: 'x: y'\nfuture: yes\n");
        assert_eq!(list(&v, "projects"), Some(vec!["projects/".to_string(), "work/teams/".to_string()]), "{v}");
        assert_eq!(list(&v, "status"), Some(vec!["STATUS.md".to_string(), "README.md".to_string()]));
        assert_eq!(v["builtins"], json!({"keep-comments": ["issues/**"], "other": "x: y"}));
        assert_eq!(v["warnings"], json!(["unknown key future: ignored"]));
    }

    #[test]
    fn refuses_what_it_does_not_read_naming_the_line() {
        assert_eq!(parse("status: STATUS.md\nprojects: projects/\n")["error"], "projects: a list, like projects: [projects/]");
        assert_eq!(parse("status: a\nstatus: b\n")["error"], "line 2: status is given twice");
        assert_eq!(parse("status: *anchor\n")["error"], "line 1: a value can't start with * (quote it)");
        assert_eq!(parse("a: x\n---\nb: y\n")["error"], "line 2: one document only");
        assert_eq!(parse("  nested: x\n")["error"], "line 1: only builtins: has nested keys");
        assert_eq!(parse("just words\n")["error"], "line 1: expected `key: value`");
        assert_eq!(parse("projects: [a/, b/\n")["error"], "line 1: a list closes with ] on the same line");
    }
}
