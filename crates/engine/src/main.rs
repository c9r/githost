//! githost engine: the native side of the Worker/Container line.
//!
//! Holds no authority: the gateway decides who may do what and owns refs. The engine keeps a
//! disk cache of each repository's packs (fetched from the gateway's internal endpoint and
//! indexed on arrival), checks pushed packs, and generates packs for fetches.
//!
//! HTTP endpoints (all but `/health` need `x-githost-secret`):
//! - `POST /repos/<repo>/receive`  JSON [`ReceiveReq`] -> JSON [`ReceiveRes`]
//! - `POST /repos/<repo>/upload-pack` (header `x-githost-packs: key,key,...`), body: the client's
//!   upload-pack request -> the upload-pack response (negotiation lines and side-band pack).

use std::collections::HashSet;
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, mpsc};
use std::thread;

mod api;

use gix::ObjectId;
use gix::objs::{Exists, FindExt, Kind};
use serde::Serialize;

type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Clone)]
struct Cfg {
    data: PathBuf,
    gateway: String,
    secret: String,
    /// Serializes cache fills so two requests don't download the same pack.
    fill: Arc<Mutex<()>>,
}

fn main() {
    let mut listen = "127.0.0.1:0".to_string();
    let mut data = PathBuf::from("./engine-data");
    let mut gateway = "http://127.0.0.1:8787".to_string();
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let v = args.next().unwrap_or_default();
        match a.as_str() {
            "--listen" => listen = v,
            "--data" => data = v.into(),
            "--gateway" => gateway = v,
            _ => panic!("unknown argument {a}"),
        }
    }
    let secret = std::env::var("GITHOST_INTERNAL_SECRET").expect("GITHOST_INTERNAL_SECRET");
    std::fs::create_dir_all(&data).expect("data dir");
    let cfg = Cfg { data, gateway, secret, fill: Arc::default() };
    let server = tiny_http::Server::http(&listen).expect("listen");
    println!("engine listening on {}", server.server_addr().to_ip().expect("ip address"));
    std::io::stdout().flush().ok();
    for req in server.incoming_requests() {
        let cfg = cfg.clone();
        thread::spawn(move || handle(&cfg, req));
    }
}

fn respond_json<T: Serialize>(req: tiny_http::Request, status: u16, body: &T) {
    let body = serde_json::to_vec(body).unwrap_or_default();
    let h = tiny_http::Header::from_bytes("content-type", "application/json").unwrap();
    req.respond(tiny_http::Response::from_data(body).with_status_code(status).with_header(h)).ok();
}

fn header<'a>(req: &'a tiny_http::Request, name: &'static str) -> Option<&'a str> {
    req.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str())
}

fn handle(cfg: &Cfg, mut req: tiny_http::Request) {
    let url = req.url().to_string();
    if url == "/health" {
        req.respond(tiny_http::Response::from_string("ok")).ok();
        return;
    }
    if header(&req, "x-githost-secret") != Some(cfg.secret.as_str()) {
        respond_json(req, 403, &serde_json::json!({"error": "forbidden"}));
        return;
    }
    let parts: Vec<&str> = url.trim_start_matches('/').split('/').collect();
    let (repo, action) = match parts.as_slice() {
        ["repos", repo, action] if valid_repo(repo) => (repo.to_string(), action.to_string()),
        _ => {
            respond_json(req, 404, &serde_json::json!({"error": "not found"}));
            return;
        }
    };
    if action == "receive-pack" {
        let list = |name: &'static str| -> Vec<String> {
            header(&req, name).unwrap_or("").split(',').filter(|k| !k.is_empty()).map(str::to_owned).collect()
        };
        let r = ReceiveReq {
            key: header(&req, "x-githost-key").unwrap_or("").to_owned(),
            skip: header(&req, "x-githost-skip").and_then(|v| v.parse().ok()).unwrap_or(0),
            packs: list("x-githost-packs"),
            tips: list("x-githost-tips"),
        };
        let res = receive(cfg, &repo, r, req.as_reader());
        match res {
            Ok(r) => respond_json(req, 200, &r),
            Err(e) => respond_json(req, 200, &ReceiveRes { error: Some(e.to_string()), ..Default::default() }),
        }
        return;
    }
    let mut body = Vec::new();
    if let Err(e) = req.as_reader().read_to_end(&mut body) {
        respond_json(req, 400, &serde_json::json!({"error": e.to_string()}));
        return;
    }
    match action.as_str() {
        "upload-pack" => {
            let keys: Vec<String> = header(&req, "x-githost-packs")
                .unwrap_or("")
                .split(',')
                .filter(|k| !k.is_empty())
                .map(str::to_owned)
                .collect();
            if let Err(e) = ensure_packs(cfg, &repo, &keys) {
                respond_json(req, 500, &serde_json::json!({"error": e.to_string()}));
                return;
            }
            upload_pack(cfg, &repo, &body, req);
        }
        "log" | "commits" | "tree" | "blob" | "diff" | "merge" => match api::handle(cfg, &repo, &action, &body) {
            api::Out::Json(status, v) => respond_json(req, status, &v),
            api::Out::Bytes(data, oid) => {
                let h = tiny_http::Header::from_bytes("x-githost-oid", oid).unwrap();
                req.respond(tiny_http::Response::from_data(data).with_header(h)).ok();
            }
        },
        _ => respond_json(req, 404, &serde_json::json!({"error": "not found"})),
    }
}

/// Pack keys look like `<repo>/<name>.pack`, with a URL- and path-safe name.
fn valid_key(key: &str, repo: &str) -> bool {
    key.strip_prefix(repo).and_then(|k| k.strip_prefix('/')).and_then(|k| k.strip_suffix(".pack")).is_some_and(|n| {
        !n.is_empty() && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

fn valid_repo(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && !name.starts_with('.')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

fn objects_dir(cfg: &Cfg, repo: &str) -> PathBuf {
    cfg.data.join(repo).join("objects")
}

fn odb(cfg: &Cfg, repo: &str) -> Res<gix::odb::Handle> {
    let dir = objects_dir(cfg, repo);
    std::fs::create_dir_all(dir.join("pack"))?;
    let mut h = gix::odb::at(dir, gix::hash::Kind::Sha1)?;
    h.prevent_pack_unload();
    Ok(h)
}

/// Marker recording that the pack stored under `key` is in the cache.
fn marker(cfg: &Cfg, repo: &str, key: &str) -> PathBuf {
    cfg.data.join(repo).join("keys").join(key.replace('/', "_"))
}

/// Index a pack read from `reader` into the repository's cache directory.
fn index_into(cfg: &Cfg, repo: &str, reader: &mut dyn std::io::BufRead) -> Res<gix_pack::bundle::write::Outcome> {
    let pack_dir = objects_dir(cfg, repo).join("pack");
    std::fs::create_dir_all(&pack_dir)?;
    let outcome = gix_pack::Bundle::write_to_directory(
        reader,
        Some(&pack_dir),
        &mut gix::progress::Discard,
        &AtomicBool::new(false),
        None::<gix::objs::find::Never>,
        gix::hash::Kind::Sha1,
        gix_pack::bundle::write::Options::default(),
    )?;
    if let Some(keep) = &outcome.keep_path {
        std::fs::remove_file(keep).ok();
    }
    Ok(outcome)
}

/// Download the pack stored under `key` from the gateway and index it into the cache.
fn fetch_and_index(cfg: &Cfg, repo: &str, key: &str) -> Res<gix_pack::bundle::write::Outcome> {
    let tmp = cfg.data.join("tmp");
    std::fs::create_dir_all(&tmp)?;
    let tmp_path = tmp.join(format!("{}-{}.pack", std::process::id(), key.replace('/', "_")));
    let _cleanup = RemoveOnDrop(tmp_path.clone());
    let resp = ureq::get(format!("{}/internal/packs/{}", cfg.gateway, key))
        .header("x-githost-secret", &cfg.secret)
        .call()?;
    {
        let mut file = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(&tmp_path)?);
        std::io::copy(&mut resp.into_body().into_reader(), &mut file)?;
        file.flush()?;
    }
    index_into(cfg, repo, &mut BufReader::with_capacity(1 << 20, std::fs::File::open(&tmp_path)?))
}

/// Size of the R2 segments a pack is stored in (must match the gateway's packstore SEGMENT).
const SEGMENT: usize = 16 << 20;

/// Store a pack file in R2 through the gateway, as `packs/<key>/<n>` segments.
fn upload(cfg: &Cfg, key: &str, path: &Path) -> Res<()> {
    let mut file = std::fs::File::open(path)?;
    let mut buf = vec![0u8; SEGMENT];
    for n in 0.. {
        let mut len = 0;
        while len < SEGMENT {
            let r = file.read(&mut buf[len..])?;
            if r == 0 {
                break;
            }
            len += r;
        }
        if len == 0 {
            break;
        }
        ureq::put(format!("{}/internal/packs/{}/{}", cfg.gateway, key, n))
            .header("x-githost-secret", &cfg.secret)
            .send(&buf[..len])?;
        if len < SEGMENT {
            break;
        }
    }
    Ok(())
}

struct RemoveOnDrop(PathBuf);
impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        std::fs::remove_file(&self.0).ok();
    }
}

fn record(cfg: &Cfg, repo: &str, key: &str, o: &gix_pack::bundle::write::Outcome) -> Res<()> {
    let m = marker(cfg, repo, key);
    std::fs::create_dir_all(m.parent().unwrap())?;
    std::fs::write(m, o.index.data_hash.to_string())?;
    Ok(())
}

/// Make sure every accepted pack is in the cache (after a restart or cache loss).
fn ensure_packs(cfg: &Cfg, repo: &str, keys: &[String]) -> Res<()> {
    if keys.iter().all(|k| marker(cfg, repo, k).exists()) {
        return Ok(());
    }
    let _g = cfg.fill.lock().unwrap_or_else(|e| e.into_inner());
    for k in keys {
        if !marker(cfg, repo, k).exists() {
            let o = fetch_and_index(cfg, repo, k)?;
            record(cfg, repo, k, &o)?;
        }
    }
    Ok(())
}

struct ReceiveReq {
    /// Key to store the pushed pack under in R2.
    key: String,
    /// Bytes of the body before the pack (the command list, parsed by the gateway).
    skip: u64,
    /// Keys of the packs accepted before this one.
    packs: Vec<String>,
    /// New ref values to check (excluding deletions).
    tips: Vec<String>,
}

#[derive(Serialize, Default)]
struct ReceiveRes {
    error: Option<String>,
    /// Whether a pack was stored (pushes of deletions or known objects carry none).
    stored: bool,
    objects: u32,
    bytes: u64,
    /// Objects of the new pack that earlier packs already hold. Packs with none can be streamed
    /// back to back as one clone pack without duplicate entries.
    duplicates: u32,
    /// Per tip: object kind and, for tags, the peeled target.
    tips: Vec<TipInfo>,
}

#[derive(Serialize)]
struct TipInfo {
    oid: String,
    kind: String,
    peeled: Option<String>,
}

/// Index a pushed pack straight from the request, then check that it is connected: every
/// object it references exists, and so does every new tip. Every accepted pack passed this
/// check, so objects already in the cache have complete closures and the check never walks
/// older history. Only then is the pack stored in R2.
fn receive(cfg: &Cfg, repo: &str, r: ReceiveReq, body: &mut dyn Read) -> Res<ReceiveRes> {
    let t0 = std::time::Instant::now();
    ensure_packs(cfg, repo, &r.packs)?;
    let mut body = BufReader::with_capacity(1 << 20, body);
    std::io::copy(&mut (&mut body).take(r.skip), &mut std::io::sink())?;
    let mut header = Vec::with_capacity(12);
    (&mut body).take(12).read_to_end(&mut header)?;
    let mut res = ReceiveRes::default();
    let mut new_pack = None;
    if header.len() == 12 && u32::from_be_bytes(header[8..12].try_into()?) == 0 {
        std::io::copy(&mut body, &mut std::io::sink())?;
    } else if !header.is_empty() {
        if !valid_key(&r.key, repo) {
            return Err("invalid pack key".into());
        }
        // Spool to disk first: the client's upload never waits on indexing.
        let tmp = cfg.data.join("tmp");
        std::fs::create_dir_all(&tmp)?;
        let tmp_path = tmp.join(format!("{}.pack", r.key.replace('/', "_")));
        let _cleanup = RemoveOnDrop(tmp_path.clone());
        let ts = std::time::Instant::now();
        {
            let mut file = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(&tmp_path)?);
            file.write_all(&header)?;
            std::io::copy(&mut body, &mut file)?;
            file.flush()?;
        }
        eprintln!("receive {repo}: spooled in {:?}", ts.elapsed());
        let mut reader = BufReader::with_capacity(1 << 20, std::fs::File::open(&tmp_path)?);
        let o = index_into(cfg, repo, &mut reader)?;
        res.objects = o.index.num_objects;
        new_pack = Some((r.key.clone(), o));
    }
    let t1 = t0.elapsed();
    let mut duplicates = 0u32;
    let checked = (|| -> Res<Vec<TipInfo>> {
        let db = odb(cfg, repo)?;
        let mut buf = Vec::new();
        if let Some((_, o)) = &new_pack {
            let idx_path = o.index_path.as_ref().ok_or("no index path")?;
            let idx = gix_pack::index::File::at(idx_path, gix::hash::Kind::Sha1)?;
            let mut others = Vec::new();
            for entry in std::fs::read_dir(idx_path.parent().ok_or("no pack dir")?)? {
                let p = entry?.path();
                if p.extension().is_some_and(|e| e == "idx") && &p != idx_path {
                    others.push(gix_pack::index::File::at(&p, gix::hash::Kind::Sha1)?);
                }
            }
            let missing = |id: &gix::oid| -> Res<()> {
                if db.exists(id) { Ok(()) } else { Err(format!("missing object {id}").into()) }
            };
            for e in idx.iter() {
                if others.iter().any(|o| o.lookup(&e.oid).is_some()) {
                    duplicates += 1;
                }
                let obj = db.find(&e.oid, &mut buf)?;
                match obj.kind {
                    Kind::Blob => {}
                    Kind::Commit => {
                        let c = obj.decode()?.into_commit().ok_or("bad commit")?;
                        missing(&c.tree())?;
                        for p in c.parents() {
                            missing(&p)?;
                        }
                    }
                    Kind::Tree => {
                        let t = obj.decode()?.into_tree().ok_or("bad tree")?;
                        for entry in t.entries {
                            if !entry.mode.is_commit() {
                                missing(entry.oid)?;
                            }
                        }
                    }
                    Kind::Tag => {
                        let t = obj.decode()?.into_tag().ok_or("bad tag")?;
                        missing(&t.target())?;
                    }
                }
            }
        }
        let mut tips = Vec::new();
        for tip in &r.tips {
            let id = ObjectId::from_hex(tip.as_bytes())?;
            let obj = db.find(&id, &mut buf).map_err(|_| format!("missing object {id}"))?;
            let kind = obj.kind;
            let mut peeled = None;
            if kind == Kind::Tag {
                let mut cur = obj.decode()?.into_tag().ok_or("bad tag")?.target();
                loop {
                    let o = db.find(&cur, &mut buf)?;
                    if o.kind != Kind::Tag {
                        break;
                    }
                    cur = o.decode()?.into_tag().ok_or("bad tag")?.target();
                }
                peeled = Some(cur.to_string());
            }
            tips.push(TipInfo { oid: tip.clone(), kind: kind.to_string(), peeled });
        }
        Ok(tips)
    })();
    eprintln!("receive {repo}: {} objects, index {:?}, check {:?}", res.objects, t1, t0.elapsed() - t1);
    match (checked, new_pack) {
        (Ok(tips), np) => {
            if let Some((key, o)) = np {
                let data = o.data_path.as_ref().ok_or("no pack path")?;
                res.bytes = std::fs::metadata(data)?.len();
                let t = std::time::Instant::now();
                upload(cfg, &key, data)?;
                eprintln!("receive {repo}: stored {} bytes in {:?}", res.bytes, t.elapsed());
                record(cfg, repo, &key, &o)?;
                res.stored = true;
            }
            res.tips = tips;
            res.duplicates = duplicates;
            Ok(res)
        }
        (Err(e), np) => {
            if let Some((_, o)) = np {
                for p in [&o.index_path, &o.data_path].into_iter().flatten() {
                    std::fs::remove_file(p).ok();
                }
            }
            Err(e)
        }
    }
}

/// A `Read` over chunks produced by another thread, so responses stream as packs are written.
struct ChanReader {
    rx: mpsc::Receiver<Vec<u8>>,
    cur: Vec<u8>,
    pos: usize,
}

impl Read for ChanReader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        while self.pos >= self.cur.len() {
            match self.rx.recv() {
                Ok(c) => {
                    self.cur = c;
                    self.pos = 0;
                }
                Err(_) => return Ok(0),
            }
        }
        let n = out.len().min(self.cur.len() - self.pos);
        out[..n].copy_from_slice(&self.cur[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

/// Writes pack bytes as side-band packets (or raw) into the response channel.
struct BandWriter {
    tx: mpsc::SyncSender<Vec<u8>>,
    max: usize,
    buf: Vec<u8>,
}

impl BandWriter {
    fn send_buf(&mut self) -> std::io::Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        let data = std::mem::take(&mut self.buf);
        let out = if self.max == 0 {
            data
        } else {
            let mut out = Vec::with_capacity(data.len() + data.len() / self.max * 5 + 5);
            githost_wire::push_sideband(&mut out, 1, &data, self.max);
            out
        };
        self.tx.send(out).map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "client gone"))
    }
    fn send_raw(&mut self, data: Vec<u8>) -> std::io::Result<()> {
        self.send_buf()?;
        self.tx.send(data).map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "client gone"))
    }
}

impl Write for BandWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.buf.extend_from_slice(data);
        if self.buf.len() >= (if self.max == 0 { 1 << 16 } else { self.max * 4 }) {
            self.send_buf()?;
        }
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.send_buf()
    }
}

fn upload_pack(cfg: &Cfg, repo: &str, body: &[u8], req: tiny_http::Request) {
    let parsed = match githost_wire::upload_request(body) {
        Ok(p) => p,
        Err(e) => {
            respond_json(req, 400, &serde_json::json!({"error": e.to_string()}));
            return;
        }
    };
    let db = match odb(cfg, repo) {
        Ok(db) => db,
        Err(e) => {
            respond_json(req, 500, &serde_json::json!({"error": e.to_string()}));
            return;
        }
    };
    let caps: HashSet<&str> = parsed.capabilities.iter().map(String::as_str).collect();
    let detailed = caps.contains("multi_ack_detailed");
    let multi = detailed || caps.contains("multi_ack");
    let max = if caps.contains("side-band-64k") {
        githost_wire::SIDEBAND_64K_MAX
    } else if caps.contains("side-band") {
        githost_wire::SIDEBAND_MAX
    } else {
        0
    };

    // Negotiation (stateless: each request carries everything the client wants us to know).
    let mut head = Vec::new();
    let mut common = Vec::new();
    for h in &parsed.haves {
        let Ok(id) = ObjectId::from_hex(h.as_bytes()) else { continue };
        if db.exists(&id) {
            common.push(id);
            if detailed {
                githost_wire::push_pkt(&mut head, format!("ACK {id} common\n").as_bytes());
            } else if multi {
                githost_wire::push_pkt(&mut head, format!("ACK {id} continue\n").as_bytes());
            } else if common.len() == 1 {
                githost_wire::push_pkt(&mut head, format!("ACK {id}\n").as_bytes());
            }
        }
    }
    let ctype = tiny_http::Header::from_bytes("content-type", "application/x-git-upload-pack-result").unwrap();
    if !parsed.done {
        if common.is_empty() || multi {
            githost_wire::push_pkt(&mut head, b"NAK\n");
        }
        req.respond(tiny_http::Response::from_data(head).with_header(ctype)).ok();
        return;
    }
    match common.last() {
        Some(last) if multi => githost_wire::push_pkt(&mut head, format!("ACK {last}\n").as_bytes()),
        Some(_) => {}
        None => githost_wire::push_pkt(&mut head, b"NAK\n"),
    }

    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(16);
    let wants = parsed.wants.clone();
    let mut w = BandWriter { tx, max, buf: Vec::new() };
    let generator = thread::spawn(move || {
        if w.send_raw(head).is_err() {
            return;
        }
        let result = write_pack(&db, &wants, &common, &mut w).and_then(|()| Ok(w.flush()?));
        match result {
            Ok(()) => {
                if max != 0 {
                    w.send_raw(githost_wire::FLUSH.to_vec()).ok();
                }
            }
            Err(e) => {
                eprintln!("engine: upload-pack: {e}");
                if max != 0 {
                    let mut out = Vec::new();
                    githost_wire::push_sideband(&mut out, 3, format!("githost: {e}\n").as_bytes(), max);
                    w.send_raw(out).ok();
                }
            }
        }
    });
    let reader = ChanReader { rx, cur: Vec::new(), pos: 0 };
    req.respond(tiny_http::Response::new(200.into(), vec![ctype], reader, None, None)).ok();
    generator.join().ok();
}

/// Write a pack with everything reachable from `wants` that isn't reachable from `common`.
fn write_pack(db: &gix::odb::Handle, wants: &[String], common: &[ObjectId], out: &mut dyn Write) -> Res<()> {
    let mut buf = Vec::new();
    let mut inputs: Vec<ObjectId> = Vec::new();
    let mut commit_tips = Vec::new();
    for w in wants {
        let mut id = ObjectId::from_hex(w.as_bytes())?;
        loop {
            let o = db.find(&id, &mut buf).map_err(|_| format!("not our ref {id}"))?;
            match o.kind {
                Kind::Tag => {
                    inputs.push(id);
                    id = o.decode()?.into_tag().ok_or("bad tag")?.target();
                }
                Kind::Commit => {
                    commit_tips.push(id);
                    break;
                }
                _ => {
                    inputs.push(id);
                    break;
                }
            }
        }
    }
    // Hide only commits: the walk can't start from other kinds.
    let hidden: Vec<ObjectId> = common
        .iter()
        .filter(|id| db.find(id, &mut buf).map(|o| o.kind == Kind::Commit).unwrap_or(false))
        .copied()
        .collect();
    let walk = gix::traverse::commit::Simple::new(commit_tips, db.clone()).hide(hidden)?;
    for info in walk {
        inputs.push(info?.id);
    }

    let interrupt = AtomicBool::new(false);
    let (counts, _) = gix_pack::data::output::count::objects(
        db.clone(),
        Box::new(inputs.into_iter().map(Ok)),
        &gix::progress::Discard,
        &interrupt,
        gix_pack::data::output::count::objects::Options {
            thread_limit: None,
            chunk_size: 50,
            input_object_expansion: gix_pack::data::output::count::objects::ObjectExpansion::TreeAdditionsComparedToAncestor,
        },
    )?;
    let num = counts.len() as u32;
    let entries = gix_pack::data::output::entry::iter_from_counts(
        counts,
        db.clone(),
        Box::new(gix::progress::Discard),
        gix_pack::data::output::entry::iter_from_counts::Options {
            thread_limit: None,
            mode: gix_pack::data::output::entry::iter_from_counts::Mode::PackCopyAndBaseObjects,
            allow_thin_pack: false,
            chunk_size: 50,
            version: gix_pack::data::Version::V2,
            ..Default::default()
        },
    )?;
    let ordered = gix_parallel::InOrderIter::from(entries).map(|r| r.map_err(Into::into));
    let mut writer =
        gix_pack::data::output::bytes::FromEntriesIter::new(ordered, out, num, gix_pack::data::Version::V2, gix::hash::Kind::Sha1);
    for r in &mut writer {
        r?;
    }
    Ok(())
}
