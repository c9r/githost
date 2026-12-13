//! README rendering: CommonMark plus GitHub's extensions (tables, strikethrough, task lists,
//! footnotes) with pulldown-cmark, then sanitized with ammonia. The output is plain HTML with no
//! scripts, styles or event handlers. Relative links and images are rewritten by the caller's
//! resolver (to blob, tree and raw URLs). Heading ids and fragment links get the
//! `user-content-` prefix, as on GitHub, so they can't clobber the page's own ids.

use pulldown_cmark::{CowStr, Event, HeadingLevel, Options, Parser, Tag, TagEnd, html};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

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
    let opts = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS | Options::ENABLE_FOOTNOTES | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS;
    // A leading `---` YAML block is front matter (docs/ pages' title and description, a decision's
    // options): shown as GitHub shows it, a one-row table of its keys above the body.
    let mut meta: Option<String> = None;
    let mut events: Vec<Event> = Vec::new();
    for e in Parser::new_ext(src, opts) {
        match e {
            Event::Start(Tag::MetadataBlock(_)) => meta = Some(String::new()),
            Event::End(TagEnd::MetadataBlock(_)) => {
                if let Some(table) = meta.take().as_deref().and_then(front_matter) {
                    events.push(Event::Html(table.into()));
                }
            }
            Event::Text(t) if meta.is_some() => meta.as_mut().unwrap().push_str(&t),
            e if meta.is_some() => drop(e),
            e => events.push(e),
        }
    }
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

/// Front matter → GitHub's rendering: a table whose header row is the top-level keys and whose one
/// row is their values, as written (quotes around a plain string dropped; a nested value's lines
/// kept as text). None when there's nothing to show.
fn front_matter(yaml: &str) -> Option<String> {
    let mut rows: Vec<(String, String)> = Vec::new();
    for line in yaml.lines() {
        let top = !line.starts_with([' ', '\t', '-', '#']);
        match line.split_once(':') {
            Some((k, v)) if top && !k.is_empty() && !k.contains(' ') => rows.push((k.to_owned(), v.trim().to_owned())),
            _ => {
                if let Some(last) = rows.last_mut() {
                    if !line.trim().is_empty() {
                        if !last.1.is_empty() {
                            last.1.push('\n');
                        }
                        last.1.push_str(line.trim());
                    }
                }
            }
        }
    }
    if rows.is_empty() {
        return None;
    }
    let unquote = |v: &str| -> String {
        let q = v.len() >= 2 && ((v.starts_with('"') && v.ends_with('"')) || (v.starts_with('\'') && v.ends_with('\'')));
        if q { v[1..v.len() - 1].replace("\\\"", "\"") } else { v.to_owned() }
    };
    let esc = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('\n', "<br>");
    let mut out = String::from("<table>\n<thead><tr>");
    for (k, _) in &rows {
        out.push_str(&format!("<th>{}</th>", esc(k)));
    }
    out.push_str("</tr></thead>\n<tbody><tr>");
    for (_, v) in &rows {
        out.push_str(&format!("<td>{}</td>", esc(&unquote(v))));
    }
    out.push_str("</tr></tbody>\n</table>\n");
    Some(out)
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

/// ammonia's filter must be `'static`, and the resolver borrows the repository. So: one pass
/// collects the URLs that survive sanitizing, they're resolved here, and a second pass rewrites
/// them from an owned map. (Sanitizing a capped README twice costs a few milliseconds.)
fn sanitize(raw: &str, resolve: &dyn Fn(&str, Target) -> Option<String>) -> String {
    let seen: Arc<Mutex<Vec<UrlKey>>> = Arc::default();
    let rec = seen.clone();
    builder(move |key| {
        rec.lock().unwrap().push(key.clone());
        None
    })
    .clean(raw);
    let keys = std::mem::take(&mut *seen.lock().unwrap());
    let map: HashMap<UrlKey, String> = keys
        .into_iter()
        .map(|k| {
            let to = rewrite(&k.1, if k.0 { Target::Image } else { Target::Link }, resolve);
            (k, to)
        })
        .collect();
    builder(move |key| map.get(key).cloned()).clean(raw).to_string()
}

/// The sanitizer: GitHub-like allowlist; `url` maps an `a href` / `img src` (after ammonia's
/// scheme check) to its replacement, None to keep it.
fn builder(url: impl Fn(&UrlKey) -> Option<String> + Send + Sync + 'static) -> ammonia::Builder<'static> {
    let mut b = ammonia::Builder::default();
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
                return Some(url(&key).map_or(Cow::Borrowed(value), Cow::Owned));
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

fn rewrite(url: &str, kind: Target, resolve: &dyn Fn(&str, Target) -> Option<String>) -> String {
    if !is_relative(url) {
        return url.to_owned();
    }
    if let Some(f) = url.strip_prefix('#') {
        return format!("#user-content-{f}");
    }
    let (path, frag) = match url.split_once('#') {
        Some((p, f)) => (p, Some(f)),
        None => (url, None),
    };
    let Some(to) = resolve(path, kind) else { return url.to_owned() };
    match frag {
        Some(f) if !f.is_empty() => format!("{to}#user-content-{f}"),
        _ => to,
    }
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
    fn front_matter_is_a_table() {
        let html = render("---\ntitle: \"Rate <limits>\"\norder: 15\noptions:\n  - a\n  - b\n---\n\n# Rate limits\n\nText.\n\n---\n\nMore.\n", &res);
        assert!(html.starts_with("<table>\n<thead><tr><th>title</th><th>order</th><th>options</th></tr></thead>"), "{html}");
        assert!(html.contains("<td>Rate &lt;limits&gt;</td><td>15</td><td>- a<br>- b</td>"), "{html}");
        assert!(!html.contains("title:"), "{html}");
        assert!(html.contains(r#"<h1 id="user-content-rate-limits">"#), "{html}");
        assert!(html.contains("<hr>") && html.contains("More."), "{html}");
    }

    #[test]
    fn joins_paths() {
        assert_eq!(join("a/b", "../c.md"), "a/c.md");
        assert_eq!(join("a", "/x/y"), "x/y");
        assert_eq!(join("", "../../x"), "x");
        assert_eq!(join("", "a%20b.md?raw=1"), "a b.md");
        assert_eq!(slug(" Getting `started` — now! "), "getting-started--now");
    }
}
