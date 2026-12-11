//! Agent sessions (provenance): the `Agent-Session:` trailers of a commit message, and the one
//! rule for which session URLs githost accepts. The rule is shared with the gateway
//! (`apps/gateway/src/provenance/session.ts`): both run `tests/vectors/session-urls.json`.
//!
//! githost never fetches a session URL; it only stores and shows it. The rule keeps credentials
//! and secret-looking values out of logs and out of every reader's view.

/// Longest session URL accepted, in bytes (the input and its normalized form).
pub const MAX_URL: usize = 2048;
/// Most sessions read from one commit's trailers.
pub const MAX_PER_COMMIT: usize = 8;
/// Most distinct sessions one push or one squash reports.
pub const MAX_DISTINCT: usize = 20;
/// The trailer key, matched case-insensitively.
pub const TRAILER: &str = "Agent-Session";

/// Query and fragment parameter names (lowercased, `-` and `_` removed) that carry secrets, also
/// as a suffix (`api_key`, `x-amz-signature`, `clientSecret`).
const SECRET_KEYS: &[&str] = &["token", "key", "secret", "sig", "signature", "password", "passwd", "auth", "accesstoken", "credential", "credentials"];

/// Why a URL is refused; the same codes as session.ts.
pub fn validate(input: &str) -> Result<String, &'static str> {
    if input.len() > MAX_URL {
        return Err("length");
    }
    if input.chars().any(bad_char) {
        return Err("whitespace");
    }
    let u = url::Url::parse(input).map_err(|_| "parse")?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err("scheme");
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err("credentials");
    }
    if u.host_str().is_none_or(str::is_empty) {
        return Err("parse");
    }
    for part in [u.query(), u.fragment()].into_iter().flatten() {
        secret_in(part)?;
    }
    let href = u.to_string();
    if href.len() > MAX_URL {
        return Err("length");
    }
    Ok(href)
}

/// Control characters and whitespace (the same set as session.ts's BAD).
fn bad_char(c: char) -> bool {
    c.is_control() || c.is_whitespace() || c == '\u{feff}'
}

fn secret_in(part: &str) -> Result<(), &'static str> {
    if !part.contains('=') {
        let v: String = url::form_urlencoded::parse(format!("={part}").as_bytes()).map(|(_, v)| v.into_owned()).collect();
        return if secret_value(&v) { Err("secret-value") } else { Ok(()) };
    }
    for (k, v) in url::form_urlencoded::parse(part.as_bytes()) {
        let key: String = k.chars().filter(|c| *c != '-' && *c != '_').flat_map(char::to_lowercase).collect();
        if !key.is_empty() && SECRET_KEYS.iter().any(|s| key.ends_with(s)) {
            return Err("secret-key");
        }
        if secret_value(&v) {
            return Err("secret-value");
        }
    }
    Ok(())
}

/// A long random-looking value: ≥32 chars of [A-Za-z0-9+/=_.-] using at least 3 of lower, upper,
/// digit and symbol; or ≥40 hex digits. A UUID (session ids) is not a secret.
fn secret_value(v: &str) -> bool {
    let b = v.as_bytes();
    if b.len() >= 40 && b.iter().all(u8::is_ascii_hexdigit) {
        return true;
    }
    if b.len() < 32 || !b.iter().all(|c| c.is_ascii_alphanumeric() || b"+/=_.-".contains(c)) {
        return false;
    }
    if is_uuid(v) {
        return false;
    }
    let classes = [
        b.iter().any(u8::is_ascii_lowercase),
        b.iter().any(u8::is_ascii_uppercase),
        b.iter().any(u8::is_ascii_digit),
        b.iter().any(|c| !c.is_ascii_alphanumeric()),
    ];
    classes.iter().filter(|x| **x).count() >= 3
}

fn is_uuid(v: &str) -> bool {
    let b = v.as_bytes();
    b.len() == 36 && b.iter().enumerate().all(|(i, c)| if [8, 13, 18, 23].contains(&i) { *c == b'-' } else { c.is_ascii_hexdigit() })
}

/// The `Agent-Session` trailers of a message, under git's trailer rules: the last paragraph,
/// after the subject, when every line in it is a trailer (or a continuation), or at least a
/// quarter are and one is git's own (`Signed-off-by`, `(cherry picked from commit`).
/// Returns the valid, distinct sessions (at most `MAX_PER_COMMIT`, in order) and how many
/// were ignored (invalid, or past the cap).
pub fn trailers(message: &[u8]) -> (Vec<String>, usize) {
    let text = String::from_utf8_lossy(message);
    let mut out: Vec<String> = Vec::new();
    let mut ignored = 0;
    for (k, v) in trailer_block(&text) {
        if !k.eq_ignore_ascii_case(TRAILER) {
            continue;
        }
        match validate(&v) {
            Ok(u) if out.contains(&u) => {}
            Ok(u) if out.len() < MAX_PER_COMMIT => out.push(u),
            _ => ignored += 1,
        }
    }
    (out, ignored)
}

/// (key, value) of each trailer in the message's trailer block; continuation lines joined.
pub fn trailer_block(text: &str) -> Vec<(String, String)> {
    // git ignores a trailing comment/patch part ("---" line); githost messages rarely carry one.
    let lines: Vec<&str> = text.lines().collect();
    let mut end = lines.len();
    while end > 0 && lines[end - 1].trim().is_empty() {
        end -= 1;
    }
    let mut start = end;
    while start > 0 && !lines[start - 1].trim().is_empty() {
        start -= 1;
    }
    // The subject is never a trailer block: there must be a blank line before the block.
    if start == 0 || start == end {
        return Vec::new();
    }
    let block = &lines[start..end];
    let mut out: Vec<(String, String)> = Vec::new();
    let (mut trailers, mut others, mut gits) = (0usize, 0usize, 0usize);
    for line in block {
        if line.starts_with([' ', '\t']) {
            if let Some(last) = out.last_mut() {
                last.1.push(' ');
                last.1.push_str(line.trim());
            }
            continue;
        }
        if line.starts_with("(cherry picked from commit ") {
            gits += 1;
            others += 1;
            continue;
        }
        match line.split_once(':') {
            Some((k, v)) if !k.is_empty() && k.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-') => {
                if k.eq_ignore_ascii_case("Signed-off-by") {
                    gits += 1;
                }
                trailers += 1;
                out.push((k.to_owned(), v.trim().to_owned()));
            }
            _ => others += 1,
        }
    }
    let whole = trailers + others;
    if trailers > 0 && (others == 0 || (gits > 0 && trailers * 4 >= whole)) { out } else { Vec::new() }
}

/// Append one `Agent-Session:` trailer per session not already in the message's trailer block
/// (at most `MAX_DISTINCT`; past it one `Agent-Session-Truncated: true`), as GitHub appends
/// `Co-authored-by` to a squash. The message is unchanged when there is nothing to add.
pub fn append_trailers(message: &str, sessions: &[String], truncated: bool) -> String {
    let existing: Vec<String> = trailer_block(message)
        .into_iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case(TRAILER))
        .filter_map(|(_, v)| validate(&v).ok())
        .collect();
    let mut add: Vec<&String> = Vec::new();
    let mut over = truncated;
    for s in sessions {
        if existing.contains(s) || add.contains(&s) {
            continue;
        }
        if existing.len() + add.len() >= MAX_DISTINCT {
            over = true;
            break;
        }
        add.push(s);
    }
    if add.is_empty() && !over {
        return message.to_owned();
    }
    let body = message.trim_end();
    let has_block = !trailer_block(body).is_empty();
    let mut out = body.to_owned();
    out.push_str(if has_block { "\n" } else { "\n\n" });
    for s in add {
        out.push_str(&format!("{TRAILER}: {s}\n"));
    }
    if over && !body.lines().any(|l| l.eq_ignore_ascii_case("Agent-Session-Truncated: true")) {
        out.push_str("Agent-Session-Truncated: true\n");
    }
    out
}

/// Distinct sessions collected one at a time (a push's commits, in any order): never more than
/// `MAX_DISTINCT` + 1 held, the largest dropped past the cap, so memory is flat in the number of
/// commits and the kept set (the first `MAX_DISTINCT` in sort order) doesn't depend on order.
#[derive(Default)]
pub struct Distinct {
    set: std::collections::BTreeSet<String>,
    pub truncated: bool,
}

impl Distinct {
    pub fn add(&mut self, url: String) {
        if self.set.contains(&url) {
            return;
        }
        self.set.insert(url);
        if self.set.len() > MAX_DISTINCT {
            self.set.pop_last();
            self.truncated = true;
        }
    }
    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.set.len()
    }
    pub fn into_vec(self) -> Vec<String> {
        self.set.into_iter().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Vectors {
        valid: Vec<Valid>,
        invalid: Vec<Invalid>,
    }
    #[derive(serde::Deserialize)]
    struct Valid {
        input: serde_json::Value,
        href: String,
    }
    #[derive(serde::Deserialize)]
    struct Invalid {
        input: serde_json::Value,
        reason: String,
    }

    /// An input is a string, or `{"repeat": c, "times": n, "prefix", "suffix"}` for long ones.
    fn input(v: &serde_json::Value) -> String {
        match v {
            serde_json::Value::String(s) => s.clone(),
            o => {
                let s = |k: &str| o.get(k).and_then(|x| x.as_str()).unwrap_or("").to_owned();
                let n = o.get("times").and_then(|x| x.as_u64()).unwrap() as usize;
                format!("{}{}{}", s("prefix"), s("repeat").repeat(n), s("suffix"))
            }
        }
    }

    #[test]
    fn shared_vectors() {
        let v: Vectors = serde_json::from_str(include_str!("../../../tests/vectors/session-urls.json")).unwrap();
        for c in &v.valid {
            let i = input(&c.input);
            let want = if c.href.is_empty() { i.as_str() } else { c.href.as_str() };
            assert_eq!(validate(&i).as_deref(), Ok(want), "{i}");
        }
        for c in &v.invalid {
            let i = input(&c.input);
            assert_eq!(validate(&i), Err(c.reason.as_str()), "{i}");
        }
    }

    const S: &str = "https://agents.example/s/1";

    #[test]
    fn trailers_follow_gits_rules() {
        let m = format!("subject\n\nbody\n\nAgent-Session: {S}\nagent-session: https://agents.example/s/2\n");
        assert_eq!(trailers(m.as_bytes()), (vec![S.to_owned(), "https://agents.example/s/2".to_owned()], 0));
        // Not the last paragraph, or the subject itself, or mixed with prose: no trailers.
        assert_eq!(trailers(format!("subject\n\nAgent-Session: {S}\n\nmore prose\n").as_bytes()).0.len(), 0);
        assert_eq!(trailers(format!("Agent-Session: {S}\n").as_bytes()).0.len(), 0);
        assert_eq!(trailers(format!("s\n\nsome prose\nAgent-Session: {S}\n").as_bytes()).0.len(), 0);
        // A quarter are trailers and one is git's own: a block.
        let m = format!("s\n\nprose\nprose\nprose\nSigned-off-by: a <a@b>\nAgent-Session: {S}\n");
        assert_eq!(trailers(m.as_bytes()).0, vec![S.to_owned()]);
        // Invalid ones are ignored and counted.
        let m = format!("s\n\nAgent-Session: ftp://x/y\nAgent-Session: https://u:p@x/\nAgent-Session: {S}\n");
        assert_eq!(trailers(m.as_bytes()), (vec![S.to_owned()], 2));
    }

    #[test]
    fn at_most_eight_per_commit() {
        let lines = |n: usize| (0..n).map(|i| format!("Agent-Session: https://a.example/{i}\n")).collect::<String>();
        let (s, ignored) = trailers(format!("s\n\n{}", lines(MAX_PER_COMMIT)).as_bytes());
        assert_eq!((s.len(), ignored), (8, 0));
        let (s, ignored) = trailers(format!("s\n\n{}", lines(MAX_PER_COMMIT + 1)).as_bytes());
        assert_eq!((s.len(), ignored), (8, 1));
        // Repeats count once.
        let (s, ignored) = trailers(format!("s\n\nAgent-Session: {S}\nAgent-Session: {S}\n").as_bytes());
        assert_eq!((s.len(), ignored), (1, 0));
    }

    #[test]
    fn squash_appends_distinct_sessions_up_to_twenty() {
        let ss = |n: usize| (0..n).map(|i| format!("https://a.example/{i}")).collect::<Vec<_>>();
        assert_eq!(append_trailers("Title (#1)\n\nbody", &[], false), "Title (#1)\n\nbody");
        let m = append_trailers("Title (#1)\n\nbody\n", &ss(2), false);
        assert_eq!(m, "Title (#1)\n\nbody\n\nAgent-Session: https://a.example/0\nAgent-Session: https://a.example/1\n");
        assert_eq!(trailers(m.as_bytes()).0, ss(2)[..].to_vec());
        // Into an existing block, without repeating what it has.
        let m = append_trailers("T\n\nCo-authored-by: x <x@y>\nAgent-Session: https://a.example/0\n", &ss(2), false);
        assert_eq!(m, "T\n\nCo-authored-by: x <x@y>\nAgent-Session: https://a.example/0\nAgent-Session: https://a.example/1\n");
        let m = append_trailers("T", &ss(MAX_DISTINCT), false);
        assert!(!m.contains("Truncated"));
        assert_eq!(m.matches("Agent-Session:").count(), 20);
        let m = append_trailers("T", &ss(MAX_DISTINCT + 1), false);
        assert_eq!(m.matches("Agent-Session:").count(), 20);
        assert!(m.ends_with("Agent-Session-Truncated: true\n"));
    }

    #[test]
    fn a_push_holds_at_most_twenty_one_sessions_whatever_its_size() {
        // 100,000 commits sharing one trailer: one entry.
        let mut d = Distinct::default();
        for _ in 0..100_000 {
            d.add("https://a.example/same".into());
        }
        assert_eq!((d.len(), d.truncated), (1, false));
        // Exactly 20 distinct: all, not truncated; then 10,000 more distinct, in reverse order.
        let mut d = Distinct::default();
        for i in 0..20 {
            d.add(format!("https://a.example/{i:05}"));
        }
        assert_eq!((d.len(), d.truncated), (20, false));
        for i in (20..10_020).rev() {
            d.add(format!("https://a.example/{i:05}"));
            assert!(d.len() <= MAX_DISTINCT);
        }
        assert!(d.truncated);
        assert_eq!(d.into_vec(), (0..20).map(|i| format!("https://a.example/{i:05}")).collect::<Vec<_>>());
    }

}
