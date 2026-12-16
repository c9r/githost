//! The mirror's push (`POST /repos/<repo>/mirror`, a job): githost's own `git push` of a repository's
//! mirrored refs to a remote over git's smart HTTP, from this container.
//!
//! - Body: `{packs: [key], remote: "http://github.com/owner/name.git", standIn, refs: [[name, oid]]}`.
//!   `remote` is plain HTTP on purpose: EngineDomain intercepts the host
//!   on this machine and the key door sends it on as HTTPS, putting the real key in place of `standIn`
//!   (never in this container).
//! - Discovery (`GET info/refs?service=git-receive-pack`), then each ref whose remote tip differs is
//!   a command. A remote tip that isn't an ancestor of ours is refused here (`not a fast-forward`):
//!   a mirror never forces, so it can't remove history from the remote.
//! - The pack is `write_pack_between`, upload-pack's own: what our tips reach that the remote's
//!   tips (those we have) don't. It's written to a file first, so its size is known
//!   and the upload streams from disk.
//! - Answer: `{refs: [{ref, old, new, ok, message?}], unpack, bytes, ms, status}`.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};

use base64::Engine as _;
use gix::ObjectId;
use gix::objs::Exists as _;
use githost_wire::{Pkt, ZERO_ID};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Cfg, Res, View, odb_at};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PushReq {
    packs: Vec<String>,
    remote: String,
    stand_in: String,
    refs: Vec<(String, String)>,
}

/// One command: (ref, remote's old, our new).
type Command = (String, ObjectId, ObjectId);

const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

fn http() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_connect(Some(std::time::Duration::from_secs(30)))
        .timeout_per_read(Some(TIMEOUT))
        .timeout_per_write(Some(TIMEOUT))
        .http_status_as_error(false)
        .build()
        .new_agent()
}

fn basic(stand_in: &str) -> String {
    format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{stand_in}")))
}

pub(crate) fn job(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<Value> {
    let r: PushReq = serde_json::from_slice(body)?;
    if !r.remote.starts_with("http://") || !r.remote.ends_with(".git") {
        return Err("remote must be http://host/path.git (the key door sends it on as HTTPS)".into());
    }
    let view = View::of(cfg, repo, &r.packs)?;
    let db = odb_at(&view.objects())?;
    let dir = cfg.data.join("tmp").join(format!("push-{}", super::unique_id()));
    push(&db, &dir, &r.remote, &r.stand_in, &r.refs)
}

/// The push itself, from `db`, with scratch space at `dir` (removed after).
fn push(db: &gix::odb::Handle, dir: &std::path::Path, remote: &str, stand_in: &str, refs_in: &[(String, String)]) -> Res<Value> {
    let started = std::time::Instant::now();
    let agent = http();

    let advertised = discover(&agent, remote, stand_in)?;
    let ours: Vec<(String, ObjectId)> = refs_in
        .iter()
        .map(|(n, o)| Ok((n.clone(), ObjectId::from_hex(o.as_bytes()).map_err(|_| format!("{n}: not an object id"))?)))
        .collect::<Res<_>>()?;
    let (commands, refused) = commands(db, &advertised.refs, &ours)?;
    let mut refs: Vec<Value> = refused.iter().map(|(n, o, w, m)| json!({"ref": n, "old": o.to_string(), "new": w.to_string(), "ok": false, "message": m})).collect();
    if commands.is_empty() {
        return Ok(json!({"status": 200, "refs": refs, "bytes": 0, "ms": started.elapsed().as_millis() as u64, "upToDate": refused.is_empty()}));
    }

    // The pack, on disk.
    let have: Vec<ObjectId> = advertised.refs.values().copied().filter(|id| db.exists(id)).collect();
    let wants: Vec<ObjectId> = commands.iter().map(|c| c.2).collect();
    std::fs::create_dir_all(dir)?;
    let _cleanup = Remove(dir.to_path_buf());
    let pack_path = dir.join("push.pack");
    {
        let mut f = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(&pack_path)?);
        super::write_pack_between(db, &wants, &have, &mut f)?;
        f.flush()?;
    }
    let bytes = std::fs::metadata(&pack_path)?.len();

    let report = send(&agent, remote, stand_in, &advertised.caps, &commands, &pack_path, bytes)?;
    for (name, old, new) in &commands {
        let st = report.refs.get(name);
        refs.push(json!({
            "ref": name, "old": old.to_string(), "new": new.to_string(),
            "ok": matches!(st, Some(None)),
            "message": match st { Some(Some(m)) => m.clone(), Some(None) => String::new(), None => "the remote didn't report it".into() },
        }));
    }
    Ok(json!({
        "status": 200,
        "refs": refs,
        "unpack": report.unpack,
        "bytes": bytes,
        "ms": started.elapsed().as_millis() as u64,
    }))
}

struct Remove(std::path::PathBuf);
impl Drop for Remove {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).ok();
    }
}

struct Advertised {
    refs: HashMap<String, ObjectId>,
    caps: Vec<String>,
}

fn discover(agent: &ureq::Agent, remote: &str, stand_in: &str) -> Res<Advertised> {
    let url = format!("{remote}/info/refs?service=git-receive-pack");
    let resp = agent.get(&url).header("authorization", basic(stand_in)).header("user-agent", "git/githost-mirror").call()?;
    let status = resp.status().as_u16();
    let mut body = Vec::new();
    resp.into_body().into_reader().take(64 << 20).read_to_end(&mut body)?;
    if status != 200 {
        let text = String::from_utf8_lossy(&body[..body.len().min(300)]).into_owned();
        return Err(format!("the remote answered {status} to discovery: {text}").into());
    }
    parse_advertisement(&body)
}

/// A receive-pack advertisement (smart HTTP, protocol v0): `# service=` and a flush, then
/// `<oid> <ref>\0caps` and `<oid> <ref>` lines; an empty repository advertises `capabilities^{}`.
fn parse_advertisement(body: &[u8]) -> Res<Advertised> {
    let mut at = 0;
    let mut refs = HashMap::new();
    let mut caps = Vec::new();
    let mut first = true;
    while at < body.len() {
        let (p, n) = githost_wire::decode(&body[at..])?;
        at += n;
        let Pkt::Data(line) = p else { continue };
        let line = githost_wire::chomp(line);
        if line.starts_with(b"# service=") {
            continue;
        }
        let (main, cap) = match line.iter().position(|b| *b == 0) {
            Some(i) => (&line[..i], Some(&line[i + 1..])),
            None => (line, None),
        };
        if first {
            if let Some(c) = cap {
                caps = String::from_utf8_lossy(c).split(' ').filter(|s| !s.is_empty()).map(str::to_owned).collect();
            }
            first = false;
        }
        let main = std::str::from_utf8(main)?;
        let Some((oid, name)) = main.split_once(' ') else { continue };
        if name == "capabilities^{}" || name.ends_with("^{}") {
            continue;
        }
        refs.insert(name.to_owned(), ObjectId::from_hex(oid.as_bytes())?);
    }
    Ok(Advertised { refs, caps })
}

/// A ref refused here: (ref, old, new, why).
type Refused = (String, ObjectId, ObjectId, String);

/// The commands to send, and those refused here (not a fast-forward).
fn commands(db: &gix::odb::Handle, remote: &HashMap<String, ObjectId>, ours: &[(String, ObjectId)]) -> Res<(Vec<Command>, Vec<Refused>)> {
    let zero = ObjectId::from_hex(ZERO_ID.as_bytes())?;
    let mut send = Vec::new();
    let mut refused = Vec::new();
    let mut buf = Vec::new();
    for (name, new) in ours {
        let old = remote.get(name).copied().unwrap_or(zero);
        if old == *new {
            continue;
        }
        if old != zero {
            let fast = name.starts_with("refs/heads/") && db.exists(&old) && is_ancestor(db, old, *new, &mut buf)?;
            if !fast {
                let why = if name.starts_with("refs/tags/") { "the remote has this tag at another commit; a mirror doesn't move tags" } else { "not a fast-forward; a mirror never forces" };
                refused.push((name.clone(), old, *new, why.to_owned()));
                continue;
            }
        }
        send.push((name.clone(), old, *new));
    }
    Ok((send, refused))
}

/// Whether `old` is `new` or one of its ancestors: a walk back from `new` (peeled), each commit once.
fn is_ancestor(db: &gix::odb::Handle, old: ObjectId, new: ObjectId, buf: &mut Vec<u8>) -> Res<bool> {
    let Some(start) = super::peel_to_commit(db, new, buf)? else { return Ok(false) };
    let mut seen = HashSet::new();
    let mut todo = vec![start];
    while let Some(c) = todo.pop() {
        if c == old {
            return Ok(true);
        }
        if !seen.insert(c) {
            continue;
        }
        todo.extend(super::commit_parents(db, &c, buf)?);
    }
    Ok(false)
}

struct Report {
    unpack: String,
    /// ref → None for ok, Some(reason) for ng.
    refs: HashMap<String, Option<String>>,
}

fn send(agent: &ureq::Agent, remote: &str, stand_in: &str, caps: &[String], commands: &[Command], pack: &std::path::Path, pack_len: u64) -> Res<Report> {
    let sideband = caps.iter().any(|c| c == "side-band-64k");
    let mut ours = vec!["report-status".to_owned(), "agent=githost-mirror".to_owned()];
    if sideband {
        ours.push("side-band-64k".into());
    }
    if caps.iter().any(|c| c == "quiet") {
        ours.push("quiet".into());
    }
    let mut head = Vec::new();
    for (i, (name, old, new)) in commands.iter().enumerate() {
        let line = if i == 0 { format!("{old} {new} {name}\0{}\n", ours.join(" ")) } else { format!("{old} {new} {name}\n") };
        githost_wire::push_pkt(&mut head, line.as_bytes());
    }
    head.extend_from_slice(githost_wire::FLUSH);
    let len = head.len() as u64 + pack_len;
    let body = std::io::Cursor::new(head).chain(std::io::BufReader::with_capacity(1 << 20, std::fs::File::open(pack)?));
    let resp = agent
        .post(format!("{remote}/git-receive-pack"))
        .header("authorization", basic(stand_in))
        .header("user-agent", "git/githost-mirror")
        .header("content-type", "application/x-git-receive-pack-request")
        .header("accept", "application/x-git-receive-pack-result")
        .header("content-length", len.to_string())
        .send(ureq::SendBody::from_owned_reader(body))?;
    let status = resp.status().as_u16();
    let mut out = Vec::new();
    resp.into_body().into_reader().take(16 << 20).read_to_end(&mut out)?;
    if status != 200 {
        let text = String::from_utf8_lossy(&out[..out.len().min(300)]).into_owned();
        return Err(format!("the remote answered {status} to the push: {text}").into());
    }
    parse_report(&out, sideband)
}

/// The report-status, out of side-band 1 when it's on (band 2 is progress, band 3 a fatal error).
fn parse_report(body: &[u8], sideband: bool) -> Res<Report> {
    let mut data = Vec::new();
    if sideband {
        let mut at = 0;
        while at < body.len() {
            let (p, n) = githost_wire::decode(&body[at..])?;
            at += n;
            if let Pkt::Data(d) = p {
                match d.first() {
                    Some(1) => data.extend_from_slice(&d[1..]),
                    Some(3) => return Err(format!("the remote failed: {}", String::from_utf8_lossy(&d[1..]).trim()).into()),
                    _ => {}
                }
            }
        }
    } else {
        data = body.to_vec();
    }
    let mut report = Report { unpack: String::new(), refs: HashMap::new() };
    let mut at = 0;
    while at < data.len() {
        let (p, n) = githost_wire::decode(&data[at..])?;
        at += n;
        let Pkt::Data(line) = p else { continue };
        let line = String::from_utf8_lossy(githost_wire::chomp(line)).into_owned();
        if let Some(u) = line.strip_prefix("unpack ") {
            report.unpack = u.to_owned();
        } else if let Some(r) = line.strip_prefix("ok ") {
            report.refs.insert(r.to_owned(), None);
        } else if let Some(r) = line.strip_prefix("ng ") {
            let (name, why) = r.split_once(' ').unwrap_or((r, ""));
            report.refs.insert(name.to_owned(), Some(why.to_owned()));
        }
    }
    if report.unpack != "ok" && !report.unpack.is_empty() {
        return Err(format!("the remote couldn't unpack: {}", report.unpack).into());
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn advertisement_of_an_empty_repository_has_no_refs() {
        let mut b = Vec::new();
        githost_wire::push_pkt(&mut b, b"# service=git-receive-pack\n");
        b.extend_from_slice(b"0000");
        githost_wire::push_pkt(&mut b, format!("{ZERO_ID} capabilities^{{}}\0report-status side-band-64k quiet\n").as_bytes());
        b.extend_from_slice(b"0000");
        let a = parse_advertisement(&b).unwrap();
        assert!(a.refs.is_empty());
        assert!(a.caps.contains(&"side-band-64k".to_owned()));
    }

    #[test]
    fn advertisement_lists_refs_and_skips_peeled() {
        let one = "1".repeat(40);
        let two = "2".repeat(40);
        let mut b = Vec::new();
        githost_wire::push_pkt(&mut b, b"# service=git-receive-pack\n");
        b.extend_from_slice(b"0000");
        githost_wire::push_pkt(&mut b, format!("{one} refs/heads/main\0report-status\n").as_bytes());
        githost_wire::push_pkt(&mut b, format!("{two} refs/tags/v1\n").as_bytes());
        githost_wire::push_pkt(&mut b, format!("{one} refs/tags/v1^{{}}\n").as_bytes());
        b.extend_from_slice(b"0000");
        let a = parse_advertisement(&b).unwrap();
        assert_eq!(a.refs.len(), 2);
        assert_eq!(a.refs["refs/tags/v1"].to_string(), two);
        assert_eq!(a.caps, vec!["report-status"]);
    }

    #[test]
    fn report_through_side_band() {
        let mut inner = Vec::new();
        githost_wire::push_pkt(&mut inner, b"unpack ok\n");
        githost_wire::push_pkt(&mut inner, b"ok refs/heads/main\n");
        githost_wire::push_pkt(&mut inner, b"ng refs/tags/v1 already exists\n");
        inner.extend_from_slice(b"0000");
        let mut b = Vec::new();
        githost_wire::push_sideband(&mut b, 2, b"progress\n", githost_wire::SIDEBAND_64K_MAX);
        githost_wire::push_sideband(&mut b, 1, &inner, githost_wire::SIDEBAND_64K_MAX);
        b.extend_from_slice(b"0000");
        let r = parse_report(&b, true).unwrap();
        assert_eq!(r.unpack, "ok");
        assert_eq!(r.refs["refs/heads/main"], None);
        assert_eq!(r.refs["refs/tags/v1"], Some("already exists".into()));
    }

    #[test]
    fn a_fatal_band_is_an_error() {
        let mut b = Vec::new();
        githost_wire::push_sideband(&mut b, 3, b"no space\n", githost_wire::SIDEBAND_64K_MAX);
        assert!(parse_report(&b, true).is_err());
    }

    // ---- end to end, against git's own receive-pack behind smart HTTP ----

    fn git(dir: &std::path::Path, args: &[&str]) -> String {
        let o = std::process::Command::new("git").current_dir(dir).args(args)
            .env("GIT_AUTHOR_NAME", "t").env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t").env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output().unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8(o.stdout).unwrap().trim().to_owned()
    }

    /// A smart-HTTP receive-pack for `bare`, on a local port; every request must carry `auth`.
    fn serve(bare: std::path::PathBuf, auth: String) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let denied = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let d = denied.clone();
        std::thread::spawn(move || {
            for mut req in server.incoming_requests() {
                let ok = req.headers().iter().any(|h| h.field.equiv("authorization") && h.value.as_str() == auth);
                if !ok {
                    d.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    req.respond(tiny_http::Response::empty(401)).ok();
                    continue;
                }
                let url = req.url().to_owned();
                let out = if url.contains("/info/refs") {
                    let o = std::process::Command::new("git").args(["receive-pack", "--stateless-rpc", "--advertise-refs"]).arg(&bare).output().unwrap();
                    let mut b = githost_wire::pkt(b"# service=git-receive-pack\n");
                    b.extend_from_slice(b"0000");
                    b.extend_from_slice(&o.stdout);
                    b
                } else {
                    let mut body = Vec::new();
                    req.as_reader().read_to_end(&mut body).unwrap();
                    let mut c = std::process::Command::new("git").args(["receive-pack", "--stateless-rpc"]).arg(&bare)
                        .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).spawn().unwrap();
                    c.stdin.take().unwrap().write_all(&body).unwrap();
                    c.wait_with_output().unwrap().stdout
                };
                req.respond(tiny_http::Response::from_data(out)).ok();
            }
        });
        (format!("http://127.0.0.1:{port}/x.git"), denied)
    }

    #[test]
    fn pushes_to_an_empty_remote_then_fast_forwards_and_never_forces() {
        let t = std::env::temp_dir().join(format!("push-test-{}", super::super::unique_id()));
        let (src, remote_dir) = (t.join("src"), t.join("remote.git"));
        std::fs::create_dir_all(&src).unwrap();
        git(&t, &["init", "-q", "--bare", remote_dir.to_str().unwrap()]);
        git(&src, &["init", "-q", "-b", "main"]);
        std::fs::write(src.join("a.txt"), "one").unwrap();
        git(&src, &["add", "."]);
        git(&src, &["commit", "-qm", "one"]);
        git(&src, &["tag", "-a", "v1", "-m", "v1"]);
        let one = git(&src, &["rev-parse", "HEAD"]);
        let tag = git(&src, &["rev-parse", "v1"]);
        let db = odb_at(&src.join(".git/objects")).unwrap();
        let stand_in = "githostStandInTEST";
        let (url, denied) = serve(remote_dir.clone(), basic(stand_in));

        // Everything, into an empty remote.
        let refs = vec![("refs/heads/main".to_owned(), one.clone()), ("refs/tags/v1".to_owned(), tag.clone())];
        let v = push(&db, &t.join("scratch1"), &url, stand_in, &refs).unwrap();
        assert_eq!(v["status"], 200, "{v}");
        assert!(v["refs"].as_array().unwrap().iter().all(|r| r["ok"] == true), "{v}");
        assert!(v["bytes"].as_u64().unwrap() > 0);
        assert_eq!(git(&remote_dir, &["rev-parse", "refs/heads/main"]), one);
        assert_eq!(git(&remote_dir, &["rev-parse", "refs/tags/v1"]), tag);
        git(&remote_dir, &["fsck", "--no-progress"]);

        // Nothing new: nothing sent.
        let v = push(&db, &t.join("scratch2"), &url, stand_in, &refs).unwrap();
        assert_eq!(v["upToDate"], true, "{v}");

        // A fast-forward sends only the new commit.
        std::fs::write(src.join("b.txt"), "two").unwrap();
        git(&src, &["add", "."]);
        git(&src, &["commit", "-qm", "two"]);
        let two = git(&src, &["rev-parse", "HEAD"]);
        let db = odb_at(&src.join(".git/objects")).unwrap();
        let v = push(&db, &t.join("scratch3"), &url, stand_in, &[("refs/heads/main".to_owned(), two.clone())]).unwrap();
        assert_eq!(v["refs"][0]["ok"], true, "{v}");
        assert!(v["bytes"].as_u64().unwrap() < 1000, "only what's new: {v}");
        assert_eq!(git(&remote_dir, &["rev-parse", "refs/heads/main"]), two);

        // A rewritten main isn't forced over the remote's.
        git(&src, &["reset", "-q", "--hard", &one]);
        std::fs::write(src.join("c.txt"), "other").unwrap();
        git(&src, &["add", "."]);
        git(&src, &["commit", "-qm", "other"]);
        let other = git(&src, &["rev-parse", "HEAD"]);
        let db = odb_at(&src.join(".git/objects")).unwrap();
        let v = push(&db, &t.join("scratch4"), &url, stand_in, &[("refs/heads/main".to_owned(), other)]).unwrap();
        assert_eq!(v["refs"][0]["ok"], false, "{v}");
        assert!(v["refs"][0]["message"].as_str().unwrap().contains("never forces"), "{v}");
        assert_eq!(git(&remote_dir, &["rev-parse", "refs/heads/main"]), two);

        // A wrong key is refused by the remote, and said so.
        let e = push(&db, &t.join("scratch6"), &url, "someone-else", &refs).unwrap_err();
        assert!(e.to_string().contains("401"), "{e}");
        assert_eq!(denied.load(std::sync::atomic::Ordering::SeqCst), 1);
        std::fs::remove_dir_all(&t).ok();
    }
}
