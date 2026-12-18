//! GitHub's cache service, as an action's own code expects it: `cache: npm` in setup-node, and every
//! other action built on GitHub's cache library. They call it over HTTP at ACTIONS_CACHE_URL, so the
//! runner answers there, on this machine, and passes it on to githost's caches. An archive is never
//! kept here: it streams through, a part at a time.
//!
//! This is the first version of that service's protocol, which the library speaks to any host that
//! isn't GitHub's own. The address holds a secret, which keeps out what isn't part of the job. It
//! doesn't keep the job's own steps apart: any of them could find it.

use crate::gateway::{Gateway, UploadedPart};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

type Reply = tiny_http::ResponseBox;

/// How much of a piece is read at once, on its way into its part.
const READ: usize = 1 << 20;

impl super::Runner<'_> {
    /// Tell an action where the cache service is. One that can't start costs time, not the job.
    ///
    /// Only in a container of the job's own. The library files an entry under the full paths in it, and
    /// where jobs share a machine each has another folder: they'd save every time and never find it.
    pub(super) fn offer_caches(&mut self, env: &mut Vec<(String, String)>, in_container: bool) {
        // A workflow that names a cache service of its own keeps it.
        if !self.owns_container() || env.iter().any(|(k, _)| k == "ACTIONS_CACHE_URL") {
            return;
        }
        if self.caches.is_none() {
            match Caches::start(self.env.gw.clone()) {
                Ok(c) => {
                    self.log.masker.add(&c.secret);
                    self.caches = Some(c);
                }
                Err(e) => {
                    return self.line(&format!("##[warning]Actions can't cache in this job: {e}"));
                }
            }
        }
        let Some(c) = &self.caches else { return };
        match self.host_for(in_container) {
            Ok(host) => env.extend([
                ("ACTIONS_CACHE_URL".into(), c.url(&host)),
                ("ACTIONS_RUNTIME_TOKEN".into(), c.secret.clone()),
            ]),
            Err(e) => self.line(&format!("##[warning]This action can't use its cache: {e}")),
        }
    }
}

/// The service, for as long as the job runs.
pub(super) struct Caches {
    server: Arc<tiny_http::Server>,
    listener: Option<JoinHandle<()>>,
    port: u16,
    pub(super) secret: String,
}

struct Service {
    gw: Arc<Gateway>,
    secret: String,
    /// The size of each entry a lookup found, for its download.
    found: Mutex<HashMap<u64, u64>>,
    uploads: Mutex<HashMap<u64, Arc<Upload>>>,
}

/// An entry on its way to githost. It arrives in pieces, several at once and in any order, and goes
/// on in parts of one size, each as soon as it's whole.
struct Upload {
    id: u64,
    upload_id: String,
    size: u64,
    part_size: u64,
    state: Mutex<Progress>,
}

#[derive(Default)]
struct Progress {
    /// Parts begun, and how much of each is here.
    begun: BTreeMap<u32, (Vec<u8>, usize)>,
    sent: BTreeMap<u32, UploadedPart>,
    /// A piece was lost, so the entry can't be finished.
    failed: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reserve {
    key: String,
    version: String,
    cache_size: Option<u64>,
}

impl Caches {
    /// Start answering, to the job's own containers too: the machine is the job's alone.
    pub(super) fn start(gw: Arc<Gateway>) -> Result<Caches, String> {
        let server = tiny_http::Server::http("0.0.0.0:0").map_err(|e| e.to_string())?;
        let server = Arc::new(server);
        let port = server.server_addr().to_ip().ok_or("no port")?.port();
        let mut random = [0u8; 32];
        std::fs::File::open("/dev/urandom")
            .and_then(|mut f| f.read_exact(&mut random))
            .map_err(|e| e.to_string())?;
        let secret: String = random.iter().map(|b| format!("{b:02x}")).collect();
        let service = Arc::new(Service {
            gw,
            secret: secret.clone(),
            found: Mutex::default(),
            uploads: Mutex::default(),
        });
        let s = server.clone();
        let listener = std::thread::spawn(move || {
            for req in s.incoming_requests() {
                let service = service.clone();
                std::thread::spawn(move || service.handle(req));
            }
            service.abandon();
        });
        Ok(Caches {
            server,
            listener: Some(listener),
            port,
            secret,
        })
    }

    /// Its address, for a process that reaches this machine as `host`.
    pub(super) fn url(&self, host: &str) -> String {
        format!("http://{host}:{}/{}/", self.port, self.secret)
    }
}

impl Drop for Caches {
    fn drop(&mut self) {
        self.server.unblock();
        self.listener.take().map(JoinHandle::join);
    }
}

fn reply(status: u16, body: &Value) -> Reply {
    let json = tiny_http::Header::from_bytes("content-type", "application/json").unwrap();
    tiny_http::Response::from_string(body.to_string())
        .with_status_code(status)
        .with_header(json)
        .boxed()
}

/// A refusal, where GitHub's library looks for the reason.
fn refuse(status: u16, why: impl std::fmt::Display) -> Reply {
    reply(status, &json!({"message": why.to_string()}))
}

impl Service {
    fn handle(&self, mut req: tiny_http::Request) {
        let r = self.answer(&mut req).unwrap_or_else(|r| r);
        req.respond(r).ok();
    }

    fn answer(&self, req: &mut tiny_http::Request) -> Result<Reply, Reply> {
        use tiny_http::Method::{Get, Patch, Post};
        let url = req.url().to_string();
        let (path, query) = url.split_once('?').unwrap_or((&url, ""));
        let path: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        let Some((&secret, path)) = path.split_first() else {
            return Err(refuse(404, "not found"));
        };
        if secret != self.secret {
            return Err(refuse(404, "not found"));
        }
        let id = |s: &str| s.parse::<u64>().map_err(|_| refuse(404, "not found"));
        let method = req.method().clone();
        match (method, path) {
            (Get, ["_apis", "artifactcache", "cache"]) => self.lookup(req, query),
            // What else has this key, which the library asks for its debug messages only.
            (Get, ["_apis", "artifactcache", "caches"]) => {
                Ok(reply(200, &json!({"totalCount": 0, "artifactCaches": []})))
            }
            (Get, ["archive", n]) => self.archive(id(n)?),
            (Post, ["_apis", "artifactcache", "caches"]) => self.reserve(&body(req)?),
            (Patch, ["_apis", "artifactcache", "caches", n]) => self.piece(id(n)?, req),
            (Post, ["_apis", "artifactcache", "caches", n]) => self.commit(id(n)?, &body(req)?),
            _ => Err(refuse(404, "not found")),
        }
    }

    fn lookup(&self, req: &tiny_http::Request, query: &str) -> Result<Reply, Reply> {
        let param = |name: &str| {
            query
                .split('&')
                .find_map(|p| p.strip_prefix(name)?.strip_prefix('='))
                .map(decoded)
                .unwrap_or_default()
        };
        let keys: Vec<String> = param("keys")
            .split(',')
            .filter(|k| !k.is_empty())
            .map(String::from)
            .collect();
        let hit = self
            .gw
            .cache_lookup(&keys, &param("version"))
            .map_err(|e| refuse(400, e))?;
        let Some(h) = hit else {
            return Ok(tiny_http::Response::empty(204).boxed());
        };
        self.found.lock().unwrap().insert(h.id, h.size);
        // Where the caller reached this is where it can fetch from.
        let host = req
            .headers()
            .iter()
            .find(|h| h.field.equiv("host"))
            .map(|h| h.value.to_string())
            .ok_or_else(|| refuse(400, "no Host"))?;
        let location = format!("http://{host}/{}/archive/{}", self.secret, h.id);
        Ok(reply(
            200,
            &json!({"cacheKey": h.key, "scope": h.scope, "archiveLocation": location}),
        ))
    }

    fn archive(&self, id: u64) -> Result<Reply, Reply> {
        let size = self
            .found
            .lock()
            .unwrap()
            .get(&id)
            .copied()
            .ok_or_else(|| refuse(404, "not found"))?;
        let from = self.gw.cache_read(id).map_err(|e| refuse(400, e))?;
        // The length is said even for a large one, since the library checks it got all of it.
        Ok(
            tiny_http::Response::new(200.into(), vec![], from, Some(size as usize), None)
                .with_chunked_threshold(usize::MAX)
                .boxed(),
        )
    }

    fn reserve(&self, body: &[u8]) -> Result<Reply, Reply> {
        let r: Reserve = serde_json::from_slice(body).map_err(|e| refuse(400, e))?;
        let size = r.cache_size.filter(|s| *s > 0).ok_or_else(|| {
            refuse(
                400,
                "cacheSize is required: githost has to know an entry's size before it comes",
            )
        })?;
        let c = self
            .gw
            .cache_reserve(&r.key, &r.version, size)
            .map_err(|e| refuse(409, e))?;
        // githost's own part size, since it takes only as many parts as that makes.
        let up = Upload {
            id: c.cache_id,
            upload_id: c.upload_id,
            size,
            part_size: c.part_size.max(1),
            state: Mutex::default(),
        };
        self.uploads
            .lock()
            .unwrap()
            .insert(c.cache_id, Arc::new(up));
        Ok(reply(201, &json!({"cacheId": c.cache_id})))
    }

    fn upload(&self, id: u64) -> Result<Arc<Upload>, Reply> {
        self.uploads
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or_else(|| refuse(404, "this job isn't saving that entry"))
    }

    fn piece(&self, id: u64, req: &mut tiny_http::Request) -> Result<Reply, Reply> {
        let up = self.upload(id)?;
        let range = req
            .headers()
            .iter()
            .find(|h| h.field.equiv("content-range"))
            .map(|h| h.value.to_string())
            .unwrap_or_default();
        let (start, end) = range_of(&range)
            .filter(|(_, end)| *end < up.size)
            .ok_or_else(|| {
                refuse(
                    400,
                    format!(
                        "Content-Range {range:?} isn't part of an entry of {} bytes",
                        up.size
                    ),
                )
            })?;
        let put = |n: u32, bytes: &[u8]| {
            self.gw
                .cache_part(up.id, &up.upload_id, n, bytes)
                .map_err(|e| e.to_string())
        };
        up.take(start, end, req.as_reader(), &put).map_err(|e| {
            // Not a status the library tries again after: part of the piece is gone.
            up.state.lock().unwrap().failed = true;
            refuse(400, e)
        })?;
        Ok(tiny_http::Response::empty(204).boxed())
    }

    fn commit(&self, id: u64, body: &[u8]) -> Result<Reply, Reply> {
        let up = self.upload(id)?;
        self.uploads.lock().unwrap().remove(&id);
        let size = serde_json::from_slice::<Value>(body)
            .ok()
            .and_then(|v| v["size"].as_u64());
        let done = up.finish(size).and_then(|parts| {
            self.gw
                .cache_complete(id, &up.upload_id, &parts)
                .map_err(|e| e.to_string())
        });
        if let Err(e) = done {
            self.gw.cache_abort(id, &up.upload_id).ok();
            return Err(refuse(400, e));
        }
        Ok(tiny_http::Response::empty(204).boxed())
    }

    /// Give up what no one finished, so its key is free for the next run.
    fn abandon(&self) {
        for (id, up) in std::mem::take(&mut *self.uploads.lock().unwrap()) {
            self.gw.cache_abort(id, &up.upload_id).ok();
        }
    }
}

/// Sends one part of an upload: its number and its bytes.
type PutPart<'a> = dyn Fn(u32, &[u8]) -> Result<UploadedPart, String> + 'a;

impl Upload {
    fn part_len(&self, n: u32) -> usize {
        (self.size - u64::from(n - 1) * self.part_size).min(self.part_size) as usize
    }

    /// Take the bytes `start..=end`, and send on each part they complete.
    fn take(&self, start: u64, end: u64, from: &mut dyn Read, put: &PutPart) -> Result<(), String> {
        let mut buf = vec![0u8; READ.min((end - start + 1) as usize)];
        let mut at = start;
        while at <= end {
            let n = (at / self.part_size) as u32 + 1;
            let offset = (at % self.part_size) as usize;
            let len = (self.part_len(n) - offset)
                .min((end - at + 1) as usize)
                .min(READ);
            let bytes = &mut buf[..len];
            from.read_exact(bytes)
                .map_err(|e| format!("the piece at {start} ended early: {e}"))?;
            if let Some(part) = self.add(n, offset, bytes) {
                let sent = put(n, &part)?;
                self.state.lock().unwrap().sent.insert(n, sent);
            }
            at += len as u64;
        }
        Ok(())
    }

    /// Put `bytes` at `offset` in part `n`: the part, if that makes it whole.
    fn add(&self, n: u32, offset: usize, bytes: &[u8]) -> Option<Vec<u8>> {
        let whole = self.part_len(n);
        let mut s = self.state.lock().unwrap();
        let p = s.begun.entry(n).or_insert_with(|| (vec![0; whole], 0));
        p.0[offset..offset + bytes.len()].copy_from_slice(bytes);
        p.1 += bytes.len();
        if p.1 < whole {
            return None;
        }
        s.begun.remove(&n).map(|p| p.0)
    }

    /// Every part, in order, once all of them are sent.
    fn finish(&self, size: Option<u64>) -> Result<Vec<UploadedPart>, String> {
        let mut s = self.state.lock().unwrap();
        let sent = std::mem::take(&mut s.sent);
        if s.failed
            || !s.begun.is_empty()
            || sent.len() as u64 != self.size.div_ceil(self.part_size)
            || size.is_some_and(|n| n != self.size)
        {
            return Err(format!("the entry's {} bytes didn't all arrive", self.size));
        }
        Ok(sent.into_values().collect())
    }
}

/// A request's body, which for anything but a piece is a few hundred bytes.
fn body(req: &mut tiny_http::Request) -> Result<Vec<u8>, Reply> {
    let mut b = Vec::new();
    req.as_reader()
        .take(64 << 10)
        .read_to_end(&mut b)
        .map_err(|e| refuse(400, e))?;
    Ok(b)
}

/// `bytes 0-199/*`: the first and the last.
fn range_of(v: &str) -> Option<(u64, u64)> {
    let (start, end) = v
        .strip_prefix("bytes ")?
        .split_once('/')?
        .0
        .split_once('-')?;
    let (start, end) = (start.parse().ok()?, end.parse().ok()?);
    (start <= end).then_some((start, end))
}

/// A query's value without its %-escapes.
fn decoded(v: &str) -> String {
    let b = v.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = (b[i] == b'%')
            .then(|| v.get(i + 1..i + 3))
            .flatten()
            .and_then(|h| u8::from_str_radix(h, 16).ok());
        out.push(hex.unwrap_or(b[i]));
        i += if hex.is_some() { 3 } else { 1 };
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pieces_of_any_size_become_whole_parts() {
        let whole: Vec<u8> = (0..1000u32).map(|i| (i % 251) as u8).collect();
        for (part_size, piece) in [(256, 512), (256, 300), (300, 256), (1000, 7), (2000, 333)] {
            let up = Upload {
                id: 1,
                upload_id: String::new(),
                size: 1000,
                part_size,
                state: Mutex::default(),
            };
            let got: Mutex<BTreeMap<u32, Vec<u8>>> = Mutex::default();
            let put = |n: u32, b: &[u8]| {
                got.lock().unwrap().insert(n, b.to_vec());
                Ok(UploadedPart {
                    part_number: n,
                    etag: String::new(),
                })
            };
            // Last piece first: they come in any order.
            for (i, p) in whole.chunks(piece).enumerate().rev() {
                assert!(
                    i == 0
                        || up.state.lock().unwrap().sent.len()
                            < 1000_u64.div_ceil(part_size) as usize
                );
                let start = (i * piece) as u64;
                up.take(start, start + p.len() as u64 - 1, &mut &p[..], &put)
                    .unwrap();
            }
            let parts = up.finish(Some(1000)).unwrap();
            let got = got.into_inner().unwrap();
            assert_eq!(
                parts.iter().map(|p| p.part_number).collect::<Vec<_>>(),
                got.keys().copied().collect::<Vec<_>>()
            );
            assert!(
                got.values()
                    .rev()
                    .skip(1)
                    .all(|p| p.len() as u64 == part_size)
            );
            assert_eq!(got.into_values().flatten().collect::<Vec<_>>(), whole);
        }
    }

    #[test]
    fn an_entry_with_a_piece_missing_is_not_finished() {
        let up = Upload {
            id: 1,
            upload_id: String::new(),
            size: 10,
            part_size: 4,
            state: Mutex::default(),
        };
        let put = |n: u32, _: &[u8]| {
            Ok(UploadedPart {
                part_number: n,
                etag: String::new(),
            })
        };
        up.take(0, 5, &mut &[0u8; 6][..], &put).unwrap();
        assert!(up.take(6, 9, &mut &[0u8; 2][..], &put).is_err());
        assert!(up.finish(Some(10)).is_err());
    }

    #[test]
    fn reads_what_the_library_sends() {
        assert_eq!(range_of("bytes 0-199/*"), Some((0, 199)));
        assert_eq!(range_of("bytes 5-4/*"), None);
        assert_eq!(range_of("0-1"), None);
        assert_eq!(
            decoded("node-cache-Linux-x64-npm-a%2Cb%20c%"),
            "node-cache-Linux-x64-npm-a,b c%"
        );
    }
}
