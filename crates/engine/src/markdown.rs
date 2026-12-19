//! README rendering: CommonMark plus GitHub's extensions (tables, strikethrough, task lists,
//! footnotes) with pulldown-cmark, then sanitized with ammonia. The output is plain HTML with no
//! scripts, styles or event handlers. Relative links and images are rewritten by the caller's
//! resolver (to blob, tree and raw URLs). Heading ids and fragment links get the
//! `user-content-` prefix, as on GitHub, so they can't clobber the page's own ids.
//!
//! External images never reach a viewer's browser directly: each becomes a signed URL on the
//! host's image proxy (`/-/img/<mac>/<url>`, apps/gateway/src/imageproxy.ts), which only this
//! renderer can mint, so a README can't log its readers' addresses or plant tracking pixels.

use hmac::{Hmac, KeyInit, Mac};
use crate::highlight;
use pulldown_cmark::{BlockQuoteKind, CodeBlockKind, CowStr, Event, HeadingLevel, LinkType, Options, Parser, Tag, TagEnd, html};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

/// The image proxy's path prefix; the gateway serves it (apps/gateway/src/imageproxy.ts).
pub const PROXY_PREFIX: &str = "/-/img/";
/// The proxy's key is HMAC-SHA-256(INTERNAL_SECRET, this label): the gateway derives it, and hands
/// it to the engine (GITHOST_PROXY_KEY) in place of the secret. Rotating the secret rotates it.
#[cfg(test)]
const PROXY_LABEL: &str = "githost/image-proxy/v1";
static PROXY_KEY: OnceLock<[u8; 32]> = OnceLock::new();

fn hmac256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut m = Hmac::<sha2::Sha256>::new_from_slice(key).expect("HMAC takes a key of any length");
    m.update(msg);
    m.finalize().into_bytes().into()
}

/// Sets the image proxy's key (64 hex digits, GITHOST_PROXY_KEY), once at start. Until it's set,
/// external images are dropped: nothing reaches a viewer unproxied.
pub fn init_proxy(hex: &str) -> Result<(), String> {
    let b = hex.as_bytes();
    if b.len() != 64 {
        return Err("the proxy key is 64 hex digits".into());
    }
    let nib = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    let mut key = [0u8; 32];
    for (i, k) in key.iter_mut().enumerate() {
        *k = nib(b[2 * i]).zip(nib(b[2 * i + 1])).map(|(h, l)| h << 4 | l).ok_or("the proxy key is 64 hex digits")?;
    }
    PROXY_KEY.get_or_init(|| key);
    Ok(())
}

/// The key the gateway derives from `secret`, as hex (tests).
#[cfg(test)]
fn proxy_key_hex(secret: &str) -> String {
    hmac256(secret.as_bytes(), PROXY_LABEL.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn b64url(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut s = String::with_capacity(data.len().div_ceil(3) * 4);
    for ch in data.chunks(3) {
        let n = (ch[0] as u32) << 16 | (*ch.get(1).unwrap_or(&0) as u32) << 8 | *ch.get(2).unwrap_or(&0) as u32;
        let k = ch.len() + 1;
        for i in 0..k {
            s.push(T[(n >> (18 - 6 * i)) as usize & 63] as char);
        }
    }
    s
}

/// An external image URL → its signed proxy path, or None (not http(s), unparseable, or no key).
/// The MAC (128 bits of HMAC-SHA-256) covers the URL exactly as the path carries it.
pub fn proxied(url: &str) -> Option<String> {
    let key = PROXY_KEY.get()?;
    let abs = match url.strip_prefix("//") {
        Some(rest) => Cow::Owned(format!("https://{rest}")),
        None => Cow::Borrowed(url),
    };
    let parsed = url::Url::parse(&abs).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none_or(str::is_empty) {
        return None;
    }
    let canonical = parsed.as_str();
    let mac = hmac256(key, canonical.as_bytes());
    Some(format!("{PROXY_PREFIX}{}/{}", b64url(&mac[..16]), b64url(canonical.as_bytes())))
}

/// What a relative URL in the document points at.
pub enum Target {
    Link,
    Image,
}

/// GitHub's heading slug: lowercased, punctuation dropped, spaces to hyphens.
pub fn slug(text: &str) -> String {
    text.trim()
        .chars()
        .flat_map(char::to_lowercase)
        .filter_map(|c| match c {
            ' ' => Some('-'),
            c if c.is_alphanumeric() || c == '-' || c == '_' => Some(c),
            _ => None,
        })
        .collect()
}

/// The renderer's output version: bump it whenever `render` writes different HTML for the same
/// source (a sanitizer or syntax fix). Renders stored at push time (record.rs, a status document's
/// `html`) carry it, and the gateway (repo/record.ts MARKDOWN_VERSION, checked by a unit test)
/// computes again any summary rendered by another.
pub const VERSION: u32 = 1;

/// Markdown source → sanitized HTML. `resolve` maps a relative URL (as written, without the
/// `#fragment`) to the URL to emit, or None to leave it as written.
///
/// GitHub's flavor: tables, strikethrough, task lists, footnotes, alerts (`> [!NOTE]`), math
/// (`$…$`, `$$…$$`, as MathML), and bare URLs and email addresses as links. Fenced code is
/// highlighted with the file view's grammars and token classes, so code reads the same everywhere.
pub fn render(src: &str, resolve: &dyn Fn(&str, Target) -> Option<String>) -> String {
    render_with(src, resolve, None)
}

/// What a conversation's references point at: GitHub links `#n`, `owner/repo#n`, `@login` and
/// commit ids in issues, comments and release notes (not in repository files). The caller finds
/// the candidates in the source and looks them up; only those found here are linked.
#[derive(Default, serde::Deserialize)]
pub struct Refs {
    /// `owner/name` of the repository the text belongs to.
    pub full: String,
    /// Issue numbers there that exist: true for a pull request.
    #[serde(default)]
    pub issues: HashMap<u64, bool>,
    /// Logins that exist, lowercased: their account type (`User`, `Bot`, `Organization`).
    #[serde(default)]
    pub accounts: HashMap<String, String>,
    /// Commit id prefixes as written → the full id, for those naming a commit there.
    #[serde(default)]
    pub commits: HashMap<String, String>,
}

/// [`render`], with a conversation's references linked (root-relative URLs).
pub fn render_with(src: &str, resolve: &dyn Fn(&str, Target) -> Option<String>, refs: Option<&Refs>) -> String {
    // Front matter (a leading `---` YAML block) is the writer's metadata, not prose: it's parsed as
    // a metadata block, which push_html doesn't write. The web page shows it as Facts, from the blob.
    let opts = Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS
        | Options::ENABLE_GFM
        | Options::ENABLE_MATH;
    let events = merge_text(money(Parser::new_ext(src, opts).collect(), opts).into_iter());
    // Heading ids: collect each heading's text and give it a unique slug.
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<Event> = Vec::with_capacity(events.len());
    let mut i = 0;
    while i < events.len() {
        if let Event::Start(Tag::Heading { level, id: None, classes, attrs }) = &events[i] {
            let mut text = String::new();
            let mut j = i + 1;
            while j < events.len() && !matches!(events[j], Event::End(TagEnd::Heading(_))) {
                if let Event::Text(t) | Event::Code(t) = &events[j] {
                    text.push_str(t);
                }
                j += 1;
            }
            let base = slug(&text);
            let n = seen.entry(base.clone()).or_insert(0);
            let id = if *n == 0 { base.clone() } else { format!("{base}-{n}") };
            *n += 1;
            let level: HeadingLevel = *level;
            out.push(Event::Start(Tag::Heading { level, id: (!id.is_empty()).then(|| CowStr::from(id)), classes: classes.clone(), attrs: attrs.clone() }));
        } else {
            out.push(events[i].clone());
        }
        i += 1;
    }
    let mut done: Vec<Event> = Vec::with_capacity(out.len() + 8);
    // Task-list items: the checkbox and the item's own text go in one <label>, so the checkbox has
    // an accessible name (axe "label"). It closes before a nested list or at the item's end.
    let mut open = false;
    // Inside a link (Markdown's or raw HTML's), text is never linked again.
    let mut in_link = 0usize;
    // A fenced or indented code block being collected: (language, text).
    let mut code: Option<(String, String)> = None;
    let mut highlight_left = highlight::MAX_BYTES;
    for ev in out {
        if open && matches!(ev, Event::Start(Tag::List(_)) | Event::End(TagEnd::Item) | Event::End(TagEnd::Paragraph) | Event::Start(Tag::Paragraph)) {
            done.push(Event::Html("</label>".into()));
            open = false;
        }
        if let Some((lang, text)) = code.as_mut() {
            match ev {
                Event::Text(t) => text.push_str(&t),
                Event::End(TagEnd::CodeBlock) => {
                    done.push(Event::Html(code_block(lang, text, &mut highlight_left).into()));
                    code = None;
                }
                _ => {}
            }
            continue;
        }
        match ev {
            Event::TaskListMarker(checked) => {
                let c = if checked { " checked" } else { "" };
                done.push(Event::Html(format!("<label><input type=\"checkbox\" disabled{c}> ").into()));
                open = true;
            }
            Event::Start(Tag::CodeBlock(kind)) => {
                let lang = match kind {
                    CodeBlockKind::Fenced(info) => info.split([' ', '\t', ',', '{']).next().unwrap_or("").to_owned(),
                    CodeBlockKind::Indented => String::new(),
                };
                code = Some((lang, String::new()));
            }
            Event::Start(Tag::BlockQuote(Some(kind))) => {
                let (name, title) = alert(kind);
                done.push(Event::Html(format!("<div class=\"markdown-alert markdown-alert-{name}\"><p class=\"markdown-alert-title\">{title}</p>").into()));
            }
            Event::End(TagEnd::BlockQuote(Some(_))) => done.push(Event::Html("</div>".into())),
            Event::InlineMath(t) => done.push(Event::InlineHtml(math(&t, false).into())),
            Event::DisplayMath(t) => done.push(Event::Html(math(&t, true).into())),
            Event::Start(t @ (Tag::Link { .. } | Tag::Image { .. })) => {
                in_link += 1;
                done.push(Event::Start(t));
            }
            Event::End(t @ (TagEnd::Link | TagEnd::Image)) => {
                in_link = in_link.saturating_sub(1);
                done.push(Event::End(t));
            }
            Event::InlineHtml(h) => {
                let lower = h.to_ascii_lowercase();
                // Text inside a raw link, or raw code, keyboard or sample text, is never linked.
                let tag = lower.trim_start_matches('<').trim_start_matches('/');
                let name: String = tag.chars().take_while(char::is_ascii_alphanumeric).collect();
                if matches!(name.as_str(), "a" | "code" | "pre" | "kbd" | "samp") {
                    if lower.starts_with("</") {
                        in_link = in_link.saturating_sub(1);
                    } else if !lower.ends_with("/>") {
                        in_link += 1;
                    }
                }
                done.push(Event::InlineHtml(h));
            }
            Event::Text(t) if in_link == 0 => autolink(t, &mut done, refs),
            ev => done.push(ev),
        }
    }
    if open {
        done.push(Event::Html("</label>".into()));
    }
    let mut raw = String::with_capacity(src.len() * 3 / 2);
    html::push_html(&mut raw, done.into_iter());
    sanitize(&aligned(&raw), resolve)
}

/// Dollar amounts are prose, not math, as on GitHub: a closing `$` with a digit after it closes
/// nothing, so `"$18.77" … "$0.84"` stays two amounts. pulldown-cmark pairs them into one inline
/// math span; such a span goes back to its `$`s around its text, parsed as the prose it is. That
/// parse is the span's alone, without the document's link reference definitions: a `[ref]` link
/// between two amounts stays text.
fn money<'a>(events: Vec<Event<'a>>, opts: Options) -> Vec<Event<'a>> {
    let mut out: Vec<Event<'a>> = Vec::with_capacity(events.len());
    let mut it = events.into_iter().peekable();
    while let Some(ev) = it.next() {
        let Event::InlineMath(tex) = &ev else {
            out.push(ev);
            continue;
        };
        let digit_after = matches!(it.peek(), Some(Event::Text(t)) if t.starts_with(|c: char| c.is_ascii_digit()));
        if !digit_after {
            out.push(ev);
            continue;
        }
        out.push(Event::Text("$".into()));
        // The span's text as inline prose: a paragraph's contents, else the text as it stands.
        let inner: Vec<Event<'static>> = Parser::new_ext(tex, opts - Options::ENABLE_MATH).map(Event::into_static).collect();
        match inner.as_slice() {
            [Event::Start(Tag::Paragraph), body @ .., Event::End(TagEnd::Paragraph)] => out.extend(body.iter().cloned()),
            _ => out.push(Event::Text(tex.clone().into_string().into())),
        }
        out.push(Event::Text("$".into()));
    }
    out
}

/// Adjacent text events as one: the parser splits text at characters that might have opened
/// something (`_`, `*`, `[`), which would cut a URL in two.
fn merge_text<'a>(events: impl Iterator<Item = Event<'a>>) -> Vec<Event<'a>> {
    let mut out: Vec<Event<'a>> = Vec::new();
    for ev in events {
        if let Event::Text(t) = &ev
            && let Some(Event::Text(prev)) = out.last_mut() {
                let mut s = prev.to_string();
                s.push_str(t);
                *prev = CowStr::from(s);
                continue;
            }
        out.push(ev);
    }
    out
}

/// An alert's class name and title, as GitHub writes them.
fn alert(kind: BlockQuoteKind) -> (&'static str, &'static str) {
    match kind {
        BlockQuoteKind::Note => ("note", "Note"),
        BlockQuoteKind::Tip => ("tip", "Tip"),
        BlockQuoteKind::Important => ("important", "Important"),
        BlockQuoteKind::Warning => ("warning", "Warning"),
        BlockQuoteKind::Caution => ("caution", "Caution"),
    }
}

fn escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            c => out.push(c),
        }
    }
    out
}

/// A language name as it may stand in a class (`language-<lang>`).
fn lang_ok(l: &str) -> bool {
    !l.is_empty() && l.len() <= 40 && l.bytes().all(|c| c.is_ascii_alphanumeric() || b"+#-_.".contains(&c))
}

/// A code block as `<pre><code class="language-x">`, highlighted while the document's highlight
/// allowance (`left` bytes) lasts. Mermaid stays as written: the page draws it.
fn code_block(lang: &str, text: &str, left: &mut usize) -> String {
    let class = if lang_ok(lang) { format!(" class=\"language-{}\"", lang.to_ascii_lowercase()) } else { String::new() };
    let lines = (lang != "mermaid" && text.len() <= *left).then(|| highlight::fenced(lang, text)).flatten();
    let body = match lines {
        Some(lines) => {
            *left -= text.len();
            let mut b = lines.join("\n");
            b.push('\n');
            b
        }
        None => escape(text),
    };
    format!("<pre><code{class}>{body}</code></pre>\n")
}

/// TeX → MathML Core, with the source kept in an annotation (screen readers and copying use it).
/// What doesn't parse is shown as written, as GitHub does. An inline formula comes in a
/// `span.math-inline`, which scrolls one wider than the line: WebKit lays inline `math` out as
/// display: inline, where max-width and overflow don't apply (#68).
fn math(tex: &str, display: bool) -> String {
    static CONVERTER: OnceLock<Option<math_core::LatexToMathML>> = OnceLock::new();
    let conv = CONVERTER.get_or_init(|| {
        let cfg = math_core::MathCoreConfig { annotation: true, ..Default::default() };
        math_core::LatexToMathML::new(cfg, vec![]).ok()
    });
    let mode = if display { math_core::MathDisplay::Block } else { math_core::MathDisplay::Inline };
    match conv.as_ref().map(|c| c.convert_with_local_state(tex, mode)) {
        Some(Ok(r)) if display => r.mathml,
        Some(Ok(r)) => format!("<span class=\"math-inline\">{}</span>", r.mathml),
        _ => {
            let d = if display { "$$" } else { "$" };
            format!("<code class=\"math-error\">{d}{}{d}</code>", escape(tex))
        }
    }
}

/// Table cells' alignment as GitHub writes it, `align="center"`, not the parser's inline style:
/// the page's CSP and the sanitizer then need no style attribute at all.
fn aligned(raw: &str) -> String {
    let mut s = raw.to_owned();
    for cell in ["th", "td"] {
        for a in ["left", "center", "right"] {
            s = s.replace(&format!("<{cell} style=\"text-align: {a}\">"), &format!("<{cell} align=\"{a}\">"));
        }
    }
    s
}

/// Bare URLs (`https://…`, `www.…`) and email addresses in `text` become links, as GFM's
/// extended autolinks do; the rest stays text.
fn autolink<'a>(text: CowStr<'a>, out: &mut Vec<Event<'a>>, refs: Option<&Refs>) {
    let found = autolinks(&text);
    let mut at = 0;
    for (start, end, href, email) in found {
        if start > at {
            push_refs(&text[at..start], refs, out);
        }
        let link_type = if email { LinkType::Email } else { LinkType::Autolink };
        out.push(Event::Start(Tag::Link { link_type, dest_url: CowStr::from(href), title: CowStr::from(""), id: CowStr::from("") }));
        out.push(Event::Text(CowStr::from(text[start..end].to_owned())));
        out.push(Event::End(TagEnd::Link));
        at = end;
    }
    if at == 0 && refs.is_none() {
        out.push(Event::Text(text));
    } else if at < text.len() {
        push_refs(&text[at..], refs, out);
    }
}

const fn word(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_'
}

/// `text` as text, with the references `refs` knows linked, as GitHub links them: leftmost first,
/// an issue reference before a commit id before a mention where they start together.
fn push_refs<'a>(text: &str, refs: Option<&Refs>, out: &mut Vec<Event<'a>>) {
    let Some(r) = refs else {
        out.push(Event::Text(CowStr::from(text.to_owned())));
        return;
    };
    let b = text.as_bytes();
    let mut plain = 0;
    let mut i = 0;
    while i < b.len() {
        let prev = (i > 0).then(|| b[i - 1]);
        let hit = issue_ref(text, i, prev).map(|(end, repo, n)| {
            let link = match repo {
                Some(repo) if !repo.eq_ignore_ascii_case(&r.full) => Some(format!("/{repo}/issues/{n}")),
                _ => r.issues.get(&n).map(|pull| format!("/{}/{}/{n}", r.full, if *pull { "pull" } else { "issues" })),
            };
            (end, link.map(|h| format!("<a href=\"{}\" class=\"issue-link\">{}</a>", escape(&h), escape(&text[i..end]))))
        });
        let hit = hit.or_else(|| {
            commit_id(text, i, prev).map(|end| {
                let id = &text[i..end];
                (end, r.commits.get(id).map(|full| format!("<a href=\"/{}/commit/{full}\" class=\"commit-link\"><code>{}</code></a>", escape(&r.full), &id[..7])))
            })
        });
        let hit = hit.or_else(|| {
            mention(text, i, prev).map(|(end, login)| {
                // `@owner/name`: an agent of that owner, when there is one.
                if let Some((e2, name)) = scoped_name(text, i + 1 + login.len()) {
                    let full = format!("{login}/{name}");
                    if r.accounts.get(&full.to_ascii_lowercase()).is_some_and(|k| k == "Bot") {
                        return (e2, Some(format!("<a href=\"/agents/{full}\" class=\"user-mention\">@{full}</a>")));
                    }
                }
                // A bare name in its owner's repositories: the owner's agent of that name wins.
                let owner = r.full.split('/').next().unwrap_or("");
                let mine = format!("{owner}/{login}");
                if !owner.is_empty() && r.accounts.get(&mine.to_ascii_lowercase()).is_some_and(|k| k == "Bot") {
                    return (i + 1 + login.len(), Some(format!("<a href=\"/agents/{mine}\" class=\"user-mention\">@{login}</a>")));
                }
                let kind = r.accounts.get(&login.to_ascii_lowercase());
                let link = kind.map(|k| {
                    // The account's own page: a person's and an organization's at `/<login>`, an agent's
                    // under `/agents/` (users-and-agents).
                    let dir = if k == "Bot" { "agents/" } else { "" };
                    format!("<a href=\"/{dir}{login}\" class=\"user-mention\">@{login}</a>")
                });
                // The mention's trailing `.`, `_` or `-` is the sentence's, not the login's.
                (if link.is_some() { i + 1 + login.len() } else { end }, link)
            })
        });
        match hit {
            Some((end, Some(html))) => {
                if i > plain {
                    out.push(Event::Text(CowStr::from(text[plain..i].to_owned())));
                }
                out.push(Event::InlineHtml(CowStr::from(html)));
                i = end;
                plain = end;
            }
            Some((end, None)) => i = end,
            None => i += 1,
        }
    }
    if plain < b.len() {
        out.push(Event::Text(CowStr::from(text[plain..].to_owned())));
    }
}

/// `#n` or `owner/repo#n` starting at `i`: (end, repo, n). As collab's REF (issues/refs.ts).
fn issue_ref(t: &str, i: usize, prev: Option<u8>) -> Option<(usize, Option<String>, u64)> {
    let b = t.as_bytes();
    if prev.is_some_and(|p| word(p) || b"/#&@.-".contains(&p)) {
        return None;
    }
    let mut j = i;
    let mut repo = None;
    if b[i] != b'#' {
        if !b[i].is_ascii_alphanumeric() {
            return None;
        }
        while j < b.len() && j - i < 39 && (b[j].is_ascii_alphanumeric() || b[j] == b'-') {
            j += 1;
        }
        if j >= b.len() || b[j] != b'/' {
            return None;
        }
        let k = j + 1;
        j = k;
        while j < b.len() && j - k < 100 && (b[j].is_ascii_alphanumeric() || b"._-".contains(&b[j])) {
            j += 1;
        }
        if j == k || j >= b.len() || b[j] != b'#' {
            return None;
        }
        repo = Some(t[i..j].to_owned());
    }
    let d = j + 1;
    let mut e = d;
    while e < b.len() && b[e].is_ascii_digit() {
        e += 1;
    }
    if e == d || e - d > 9 || (e < b.len() && word(b[e])) {
        return None;
    }
    Some((e, repo, t[d..e].parse().ok()?))
}

/// A commit id (7–40 lowercase hex) starting at `i`: its end.
fn commit_id(t: &str, i: usize, prev: Option<u8>) -> Option<usize> {
    let b = t.as_bytes();
    if prev.is_some_and(|p| word(p) || b"@/&#.-".contains(&p)) {
        return None;
    }
    let mut e = i;
    while e < b.len() && (b[e].is_ascii_digit() || (b'a'..=b'f').contains(&b[e])) {
        e += 1;
    }
    ((7..=40).contains(&(e - i)) && !(e < b.len() && (word(b[e]) || b[e] == b'-'))).then_some(e)
}

/// `@login` at `i`: (end of the match, the login without trailing `._-`).
fn mention(t: &str, i: usize, prev: Option<u8>) -> Option<(usize, String)> {
    let b = t.as_bytes();
    if b[i] != b'@' || prev.is_some_and(|p| word(p) || b".`/".contains(&p)) {
        return None;
    }
    let s = i + 1;
    if s >= b.len() || !b[s].is_ascii_alphanumeric() {
        return None;
    }
    let mut e = s + 1;
    while e < b.len() && e - s < 100 && (b[e].is_ascii_alphanumeric() || b"._-".contains(&b[e])) {
        e += 1;
    }
    Some((e, t[s..e].trim_end_matches(['.', '_', '-']).to_owned()))
}

/// The `/name` of an `@owner/name` right after the owner at `at`: (end, name without trailing `._-`).
fn scoped_name(t: &str, at: usize) -> Option<(usize, String)> {
    let b = t.as_bytes();
    let s = at + 1;
    if at >= b.len() || b[at] != b'/' || s >= b.len() || !b[s].is_ascii_alphanumeric() {
        return None;
    }
    let mut e = s + 1;
    while e < b.len() && e - s < 100 && (b[e].is_ascii_alphanumeric() || b"._-".contains(&b[e])) {
        e += 1;
    }
    let name = t[s..e].trim_end_matches(['.', '_', '-']);
    Some((s + name.len(), name.to_owned()))
}

/// GFM's extended autolinks in `t`: `(start, end, href, is email)`, in order (an email's href is
/// the address: the HTML writer adds `mailto:`).
pub(crate) fn autolinks(t: &str) -> Vec<(usize, usize, String, bool)> {
    let b = t.as_bytes();
    let mut found = Vec::new();
    let mut i = 0;
    while i < b.len() {
        // A link starts at the text's start, after whitespace, or after `*`, `_`, `~` or `(`.
        let boundary = i == 0 || matches!(b[i - 1], b' ' | b'\t' | b'\n' | b'\r' | b'*' | b'_' | b'~' | b'(');
        if boundary {
            let rest = &t[i..];
            let lower = rest.get(..8).unwrap_or(rest).to_ascii_lowercase();
            let scheme = if lower.starts_with("https://") {
                Some(8)
            } else if lower.starts_with("http://") {
                Some(7)
            } else if lower.starts_with("www.") {
                Some(0)
            } else {
                None
            };
            if let Some(skip) = scheme
                && let Some(end) = url_end(rest, skip) {
                    let shown = &rest[..end];
                    let href = if skip == 0 { format!("http://{shown}") } else { shown.to_owned() };
                    found.push((i, i + end, href, false));
                    i += end;
                    continue;
                }
        }
        if b[i] == b'@'
            && let Some((start, end)) = email_at(t, i)
                && found.last().is_none_or(|f| f.1 <= start) {
                    found.push((start, end, t[start..end].to_owned(), true));
                    i = end;
                    continue;
                }
        i += 1;
    }
    found
}

/// Where a URL that starts at the beginning of `s` ends, its domain after `skip` bytes; None if
/// the domain isn't valid (GFM: alphanumerics, `_` and `-` in dot-separated parts, no `_` in the
/// last two parts, at least one dot for `www.`).
fn url_end(s: &str, skip: usize) -> Option<usize> {
    let b = s.as_bytes();
    let mut d = skip;
    while d < b.len() && (b[d].is_ascii_alphanumeric() || matches!(b[d], b'.' | b'-' | b'_') || b[d] >= 0x80) {
        d += 1;
    }
    // The domain, without the sentence's period after it.
    let domain = s[skip..d].trim_end_matches('.');
    let parts: Vec<&str> = domain.split('.').collect();
    if domain.is_empty() || parts.iter().any(|p| p.is_empty()) || parts.iter().rev().take(2).any(|p| p.contains('_')) {
        return None;
    }
    if skip == 0 && parts.len() < 2 {
        return None; // `www.` alone
    }
    let mut end = d;
    while end < b.len() && !matches!(b[end], b' ' | b'\t' | b'\n' | b'\r' | b'<') {
        end += 1;
    }
    // Trailing punctuation isn't part of the link; nor is a `)` without its `(`, nor an entity.
    while end > skip {
        let tail = &s[skip..end];
        let last = tail.as_bytes()[tail.len() - 1];
        if matches!(last, b'?' | b'!' | b'.' | b',' | b':' | b'*' | b'_' | b'~' | b'\'' | b'"')
            || (last == b')' && tail.matches(')').count() > tail.matches('(').count())
        {
            end -= 1;
        } else if last == b';' {
            match tail.rfind('&') {
                Some(amp) if amp + 2 < tail.len() && tail[amp + 1..tail.len() - 1].bytes().all(|c| c.is_ascii_alphanumeric()) => end = skip + amp,
                _ => break,
            }
        } else {
            break;
        }
    }
    (end > skip).then_some(end)
}

/// An email address around the `@` at `at`: (start, end), per GFM (local part of alphanumerics
/// and `.+-_`; a domain with a dot, not ending in `-` or `_`).
fn email_at(t: &str, at: usize) -> Option<(usize, usize)> {
    let b = t.as_bytes();
    let mut start = at;
    while start > 0 && (b[start - 1].is_ascii_alphanumeric() || matches!(b[start - 1], b'.' | b'+' | b'-' | b'_')) {
        start -= 1;
    }
    if start == at {
        return None;
    }
    let mut end = at + 1;
    while end < b.len() && (b[end].is_ascii_alphanumeric() || matches!(b[end], b'.' | b'-' | b'_')) {
        end += 1;
    }
    while end > at + 1 && b[end - 1] == b'.' {
        end -= 1;
    }
    let domain = &t[at + 1..end];
    if !domain.contains('.') || domain.ends_with(['-', '_']) || domain.starts_with('.') {
        return None;
    }
    Some((start, end))
}

/// Plain text (a README without a Markdown extension) → `<pre>`.
pub fn plain(src: &str) -> String {
    let mut out = String::with_capacity(src.len() + 16);
    out.push_str("<pre>");
    for c in src.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            c => out.push(c),
        }
    }
    out.push_str("</pre>");
    out
}

/// The URL attributes the resolver rewrites: (is image, value as ammonia passes it to the filter).
type UrlKey = (bool, String);

/// What becomes of a URL attribute.
#[derive(Clone)]
enum Rewrite {
    Keep,
    To(String),
    /// The attribute goes: an image the proxy can't carry.
    Drop,
}

/// ammonia's filter must be `'static`, and the resolver borrows the repository. So: one pass
/// collects the URLs that survive sanitizing, they're resolved here, and a second pass rewrites
/// them from an owned map. (Sanitizing a capped README twice costs a few milliseconds.)
fn sanitize(raw: &str, resolve: &dyn Fn(&str, Target) -> Option<String>) -> String {
    let seen: Arc<Mutex<Vec<UrlKey>>> = Arc::default();
    let rec = seen.clone();
    builder(move |key| {
        rec.lock().unwrap().push(key.clone());
        Rewrite::Keep
    })
    .clean(raw);
    let keys = std::mem::take(&mut *seen.lock().unwrap());
    let map: HashMap<UrlKey, Rewrite> = keys
        .into_iter()
        .map(|k| {
            let to = rewrite(&k.1, if k.0 { Target::Image } else { Target::Link }, resolve);
            (k, to)
        })
        .collect();
    builder(move |key| map.get(key).cloned().unwrap_or(if key.0 { Rewrite::Drop } else { Rewrite::Keep })).clean(raw).to_string()
}

/// MathML Core elements math-core writes, and their attributes.
const MATH_TAGS: &[&str] = &[
    "math", "semantics", "annotation", "mrow", "mi", "mn", "mo", "ms", "mtext", "mspace", "mfrac", "msqrt", "mroot", "msub", "msup",
    "msubsup", "munder", "mover", "munderover", "mmultiscripts", "mprescripts", "mtable", "mtr", "mtd", "mstyle", "mpadded", "mphantom",
    "menclose", "merror",
];
const MATH_ATTRS: &[&str] = &[
    "display", "encoding", "mathvariant", "stretchy", "fence", "separator", "form", "lspace", "rspace", "largeop", "movablelimits",
    "minsize", "maxsize", "symmetric", "accent", "accentunder", "linethickness", "displaystyle", "scriptlevel", "columnspan", "rowspan",
    "width", "height", "depth", "voffset", "notation", "columnalign", "rowalign", "class",
];

/// The sanitizer: GitHub's allowlist (html-pipeline's current defaults, which GitHub's own
/// started from: projects/platform/notebooks/markdown.md has the comparison), plus what this
/// renderer writes (task-list checkboxes, footnotes, alerts, highlighted code, MathML). `url` says
/// what becomes of an `a href`, `img src` and each `srcset` candidate (after ammonia's scheme check).
fn builder(url: impl Fn(&UrlKey) -> Rewrite + Send + Sync + 'static) -> ammonia::Builder<'static> {
    let mut b = ammonia::Builder::default();
    // Links in user content vouch for nothing (search engines) and get no handle on the page.
    b.link_rel(Some("nofollow ugc noopener"));
    b.id_prefix(Some("user-content-"))
        .add_tags(["input", "label", "picture", "source"])
        .add_tags(MATH_TAGS.iter().copied())
        // On every element, as html-pipeline's `all`; values are checked below.
        .add_generic_attributes(["align", "valign", "width", "height", "dir", "id", "aria-label", "aria-hidden", "aria-describedby", "aria-labelledby", "itemprop"])
        .add_tag_attributes("input", ["type", "checked", "disabled"])
        .add_tag_attributes("code", ["class"])
        .add_tag_attributes("span", ["class"])
        .add_tag_attributes("sup", ["class"])
        .add_tag_attributes("div", ["class"])
        .add_tag_attributes("p", ["class"])
        .add_tag_attributes("a", ["name", "class"])
        .add_tag_attributes("img", ["loading"])
        .add_tag_attributes("source", ["srcset", "media", "type"])
        .add_tag_attributes("ol", ["type"])
        .add_tag_attributes("li", ["value"])
        .add_tag_attributes("details", ["open"]);
    for t in MATH_TAGS {
        b.add_tag_attributes(t, MATH_ATTRS.iter().copied());
    }
    b.url_relative(ammonia::UrlRelative::PassThrough);
    // ammonia has already dropped disallowed schemes when the filter runs.
    b.attribute_filter(move |tag, attr, value| {
        let ok = match (tag, attr) {
            ("a", "href") | ("img", "src") => {
                let key = (tag == "img", value.to_owned());
                return match url(&key) {
                    Rewrite::Keep => Some(Cow::Borrowed(value)),
                    Rewrite::To(to) => Some(Cow::Owned(to)),
                    Rewrite::Drop => None,
                };
            }
            // Each candidate's URL as an image's (relative ones resolved, outside ones proxied);
            // one the proxy can't carry drops the candidate.
            ("source", "srcset") => {
                let kept: Vec<String> = value
                    .split(',')
                    .filter_map(|c| {
                        let c = c.trim();
                        let (u, d) = c.split_once(char::is_whitespace).map_or((c, ""), |(u, d)| (u, d.trim()));
                        if u.is_empty() || !d.bytes().all(|x| x.is_ascii_digit() || matches!(x, b'.' | b'w' | b'x')) {
                            return None;
                        }
                        let to = match url(&(true, u.to_owned())) {
                            Rewrite::Keep => u.to_owned(),
                            Rewrite::To(to) => to,
                            Rewrite::Drop => return None,
                        };
                        Some(if d.is_empty() { to } else { format!("{to} {d}") })
                    })
                    .collect();
                return (!kept.is_empty()).then(|| Cow::Owned(kept.join(", ")));
            }
            // `<a name>` is an anchor, prefixed as ids are so it can't clobber the page's.
            ("a", "name") => return Some(Cow::Owned(format!("user-content-{value}"))),
            ("input", "type") => value == "checkbox",
            ("input", "disabled") | ("input", "checked") => true,
            ("code", "class") => value.strip_prefix("language-").is_some_and(lang_ok) || value == "math-error",
            ("span", "class") => value == "math-inline" || value.strip_prefix("t-").is_some_and(|k| k.len() == 1 && k.as_bytes()[0].is_ascii_lowercase()),
            ("sup", "class") => value == "footnote-reference",
            ("div", "class") => {
                value == "footnote-definition"
                    || value.strip_prefix("markdown-alert markdown-alert-").is_some_and(|k| matches!(k, "note" | "tip" | "important" | "warning" | "caution"))
            }
            ("p", "class") => value == "markdown-alert-title",
            ("a", "class") => matches!(value, "issue-link" | "commit-link" | "user-mention"),
            (_, "align") => matches!(value, "left" | "center" | "right" | "justify" | "top" | "middle" | "bottom"),
            (_, "valign") => matches!(value, "top" | "middle" | "bottom" | "baseline"),
            (t, "width" | "height") if !MATH_TAGS.contains(&t) => value.len() <= 6 && value.bytes().all(|c| c.is_ascii_digit() || c == b'%') && !value.is_empty(),
            (_, "dir") => matches!(value, "ltr" | "rtl" | "auto"),
            ("source", "media") => value.len() <= 200 && !value.contains("url("),
            ("source", "type") => value.strip_prefix("image/").is_some_and(|t| !t.is_empty() && t.bytes().all(|c| c.is_ascii_alphanumeric() || b"+.-".contains(&c))),
            ("ol", "type") => matches!(value, "1" | "a" | "A" | "i" | "I"),
            ("li", "value") => value.len() <= 9 && value.bytes().all(|c| c.is_ascii_digit()),
            ("img", "loading") => matches!(value, "lazy" | "eager"),
            // MathML's own attributes: words, numbers and lengths, never URLs or styles.
            (t, a) if MATH_TAGS.contains(&t) && a != "id" => value.len() <= 64 && value.bytes().all(|c| c.is_ascii_alphanumeric() || b" .-+#%/_".contains(&c)) || (a == "encoding" && value == "application/x-tex"),
            _ => true,
        };
        ok.then_some(Cow::Borrowed(value))
    });
    b
}

/// Whether a URL is relative to the document (no scheme, not protocol-relative).
fn is_relative(url: &str) -> bool {
    !url.starts_with("//") && !url.split(['/', '?', '#']).next().unwrap_or("").contains(':')
}

fn rewrite(url: &str, kind: Target, resolve: &dyn Fn(&str, Target) -> Option<String>) -> Rewrite {
    if !is_relative(url) {
        return match kind {
            Target::Link => Rewrite::Keep,
            Target::Image => proxied(url).map_or(Rewrite::Drop, Rewrite::To),
        };
    }
    if let Some(f) = url.strip_prefix('#') {
        return Rewrite::To(format!("#user-content-{f}"));
    }
    let (path, frag) = match url.split_once('#') {
        Some((p, f)) => (p, Some(f)),
        None => (url, None),
    };
    let Some(to) = resolve(path, kind) else { return Rewrite::Keep };
    Rewrite::To(match frag {
        Some(f) if !f.is_empty() => format!("{to}#user-content-{f}"),
        _ => to,
    })
}

/// Resolve `url` (relative, as written in a document at `dir`) to a repository path:
/// `/x` is from the root, `..` climbs (never above the root). Query strings are dropped.
pub fn join(dir: &str, url: &str) -> String {
    let url = url.split('?').next().unwrap_or("");
    let url = percent_decode(url);
    let mut parts: Vec<&str> = if url.starts_with('/') { vec![] } else { dir.split('/').filter(|p| !p.is_empty()).collect() };
    for p in url.split('/') {
        match p {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            p => parts.push(p),
        }
    }
    parts.join("/")
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len()
            && let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Percent-encode a repository path for a URL query value (keeps `/` and unreserved bytes).
pub fn encode_path(p: &str) -> String {
    let mut out = String::with_capacity(p.len());
    for &c in p.as_bytes() {
        if c.is_ascii_alphanumeric() || b"-._~/".contains(&c) {
            out.push(c as char);
        } else {
            out.push_str(&format!("%{c:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The image proxy checks this MAC in TypeScript: it's `openssl dgst -sha256 -hmac key` of the
    /// same message, so a hash or MAC crate that changed a byte fails here, not as every README image
    /// refused.
    #[test]
    fn hmac_sha256_is_the_standard_one() {
        let hex: String =
            hmac256(b"key", b"The quick brown fox jumps over the lazy dog").iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
    }

    fn res(p: &str, k: Target) -> Option<String> {
        let path = join("docs", p);
        Some(match k {
            Target::Link => format!("/blob?path={}", encode_path(&path)),
            Target::Image => format!("/raw?path={}", encode_path(&path)),
        })
    }

    #[test]
    fn renders_and_sanitizes() {
        let html = render("# Hello, World!\n\n## Hello, World!\n\n[a](guide.md#setup) [b](#hello-world) [c](https://x.org/) [d](javascript:alert(1))\n\n![i](<../img/a b.png>)\n\n<script>alert(1)</script><img src=x onerror=alert(1)>\n\n- [x] done\n\n| a |\n|:-:|\n| 1 |\n\n```rust\nfn main() {}\n```\n", &res);
        assert!(html.contains(r#"<h1 id="user-content-hello-world">"#), "{html}");
        assert!(html.contains(r#"<h2 id="user-content-hello-world-1">"#), "{html}");
        assert!(html.contains(r#"href="/blob?path=docs/guide.md#user-content-setup""#), "{html}");
        assert!(html.contains(r##"href="#user-content-hello-world""##), "{html}");
        assert!(html.contains(r#"href="https://x.org/""#), "{html}");
        assert!(!html.contains("javascript"), "{html}");
        assert!(html.contains(r#"src="/raw?path=img/a%20b.png""#), "{html}");
        assert!(!html.contains("<script") && !html.contains("onerror"), "{html}");
        assert!(html.contains(r#"<li><label><input type="checkbox" disabled="" checked=""> done</label></li>"#), "{html}");
        assert!(html.contains(r#"<th align="center">"#) && !html.contains("style="), "{html}");
        assert!(html.contains(r#"<code class="language-rust"><span class="t-t">fn</span>"#), "{html}");
    }

    #[test]
    fn external_images_go_through_the_proxy() {
        init_proxy(&proxy_key_hex("s")).unwrap();
        let html = render("![a](https://img.example/a.png?x=1) ![b](//img.example/b.svg) ![c](ftp://img.example/c.png) ![d](local.png)\n\n<img src=\"http://img.example/d.gif\" width=\"20\">\n\n[l](https://x.org/)\n", &res);
        assert!(!html.contains("img.example/"), "no external image URL reaches the page: {html}");
        let a = proxied("https://img.example/a.png?x=1").unwrap();
        assert!(a.starts_with(PROXY_PREFIX), "{a}");
        assert!(html.contains(&format!(r#"src="{a}""#)), "{html}");
        assert!(html.contains(&format!(r#"src="{}""#, proxied("https://img.example/b.svg").unwrap())), "protocol-relative is https: {html}");
        assert!(html.contains(r#"<img alt="c">"#), "a scheme the proxy can't fetch loses its src: {html}");
        assert!(html.contains(r#"src="/raw?path=docs/local.png""#), "{html}");
        assert!(html.contains(r#"width="20""#), "{html}");
        assert!(html.contains(r#"<a href="https://x.org/" rel="nofollow ugc noopener">"#), "{html}");
        // The gateway checks this: HMAC-SHA-256 under HMAC-SHA-256("s", label), first 16 bytes, base64url;
        // apps/gateway/test/imageproxy.test.ts holds the same vector.
        assert_eq!(proxied("https://img.example/a.png").unwrap(), "/-/img/EPOaq1Y7k63ZCm6Rt5tDYQ/aHR0cHM6Ly9pbWcuZXhhbXBsZS9hLnBuZw");
        assert_eq!(b64url(b"ab"), "YWI");
        assert_eq!(b64url(b"abc"), "YWJj");
    }

    #[test]
    fn alerts_take_githubs_shape() {
        for (kind, title) in [("NOTE", "Note"), ("TIP", "Tip"), ("IMPORTANT", "Important"), ("WARNING", "Warning"), ("CAUTION", "Caution")] {
            let html = render(&format!("> [!{kind}]\n> Body *text*.\n"), &res);
            let name = kind.to_ascii_lowercase();
            assert!(html.starts_with(&format!(r#"<div class="markdown-alert markdown-alert-{name}"><p class="markdown-alert-title">{title}</p>"#)), "{html}");
            assert!(html.contains("<p>Body <em>text</em>.</p>") && html.trim_end().ends_with("</div>"), "{html}");
        }
        // Not an alert: an ordinary quote, and a class a writer types is dropped.
        assert!(render("> [!NOPE]\n> x\n", &res).starts_with("<blockquote>"));
        assert!(!render(r#"<div class="markdown-alert markdown-alert-evil">x</div>"#, &res).contains("markdown-alert-evil"));
    }

    #[test]
    fn bare_urls_and_emails_are_links() {
        let html = render("See https://example.com/a_(b)). and www.example.org, or me@example.com.\n\n`https://no.link` [x](https://x.org) <a href=\"https://y.org\">https://y.org</a> http://localhost:3000/x?y=1.\n", &res);
        assert!(html.contains(r#"<a href="https://example.com/a_(b)" rel="nofollow ugc noopener">https://example.com/a_(b)</a>). and"#), "{html}");
        assert!(html.contains(r#"<a href="http://www.example.org" rel="nofollow ugc noopener">www.example.org</a>,"#), "{html}");
        assert!(html.contains(r#"<a href="mailto:me@example.com" rel="nofollow ugc noopener">me@example.com</a>."#), "{html}");
        assert!(html.contains("<code>https://no.link</code>"), "code is never linked: {html}");
        assert_eq!(html.matches("https://y.org").count(), 2, "a link's text isn't linked again: {html}");
        assert!(html.contains(r#"href="http://localhost:3000/x?y=1""#), "{html}");
        assert!(autolinks("www. and a@b and http:// and x@y_.z-").is_empty(), "{:?}", autolinks("www. and a@b and http:// and x@y_.z-"));
    }

    #[test]
    fn dollar_amounts_are_prose_not_math() {
        let html = render(r#"It reads "$18.77" on the heading line and "$0.84" at 390."#, &res);
        assert!(!html.contains("<math"), "{html}");
        assert!(html.contains("$18.77") && html.contains("$0.84"), "{html}");
        // What lies between stays Markdown.
        let html = render(r#""$5 for **all** of it" or "$10""#, &res);
        assert!(!html.contains("<math") && html.contains("<strong>all</strong>") && html.contains("$5") && html.contains("$10"), "{html}");
        // Math is still math.
        let html = render("where $x^2$ grows", &res);
        assert!(html.contains("<math"), "{html}");
    }

    #[test]
    fn math_is_mathml_with_its_source() {
        let html = render("Inline $x^2$ and\n\n$$\\frac{1}{2}$$\n\nBroken $\\nosuchcommand x$ stays.\n", &res);
        assert!(html.contains(r#"<span class="math-inline"><math><semantics><mrow><msup><mi>x</mi><mn>2</mn></msup>"#) || html.contains(r#"<span class="math-inline"><math><semantics><msup>"#), "{html}");
        assert!(!html.contains(r#"<span class="math-inline"><math display="block">"#), "{html}");
        assert!(html.contains(r#"<math display="block">"#) && html.contains("<mfrac>"), "{html}");
        assert!(html.contains(r#"<annotation encoding="application/x-tex">x^2</annotation>"#), "{html}");
        assert!(html.contains(r#"<code class="math-error">$\nosuchcommand x$</code>"#), "{html}");
        // MathML can't carry a link or script through the sanitizer.
        let evil = render(r#"<math><mi href="javascript:alert(1)" xlink:href="https://x.org">x</mi><maction actiontype="statusline">y</maction><mtext><script>alert(1)</script></mtext></math>"#, &res);
        assert!(!evil.contains("href") && !evil.contains("script") && !evil.contains("maction"), "{evil}");
    }

    #[test]
    fn githubs_allowlist() {
        init_proxy(&proxy_key_hex("s")).unwrap();
        let html = render("<picture><source media=\"(prefers-color-scheme: dark)\" srcset=\"https://img.example/d.png 2x, dark.png\"><img src=\"light.png\" alt=\"logo\" width=\"200\"></picture>\n\n<div align=\"center\"><h1 align=\"center\">T</h1><p align=\"right\">r</p></div>\n\n<table><tr><td width=\"50%\" valign=\"top\" style=\"color:red\">c</td></tr></table>\n\n<a name=\"top\"></a><details open><summary>S</summary>D</details>\n\n<ol start=\"3\" type=\"a\"><li value=\"7\">x</li></ol><kbd>K</kbd><sub>s</sub><ins>i</ins><abbr title=\"t\">a</abbr><ruby>r<rt>t</rt></ruby>\n\n<div align=\"evil\" onclick=\"x()\" style=\"x\" class=\"y\">z</div>\n", &res);
        let dark = proxied("https://img.example/d.png").unwrap();
        assert!(html.contains(&format!(r#"<source media="(prefers-color-scheme: dark)" srcset="{dark} 2x, /raw?path=docs/dark.png">"#)), "{html}");
        assert!(html.contains(r#"<img src="/raw?path=docs/light.png" alt="logo" width="200">"#), "{html}");
        assert!(html.contains(r#"<div align="center"><h1 align="center">T</h1><p align="right">r</p></div>"#), "{html}");
        assert!(html.contains(r#"<td width="50%" valign="top">c</td>"#), "{html}");
        assert!(html.contains(r#"<a name="user-content-top""#), "{html}");
        assert!(html.contains("<details open=\"\"><summary>S</summary>D</details>"), "{html}");
        assert!(html.contains(r#"<ol start="3" type="a"><li value="7">x</li></ol><kbd>K</kbd><sub>s</sub><ins>i</ins><abbr title="t">a</abbr><ruby>r<rt>t</rt></ruby>"#), "{html}");
        assert!(html.contains("<div>z</div>"), "bad values, handlers, styles and classes go: {html}");
        // A srcset candidate the proxy can't carry is dropped, and an empty srcset goes.
        assert!(render(r#"<picture><source srcset="javascript:alert(1) 1x"></picture>"#, &res).contains("<source>"));
    }

    #[test]
    fn code_is_highlighted_as_files_are() {
        let html = render("```ts\nconst x: number = 1; // n\n```\n\n```mermaid\ngraph TD; A-->B\n```\n\n```nosuchlang\n<b>\n```\n\n    indented <i>\n", &res);
        assert!(html.contains(r#"<code class="language-ts"><span class="t-t">const</span>"#), "{html}");
        assert!(html.contains(r#"<span class="t-c"> n</span>"#), "{html}");
        assert!(html.contains("<code class=\"language-mermaid\">graph TD; A--&gt;B\n</code>"), "mermaid is left for the page: {html}");
        assert!(html.contains("<code class=\"language-nosuchlang\">&lt;b&gt;\n</code>"), "{html}");
        assert!(html.contains("<pre><code>indented &lt;i&gt;\n</code></pre>"), "{html}");
        assert!(!render(r#"<span class="t-evil">x</span><span class="t-k">k</span>"#, &res).contains("t-evil"));
    }

    fn atlas() -> Refs {
        Refs {
            full: "acme/atlas".into(),
            issues: [(12, false), (14, true)].into_iter().collect(),
            accounts: [("rhea".to_owned(), "User".to_owned()), ("acme".to_owned(), "Organization".to_owned()), ("builder".to_owned(), "Bot".to_owned())].into_iter().collect(),
            commits: [("abcdef1".to_owned(), "abcdef1234567890abcdef1234567890abcdef12".to_owned())].into_iter().collect(),
        }
    }

    #[test]
    fn references_link_in_conversations() {
        let r = atlas();
        let none = |_: &str, _: Target| None;
        let html = render_with("Fixes #12 and #14, see abcdef1, thanks @rhea. Ask @acme.\n", &none, Some(&r));
        assert!(html.contains(r#"Fixes <a href="/acme/atlas/issues/12" class="issue-link" rel="nofollow ugc noopener">#12</a> and <a href="/acme/atlas/pull/14" class="issue-link" rel="nofollow ugc noopener">#14</a>"#), "{html}");
        assert!(html.contains(r#"see <a href="/acme/atlas/commit/abcdef1234567890abcdef1234567890abcdef12" class="commit-link" rel="nofollow ugc noopener"><code>abcdef1</code></a>"#), "{html}");
        assert!(html.contains(r#"thanks <a href="/rhea" class="user-mention" rel="nofollow ugc noopener">@rhea</a>. Ask <a href="/acme" class="user-mention" rel="nofollow ugc noopener">@acme</a>."#), "{html}");
        let html = render_with("cc @builder\n", &none, Some(&r));
        assert!(html.contains(r#"cc <a href="/agents/builder" class="user-mention" rel="nofollow ugc noopener">@builder</a>"#), "{html}");
        // Unknown numbers and logins stay text; a foreign reference is linked unchecked.
        let html = render_with("#99 @nobody other/repo#3 acme/atlas#12 me@rhea.example\n", &none, Some(&r));
        assert!(html.contains(r##"<p>#99 @nobody <a href="/other/repo/issues/3" class="issue-link" rel="nofollow ugc noopener">other/repo#3</a> <a href="/acme/atlas/issues/12""##), "{html}");
        assert!(html.contains(r#"<a href="mailto:me@rhea.example""#) && !html.contains("user-mention"), "an email isn't a mention: {html}");
        // Never in code, links, kbd or samp, nor in attributes.
        let quiet = "```\n#12 @rhea abcdef1\n```\n\n`#12` [#14](/y) <kbd>#12</kbd> <samp>@rhea</samp> <img alt=\"#12 @rhea\" src=\"i.png\">\n";
        assert!(!render_with(quiet, &none, Some(&r)).contains("class=\"issue-link\"") && !render_with(quiet, &none, Some(&r)).contains("user-mention"));
        // Files aren't conversations: without refs nothing is linked.
        assert!(!render("Fixes #12 @rhea abcdef1\n", &res).contains("<a "));
        // A word's own # or @ isn't a reference; nor are 10 digits or 41 hex.
        let html = render_with("C#12 x@rhea #1234567890 abcdef1234567890abcdef1234567890abcdef123\n", &none, Some(&r));
        assert!(!html.contains("<a "), "{html}");
    }

    #[test]
    fn owned_agents_link_to_their_owners_pages() {
        let mut r = atlas();
        r.accounts.insert("acme/reviewer".into(), "Bot".into());
        r.accounts.insert("rhea/helper".into(), "Bot".into());
        r.accounts.insert("reviewer".into(), "User".into());
        let none = |_: &str, _: Target| None;
        let html = render_with("Ask @acme/reviewer, @rhea/helper. and @reviewer; @acme/devs too.\n", &none, Some(&r));
        assert!(html.contains(r#"Ask <a href="/agents/acme/reviewer" class="user-mention" rel="nofollow ugc noopener">@acme/reviewer</a>, <a href="/agents/rhea/helper" class="user-mention" rel="nofollow ugc noopener">@rhea/helper</a>. and "#), "{html}");
        // A bare name in acme's repository is acme's agent, before a user of that name.
        assert!(html.contains(r#"and <a href="/agents/acme/reviewer" class="user-mention" rel="nofollow ugc noopener">@reviewer</a>;"#), "{html}");
        // `@acme/devs` names no agent: the organization is linked, as before.
        assert!(html.contains(r#"; <a href="/acme" class="user-mention" rel="nofollow ugc noopener">@acme</a>/devs too."#), "{html}");
    }

    #[test]
    fn joins_paths() {
        assert_eq!(join("a/b", "../c.md"), "a/c.md");
        assert_eq!(join("a", "/x/y"), "x/y");
        assert_eq!(join("", "../../x"), "x");
        assert_eq!(join("", "a%20b.md?raw=1"), "a b.md");
        assert_eq!(slug(" Getting `started` — now! "), "getting-started--now");
    }

    #[test]
    fn front_matter_is_not_prose() {
        let out = render("---\nstatus: draft\nowner: planner\n---\n\n# Plan\n\nText.\n", &res);
        assert!(!out.contains("status"), "{out}");
        assert!(!out.contains("<hr"), "{out}");
        assert!(out.contains("<h1") && out.contains("Text."), "{out}");
        // A rule later in the document is still a rule.
        assert!(render("Intro\n\n---\n\nMore\n", &res).contains("<hr"));
    }
}
