//! Job logs: secret masking over a byte stream, live parts and the whole log.
//!
//! Every byte that leaves the runner for the gateway goes through a [`Masker`] first. The
//! masker holds back a tail that could be the start of a secret, so a value split across two
//! writes (or two flushes) is still caught.

use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const MASK: &[u8] = b"***";
/// Largest live part the runner posts (contract: ≤ 1 MiB).
pub const PART_MAX: usize = 1 << 20;
/// Largest whole log (contract: ≤ 64 MiB; truncated beyond with a line saying so).
pub const WHOLE_MAX: usize = 64 << 20;
/// Live parts flush about this often.
pub const FLUSH_EVERY: Duration = Duration::from_secs(1);

#[derive(Default, Clone)]
pub struct Masker {
    /// Values to mask, longest first (so a longer secret wins over its own prefix).
    secrets: Vec<Vec<u8>>,
    pending: Vec<u8>,
}

impl Masker {
    pub fn new() -> Masker {
        Masker::default()
    }

    /// Register a value. Multi-line values are masked whole and line by line, as on GitHub.
    pub fn add(&mut self, value: &str) {
        let mut add_one = |v: &str| {
            if v.trim().is_empty() {
                return;
            }
            let b = v.as_bytes().to_vec();
            if !self.secrets.contains(&b) {
                self.secrets.push(b);
            }
        };
        add_one(value);
        if value.contains('\n') {
            for line in value.lines() {
                add_one(line.trim_end_matches('\r'));
            }
        }
        self.secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
    }

    pub fn values(&self) -> impl Iterator<Item = &[u8]> {
        self.secrets.iter().map(Vec::as_slice)
    }

    /// Feed bytes; returns what is safe to emit now.
    pub fn push(&mut self, data: &[u8]) -> Vec<u8> {
        self.pending.extend_from_slice(data);
        self.drain(false)
    }

    /// Everything still held, masked.
    pub fn finish(&mut self) -> Vec<u8> {
        self.drain(true)
    }

    /// Mask a complete value in one go (step names, errors).
    pub fn mask_str(&self, s: &str) -> String {
        let mut m = Masker {
            secrets: self.secrets.clone(),
            pending: Vec::new(),
        };
        m.pending.extend_from_slice(s.as_bytes());
        String::from_utf8_lossy(&m.drain(true)).into_owned()
    }

    fn drain(&mut self, all: bool) -> Vec<u8> {
        let p = std::mem::take(&mut self.pending);
        if self.secrets.is_empty() {
            return p;
        }
        let mut first = [false; 256];
        for s in &self.secrets {
            first[s[0] as usize] = true;
        }
        let mut out = Vec::with_capacity(p.len());
        let mut i = 0;
        'outer: while i < p.len() {
            // Copy the run of bytes no secret can start at.
            let skip = p[i..]
                .iter()
                .position(|&b| first[b as usize])
                .unwrap_or(p.len() - i);
            out.extend_from_slice(&p[i..i + skip]);
            i += skip;
            if i >= p.len() {
                break;
            }
            let rest = &p[i..];
            for s in &self.secrets {
                if rest.starts_with(s) {
                    out.extend_from_slice(MASK);
                    i += s.len();
                    continue 'outer;
                }
            }
            if !all
                && self
                    .secrets
                    .iter()
                    .any(|s| s.len() > rest.len() && s.starts_with(rest))
            {
                // Could be the start of a secret the next write completes: hold it.
                self.pending.extend_from_slice(rest);
                return out;
            }
            out.push(p[i]);
            i += 1;
        }
        out
    }
}

/// Where a job log's bytes go: live parts, in order from 0.
pub trait Sink: Send {
    /// Post part `seq`.
    fn part(&mut self, seq: u32, bytes: &[u8]);
    /// What went wrong with parts since last asked, for the job's own log.
    fn notes(&mut self) -> Vec<String> {
        Vec::new()
    }
    /// The job is finishing: post what waits, for a bounded time.
    fn close(&mut self) {}
}

/// How many live parts may wait on githost. Past that a part is dropped and the job's log says so:
/// a step's output never waits on the gateway, whose post can take 4 tries of 120 s each.
pub const PARTS_QUEUED: usize = 16;
/// How long a finishing job waits for its queued parts before leaving them (the whole log has them).
pub const PARTS_DRAIN: Duration = Duration::from_secs(30);

/// Posts one part to githost: Err with what it answered.
pub type Post = Arc<dyn Fn(u32, &[u8]) -> Result<(), String> + Send + Sync>;

/// Live parts posted from a thread of their own, through a bounded queue, so the step's output loop
/// (and its pipes) never wait on githost. A part refused or dropped is said in the job's log.
pub struct Poster {
    post: Post,
    queue: Option<SyncSender<(u32, Vec<u8>)>>,
    /// Said when the thread has posted everything it was given.
    done: Option<Receiver<()>>,
    notes: Arc<Mutex<Vec<String>>>,
    drain: Duration,
}

impl Poster {
    pub fn new(post: Post) -> Poster {
        Poster {
            post,
            queue: None,
            done: None,
            notes: Arc::default(),
            drain: PARTS_DRAIN,
        }
    }

    fn note(notes: &Mutex<Vec<String>>, n: String) {
        notes.lock().unwrap_or_else(|e| e.into_inner()).push(n);
    }

    /// The queue, its thread started at the first part.
    fn queue(&mut self) -> Option<&SyncSender<(u32, Vec<u8>)>> {
        if self.queue.is_none() && self.done.is_none() {
            let (tx, rx) = mpsc::sync_channel::<(u32, Vec<u8>)>(PARTS_QUEUED);
            let (done_tx, done_rx) = mpsc::channel();
            let (post, notes) = (self.post.clone(), self.notes.clone());
            let spawned = std::thread::Builder::new().name("log-parts".into()).spawn(move || {
                for (seq, bytes) in rx {
                    if let Err(e) = post(seq, &bytes) {
                        Poster::note(&notes, format!("Live log part {seq} wasn't posted ({e}); the stored log has it."));
                    }
                }
                let _ = done_tx.send(());
            });
            if spawned.is_ok() {
                self.queue = Some(tx);
                self.done = Some(done_rx);
            }
        }
        self.queue.as_ref()
    }
}

impl Sink for Poster {
    fn part(&mut self, seq: u32, bytes: &[u8]) {
        let why = match self.queue().map(|q| q.try_send((seq, bytes.to_vec()))) {
            Some(Ok(())) => return,
            Some(Err(TrySendError::Full(_))) => {
                format!("{PARTS_QUEUED} parts were already waiting on githost")
            }
            Some(Err(TrySendError::Disconnected(_))) | None => {
                "its poster wasn't running".to_string()
            }
        };
        Poster::note(
            &self.notes,
            format!("Live log part {seq} was dropped: {why}; the stored log has it."),
        );
    }

    fn notes(&mut self) -> Vec<String> {
        std::mem::take(&mut *self.notes.lock().unwrap_or_else(|e| e.into_inner()))
    }

    fn close(&mut self) {
        self.queue = None;
        if let Some(done) = self.done.take()
            && done.recv_timeout(self.drain).is_err()
        {
            let left = format!(
                "Live log parts still waiting on githost after {} s were left; the stored log has them.",
                self.drain.as_secs()
            );
            Poster::note(&self.notes, left);
        }
    }
}

pub struct JobLog<S: Sink> {
    pub masker: Masker,
    sink: S,
    whole: Vec<u8>,
    truncated: bool,
    part: Vec<u8>,
    seq: u32,
    live_bytes: usize,
    last_flush: Instant,
}

const TRUNCATED: &[u8] =
    b"\n##[warning]This log was truncated at 64 MiB; the rest of the job's output was not kept.\n";

impl<S: Sink> JobLog<S> {
    pub fn new(sink: S, masker: Masker) -> Self {
        JobLog {
            masker,
            sink,
            whole: Vec::new(),
            truncated: false,
            part: Vec::new(),
            seq: 0,
            live_bytes: 0,
            last_flush: Instant::now(),
        }
    }

    /// Raw bytes in: masked, then kept and sent.
    pub fn write(&mut self, data: &[u8]) {
        let m = self.masker.push(data);
        self.append(&m);
    }

    /// One line with a timestamp, as GitHub's raw logs have.
    pub fn line(&mut self, text: &str) {
        let mut b = Vec::with_capacity(text.len() + 32);
        b.extend_from_slice(timestamp().as_bytes());
        b.push(b' ');
        b.extend_from_slice(text.as_bytes());
        b.push(b'\n');
        self.write(&b);
    }

    fn append(&mut self, m: &[u8]) {
        if m.is_empty() {
            return;
        }
        if !self.truncated {
            let room = WHOLE_MAX - TRUNCATED.len() - self.whole.len();
            if m.len() <= room {
                self.whole.extend_from_slice(m);
            } else {
                self.whole.extend_from_slice(&m[..room]);
                self.whole.extend_from_slice(TRUNCATED);
                self.truncated = true;
                // Live parts get the note too, then stop.
                self.part.extend_from_slice(&m[..room.min(m.len())]);
                self.part.extend_from_slice(TRUNCATED);
                self.live_bytes = usize::MAX;
                self.flush_parts(true);
                return;
            }
        }
        if self.live_bytes >= WHOLE_MAX {
            return;
        }
        self.live_bytes += m.len();
        self.part.extend_from_slice(m);
        self.flush_parts(false);
    }

    fn flush_parts(&mut self, all: bool) {
        while self.part.len() >= PART_MAX || (all && !self.part.is_empty()) {
            let n = self.part.len().min(PART_MAX);
            let chunk: Vec<u8> = self.part.drain(..n).collect();
            self.sink.part(self.seq, &chunk);
            self.seq += 1;
            self.last_flush = Instant::now();
        }
    }

    /// Flush the current part if it's been about a second.
    pub fn tick(&mut self) {
        if !self.part.is_empty() && self.last_flush.elapsed() >= FLUSH_EVERY {
            self.flush_parts(true);
        }
        for n in self.sink.notes() {
            self.line(&format!("##[warning]{n}"));
        }
    }

    /// Flush what the masker holds and the last part; returns the whole log, with what went wrong
    /// posting its parts.
    pub fn finish(mut self) -> Vec<u8> {
        let m = self.masker.finish();
        self.append(&m);
        self.flush_parts(true);
        self.sink.close();
        if !self.truncated {
            for n in self.sink.notes() {
                let line = format!("{} ##[warning]{n}\n", timestamp());
                self.whole
                    .extend_from_slice(self.masker.mask_str(&line).as_bytes());
            }
        }
        self.whole
    }

    pub fn parts_sent(&self) -> u32 {
        self.seq
    }
}

/// UTC now as `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub fn timestamp() -> String {
    let d = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    iso(d.as_secs() as i64, d.subsec_millis())
}

pub fn iso(secs: i64, millis: u32) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil from days (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// Milliseconds since the epoch of a `YYYY-MM-DDTHH:MM:SS[.mmm]Z` timestamp (what [`iso`] writes);
/// None for anything else.
pub fn iso_millis(s: &str) -> Option<i64> {
    let s = s.strip_suffix('Z')?;
    let (date, time) = s.split_once('T')?;
    let mut d = date.splitn(3, '-').map(|p| p.parse::<i64>().ok());
    let (y, m, day) = (d.next()??, d.next()??, d.next()??);
    let (hms, frac) = time.split_once('.').unwrap_or((time, "0"));
    let mut t = hms.splitn(3, ':').map(|p| p.parse::<i64>().ok());
    let (hh, mm, ss) = (t.next()??, t.next()??, t.next()??);
    if !(1..=12).contains(&m) || !(1..=31).contains(&day) || hh > 23 || mm > 59 || ss > 60 {
        return None;
    }
    let millis: i64 = format!("{:0<3}", frac.get(..3).unwrap_or(frac))
        .parse()
        .ok()?;
    // Days from civil (Howard Hinnant's algorithm), the inverse of [`iso`]'s.
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 86_400 + hh * 3600 + mm * 60 + ss) * 1000) + millis)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_millis_inverts_iso() {
        for (secs, ms) in [
            (0, 0),
            (1_734_000_000, 123),
            (951_782_400, 999),
            (4_102_444_799, 1),
        ] {
            assert_eq!(
                iso_millis(&iso(secs, ms)),
                Some(secs * 1000 + i64::from(ms))
            );
        }
        assert_eq!(iso_millis("2024-02-29T12:00:00Z"), Some(1_709_208_000_000));
        assert_eq!(iso_millis("nope"), None);
        assert_eq!(iso_millis("2024-13-01T00:00:00Z"), None);
    }

    /// Each part sent: its number and its bytes.
    type Parts = std::sync::Arc<std::sync::Mutex<Vec<(u32, Vec<u8>)>>>;

    #[derive(Default)]
    struct Collect(Parts);
    impl Sink for Collect {
        fn part(&mut self, seq: u32, bytes: &[u8]) {
            self.0.lock().unwrap().push((seq, bytes.to_vec()));
        }
    }

    #[test]
    fn a_gateway_that_hangs_on_a_part_never_holds_up_the_steps_output() {
        // githost takes the first part and never answers, as the runs that went quiet (880, 890, 929, 939).
        let (release, hang) = std::sync::mpsc::channel::<()>();
        let hang = std::sync::Mutex::new(hang);
        let mut poster = Poster::new(std::sync::Arc::new(move |_, _| {
            let _ = hang.lock().unwrap().recv();
            Ok(())
        }));
        poster.drain = Duration::from_millis(100);
        let mut log = JobLog::new(poster, Masker::new());
        let at = Instant::now();
        let chunk = vec![b'x'; PART_MAX];
        for _ in 0..PARTS_QUEUED + 4 {
            log.write(&chunk);
        }
        log.tick();
        assert!(
            at.elapsed() < Duration::from_secs(5),
            "the output loop waited {:?}",
            at.elapsed()
        );
        let whole = log.finish();
        assert!(
            at.elapsed() < Duration::from_secs(5),
            "finishing waited {:?}",
            at.elapsed()
        );
        let text = String::from_utf8_lossy(&whole[(PARTS_QUEUED + 4) * PART_MAX..]).into_owned();
        // The first part hangs in the post, the queue holds the next ones, and the rest are dropped.
        let dropped = format!(
            "Live log part {} was dropped: {PARTS_QUEUED} parts were already waiting on githost",
            PARTS_QUEUED + 1
        );
        assert!(text.contains(&format!("##[warning]{dropped}")), "{text}");
        assert!(text.contains("Live log part 19 was dropped"), "{text}");
        assert!(
            text.contains("##[warning]Live log parts still waiting on githost after 0 s were left"),
            "{text}"
        );
        drop(release);
    }

    #[test]
    fn a_part_githost_refuses_is_said_in_the_jobs_log_by_number_and_status() {
        let mut log = JobLog::new(
            Poster::new(std::sync::Arc::new(|seq, _| {
                if seq == 1 {
                    Err("posting a log part: githost answered 413".to_string())
                } else {
                    Ok(())
                }
            })),
            Masker::new(),
        );
        let chunk = vec![b'y'; PART_MAX];
        for _ in 0..3 {
            log.write(&chunk);
        }
        let text = String::from_utf8_lossy(&log.finish()[3 * PART_MAX..]).into_owned();
        assert!(
            text.contains("##[warning]Live log part 1 wasn't posted (posting a log part: githost answered 413); the stored log has it."),
            "{text}"
        );
        assert!(
            !text.contains("part 0") && !text.contains("part 2"),
            "{text}"
        );
    }

    #[test]
    fn masks_whole_and_split_values() {
        let mut m = Masker::new();
        m.add("hunter2");
        m.add("s3cr3t-token");
        let mut out = m.push(b"pw=hunt");
        out.extend(m.push(b"er2; tok=s3cr"));
        out.extend(m.push(b"3t-tok"));
        out.extend(m.push(b"en end hun"));
        out.extend(m.finish());
        assert_eq!(String::from_utf8(out).unwrap(), "pw=***; tok=*** end hun");
    }

    #[test]
    fn every_split_point() {
        let secret = "abcSECRETxyz";
        let text = format!("before {secret} middle {secret}{secret} after");
        for cut in 0..text.len() {
            for cut2 in cut..text.len() {
                let mut m = Masker::new();
                m.add(secret);
                let mut out = m.push(&text.as_bytes()[..cut]);
                out.extend(m.push(&text.as_bytes()[cut..cut2]));
                out.extend(m.push(&text.as_bytes()[cut2..]));
                out.extend(m.finish());
                assert_eq!(
                    String::from_utf8(out).unwrap(),
                    "before *** middle ****** after"
                );
            }
        }
    }

    #[test]
    fn longest_first_and_multiline() {
        let mut m = Masker::new();
        m.add("abc");
        m.add("abcdef");
        m.add("line1\nline2");
        m.add("   ");
        let mut out = m.push(b"abcdef abc line2 x");
        out.extend(m.finish());
        assert_eq!(String::from_utf8(out).unwrap(), "*** *** *** x");
        assert_eq!(m.mask_str("say abcdef"), "say ***");
    }

    #[test]
    fn parts_and_truncation() {
        let c = Collect::default();
        let parts = c.0.clone();
        let mut m = Masker::new();
        m.add("TOPSECRET");
        let mut log = JobLog::new(c, m);
        let chunk = vec![b'x'; PART_MAX / 2 + 3];
        log.write(&chunk);
        log.write(b"TOPSEC");
        log.write(b"RET");
        log.write(&chunk);
        let whole = log.finish();
        let parts = parts.lock().unwrap();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].0, 0);
        assert_eq!(parts[0].1.len(), PART_MAX);
        let joined: Vec<u8> = parts.iter().flat_map(|p| p.1.clone()).collect();
        assert_eq!(joined, whole);
        assert!(!String::from_utf8_lossy(&whole).contains("TOPSEC"));

        let c = Collect::default();
        let parts = c.0.clone();
        let mut log = JobLog::new(c, Masker::new());
        let big = vec![b'y'; 1 << 20];
        for _ in 0..70 {
            log.write(&big);
        }
        let whole = log.finish();
        assert!(whole.len() <= WHOLE_MAX);
        assert!(
            String::from_utf8_lossy(&whole[whole.len() - 200..]).contains("truncated at 64 MiB")
        );
        let live: usize = parts.lock().unwrap().iter().map(|p| p.1.len()).sum();
        assert!(live <= WHOLE_MAX);
        assert!(parts.lock().unwrap().iter().all(|p| p.1.len() <= PART_MAX));
    }

    #[test]
    fn iso_dates() {
        assert_eq!(iso(0, 0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_700_000_000, 5), "2023-11-14T22:13:20.005Z");
        assert_eq!(iso(951_782_400, 0), "2000-02-29T00:00:00.000Z");
    }
}
