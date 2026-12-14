//! Syntax highlighting for the file view: syntect with bat's grammars (two-face; pure-Rust regex), reduced to a
//! small, theme-free set of token classes so the UI styles light and dark with its own colors.
//!
//! Output is tokens per line ([`tokens`], for diffs, rendered as data) or one HTML string per line
//! ([`highlight`], for the file view), text escaped, tokens wrapped in `<span class="t-<kind>">`. Kinds: `c` comment, `s` string, `k` keyword, `n` number or
//! constant, `f` function or entity name, `t` type or storage, `g` tag, `a` attribute,
//! `v` variable, `p` punctuation or operator, `d` diff deletion, `i` diff insertion, `h` heading.

use std::sync::OnceLock;

use syntect::parsing::{ParseState, Scope, ScopeStack, ScopeStackOp, SyntaxReference, SyntaxSet};

/// Larger files aren't highlighted (the view still shows them plain). fancy-regex runs about
/// 80-100 KB/s on dense TypeScript (warm, release), so this bounds a cold highlight near
/// 1.5 s; results are cached on disk by blob and extension.
pub const MAX_BYTES: usize = 128 * 1024;
/// Lines longer than this are left plain, as are any after it (minified files).
const MAX_LINE: usize = 5_000;

fn syntaxes() -> &'static SyntaxSet {
    static SET: OnceLock<SyntaxSet> = OnceLock::new();
    SET.get_or_init(two_face::syntax::extra_newlines)
}

/// Load the grammars off the request path (they take a moment to deserialize).
pub fn warm() {
    std::thread::spawn(|| {
        syntaxes();
    });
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
    if !ext.is_empty() {
        if let Some(s) = set.find_syntax_by_extension(ext) {
            return Some(s);
        }
        let alias = match ext {
            "mts" | "cts" => "ts",
            "jsonc" | "json5" => "json",
            "astro" | "vue" | "svelte" => "html",
            "zsh" => "sh",
            _ => "",
        };
        if let Some(s) = (!alias.is_empty()).then(|| set.find_syntax_by_extension(alias)).flatten() {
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

/// One highlighted line: `(kind, text)` tokens, adjacent tokens of a kind merged; kind `None` is
/// plain. The texts concatenate to the line without its `\n`.
pub type Line = Vec<(Option<&'static str>, String)>;

fn push_tok(out: &mut Line, text: &str, k: Option<&'static str>) {
    if text.is_empty() {
        return;
    }
    match out.last_mut() {
        Some((lk, t)) if *lk == k => t.push_str(text),
        _ => out.push((k, text.to_string())),
    }
}

/// `(language, lines)` as tokens for a text file, or `None` when it isn't highlighted (binary,
/// too big, unknown language). Lines are split on `\n`; a trailing newline doesn't make an empty
/// line. Diffs use this form: their lines are rendered as data, never as HTML.
pub fn tokens(path: &str, data: &[u8]) -> Option<(String, Vec<Line>)> {
    if data.len() > MAX_BYTES || data[..data.len().min(8000)].contains(&0) {
        return None;
    }
    let text = std::str::from_utf8(data).ok()?;
    let set = syntaxes();
    let syntax = find_syntax(set, path, text.lines().next().unwrap_or(""))?;
    tokens_in(set, syntax, text)
}

/// A fenced code block's info string (`rust`, `ts`, `Python`, `shell`) → the grammar for it: by
/// extension or name, as GitHub's linguist aliases are mostly one or the other.
fn find_fenced<'a>(set: &'a SyntaxSet, lang: &str) -> Option<&'a SyntaxReference> {
    let lang = lang.trim().to_ascii_lowercase();
    let alias = match lang.as_str() {
        "shell" | "console" | "zsh" | "bash" | "sh" | "shellsession" => "sh",
        "javascript" | "jsx" | "mjs" => "js",
        "typescript" | "tsx" | "mts" => "ts",
        "jsonc" | "json5" => "json",
        "yml" => "yaml",
        "golang" => "go",
        "c++" => "cpp",
        "c#" | "csharp" => "cs",
        "astro" | "vue" | "svelte" | "xml" => "html",
        "diff" | "patch" => "diff",
        "toml" => "toml",
        "docker" | "dockerfile" => "Dockerfile",
        other => other,
    };
    set.find_syntax_by_extension(alias).or_else(|| set.find_syntax_by_token(alias))
}

/// A fenced code block as HTML, one line per entry, as [`highlight`] gives a file: `None` for an
/// unknown language, plain text, or past MAX_BYTES (the block is then shown as written).
pub fn fenced(lang: &str, code: &str) -> Option<Vec<String>> {
    if code.len() > MAX_BYTES || lang.is_empty() {
        return None;
    }
    let set = syntaxes();
    let syntax = find_fenced(set, lang)?;
    let (_, lines) = tokens_in(set, syntax, code)?;
    Some(lines.into_iter().map(line_html).collect())
}

fn tokens_in(set: &SyntaxSet, syntax: &SyntaxReference, text: &str) -> Option<(String, Vec<Line>)> {
    if syntax.name == "Plain Text" {
        return None;
    }
    let mut state = ParseState::new(syntax);
    let mut stack = ScopeStack::new();
    let mut lines = Vec::new();
    let mut plain = false;
    for line in text.split_inclusive('\n') {
        let body = line.strip_suffix('\n').unwrap_or(line);
        let mut out = Line::new();
        if plain || line.len() > MAX_LINE {
            plain = true;
            push_tok(&mut out, body, None);
            lines.push(out);
            continue;
        }
        let ops = match state.parse_line(line, set) {
            Ok(ops) => ops,
            Err(_) => {
                plain = true;
                push_tok(&mut out, body, None);
                lines.push(out);
                continue;
            }
        };
        let mut at = 0;
        for (i, op) in ops {
            push_tok(&mut out, &body[at.min(body.len())..i.min(body.len())], kind(&stack));
            at = i;
            if let ScopeStackOp::Noop = op {
                continue;
            }
            stack.apply(&op).ok();
        }
        push_tok(&mut out, &body[at.min(body.len())..], kind(&stack));
        lines.push(out);
    }
    Some((syntax.name.clone(), lines))
}

/// `(language, lines)` for a text file as HTML, one string per line: text escaped, tokens wrapped
/// in `<span class="t-<kind>">`. `None` as for [`tokens`].
pub fn highlight(path: &str, data: &[u8]) -> Option<(String, Vec<String>)> {
    let (lang, lines) = tokens(path, data)?;
    Some((lang, lines.into_iter().map(line_html).collect()))
}

/// One line of tokens as HTML: text escaped, tokens wrapped in `<span class="t-<kind>">`.
fn line_html(l: Line) -> String {
    let mut out = String::new();
    for (k, text) in l {
        match k {
            Some(k) => {
                out.push_str("<span class=\"t-");
                out.push_str(k);
                out.push_str("\">");
                escape_into(&mut out, &text);
                out.push_str("</span>");
            }
            None => escape_into(&mut out, &text),
        }
    }
    out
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
    fn typescript_and_toml() {
        let (_, lines) = highlight("a.ts", b"const x = 1;\n").unwrap();
        assert!(lines[0].contains("t-n\">1"), "{}", lines[0]);
        let (lang, lines) = highlight("a.ts", b"export default {\n  async f() {\n    const q = await g();\n    return q;\n  },\n};\n").unwrap();
        assert_eq!(lang, "TypeScript");
        assert!(lines[2].contains(">const<") && lines[2].contains(">await<"), "{}", lines[2]);
        assert!(lines[3].contains(">return<"), "{}", lines[3]);
        assert!(highlight("Cargo.toml", b"[a]\nb = 1\n").is_some());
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

    #[test]
    fn tokens_concatenate_to_the_line() {
        let src = "let a = \"<script>\"; // x\r\n\nfn b() {}\n";
        let (_, lines) = tokens("x.rs", src.as_bytes()).unwrap();
        let joined: Vec<String> = lines.iter().map(|l| l.iter().map(|(_, t)| t.as_str()).collect()).collect();
        assert_eq!(joined, vec!["let a = \"<script>\"; // x\r", "", "fn b() {}"]);
        assert!(lines[0].iter().any(|(k, t)| *k == Some("s") && t.contains("<script>")));
    }
}

#[cfg(test)]
mod bench {
    #[test]
    #[ignore]
    fn time_big_ts() {
        let t0 = std::time::Instant::now();
        super::syntaxes();
        let load = t0.elapsed();
        let src = std::fs::read("../../apps/gateway/src/repo.ts").unwrap().repeat(14);
        let src = &src[..src.len().min(super::MAX_BYTES)];
        for _ in 0..2 {
            let t1 = std::time::Instant::now();
            let (_, lines) = super::highlight("x.ts", src).unwrap();
            eprintln!("load {load:?}; {} bytes, {} lines in {:?}", src.len(), lines.len(), t1.elapsed());
        }
        let small = &src[..20_000];
        let t2 = std::time::Instant::now();
        super::highlight("y.ts", small).unwrap();
        eprintln!("20 KB in {:?}", t2.elapsed());
    }
}
