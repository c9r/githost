//! README rendering: CommonMark plus GitHub's extensions (tables, strikethrough, task lists,
//! footnotes) with pulldown-cmark, then sanitized with ammonia. The output is plain HTML with no
//! scripts, styles or event handlers. Relative links and images are rewritten by the caller's
//! resolver (to blob, tree and raw URLs). Heading ids and fragment links get the
//! `user-content-` prefix, as on GitHub, so they can't clobber the page's own ids.
//!
//! External images never reach a viewer's browser directly: each becomes a signed URL on the
//! host's image proxy (`/-/img/<mac>/<url>`, apps/gateway/src/imageproxy.ts), which only this
//! renderer can mint, so a README can't log its readers' addresses or plant tracking pixels.

use hmac::{Hmac, Mac};
use pulldown_cmark::{CowStr, Event, HeadingLevel, Options, Parser, Tag, TagEnd, html};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

/// The image proxy's path prefix; the gateway serves it (apps/gateway/src/imageproxy.ts).
pub const PROXY_PREFIX: &str = "/-/img/";
/// The proxy's key is HMAC-SHA-256(INTERNAL_SECRET, this label): the gateway derives the same one,
/// and rotating the secret rotates it.
const PROXY_LABEL: &str = "githost/image-proxy/v1";
static PROXY_KEY: OnceLock<[u8; 32]> = OnceLock::new();

fn hmac256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut m = Hmac::<sha2::Sha256>::new_from_slice(key).expect("HMAC takes a key of any length");
    m.update(msg);
    m.finalize().into_bytes().into()
}

/// Sets the image proxy's key, from the engine's INTERNAL_SECRET, once at start. Until it's set,
/// external images are dropped: nothing reaches a viewer unproxied.
pub fn init_proxy(secret: &str) {
    PROXY_KEY.get_or_init(|| hmac256(secret.as_bytes(), PROXY_LABEL.as_bytes()));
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

/// Markdown source → sanitized HTML. `resolve` maps a relative URL (as written, without the
/// `#fragment`) to the URL to emit, or None to leave it as written.
pub fn render(src: &str, resolve: &dyn Fn(&str, Target) -> Option<String>) -> String {
    // Front matter (a leading `---` YAML block) is the writer's metadata, not prose: it's parsed as
    // a metadata block, which push_html doesn't write. The web page shows it as Facts, from the blob.
    let opts = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS | Options::ENABLE_FOOTNOTES | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS;
    let events: Vec<Event> = Parser::new_ext(src, opts).collect();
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
    // Task-list items: the checkbox and the item's own text go in one <label>, so the checkbox has
    // an accessible name (axe "label"). It closes before a nested list or at the item's end.
    let mut labelled: Vec<Event> = Vec::with_capacity(out.len() + 8);
    let mut open = false;
    for ev in out {
        if open && matches!(ev, Event::Start(Tag::List(_)) | Event::End(TagEnd::Item) | Event::End(TagEnd::Paragraph) | Event::Start(Tag::Paragraph)) {
            labelled.push(Event::Html("</label>".into()));
            open = false;
        }
        if let Event::TaskListMarker(checked) = ev {
            let c = if checked { " checked" } else { "" };
            labelled.push(Event::Html(format!("<label><input type=\"checkbox\" disabled{c}> ").into()));
            open = true;
            continue;
        }
        labelled.push(ev);
    }
    if open {
        labelled.push(Event::Html("</label>".into()));
    }
    let mut raw = String::with_capacity(src.len() * 3 / 2);
    html::push_html(&mut raw, labelled.into_iter());
    sanitize(&raw, resolve)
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

/// The sanitizer: GitHub-like allowlist; `url` says what becomes of an `a href` / `img src`
/// (after ammonia's scheme check).
fn builder(url: impl Fn(&UrlKey) -> Rewrite + Send + Sync + 'static) -> ammonia::Builder<'static> {
    let mut b = ammonia::Builder::default();
    // Links in user content vouch for nothing (search engines) and get no handle on the page.
    b.link_rel(Some("nofollow ugc noopener"));
    b.id_prefix(Some("user-content-"))
        .add_tags(["input", "label"])
        .add_tag_attributes("input", ["type", "checked", "disabled"])
        .add_tag_attributes("code", ["class"])
        .add_tag_attributes("sup", ["class"])
        .add_tag_attributes("div", ["class", "id"])
        .add_tag_attributes("th", ["style"])
        .add_tag_attributes("td", ["style"])
        .add_tag_attributes("a", ["id"])
        .add_tag_attributes("img", ["width", "height", "align"])
        .add_tag_attributes("p", ["align"]);
    for h in ["h1", "h2", "h3", "h4", "h5", "h6"] {
        b.add_tag_attributes(h, ["id"]);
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
            ("input", "type") => value == "checkbox",
            ("input", "disabled") | ("input", "checked") => true,
            ("code", "class") => {
                value.strip_prefix("language-").is_some_and(|l| !l.is_empty() && l.len() <= 40 && l.bytes().all(|c| c.is_ascii_alphanumeric() || b"+#-_.".contains(&c)))
            }
            ("sup", "class") => value == "footnote-reference",
            ("div", "class") => value == "footnote-definition",
            ("th" | "td", "style") => matches!(value, "text-align: left" | "text-align: center" | "text-align: right"),
            ("img", "width" | "height") => value.len() <= 6 && value.bytes().all(|c| c.is_ascii_digit() || c == b'%'),
            ("img" | "p", "align") => matches!(value, "left" | "center" | "right"),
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
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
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
        assert!(html.contains(r#"style="text-align: center""#), "{html}");
        assert!(html.contains(r#"<code class="language-rust">"#), "{html}");
    }

    #[test]
    fn external_images_go_through_the_proxy() {
        init_proxy("s");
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
