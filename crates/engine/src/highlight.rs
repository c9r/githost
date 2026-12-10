//! Syntax highlighting for the file view: syntect grammars (pure-Rust regex), reduced to a
//! small, theme-free set of token classes so the UI styles light and dark with its own colors.
//!
//! Output is one HTML string per line, text escaped, tokens wrapped in
//! `<span class="t-<kind>">`. Kinds: `c` comment, `s` string, `k` keyword, `n` number or
//! constant, `f` function or entity name, `t` type or storage, `g` tag, `a` attribute,
//! `v` variable, `p` punctuation or operator, `d` diff deletion, `i` diff insertion, `h` heading.

use std::sync::OnceLock;

use syntect::parsing::{ParseState, Scope, ScopeStack, ScopeStackOp, SyntaxReference, SyntaxSet};

/// Larger files aren't highlighted (the view still shows them plain).
pub const MAX_BYTES: usize = 512 * 1024;
/// Lines longer than this are left plain, as are any after it (minified files).
const MAX_LINE: usize = 5_000;

fn syntaxes() -> &'static SyntaxSet {
    static SET: OnceLock<SyntaxSet> = OnceLock::new();
    SET.get_or_init(SyntaxSet::load_defaults_newlines)
}

/// Scope prefixes in priority order (first match on the innermost scope wins).
fn rules() -> &'static [(Scope, &'static str)] {
    static R: OnceLock<Vec<(Scope, &'static str)>> = OnceLock::new();
    R.get_or_init(|| {
        [
            ("comment", "c"),
            ("string", "s"),
            ("constant.character.escape", "s"),
            ("constant", "n"),
            ("keyword.operator", "p"),
            ("keyword", "k"),
            ("storage.type", "t"),
            ("storage", "k"),
            ("support.type", "t"),
            ("entity.name.type", "t"),
            ("entity.name.class", "t"),
            ("entity.name.tag", "g"),
            ("entity.other.attribute-name", "a"),
            ("entity.name", "f"),
            ("support.function", "f"),
            ("variable.function", "f"),
            ("meta.function-call", "f"),
            ("variable.parameter", "v"),
            ("variable.language", "k"),
            ("variable", "v"),
            ("punctuation", "p"),
            ("markup.deleted", "d"),
            ("markup.inserted", "i"),
            ("markup.heading", "h"),
            ("markup.raw", "s"),
            ("markup.bold", "h"),
        ]
        .iter()
        .map(|(s, k)| (Scope::new(s).expect("valid scope"), *k))
        .collect()
    })
}

fn kind(stack: &ScopeStack) -> Option<&'static str> {
    for scope in stack.as_slice().iter().rev() {
        for (prefix, k) in rules() {
            if prefix.is_prefix_of(*scope) {
                return Some(k);
            }
        }
    }
    None
}

fn find_syntax<'a>(set: &'a SyntaxSet, path: &str, first_line: &str) -> Option<&'a SyntaxReference> {
    let name = path.rsplit('/').next().unwrap_or(path);
    let special = match name {
        "Dockerfile" | "Makefile" | "GNUmakefile" | "makefile" | "Rakefile" | "Gemfile" => Some(name),
        "CMakeLists.txt" => Some("txt"),
        _ => None,
    };
    if let Some(s) = special.and_then(|n| set.find_syntax_by_extension(n).or_else(|| set.find_syntax_by_name(n))) {
        return Some(s);
    }
    let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    let alias = match ext {
        "ts" | "tsx" | "mts" | "cts" | "mjs" | "cjs" | "jsx" => "js",
        "jsonc" | "json5" => "json",
        "astro" | "vue" | "svelte" => "html",
        "toml" | "lock" => "", // not in syntect's defaults; fall through
        "yml" => "yaml",
        "zsh" | "bash" => "sh",
        "hpp" | "hh" | "cc" | "cxx" => "cpp",
        e => e,
    };
    if !alias.is_empty() {
        if let Some(s) = set.find_syntax_by_extension(alias) {
            return Some(s);
        }
    }
    set.find_syntax_by_first_line(first_line)
}

fn escape_into(out: &mut String, s: &str) {
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\n' | '\r' => {}
            c => out.push(c),
        }
    }
}

fn push_token(out: &mut String, text: &str, k: Option<&str>) {
    if text.is_empty() {
        return;
    }
    match k {
        Some(k) => {
            out.push_str("<span class=\"t-");
            out.push_str(k);
            out.push_str("\">");
            escape_into(out, text);
            out.push_str("</span>");
        }
        None => escape_into(out, text),
    }
}

/// `(language, lines)` for a text file, or `None` when it isn't highlighted (binary, too big,
/// unknown language). Lines are split on `\n`; a trailing newline doesn't make an empty line.
pub fn highlight(path: &str, data: &[u8]) -> Option<(String, Vec<String>)> {
    if data.len() > MAX_BYTES || data[..data.len().min(8000)].contains(&0) {
        return None;
    }
    let text = std::str::from_utf8(data).ok()?;
    let set = syntaxes();
    let syntax = find_syntax(set, path, text.lines().next().unwrap_or(""))?;
    if syntax.name == "Plain Text" {
        return None;
    }
    let mut state = ParseState::new(syntax);
    let mut stack = ScopeStack::new();
    let mut lines = Vec::new();
    let mut plain = false;
    for line in text.split_inclusive('\n') {
        let mut out = String::with_capacity(line.len() + 32);
        if plain || line.len() > MAX_LINE {
            plain = true;
            escape_into(&mut out, line);
            lines.push(out);
            continue;
        }
        let ops = match state.parse_line(line, set) {
            Ok(ops) => ops,
            Err(_) => {
                plain = true;
                escape_into(&mut out, line);
                lines.push(out);
                continue;
            }
        };
        let mut at = 0;
        for (i, op) in ops {
            push_token(&mut out, &line[at..i], kind(&stack));
            at = i;
            if let ScopeStackOp::Noop = op {
                continue;
            }
            stack.apply(&op).ok();
        }
        push_token(&mut out, &line[at..], kind(&stack));
        lines.push(out);
    }
    Some((syntax.name.clone(), lines))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_keywords_strings_comments() {
        let (lang, lines) = highlight("src/main.rs", b"// hi <there>\nfn main() { let s = \"x\"; }\n").unwrap();
        assert_eq!(lang, "Rust");
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("t-c") && lines[0].contains("&lt;there&gt;"), "{}", lines[0]);
        assert!(lines[1].contains("<span class=\"t-k\">fn</span>") || lines[1].contains("t-t\">fn"), "{}", lines[1]);
        assert!(lines[1].contains("t-s"), "{}", lines[1]);
    }

    #[test]
    fn typescript_uses_js_grammar() {
        let (_, lines) = highlight("a.ts", b"const x = 1;\n").unwrap();
        assert!(lines[0].contains("t-n\">1"), "{}", lines[0]);
    }

    #[test]
    fn plain_and_binary_are_none() {
        assert!(highlight("notes.unknownext", b"hello\n").is_none());
        assert!(highlight("a.rs", b"\0\0").is_none());
    }

    #[test]
    fn text_survives_round_trip() {
        let src = "fn a<T>(x: &T) -> bool { x == x } // \"q\"\n";
        let (_, lines) = highlight("x.rs", src.as_bytes()).unwrap();
        let stripped: String = {
            let mut s = String::new();
            let mut tag = false;
            for c in lines[0].chars() {
                match c {
                    '<' => tag = true,
                    '>' if tag => tag = false,
                    c if !tag => s.push(c),
                    _ => {}
                }
            }
            s
        };
        let unescaped = stripped.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&amp;", "&");
        assert_eq!(unescaped, src.trim_end());
    }
}
