//! The owner's Claude login for a session under Remote Control, in a container.
//!
//! Remote Control refuses Claude Code's setup-token and any `ANTHROPIC_BASE_URL` but Anthropic's,
//! so a session the owner opted in can't go through the engine's door: Claude Code holds the
//! owner's sign-in itself, in `~/.claude/.credentials.json` (`{"claudeAiOauth": {…}}`), and talks
//! to api.anthropic.com directly. The engine keeps the pair (keys-lead's store), seeded from the
//! owner's deployment, and answers it on the container's door, from whose container it is:
//!
//! - `GET  /claude-login`: `{claudeAiOauth, generation}`, and the lease for this agent; 409 while
//!   another container holds it, 404 when the agent isn't opted in (or this container start was
//!   given it already: it's answered once per boot, before any agent process runs).
//! - `PUT  /claude-login` `{claudeAiOauth, generation}`: a pair Claude Code refreshed, kept only
//!   if its `expiresAt` is newer (200 `{kept}`, or 204 for kept; a refresh rotates the refresh
//!   token, so the one githostd was given goes stale). It renews the lease too.
//! - `POST /claude-login/lease` `{generation}`: renewed every minute; the lease lasts five.
//! - `DELETE /claude-login/lease`: given back when the last session under it ends.
//!
//! A PUT or renewal answered 409 (or 404: the agent was stopped, or turned Remote Control off), or
//! one carrying a generation the store has since re-seeded past, means the lease is lost: githostd
//! takes the file away and ends the sessions under it (runner.rs `lose_login`).
//!
//! Nothing here logs, records or echoes the pair. The file is written 0600, never saved with the
//! agent's memory (runner.rs `remember` skips it), hidden from the session's sandboxed commands
//! and denied to its Read tool (runner.rs `files`), and taken away when the session ends.

use std::path::{Path, PathBuf};
use std::time::Duration;

pub type Res<T> = Result<T, String>;

/// The file Claude Code reads its sign-in from, under the person's home.
pub fn file(home: &Path) -> PathBuf {
    home.join(".claude").join(".credentials.json")
}

/// When the pair's access token expires (ms since the epoch), as Claude Code writes it: what tells
/// a refreshed pair from the one githostd wrote. None: not a pair.
pub fn expires_at(pair: &serde_json::Value) -> Option<i64> {
    pair["claudeAiOauth"]["expiresAt"].as_i64()
}

/// What the store did with a refreshed pair.
#[derive(Debug, PartialEq, Eq)]
pub enum Put {
    Kept,
    /// It had one as new already.
    NotNewer,
    /// Not this container's any more: lost.
    Lost,
}

/// The store on the container's door.
pub struct Store {
    url: String,
    http: ureq::Agent,
}

impl Store {
    pub fn new(door: &str) -> Store {
        Store {
            url: format!("{}/claude-login", door.trim_end_matches('/')),
            http: ureq::Agent::config_builder()
                .timeout_global(Some(Duration::from_secs(30)))
                .http_status_as_error(false)
                .build()
                .into(),
        }
    }

    /// The pair (as Claude Code's file holds it) and the generation of the lease that came with it.
    /// The error says why in words a person can act on, never what the store answered beyond its
    /// status.
    pub fn take(&self) -> Res<(serde_json::Value, i64)> {
        let mut r = self
            .http
            .get(&self.url)
            .call()
            .map_err(|e| format!("the owner's Claude login: {e}"))?;
        match r.status().as_u16() {
            200 => {
                let v: serde_json::Value = r
                    .body_mut()
                    .read_json()
                    .map_err(|_| "the owner's Claude login came back unreadable".to_string())?;
                let pair = serde_json::json!({ "claudeAiOauth": v["claudeAiOauth"] });
                match (expires_at(&pair), v["generation"].as_i64()) {
                    (Some(_), Some(g)) => Ok((pair, g)),
                    _ => Err(
                        "the owner's Claude login came without claudeAiOauth.expiresAt or a \
                         generation"
                            .into(),
                    ),
                }
            }
            404 => Err(
                "the owner's Claude login isn't given to this agent: it isn't opted in to Remote \
                 Control, no login is kept, or this container was given it already (it's given \
                 once per container start)"
                    .into(),
            ),
            409 => Err(
                "another container holds the owner's Claude login for this agent; it's given back \
                 when that session ends, or on its own within five minutes"
                    .into(),
            ),
            s => Err(format!("the owner's Claude login: the store answered {s}")),
        }
    }

    /// Give the store a pair Claude Code refreshed, under the lease of `generation`.
    pub fn put(&self, pair: &serde_json::Value, generation: i64) -> Res<Put> {
        let body = serde_json::json!({
            "claudeAiOauth": pair["claudeAiOauth"],
            "generation": generation,
        });
        let mut r = self
            .http
            .put(&self.url)
            .header("content-type", "application/json")
            .send(body.to_string().as_bytes())
            .map_err(|e| format!("keeping the refreshed Claude login: {e}"))?;
        match r.status().as_u16() {
            204 => Ok(Put::Kept),
            200 => {
                let said: serde_json::Value = r.body_mut().read_json().unwrap_or_default();
                Ok(if said["kept"] == true {
                    Put::Kept
                } else {
                    Put::NotNewer
                })
            }
            404 | 409 => Ok(Put::Lost),
            s => Err(format!(
                "keeping the refreshed Claude login: the store answered {s}"
            )),
        }
    }

    /// Renew the lease of `generation`. Ok(false): lost.
    pub fn renew(&self, generation: i64) -> Res<bool> {
        let r = self
            .http
            .post(format!("{}/lease", self.url))
            .header("content-type", "application/json")
            .send(
                serde_json::json!({ "generation": generation })
                    .to_string()
                    .as_bytes(),
            )
            .map_err(|e| format!("renewing the Claude login's lease: {e}"))?;
        match r.status().as_u16() {
            200 | 204 => Ok(true),
            404 | 409 => Ok(false),
            s => Err(format!(
                "renewing the Claude login's lease: the store answered {s}"
            )),
        }
    }

    /// Give the lease back.
    pub fn release(&self) -> Res<()> {
        let r = self
            .http
            .delete(format!("{}/lease", self.url))
            .call()
            .map_err(|e| format!("giving back the Claude login: {e}"))?;
        match r.status().as_u16() {
            200 | 204 | 404 | 409 => Ok(()),
            s => Err(format!(
                "giving back the Claude login: the store answered {s}"
            )),
        }
    }
}

/// Write the pair where Claude Code reads it, readable by this user only.
pub fn write(home: &Path, pair: &serde_json::Value) -> Res<()> {
    let f = file(home);
    if let Some(d) = f.parent() {
        std::fs::create_dir_all(d).map_err(|e| format!("{}: {e}", d.display()))?;
    }
    crate::util::write_private(&f, pair.to_string().as_bytes())
        .map_err(|e| format!("writing the Claude login: {e}"))
}

/// The pair in the file now, if it's one.
pub fn read(home: &Path) -> Option<serde_json::Value> {
    let v: serde_json::Value = serde_json::from_slice(&std::fs::read(file(home)).ok()?).ok()?;
    expires_at(&v).map(|_| v)
}

/// What a session under Remote Control needs from the store each minute: the file's pair, when
/// Claude Code has refreshed it since `known` (the newest expiry the store has). None: nothing new.
pub fn refreshed(home: &Path, known: i64) -> Option<(serde_json::Value, i64)> {
    let pair = read(home)?;
    let at = expires_at(&pair)?;
    (at > known).then_some((pair, at))
}

/// Take the file away: nothing of the login stays in the container once no session uses it.
pub fn remove(home: &Path) {
    let _ = std::fs::remove_file(file(home));
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_refreshed_pair_is_told_from_the_one_written() {
        let home = std::env::temp_dir().join(format!("githostd-login-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let pair = |at: i64| serde_json::json!({ "claudeAiOauth": { "accessToken": "a", "refreshToken": "r", "expiresAt": at } });
        assert_eq!(super::refreshed(&home, 0), None);
        super::write(&home, &pair(1_000)).unwrap();
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(super::file(&home))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
        assert_eq!(super::refreshed(&home, 1_000), None);
        super::write(&home, &pair(2_000)).unwrap();
        assert_eq!(super::refreshed(&home, 1_000).map(|x| x.1), Some(2_000));
        // Not a pair: nothing to give the store.
        std::fs::write(super::file(&home), "{}").unwrap();
        assert_eq!(super::refreshed(&home, 0), None);
        super::remove(&home);
        assert!(!super::file(&home).exists());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn the_store_is_asked_on_the_door_and_its_refusals_said_plainly() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.server_addr().to_ip().unwrap());
        let answers = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for status in [200, 409, 404, 204, 200, 200, 409, 204, 409, 204] {
                let mut rq = server.recv().unwrap();
                let mut body = String::new();
                let _ = rq.as_reader().read_to_string(&mut body);
                seen.push(format!("{} {} {body}", rq.method(), rq.url()));
                let given = r#"{"claudeAiOauth":{"accessToken":"a","refreshToken":"r","expiresAt":5},"generation":3}"#;
                let r = tiny_http::Response::from_string(match (seen.len(), status) {
                    (1, 200) => given,
                    (5, 200) => r#"{"kept":false}"#,
                    (6, 200) => r#"{"kept":true}"#,
                    _ => "",
                })
                .with_status_code(status);
                rq.respond(r).unwrap();
            }
            seen
        });
        let store = super::Store::new(&url);
        let (pair, generation) = store.take().unwrap();
        assert_eq!((super::expires_at(&pair), generation), (Some(5), 3));
        // What's written for Claude Code is its own file's form, nothing of the store's.
        assert_eq!(pair.as_object().unwrap().len(), 1);
        assert!(
            store
                .take()
                .unwrap_err()
                .contains("another container holds")
        );
        assert!(store.take().unwrap_err().contains("isn't opted in"));
        let pair = serde_json::json!({ "claudeAiOauth": { "expiresAt": 9 } });
        use super::Put;
        assert_eq!(store.put(&pair, 3), Ok(Put::Kept));
        assert_eq!(store.put(&pair, 3), Ok(Put::NotNewer));
        assert_eq!(store.put(&pair, 3), Ok(Put::Kept));
        assert_eq!(store.put(&pair, 3), Ok(Put::Lost));
        assert_eq!(store.renew(3), Ok(true));
        assert_eq!(store.renew(3), Ok(false));
        store.release().unwrap();
        let seen = answers.join().unwrap();
        assert_eq!(seen[0], "GET /claude-login ");
        assert_eq!(
            seen[3],
            r#"PUT /claude-login {"claudeAiOauth":{"expiresAt":9},"generation":3}"#
        );
        assert_eq!(seen[7], r#"POST /claude-login/lease {"generation":3}"#);
        assert_eq!(seen[9], "DELETE /claude-login/lease ");
    }
}
