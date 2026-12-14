//! Code search queries over trigram segments (see [`crate::search`]).
//!
//! `POST /repos/<repo>/search/query`
//! `{repos: [{repo, commit, segments: [key]}], q, page, per_page ≤ 100}` →
//! `{total_count, incomplete_results, path_only, items: [{repo, path, sha, language, score,
//!   matches: [{line, text, ranges: [[start, end]]}], match_lines, content_indexed}]}`
//!
//! `matches` holds the first 5 matching lines; `match_lines` counts them all (among each term's
//! first 1000 matches). `content_indexed` is false for a file indexed by path only (over
//! [`super::search::MAX_TEXT`], binary or minified), and `path_only` counts those files among
//! everything searched.
//!
//! Syntax: terms (AND), `"phrase"`, `/regex/`, `OR`, `NOT` (or `-qualifier:`), parentheses,
//! `path:` (substring, `*`/`?` glob, or `/regex/`), `language:`, `extension:`, `case:yes`.
//! `repo:`, `org:` and `user:` are the gateway's and ignored here. OR binds looser than AND.
//! A term, phrase or regex matches a file whose content or path matches it.
//!
//! Plan: each segment's candidates come from the trigram postings (ASCII-case-insensitive),
//! restricted to live docs; candidates are verified with the `regex` crate. Terms without
//! trigrams (shorter than 3 bytes, or regexes without a required literal) scan every live doc.
//! Work stops at a 2 s deadline with `incomplete_results`. `line` is 1-based; `ranges` are
//! UTF-16 code-unit offsets into `text`.

use std::sync::Arc;
use std::time::{Duration, Instant};

use regex::bytes::{Regex, RegexBuilder};
use regex_syntax::hir::{Class, Hir, HirKind};
use serde::Deserialize;
use serde_json::{Value, json};

use super::Cfg;
use super::search::{Segment, liveness, load, trigram};

pub const DEADLINE: Duration = Duration::from_secs(2);
const MAX_LINES: usize = 5;
/// Matches counted per file for scoring.
const MAX_COUNT: usize = 100;
/// Longest line text returned; longer lines are cut around the first match.
const MAX_LINE: usize = 1000;

pub enum QueryError {
    /// The request or query is malformed: 422.
    Invalid(String),
    Failed(Box<dyn std::error::Error + Send + Sync>),
}

#[derive(Deserialize)]
pub struct RepoRef {
    pub repo: String,
    /// The indexed commit (the gateway's; not needed to answer).
    #[serde(default)]
    #[allow(dead_code)]
    pub commit: Option<String>,
    pub segments: Vec<String>,
}

#[derive(Deserialize)]
pub struct QueryReq {
    pub repos: Vec<RepoRef>,
    pub q: String,
    #[serde(default)]
    pub page: Option<usize>,
    #[serde(default)]
    pub per_page: Option<usize>,
}

// ---------------------------------------------------------------------------------------------
// Parsing

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Word(String),
    Phrase(String),
    Regex(String),
    Qual(String, QVal),
    Or,
    Not,
    Open,
    Close,
}

#[derive(Debug, Clone, PartialEq)]
enum QVal {
    Plain(String),
    Quoted(String),
    Regex(String),
}

const QUALIFIERS: &[&str] = &["path", "language", "lang", "extension", "ext", "case", "repo", "org", "user"];

/// Read a delimited string starting after `open`; `\<delim>` escapes the delimiter (kept as a
/// backslash pair for regexes, unescaped for phrases). Returns None when it isn't closed.
fn delimited(chars: &[char], mut i: usize, delim: char, keep_escape: bool) -> Option<(String, usize)> {
    let mut s = String::new();
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' && i + 1 < chars.len() && (chars[i + 1] == delim || (!keep_escape && chars[i + 1] == '\\')) {
            if keep_escape && chars[i + 1] == delim && delim == '/' {
                s.push('/');
            } else {
                s.push(chars[i + 1]);
            }
            i += 2;
            continue;
        }
        if c == delim {
            return Some((s, i + 1));
        }
        s.push(c);
        i += 1;
    }
    None
}

fn tokenize(q: &str) -> Vec<Tok> {
    let chars: Vec<char> = q.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    let mut depth = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        if c == '(' {
            depth += 1;
            out.push(Tok::Open);
            i += 1;
            continue;
        }
        if c == ')' && depth > 0 {
            depth -= 1;
            out.push(Tok::Close);
            i += 1;
            continue;
        }
        if c == '"' {
            if let Some((s, j)) = delimited(&chars, i + 1, '"', false) {
                out.push(Tok::Phrase(s));
                i = j;
                continue;
            }
        }
        if c == '/' {
            if let Some((s, j)) = delimited(&chars, i + 1, '/', true) {
                if !s.is_empty() && (j >= chars.len() || chars[j].is_whitespace() || chars[j] == ')') {
                    out.push(Tok::Regex(s));
                    i = j;
                    continue;
                }
            }
        }
        // A word, up to whitespace (or a closing paren when inside parentheses).
        let start = i;
        while i < chars.len() && !chars[i].is_whitespace() && !(chars[i] == ')' && depth > 0) {
            if chars[i] == ':' && i + 1 < chars.len() && (chars[i + 1] == '"' || chars[i + 1] == '/') {
                break;
            }
            i += 1;
        }
        let word: String = chars[start..i].iter().collect();
        // Stopped at `:` before a quote or slash: `key:"quoted"` or `key:/regex/`.
        let delimited_value = i < chars.len() && chars[i] == ':';
        let (neg, bare) = match word.strip_prefix('-') {
            Some(b) if b.contains(':') || delimited_value => (true, b),
            _ => (false, word.as_str()),
        };
        let split = if delimited_value { Some((bare, "")) } else { bare.split_once(':') };
        if let Some((k, v)) = split {
            let k = k.to_ascii_lowercase();
            if QUALIFIERS.contains(&k.as_str()) {
                let val = if delimited_value {
                    let d = chars[i + 1];
                    match delimited(&chars, i + 2, d, d == '/') {
                        Some((s, j)) => {
                            i = j;
                            if d == '"' { QVal::Quoted(s) } else { QVal::Regex(s) }
                        }
                        None => {
                            i += 1;
                            QVal::Plain(String::new())
                        }
                    }
                } else {
                    QVal::Plain(v.to_owned())
                };
                if neg {
                    out.push(Tok::Not);
                }
                out.push(Tok::Qual(k, val));
                continue;
            }
        }
        if delimited_value {
            // "foo:" followed by a quote or slash but not a qualifier: keep it in the word.
            let mut w = word;
            w.push(':');
            i += 1;
            out.push(Tok::Word(w));
            continue;
        }
        match word.as_str() {
            "OR" => out.push(Tok::Or),
            "AND" => {}
            "NOT" => out.push(Tok::Not),
            _ => out.push(Tok::Word(word)),
        }
    }
    out
}

#[derive(Debug)]
enum Node {
    And(Vec<Node>),
    Or(Vec<Node>),
    Not(Box<Node>),
    /// Matches content or path; `plan` selects candidates by trigram.
    Content { re: Regex, plan: Plan },
    Path(Regex),
    Lang(String),
    Ext(String),
    True,
}

/// Trigram plan: which trigrams a matching document must contain.
#[derive(Debug, Clone, PartialEq)]
enum Plan {
    All,
    Lit(Vec<u8>),
    And(Vec<Plan>),
    Or(Vec<Plan>),
}

struct Parser {
    toks: Vec<Tok>,
    at: usize,
    case: bool,
}

impl Parser {
    fn or(&mut self) -> Result<Node, String> {
        let mut alts = vec![self.and()?];
        while self.toks.get(self.at) == Some(&Tok::Or) {
            self.at += 1;
            alts.push(self.and()?);
        }
        Ok(if alts.len() == 1 { alts.pop().unwrap() } else { Node::Or(alts) })
    }

    fn and(&mut self) -> Result<Node, String> {
        let mut xs = Vec::new();
        while let Some(t) = self.toks.get(self.at) {
            if *t == Tok::Or || *t == Tok::Close {
                break;
            }
            xs.push(self.unary()?);
        }
        Ok(match xs.len() {
            0 => Node::True,
            1 => xs.pop().unwrap(),
            _ => Node::And(xs),
        })
    }

    fn unary(&mut self) -> Result<Node, String> {
        match self.toks.get(self.at).cloned() {
            Some(Tok::Not) => {
                self.at += 1;
                if matches!(self.toks.get(self.at), None | Some(Tok::Or) | Some(Tok::Close)) {
                    return Err("NOT needs something to negate".into());
                }
                Ok(Node::Not(Box::new(self.unary()?)))
            }
            Some(Tok::Open) => {
                self.at += 1;
                let n = self.or()?;
                if self.toks.get(self.at) == Some(&Tok::Close) {
                    self.at += 1;
                }
                Ok(n)
            }
            Some(t) => {
                self.at += 1;
                self.atom(t)
            }
            None => Ok(Node::True),
        }
    }

    fn regex(&self, pattern: &str, case: bool) -> Result<Regex, String> {
        RegexBuilder::new(pattern)
            .case_insensitive(!case)
            .multi_line(true)
            .size_limit(1 << 22)
            .build()
            .map_err(|e| format!("invalid regular expression: {e}"))
    }

    fn atom(&mut self, t: Tok) -> Result<Node, String> {
        Ok(match t {
            Tok::Word(s) | Tok::Phrase(s) => {
                if s.is_empty() {
                    return Ok(Node::True);
                }
                Node::Content { re: self.regex(&regex::escape(&s), self.case)?, plan: Plan::Lit(s.into_bytes()) }
            }
            Tok::Regex(s) => {
                let re = self.regex(&s, self.case)?;
                let plan = regex_syntax::ParserBuilder::new()
                    .multi_line(true)
                    .build()
                    .parse(&s)
                    .map(|h| hir_plan(&h))
                    .unwrap_or(Plan::All);
                Node::Content { re, plan }
            }
            Tok::Qual(k, v) => match k.as_str() {
                "path" => Node::Path(match v {
                    QVal::Regex(r) => self.regex(&r, false)?,
                    QVal::Plain(s) | QVal::Quoted(s) if s.contains(['*', '?']) => self.regex(&glob(&s), false)?,
                    QVal::Plain(s) | QVal::Quoted(s) => self.regex(&regex::escape(&s), false)?,
                }),
                "language" | "lang" => Node::Lang(qtext(v).to_lowercase()),
                "extension" | "ext" => Node::Ext(qtext(v).trim_start_matches('.').to_lowercase()),
                _ => Node::True, // case: (read before parsing), repo:/org:/user: (the gateway's)
            },
            Tok::Or | Tok::Not | Tok::Open | Tok::Close => Node::True,
        })
    }
}

fn qtext(v: QVal) -> String {
    match v {
        QVal::Plain(s) | QVal::Quoted(s) | QVal::Regex(s) => s,
    }
}

/// A path glob as a regex: `**` any path, `*` within a component, `?` one character; matched
/// against the whole path or a suffix that starts a component.
fn glob(g: &str) -> String {
    let mut re = String::from("(?:^|/)");
    let g = g.trim_start_matches('/');
    let mut it = g.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '*' if it.peek() == Some(&'*') => {
                it.next();
                re.push_str(".*");
            }
            '*' => re.push_str("[^/]*"),
            '?' => re.push_str("[^/]"),
            c => re.push_str(&regex::escape(&c.to_string())),
        }
    }
    re.push('$');
    re
}

/// Required literals of a regex, as a trigram plan.
fn hir_plan(h: &Hir) -> Plan {
    match h.kind() {
        HirKind::Literal(l) => Plan::Lit(l.0.to_vec()),
        HirKind::Class(c) => match class_char(c) {
            Some(b) => Plan::Lit(b),
            None => Plan::All,
        },
        HirKind::Capture(c) => hir_plan(&c.sub),
        // At least one copy is required; wrapped so it doesn't merge with its neighbours.
        HirKind::Repetition(r) if r.min >= 1 => Plan::And(vec![hir_plan(&r.sub)]),
        HirKind::Concat(xs) => {
            let mut parts = Vec::new();
            let mut lit: Vec<u8> = Vec::new();
            for x in xs {
                match hir_plan(x) {
                    Plan::Lit(b) => lit.extend(b),
                    p => {
                        if !lit.is_empty() {
                            parts.push(Plan::Lit(std::mem::take(&mut lit)));
                        }
                        parts.push(p);
                    }
                }
            }
            if !lit.is_empty() {
                parts.push(Plan::Lit(lit));
            }
            Plan::And(parts)
        }
        HirKind::Alternation(xs) => Plan::Or(xs.iter().map(hir_plan).collect()),
        _ => Plan::All,
    }
}

/// A class that is one character, or one ASCII letter in both cases: its (lowercased) bytes.
fn class_char(c: &Class) -> Option<Vec<u8>> {
    let chars: Vec<char> = match c {
        Class::Unicode(u) => {
            let mut v = Vec::new();
            for r in u.ranges() {
                if (r.end() as u32) - (r.start() as u32) > 1 || v.len() > 2 {
                    return None;
                }
                v.extend(r.start()..=r.end());
            }
            v
        }
        Class::Bytes(b) => {
            let mut v = Vec::new();
            for r in b.ranges() {
                if r.end() - r.start() > 1 || v.len() > 2 || r.end() >= 0x80 {
                    return None;
                }
                v.extend((r.start()..=r.end()).map(char::from));
            }
            v
        }
    };
    match chars.as_slice() {
        [c] => Some(c.to_string().into_bytes()),
        [a, b] if a.is_ascii_alphabetic() && a.to_ascii_lowercase() == b.to_ascii_lowercase() => {
            Some(vec![a.to_ascii_lowercase() as u8])
        }
        _ => None,
    }
}

// ---------------------------------------------------------------------------------------------
// Candidates

/// A set of doc ids; `None` means every doc.
type Set = Option<Vec<u64>>;

fn bits(n: usize) -> Vec<u64> {
    vec![0; n.div_ceil(64)]
}
fn set_bit(b: &mut [u64], i: usize) {
    b[i / 64] |= 1 << (i % 64);
}
fn get_bit(b: &[u64], i: usize) -> bool {
    b[i / 64] >> (i % 64) & 1 == 1
}

fn and_sets(a: Set, b: Set) -> Set {
    match (a, b) {
        (None, x) | (x, None) => x,
        (Some(mut a), Some(b)) => {
            a.iter_mut().zip(&b).for_each(|(x, y)| *x &= y);
            Some(a)
        }
    }
}

fn or_sets(a: Set, b: Set) -> Set {
    match (a, b) {
        (Some(mut a), Some(b)) => {
            a.iter_mut().zip(&b).for_each(|(x, y)| *x |= y);
            Some(a)
        }
        _ => None,
    }
}

fn plan_set(seg: &Segment, p: &Plan) -> Set {
    match p {
        Plan::All => None,
        Plan::Lit(s) if s.len() < 3 => None,
        Plan::Lit(s) => {
            let mut tris: Vec<u32> = s.windows(3).map(trigram).collect();
            tris.sort_unstable();
            tris.dedup();
            let mut acc: Set = None;
            for t in tris {
                let mut b = bits(seg.docs.len());
                for d in seg.postings(t) {
                    set_bit(&mut b, d as usize);
                }
                acc = and_sets(acc, Some(b));
            }
            acc
        }
        Plan::And(xs) => xs.iter().fold(None, |acc, x| and_sets(acc, plan_set(seg, x))),
        Plan::Or(xs) => {
            let mut it = xs.iter();
            let first = it.next().map_or(None, |x| plan_set(seg, x));
            it.fold(first, |acc, x| if acc.is_none() { None } else { or_sets(acc, plan_set(seg, x)) })
        }
    }
}

fn path_set(seg: &Segment, f: impl Fn(&str) -> bool) -> Set {
    let mut b = bits(seg.docs.len());
    for (i, d) in seg.docs.iter().enumerate() {
        if f(&d.path) {
            set_bit(&mut b, i);
        }
    }
    Some(b)
}

fn candidates(seg: &Segment, n: &Node) -> Set {
    match n {
        Node::True | Node::Not(_) => None,
        Node::Content { re, plan } => match plan_set(seg, plan) {
            None => None,
            // Content candidates, plus docs whose path matches.
            Some(c) => or_sets(Some(c), path_set(seg, |p| re.is_match(p.as_bytes()))),
        },
        Node::Path(re) => path_set(seg, |p| re.is_match(p.as_bytes())),
        Node::Lang(l) => path_set(seg, |p| lang_matches(p, l)),
        Node::Ext(e) => path_set(seg, |p| ext_matches(p, e)),
        Node::And(xs) => xs.iter().fold(None, |acc, x| and_sets(acc, candidates(seg, x))),
        Node::Or(xs) => {
            let mut acc = Some(bits(seg.docs.len()));
            for x in xs {
                acc = or_sets(acc, candidates(seg, x));
                if acc.is_none() {
                    break;
                }
            }
            acc
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Verification

fn ext_matches(path: &str, e: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.rsplit_once('.').is_some_and(|(_, x)| x.eq_ignore_ascii_case(e))
}

fn lang_matches(path: &str, l: &str) -> bool {
    language(path).is_some_and(|name| {
        name.eq_ignore_ascii_case(l) || ALIASES.iter().any(|(a, n)| *a == l && *n == name)
    })
}

const ALIASES: &[(&str, &str)] = &[
    ("rs", "Rust"),
    ("ts", "TypeScript"),
    ("js", "JavaScript"),
    ("py", "Python"),
    ("golang", "Go"),
    ("cpp", "C++"),
    ("c#", "C#"),
    ("csharp", "C#"),
    ("sh", "Shell"),
    ("bash", "Shell"),
    ("md", "Markdown"),
    ("yml", "YAML"),
    ("rb", "Ruby"),
];

/// The file's language, GitHub linguist names, by file name or extension.
pub fn language(path: &str) -> Option<&'static str> {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name {
        "Dockerfile" => return Some("Dockerfile"),
        "Makefile" | "GNUmakefile" => return Some("Makefile"),
        "Cargo.lock" => return Some("TOML"),
        _ => {}
    }
    let ext = name.rsplit_once('.')?.1.to_ascii_lowercase();
    Some(match ext.as_str() {
        "rs" => "Rust",
        "ts" | "mts" | "cts" => "TypeScript",
        "tsx" => "TSX",
        "js" | "mjs" | "cjs" => "JavaScript",
        "jsx" => "JavaScript",
        "py" => "Python",
        "go" => "Go",
        "c" | "h" => "C",
        "cc" | "cpp" | "cxx" | "hpp" | "hh" | "hxx" => "C++",
        "cs" => "C#",
        "java" => "Java",
        "kt" | "kts" => "Kotlin",
        "swift" => "Swift",
        "rb" => "Ruby",
        "php" => "PHP",
        "sh" | "bash" | "zsh" => "Shell",
        "md" | "markdown" => "Markdown",
        "json" | "jsonc" => "JSON",
        "yml" | "yaml" => "YAML",
        "toml" => "TOML",
        "html" | "htm" => "HTML",
        "css" => "CSS",
        "scss" => "SCSS",
        "astro" => "Astro",
        "vue" => "Vue",
        "svelte" => "Svelte",
        "sql" => "SQL",
        "lua" => "Lua",
        "zig" => "Zig",
        "hs" => "Haskell",
        "ml" | "mli" => "OCaml",
        "ex" | "exs" => "Elixir",
        "erl" => "Erlang",
        "scala" => "Scala",
        "dart" => "Dart",
        "r" => "R",
        "pl" | "pm" => "Perl",
        "xml" => "XML",
        "txt" => "Text",
        _ => return None,
    })
}

struct Doc<'a> {
    path: &'a str,
    content: &'a [u8],
}

fn eval(n: &Node, d: &Doc) -> bool {
    match n {
        Node::True => true,
        Node::And(xs) => xs.iter().all(|x| eval(x, d)),
        Node::Or(xs) => xs.iter().any(|x| eval(x, d)),
        Node::Not(x) => !eval(x, d),
        Node::Content { re, .. } => re.is_match(d.content) || re.is_match(d.path.as_bytes()),
        Node::Path(re) => re.is_match(d.path.as_bytes()),
        Node::Lang(l) => lang_matches(d.path, l),
        Node::Ext(e) => ext_matches(d.path, e),
    }
}

/// Content regexes that aren't negated: the ones whose matches are shown.
fn positives<'a>(n: &'a Node, neg: bool, out: &mut Vec<&'a Regex>) {
    match n {
        Node::And(xs) | Node::Or(xs) => xs.iter().for_each(|x| positives(x, neg, out)),
        Node::Not(x) => positives(x, !neg, out),
        Node::Content { re, .. } if !neg => out.push(re),
        _ => {}
    }
}

fn utf16_len(b: &[u8]) -> usize {
    String::from_utf8_lossy(b).encode_utf16().count()
}

/// Up to 5 matching lines with their ranges, and how many lines matched in all (of each term's
/// first 1000 matches).
fn line_matches(content: &[u8], res: &[&Regex]) -> (Vec<Value>, usize) {
    let mut spans: Vec<(usize, usize)> = Vec::new();
    for re in res {
        spans.extend(re.find_iter(content).filter(|m| m.end() > m.start()).take(1000).map(|m| (m.start(), m.end())));
    }
    spans.sort_unstable();
    let mut out = Vec::new();
    let mut i = 0;
    let (mut line_no, mut counted_to) = (1usize, 0usize);
    while i < spans.len() && out.len() < MAX_LINES {
        let s = spans[i].0;
        line_no += memchr::memchr_iter(b'\n', &content[counted_to..s]).count();
        counted_to = s;
        let ls = memchr::memrchr(b'\n', &content[..s]).map_or(0, |p| p + 1);
        let mut le = memchr::memchr(b'\n', &content[s..]).map_or(content.len(), |p| s + p);
        if le > ls && content[le - 1] == b'\r' {
            le -= 1;
        }
        let mut line_spans = Vec::new();
        while i < spans.len() && spans[i].0 < le.max(s + 1) {
            line_spans.push((spans[i].0, spans[i].1.min(le)));
            i += 1;
        }
        // Long lines are cut to a window around the first match (on a char boundary).
        let (mut ws, mut we) = (ls, le);
        if le - ls > MAX_LINE {
            ws = s.saturating_sub(MAX_LINE / 5).max(ls);
            we = (ws + MAX_LINE).min(le);
            while ws > ls && (content[ws] & 0xC0) == 0x80 {
                ws -= 1;
            }
            while we < le && (content[we] & 0xC0) == 0x80 {
                we += 1;
            }
        }
        let mut ranges: Vec<[usize; 2]> = Vec::new();
        for (a, b) in line_spans {
            if a >= we {
                break;
            }
            let (a, b) = (a.max(ws), b.min(we));
            let r = [utf16_len(&content[ws..a]), utf16_len(&content[ws..b])];
            match ranges.last_mut() {
                Some(last) if r[0] <= last[1] => last[1] = last[1].max(r[1]),
                _ => ranges.push(r),
            }
        }
        out.push(json!({"line": line_no, "text": String::from_utf8_lossy(&content[ws..we]), "ranges": ranges}));
    }
    // The lines past MAX_LINES: counted, not shown.
    let mut lines = out.len();
    let mut line_end = 0;
    for &(s, _) in &spans[i..] {
        if s >= line_end {
            lines += 1;
            line_end = memchr::memchr(b'\n', &content[s..]).map_or(content.len(), |p| s + p + 1);
        }
    }
    (out, lines)
}

struct Hit {
    repo: usize,
    seg: usize,
    doc: usize,
    score: f64,
}

/// Run a query over parsed segments: `repos[i]` = (name, segments oldest first).
pub fn run(repos: &[(String, Vec<Arc<Segment>>)], q: &str, page: usize, per_page: usize, deadline: Duration) -> Result<Value, String> {
    let t0 = Instant::now();
    let toks = tokenize(q);
    let case = toks.iter().any(|t| matches!(t, Tok::Qual(k, v) if k == "case" && matches!(qtext(v.clone()).to_ascii_lowercase().as_str(), "yes" | "true" | "sensitive")));
    let mut p = Parser { toks, at: 0, case };
    let mut root = p.or()?;
    while p.at < p.toks.len() {
        // Stray closing parens: parse the rest and AND it in.
        p.at += 1;
        let rest = p.or()?;
        root = Node::And(vec![root, rest]);
    }
    if matches!(root, Node::True) {
        return Err("the query is empty".into());
    }
    let mut shown = Vec::new();
    positives(&root, false, &mut shown);
    let mut hits = Vec::new();
    let mut incomplete = false;
    // Files in what was searched whose content isn't indexed (over MAX_TEXT, binary or minified):
    // a content query can't match them, only their paths.
    let mut path_only = 0;
    'outer: for (ri, (_, segs)) in repos.iter().enumerate() {
        let live = liveness(segs);
        for (si, seg) in segs.iter().enumerate() {
            path_only += seg.docs.iter().enumerate().filter(|&(di, d)| live[si][di] && !d.text).count();
        }
        for (si, seg) in segs.iter().enumerate() {
            let cand = candidates(seg, &root);
            for di in 0..seg.docs.len() {
                if !live[si][di] || cand.as_ref().is_some_and(|c| !get_bit(c, di)) {
                    continue;
                }
                if t0.elapsed() > deadline {
                    incomplete = true;
                    break 'outer;
                }
                let d = &seg.docs[di];
                let doc = Doc { path: &d.path, content: seg.content(di) };
                if !eval(&root, &doc) {
                    continue;
                }
                let mut score = 1.0;
                let name = d.path.rsplit('/').next().unwrap_or(&d.path);
                for re in &shown {
                    if re.is_match(name.as_bytes()) {
                        score += 20.0;
                    } else if re.is_match(d.path.as_bytes()) {
                        score += 10.0;
                    }
                    let n = re.find_iter(doc.content).take(MAX_COUNT).count();
                    score += (1.0 + n as f64).ln() * 4.0;
                }
                // Shorter paths first among equals.
                score -= d.path.len() as f64 / 1000.0;
                hits.push(Hit { repo: ri, seg: si, doc: di, score });
            }
        }
    }
    hits.sort_by(|a, b| {
        b.score.total_cmp(&a.score).then_with(|| {
            let pa = &repos[a.repo].1[a.seg].docs[a.doc].path;
            let pb = &repos[b.repo].1[b.seg].docs[b.doc].path;
            repos[a.repo].0.cmp(&repos[b.repo].0).then(pa.cmp(pb))
        })
    });
    let items: Vec<Value> = hits
        .iter()
        .skip((page - 1) * per_page)
        .take(per_page)
        .map(|h| {
            let seg = &repos[h.repo].1[h.seg];
            let d = &seg.docs[h.doc];
            let (matches, match_lines) = line_matches(seg.content(h.doc), &shown);
            json!({
                "repo": repos[h.repo].0,
                "path": d.path,
                "sha": d.oid.to_string(),
                "language": language(&d.path),
                "score": (h.score * 1000.0).round() / 1000.0,
                "matches": matches,
                "match_lines": match_lines,
                "content_indexed": d.text,
            })
        })
        .collect();
    Ok(json!({"total_count": hits.len(), "incomplete_results": incomplete, "path_only": path_only, "items": items}))
}

pub fn query(cfg: &Cfg, r: QueryReq) -> Result<Value, QueryError> {
    let page = r.page.unwrap_or(1);
    let per_page = r.per_page.unwrap_or(30);
    if page == 0 || per_page == 0 || per_page > 100 {
        return Err(QueryError::Invalid("page must be ≥ 1 and per_page 1..100".into()));
    }
    if r.repos.len() > 100 {
        return Err(QueryError::Invalid("at most 100 repositories per query".into()));
    }
    let mut repos = Vec::with_capacity(r.repos.len());
    for rr in &r.repos {
        if !super::valid_repo(&rr.repo) || rr.segments.len() > 2 * super::search::MAX_SEGMENTS {
            return Err(QueryError::Invalid(format!("invalid repository {}", rr.repo)));
        }
        let mut segs = Vec::new();
        for k in &rr.segments {
            segs.push(load(cfg, &rr.repo, k).map_err(QueryError::Failed)?);
        }
        repos.push((rr.repo.clone(), segs));
    }
    run(&repos, &r.q, page, per_page, DEADLINE).map_err(QueryError::Invalid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::search::tests::doc;
    use crate::search::write_segment;

    fn seg(docs: &[(&str, &str)], deleted: &[&str]) -> Arc<Segment> {
        let d: Vec<_> = docs.iter().map(|(p, t)| doc(p, t)).collect();
        let del: Vec<String> = deleted.iter().map(|s| s.to_string()).collect();
        Arc::new(Segment::parse(write_segment(&d, &del)).unwrap())
    }

    fn paths(v: &Value) -> Vec<String> {
        let mut p: Vec<String> = v["items"].as_array().unwrap().iter().map(|i| i["path"].as_str().unwrap().to_owned()).collect();
        p.sort();
        p
    }

    fn corpus() -> Vec<(String, Vec<Arc<Segment>>)> {
        vec![(
            "r".into(),
            vec![seg(
                &[
                    ("src/main.rs", "fn main() {\n    println!(\"Hello, world\");\n}\n"),
                    ("src/lib.rs", "pub fn hello() -> u32 { 42 }\n// TODO: world peace\n"),
                    ("web/app.ts", "export const hello = () => 'hello world';\n"),
                    ("README.md", "# Hello\nThis is the readme. foo_bar baz\n"),
                    ("docs/Notes.txt", "nothing to see\n"),
                ],
                &[],
            )],
        )]
    }

    fn q(s: &str) -> Value {
        run(&corpus(), s, 1, 100, DEADLINE).unwrap()
    }

    #[test]
    fn terms_and_phrases() {
        assert_eq!(paths(&q("hello")), vec!["README.md", "src/lib.rs", "src/main.rs", "web/app.ts"]);
        assert_eq!(paths(&q("hello world")), vec!["src/lib.rs", "src/main.rs", "web/app.ts"]);
        assert_eq!(paths(&q("\"hello world\"")), vec!["web/app.ts"]);
        assert_eq!(paths(&q("\"Hello, world\"")), vec!["src/main.rs"]);
    }

    #[test]
    fn case_sensitivity() {
        assert_eq!(paths(&q("Hello case:yes")), vec!["README.md", "src/main.rs"]);
        assert_eq!(paths(&q("HELLO")).len(), 4);
    }

    #[test]
    fn boolean_ops() {
        assert_eq!(paths(&q("println OR readme")), vec!["README.md", "src/main.rs"]);
        assert_eq!(paths(&q("hello NOT world")), vec!["README.md"]);
        assert_eq!(paths(&q("hello -path:src")), vec!["README.md", "web/app.ts"]);
        assert_eq!(paths(&q("(println OR readme) hello")), vec!["README.md", "src/main.rs"]);
        assert_eq!(paths(&q("hello world OR readme")), vec!["README.md", "src/lib.rs", "src/main.rs", "web/app.ts"]);
    }

    #[test]
    fn qualifiers() {
        assert_eq!(paths(&q("hello path:src")), vec!["src/lib.rs", "src/main.rs"]);
        assert_eq!(paths(&q("hello path:*.rs")), vec!["src/lib.rs", "src/main.rs"]);
        assert_eq!(paths(&q("hello path:src/**")), vec!["src/lib.rs", "src/main.rs"]);
        assert_eq!(paths(&q("hello language:rust")), vec!["src/lib.rs", "src/main.rs"]);
        assert_eq!(paths(&q("hello language:TypeScript")), vec!["web/app.ts"]);
        assert_eq!(paths(&q("hello extension:md")), vec!["README.md"]);
        assert_eq!(paths(&q("path:\"docs/\"")), vec!["docs/Notes.txt"]);
        assert_eq!(paths(&q("hello repo:r")).len(), 4);
    }

    #[test]
    fn regexes() {
        assert_eq!(paths(&q("/fn \\w+\\(\\)/")), vec!["src/lib.rs", "src/main.rs"]);
        assert_eq!(paths(&q("/foo_(bar|qux)/")), vec!["README.md"]);
        assert_eq!(paths(&q("/^\\/\\/ TODO/")), vec!["src/lib.rs"]);
        assert_eq!(paths(&q("/4[0-9]/")), vec!["src/lib.rs"]);
        assert!(matches!(run(&corpus(), "/(unclosed/", 1, 10, DEADLINE), Err(_)));
    }

    #[test]
    fn regex_plans() {
        let plan = |s: &str| hir_plan(&regex_syntax::ParserBuilder::new().build().parse(s).unwrap());
        assert_eq!(plan("abc"), Plan::Lit(b"abc".to_vec()));
        // a+b must not become the literal "ab..." around the repetition.
        assert_eq!(plan("xa+by"), Plan::And(vec![Plan::Lit(b"x".to_vec()), Plan::And(vec![Plan::Lit(b"a".to_vec())]), Plan::Lit(b"by".to_vec())]));
        assert_eq!(plan("(?i)abc"), Plan::And(vec![Plan::Lit(b"abc".to_vec())]));
        assert_eq!(plan("foo|bar"), Plan::Or(vec![Plan::Lit(b"foo".to_vec()), Plan::Lit(b"bar".to_vec())]));
        assert_eq!(plan("a.*b"), Plan::And(vec![Plan::Lit(b"a".to_vec()), Plan::All, Plan::Lit(b"b".to_vec())]));
    }

    #[test]
    fn short_terms_scan() {
        assert_eq!(paths(&q("42")), vec!["src/lib.rs"]);
        assert_eq!(paths(&q("fn")), vec!["src/lib.rs", "src/main.rs"]);
    }

    #[test]
    fn path_matches_count() {
        // "notes" is only in a path.
        let v = q("notes");
        assert_eq!(paths(&v), vec!["docs/Notes.txt"]);
        assert_eq!(v["items"][0]["matches"].as_array().unwrap().len(), 0);
        // A filename hit ranks first.
        let v = q("readme");
        assert_eq!(v["items"][0]["path"], "README.md");
    }

    #[test]
    fn line_matches_and_ranges() {
        let v = q("world");
        let main = v["items"].as_array().unwrap().iter().find(|i| i["path"] == "src/main.rs").unwrap();
        assert_eq!(main["matches"], json!([{"line": 2, "text": "    println!(\"Hello, world\");", "ranges": [[21, 26]]}]));
        assert_eq!(main["language"], "Rust");
        // At most 5 lines; UTF-16 offsets.
        let text = (0..10).map(|i| format!("é{i} needle needle")).collect::<Vec<_>>().join("\n");
        let r = vec![("x".to_string(), vec![seg(&[("f", &text)], &[])])];
        let v = run(&r, "needle", 1, 10, DEADLINE).unwrap();
        let m = v["items"][0]["matches"].as_array().unwrap();
        assert_eq!(m.len(), 5);
        assert_eq!(m[0], json!({"line": 1, "text": "é0 needle needle", "ranges": [[3, 9], [10, 16]]}));
        assert_eq!(m[4]["line"], 5);
        // All 10 lines are counted, though 5 are shown; two matches on one line are one line.
        assert_eq!(v["items"][0]["match_lines"], 10);
        assert_eq!(v["items"][0]["content_indexed"], true);
        assert_eq!(main["match_lines"], 1);
    }

    #[test]
    fn path_only_files_are_said() {
        // A file indexed by path only (too big, binary or minified): its path matches, its content
        // can't, and the answer counts it among what was searched, matched or not.
        let mut big = doc("assets/needle.min.js", "");
        big.text = None;
        let mut other = doc("vendor/blob.bin", "");
        other.text = None;
        let d = vec![doc("src/a.rs", "needle"), big, other];
        let r = vec![("r".to_string(), vec![Arc::new(Segment::parse(write_segment(&d, &[])).unwrap())])];
        let v = run(&r, "needle", 1, 10, DEADLINE).unwrap();
        assert_eq!(v["path_only"], 2);
        let min = v["items"].as_array().unwrap().iter().find(|i| i["path"] == "assets/needle.min.js").unwrap();
        assert_eq!(min["content_indexed"], false);
        assert_eq!(min["match_lines"], 0);
        let a = v["items"].as_array().unwrap().iter().find(|i| i["path"] == "src/a.rs").unwrap();
        assert_eq!(a["content_indexed"], true);
    }

    #[test]
    fn shadowing_and_deletes_across_segments() {
        let r = vec![(
            "r".to_string(),
            vec![
                seg(&[("a", "old needle"), ("b", "needle"), ("c", "needle")], &[]),
                seg(&[("a", "new hay")], &["b"]),
            ],
        )];
        assert_eq!(paths(&run(&r, "needle", 1, 10, DEADLINE).unwrap()), vec!["c"]);
        assert_eq!(paths(&run(&r, "hay", 1, 10, DEADLINE).unwrap()), vec!["a"]);
    }

    #[test]
    fn paging_and_deadline() {
        let docs: Vec<(String, String)> = (0..250).map(|i| (format!("f{i:03}"), "needle".to_string())).collect();
        let d: Vec<(&str, &str)> = docs.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
        let r = vec![("r".to_string(), vec![seg(&d, &[])])];
        let v = run(&r, "needle", 3, 100, DEADLINE).unwrap();
        assert_eq!(v["total_count"], 250);
        assert_eq!(v["items"].as_array().unwrap().len(), 50);
        assert_eq!(v["incomplete_results"], false);
        let v = run(&r, "needle", 1, 10, Duration::ZERO).unwrap();
        assert_eq!(v["incomplete_results"], true);
    }

    #[test]
    fn tokenizer() {
        assert_eq!(
            tokenize("foo \"a b\" /x\\/y/ path:\"p q\" -language:go NOT bar OR (baz)"),
            vec![
                Tok::Word("foo".into()),
                Tok::Phrase("a b".into()),
                Tok::Regex("x/y".into()),
                Tok::Qual("path".into(), QVal::Quoted("p q".into())),
                Tok::Not,
                Tok::Qual("language".into(), QVal::Plain("go".into())),
                Tok::Not,
                Tok::Word("bar".into()),
                Tok::Or,
                Tok::Open,
                Tok::Word("baz".into()),
                Tok::Close,
            ]
        );
        assert_eq!(tokenize("std::io a/b"), vec![Tok::Word("std::io".into()), Tok::Word("a/b".into())]);
    }
}
