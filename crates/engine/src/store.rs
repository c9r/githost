//! Store a pack in R2 while it arrives.
//!
//! A pushed pack used to be stored after it was received, indexed and checked: one 64 MiB part
//! after another, adding the whole upload's time to the push. [`Streamer`] sees the pack's
//! bytes as indexing reads them ([`Tee`]) and hands each full part to a few upload threads, so
//! storing overlaps receiving. Parts are the same 64 MiB requests as before, each one R2 call
//! through the gateway, so the body caps and the subrequest budget are unchanged.
//!
//! Nothing reads the key until the gateway records the pack, so a pack that later fails its
//! check, or holds nothing new, is simply aborted: the multipart upload is deleted.

use std::io::Read;
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use crate::{Cfg, PART, Res};

/// Parts uploading at once. Each holds one part in memory, so the engine holds at most
/// `UPLOADERS + 2` parts (in flight, one queued, one filling): 320 MiB.
const UPLOADERS: usize = 3;

struct Multipart {
    base: String,
    tx: Option<SyncSender<(usize, Vec<u8>)>>,
    workers: Vec<JoinHandle<()>>,
    done: Arc<Mutex<Vec<(usize, serde_json::Value)>>>,
    failed: Arc<Mutex<Option<String>>>,
    next: usize,
}

/// A pack on its way to R2 under `key`, fed by [`Tee`].
pub(crate) struct Streamer {
    cfg: Cfg,
    key: String,
    buf: Vec<u8>,
    total: u64,
    up: Option<Multipart>,
}

impl Streamer {
    pub(crate) fn new(cfg: &Cfg, key: &str) -> Self {
        Streamer { cfg: cfg.clone(), key: key.to_owned(), buf: Vec::new(), total: 0, up: None }
    }

    /// Bytes seen so far.
    pub(crate) fn total(&self) -> u64 {
        self.total
    }

    fn push(&mut self, mut data: &[u8]) -> Res<()> {
        self.total += data.len() as u64;
        while !data.is_empty() {
            if self.buf.capacity() == 0 {
                self.buf.reserve_exact(PART);
            }
            let n = (PART - self.buf.len()).min(data.len());
            self.buf.extend_from_slice(&data[..n]);
            data = &data[n..];
            if self.buf.len() == PART {
                // A full part, and more may follow: it can't be a single put any more.
                let part = std::mem::take(&mut self.buf);
                self.send(part)?;
            }
        }
        Ok(())
    }

    fn send(&mut self, part: Vec<u8>) -> Res<()> {
        if self.up.is_none() {
            self.up = Some(self.start()?);
        }
        let up = self.up.as_mut().expect("started");
        if let Some(e) = up.failed.lock().unwrap().clone() {
            return Err(e.into());
        }
        up.next += 1;
        let n = up.next;
        up.tx.as_ref().expect("open").send((n, part)).map_err(|_| "upload threads stopped")?;
        Ok(())
    }

    fn start(&self) -> Res<Multipart> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Started {
            upload_id: String,
        }
        let base = format!("{}/internal/packs/{}", self.cfg.gateway, self.key);
        let started: Started = serde_json::from_str(
            &ureq::post(format!("{base}/uploads"))
                .header("x-githost-secret", &self.cfg.secret)
                .send_empty()?
                .body_mut()
                .read_to_string()?,
        )?;
        let base = format!("{base}/uploads/{}", started.upload_id);
        let (tx, rx) = sync_channel::<(usize, Vec<u8>)>(1);
        let rx = Arc::new(Mutex::new(rx));
        let done = Arc::new(Mutex::new(Vec::new()));
        let failed = Arc::new(Mutex::new(None));
        let workers = (0..UPLOADERS)
            .map(|_| {
                let (rx, done, failed) = (rx.clone(), done.clone(), failed.clone());
                let (url, secret, key) = (base.clone(), self.cfg.secret.clone(), self.key.clone());
                std::thread::spawn(move || upload_parts(&url, &secret, &key, &rx, &done, &failed))
            })
            .collect();
        Ok(Multipart { base, tx: Some(tx), workers, done, failed, next: 0 })
    }

    /// Finish storing: everything received is the pack. A pack that never filled a part goes in
    /// one put, as before.
    pub(crate) fn finish(mut self) -> Res<()> {
        let rest = std::mem::take(&mut self.buf);
        if self.up.is_none() {
            ureq::put(format!("{}/internal/packs/{}", self.cfg.gateway, self.key))
                .header("x-githost-secret", &self.cfg.secret)
                .send(&rest[..])?;
            return Ok(());
        }
        if !rest.is_empty() {
            self.send(rest)?;
        }
        let mut up = self.up.take().expect("started");
        let parts = up.join();
        let parts = match parts {
            Ok(p) => p,
            Err(e) => {
                up.abort(&self.cfg);
                return Err(e);
            }
        };
        let tc = std::time::Instant::now();
        let r = ureq::post(format!("{}/complete", up.base))
            .header("x-githost-secret", &self.cfg.secret)
            .header("content-type", "application/json")
            .send(&serde_json::to_vec(&parts)?[..]);
        eprintln!("upload {}: {} parts, complete in {:?}", self.key, parts.len(), tc.elapsed());
        if let Err(e) = r {
            up.abort(&self.cfg);
            return Err(e.into());
        }
        Ok(())
    }

    /// Store nothing: drop what was uploaded.
    pub(crate) fn abort(mut self) {
        if let Some(mut up) = self.up.take() {
            up.join().ok();
            up.abort(&self.cfg);
        }
    }
}

impl Drop for Streamer {
    fn drop(&mut self) {
        // Neither finished nor aborted (an early return on error): don't leave parts behind.
        if let Some(mut up) = self.up.take() {
            up.join().ok();
            up.abort(&self.cfg);
        }
    }
}

impl Multipart {
    /// Wait for every part; the parts' JSON in order, or the first failure.
    fn join(&mut self) -> Res<Vec<serde_json::Value>> {
        drop(self.tx.take());
        for w in self.workers.drain(..) {
            w.join().map_err(|_| "upload thread panicked")?;
        }
        if let Some(e) = self.failed.lock().unwrap().take() {
            return Err(e.into());
        }
        let mut parts = std::mem::take(&mut *self.done.lock().unwrap());
        parts.sort_by_key(|(n, _)| *n);
        if parts.len() != self.next {
            return Err(format!("{} of {} parts uploaded", parts.len(), self.next).into());
        }
        Ok(parts.into_iter().map(|(_, v)| v).collect())
    }

    fn abort(&self, cfg: &Cfg) {
        ureq::delete(&self.base).header("x-githost-secret", &cfg.secret).call().ok();
    }
}

fn upload_parts(
    base: &str,
    secret: &str,
    key: &str,
    rx: &Mutex<Receiver<(usize, Vec<u8>)>>,
    done: &Mutex<Vec<(usize, serde_json::Value)>>,
    failed: &Mutex<Option<String>>,
) {
    loop {
        let Ok((n, part)) = rx.lock().unwrap().recv() else { return };
        if failed.lock().unwrap().is_some() {
            continue; // drain: the upload is being abandoned
        }
        let tp = std::time::Instant::now();
        let r = (|| -> Res<serde_json::Value> {
            let body = ureq::put(format!("{base}/{n}")).header("x-githost-secret", secret).send(&part[..])?.body_mut().read_to_string()?;
            Ok(serde_json::from_str(&body)?)
        })();
        match r {
            Ok(v) => {
                eprintln!("upload {key}: part {n} ({} bytes) in {:?}", part.len(), tp.elapsed());
                done.lock().unwrap().push((n, v));
            }
            Err(e) => {
                failed.lock().unwrap().get_or_insert_with(|| format!("upload part {n}: {e}"));
            }
        }
    }
}

/// Reads through to `inner`, handing every byte read to the [`Streamer`].
pub(crate) struct Tee<'a, R> {
    pub(crate) inner: R,
    pub(crate) sink: &'a mut Streamer,
    /// Reads, and time spent waiting in them (for the intake log line).
    pub(crate) reads: u64,
    pub(crate) waited: std::time::Duration,
}

impl<R: Read> Read for Tee<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let t = std::time::Instant::now();
        let n = self.inner.read(buf)?;
        self.waited += t.elapsed();
        self.reads += 1;
        self.sink.push(&buf[..n]).map_err(|e| std::io::Error::other(e.to_string()))?;
        Ok(n)
    }
}
