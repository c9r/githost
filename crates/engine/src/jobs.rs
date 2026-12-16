//! Container jobs collected by id (EngineDomain's alarm; rev-engine's E2). A call to a job's route
//! (`scan`, `rewrite`, `repack`, `check`, `search/index`) carrying `x-githost-job: <id>` starts it on a thread
//! of its own and is answered 202 at once; `POST /repos/<repo>/job {"id"}` then answers 202 while it
//! runs, its route's own status and answer once it has ended (as often as it's asked: a caller that
//! died between the answer and its record asks again), and 404 for an id this process never ran, as
//! after a restart, which the caller reports as failed.
//!
//! Held, a job's call would end with the Durable Object holding it: each pending call keeps one in
//! memory for at most 15 minutes, and an eviction loses its report. A poll is a short call, so a job
//! runs however long it takes, bounded only by repo's deadline.
//!
//! Answers wait in memory, small (a scan's or a rewrite's summary): at most KEPT of them, the
//! oldest ended going first, and none past KEPT_FOR, by when repo's deadline has refused the job.
//! A start for an id already running or ended answers 202 and starts nothing.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// At most this many ended jobs wait to be collected.
const KEPT: usize = 256;
/// An ended job not collected by then is forgotten: repo's deadline (30 minutes) has passed it.
const KEPT_FOR: Duration = Duration::from_secs(2 * 3600);

enum State {
    Running,
    Ended { at: Instant, status: u16, answer: Value },
}

fn jobs() -> &'static Mutex<HashMap<(String, String), State>> {
    static J: OnceLock<Mutex<HashMap<(String, String), State>>> = OnceLock::new();
    J.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A job id: what EngineDomain checks (JOB_ID).
pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Whether a job of `repo` is running.
pub(crate) fn running(repo: &str) -> bool {
    jobs().lock().unwrap_or_else(|e| e.into_inner()).iter().any(|((r, _), s)| r == repo && matches!(s, State::Running))
}

/// Forget ended jobs past KEPT_FOR, and the oldest past KEPT.
fn prune(map: &mut HashMap<(String, String), State>) {
    map.retain(|_, s| !matches!(s, State::Ended { at, .. } if at.elapsed() > KEPT_FOR));
    let mut ended: Vec<(Instant, (String, String))> =
        map.iter().filter_map(|(k, s)| if let State::Ended { at, .. } = s { Some((*at, k.clone())) } else { None }).collect();
    if ended.len() > KEPT {
        ended.sort();
        for (_, k) in ended.drain(..ended.len() - KEPT) {
            map.remove(&k);
        }
    }
}

/// Start job `id` of `repo`: `run` on a thread of its own, its answer kept for `collect`. 202.
pub(crate) fn start(repo: &str, id: &str, run: impl FnOnce() -> (u16, Value) + Send + 'static) -> (u16, Value) {
    if !valid_id(id) {
        return (400, json!({"error": "invalid job id"}));
    }
    let key = (repo.to_owned(), id.to_owned());
    {
        let mut map = jobs().lock().unwrap_or_else(|e| e.into_inner());
        prune(&mut map);
        if map.contains_key(&key) {
            return (202, json!({"running": true}));
        }
        map.insert(key.clone(), State::Running);
    }
    let spawned = std::thread::Builder::new().name("job".into()).spawn(move || {
        // A panic is the job's failure, not the process's: answered as a 500.
        let (status, answer) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(run))
            .unwrap_or_else(|_| (500, json!({"error": "the job panicked"})));
        let mut map = jobs().lock().unwrap_or_else(|e| e.into_inner());
        map.insert(key, State::Ended { at: Instant::now(), status, answer });
    });
    if let Err(e) = spawned {
        jobs().lock().unwrap_or_else(|e| e.into_inner()).remove(&(repo.to_owned(), id.to_owned()));
        return (500, json!({"error": e.to_string()}));
    }
    (202, json!({"running": true}))
}

/// `POST /repos/<repo>/job {"id"}`: 202 while it runs; its status and answer once ended, kept
/// until pruned (KEPT, KEPT_FOR) so a repeated collect gets the same; 404 for an id this process
/// doesn't know. At least once: a collect that removed it would turn the collector's crash between
/// this answer and its own record into a finished job reported lost (rev-engine).
pub(crate) fn collect(repo: &str, body: &[u8]) -> (u16, Value) {
    let id = serde_json::from_slice::<Value>(body).ok().and_then(|v| v.get("id").and_then(Value::as_str).map(str::to_owned));
    let Some(id) = id.filter(|i| valid_id(i)) else {
        return (400, json!({"error": "invalid job id"}));
    };
    let mut map = jobs().lock().unwrap_or_else(|e| e.into_inner());
    prune(&mut map);
    let key = (repo.to_owned(), id);
    match map.get(&key) {
        None => (404, json!({"error": "unknown job"})),
        Some(State::Running) => (202, json!({"running": true})),
        Some(State::Ended { status, answer, .. }) => (200, json!({"status": status, "answer": answer})),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wait_ended(repo: &str, id: &str) -> (u16, Value) {
        for _ in 0..200 {
            let got = collect(repo, json!({"id": id}).to_string().as_bytes());
            if got.0 != 202 {
                return got;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("job {id} never ended");
    }

    /// A job runs once by id and is collected with its route's own status, the same each time it's
    /// asked; a start for an id already taken starts nothing; another repository's id is unknown.
    #[test]
    fn a_job_runs_once_and_is_collected_alike_each_time() {
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        assert_eq!(start("r-jobs", "j-1", move || {
            rx.recv().ok();
            (200, json!({"done": 1}))
        }).0, 202);
        assert_eq!(start("r-jobs", "j-1", || panic!("started twice")).0, 202, "a second start runs nothing");
        assert_eq!(collect("r-jobs", br#"{"id":"j-1"}"#).0, 202, "running");
        tx.send(()).unwrap();
        assert_eq!(wait_ended("r-jobs", "j-1"), (200, json!({"status": 200, "answer": {"done": 1}})));
        assert_eq!(collect("r-jobs", br#"{"id":"j-1"}"#), (200, json!({"status": 200, "answer": {"done": 1}})), "collected again, the same");
        assert_eq!(start("r-jobs", "j-1", || panic!("started again")).0, 202, "an ended id starts nothing either");
        assert_eq!(collect("r-other", br#"{"id":"j-1"}"#).0, 404, "another repository's id");
    }

    /// A failing job's status is its route's; a panic is a 500, and the process goes on.
    #[test]
    fn a_failure_and_a_panic_are_the_jobs_answers() {
        start("r-jobs", "j-fail", || (500, json!({"error": "no"})));
        assert_eq!(wait_ended("r-jobs", "j-fail").1["status"], 500);
        start("r-jobs", "j-panic", || panic!("boom"));
        assert_eq!(wait_ended("r-jobs", "j-panic").1["status"], 500);
        assert_eq!(start("r-jobs", "../x", || (200, json!({}))).0, 400);
        assert_eq!(collect("r-jobs", b"{}").0, 400);
    }

    /// Past KEPT ended jobs, the oldest are forgotten first, and none outlives KEPT_FOR; a running
    /// one stays. On a map of its own: the process's is shared with the other tests.
    #[test]
    fn ended_jobs_kept_are_bounded() {
        let mut map = HashMap::new();
        let now = Instant::now();
        let key = |i: usize| ("r".to_owned(), format!("c-{i}"));
        for i in 0..KEPT + 10 {
            map.insert(key(i), State::Ended { at: now + Duration::from_millis(i as u64), status: 200, answer: json!({}) });
        }
        map.insert(key(9999), State::Running);
        prune(&mut map);
        assert_eq!(map.len(), KEPT + 1);
        assert!(!map.contains_key(&key(0)) && map.contains_key(&key(KEPT + 9)) && map.contains_key(&key(9999)));
        if let Some(old) = now.checked_sub(KEPT_FOR + Duration::from_secs(1)) {
            map.insert(key(5000), State::Ended { at: old, status: 200, answer: json!({}) });
            prune(&mut map);
            assert!(!map.contains_key(&key(5000)), "past KEPT_FOR");
        }
    }
}
