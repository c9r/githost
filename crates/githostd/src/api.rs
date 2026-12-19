//! The runner's side of githost's runner protocol (program project/runner, notebooks/server.md and
//! local-runner.md). Every call is one request with the runner token; nothing here loops over
//! sessions or agents on githost's side.

use serde::{Deserialize, Serialize};
use std::io::Read;
use std::time::Duration;

/// The agent a job is for. githost always sends its commit identity (name, and
/// `<id>+<login>@noreply.<host>`); they're empty only for a session the runner took back from
/// `GET /api/runner`, until the next job for it brings them.
#[derive(Deserialize, Serialize, Clone, Debug, Default)]
pub struct Agent {
    pub login: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub email: String,
    /// It has a budget, so it runs only where githost's plugin can keep it. Not said is taken as
    /// having one.
    #[serde(default = "yes")]
    pub budget: bool,
    /// Its owner, a person, opted it in to Remote Control: its sessions run with
    /// `--remote-control`, so the owner can steer them from the Claude app, and in a container on
    /// the owner's own Claude login rather than through the door (claude_login.rs).
    #[serde(default)]
    pub remote_control: bool,
    /// The model its session runs on and how hard it thinks, as githost chose them, in the harness's
    /// own words. Not said (an older githost, or a session taken back): this runner's own setting.
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
}

fn yes() -> bool {
    true
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct Repo {
    pub url: String,
    #[serde(default)]
    pub dir: Option<String>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Job {
    pub id: String,
    /// start, resume, wake, fresh, stop, retire, remove, open (a person visiting the machine).
    pub kind: String,
    pub agent: Agent,
    /// The session the job is about (for `fresh`, the new one).
    #[serde(default)]
    pub session: Option<String>,
    /// For `fresh`: the session it ends.
    #[serde(default)]
    pub ends: Option<String>,
    #[serde(default)]
    pub goal: Option<serde_json::Value>,
    /// The starter's words, if any.
    #[serde(default)]
    pub message: Option<String>,
    /// Who asked, for the record and the ended-work commit.
    #[serde(default)]
    pub by: Option<String>,
    #[serde(default)]
    pub repos: Vec<Repo>,
    /// `false` when the goal repository's `.githost/config` turns transcripts off. Absent, the
    /// runner's own setting decides; the stricter of the two wins.
    #[serde(default)]
    pub transcripts: Option<bool>,
    /// For `resume`: the stopped session this one continues, and its conversation's id.
    #[serde(default)]
    pub resumes: Option<String>,
    #[serde(default)]
    pub native_id: Option<String>,
    /// For `wake`: the session's container ended while it was running, and how, in words.
    #[serde(default)]
    pub cut: Option<String>,
    /// What its role's program gives its agents (kit.rs): with a start, a renew or a resume.
    #[serde(default)]
    pub kit: Option<crate::kit::Kit>,
    /// For `remove`: the folder to take out of the agent's folder, relative to it.
    #[serde(default)]
    pub path: Option<String>,
    /// For `stop`: why, from githost's causes, when it isn't a suspension (`canceled`, a cancel
    /// that leaves the agent reachable). Absent, a stop is `suspended`.
    #[serde(default)]
    pub cause: Option<String>,
    /// The goal repository's devcontainer.json, read and normalized by githost at a start
    /// (devcontainer.rs): absent when it has none. In a container, githostd keeps it for the agent's
    /// later jobs, which don't carry it.
    #[serde(default)]
    pub devcontainer: Option<crate::devcontainer::Devcontainer>,
    /// On a start, fresh, resume or wake: the machine's idle timeout, GitHub's codespace field, as
    /// githost sets it from its one rule (liveness.md). Absent or null, githostd's configured
    /// default; 0, never put to sleep for idleness (something reaches the session that githost can't
    /// hear, so nothing could start it again). The latest job's value holds until the next.
    #[serde(default)]
    pub idle_timeout_minutes: Option<u64>,
}

#[derive(Deserialize)]
struct Take {
    job: Option<Job>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Token {
    pub token: String,
    pub expires_at: i64,
}

#[derive(Deserialize, Default, Debug)]
pub struct ReportAnswer {
    /// Sessions githost has ended that the runner still holds live.
    #[serde(default)]
    pub stop: Vec<String>,
    /// Sessions githost has no record of on this runner.
    #[serde(default)]
    pub unknown: Vec<String>,
    /// Sessions someone has open now (the run page's viewers): only these upload a running turn's
    /// transcript as it grows. Absent from a githost that doesn't say, and then every session does.
    #[serde(default)]
    pub watched: Option<Vec<String>>,
}

/// A session as githost has it (`GET /api/runner`).
#[derive(Deserialize, Clone, Debug)]
pub struct KnownSession {
    pub session: String,
    pub agent: String,
    pub state: String,
    #[serde(default)]
    pub native_id: Option<String>,
}

#[derive(Deserialize, Debug, Default)]
pub struct View {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub capacity: usize,
    /// Where githost serves MCP: a host of its own in a deployed githost, so never worked out here
    /// from githost's address.
    #[serde(default)]
    pub mcp_url: String,
    #[serde(default)]
    pub sessions: Vec<KnownSession>,
}

pub struct Client {
    pub host: String,
    token: String,
    http: ureq::Agent,
}

pub type Res<T> = Result<T, String>;

impl Client {
    pub fn new(host: &str, token: &str) -> Client {
        let http: ureq::Agent = ureq::Agent::config_builder()
            .user_agent(crate::util::USER_AGENT)
            .timeout_global(Some(Duration::from_secs(90)))
            .http_status_as_error(false)
            .build()
            .into();
        Client {
            host: host.trim_end_matches('/').to_string(),
            token: token.to_string(),
            http,
        }
    }

    fn post(&self, path: &str, body: &serde_json::Value) -> Res<serde_json::Value> {
        let url = format!("{}{path}", self.host);
        let mut r = self
            .http
            .post(&url)
            .header("Authorization", format!("Bearer {}", self.token))
            .send_json(body)
            .map_err(|e| format!("{path}: {e}"))?;
        let status = r.status().as_u16();
        let mut s = String::new();
        r.body_mut()
            .as_reader()
            .read_to_string(&mut s)
            .map_err(|e| format!("{path}: {e}"))?;
        if !(200..300).contains(&status) {
            return Err(format!(
                "{path}: githost answered {status}: {}",
                s.chars().take(300).collect::<String>()
            ));
        }
        if s.trim().is_empty() {
            return Ok(serde_json::Value::Null);
        }
        serde_json::from_str(&s).map_err(|e| format!("{path}: {e}"))
    }

    /// The runner as githost has it: its sessions not ended.
    pub fn view(&self) -> Res<Vec<KnownSession>> {
        Ok(self.me()?.sessions)
    }

    /// The runner as githost has it (`GET /api/runner`): which runner this token is, and its sessions.
    pub fn me(&self) -> Res<View> {
        let url = format!("{}/api/runner", self.host);
        let mut r = self
            .http
            .get(&url)
            .header("Authorization", format!("Bearer {}", self.token))
            .call()
            .map_err(|e| format!("/api/runner: {e}"))?;
        let status = r.status().as_u16();
        let mut s = String::new();
        r.body_mut()
            .as_reader()
            .read_to_string(&mut s)
            .map_err(|e| e.to_string())?;
        if status != 200 {
            return Err(format!("/api/runner: githost answered {status}: {s}"));
        }
        serde_json::from_str(&s).map_err(|e| format!("/api/runner: {e}"))
    }

    /// Take this computer off githost (`DELETE /api/runner`), on its own credential. `Ok(true)`: it's
    /// off now. `Ok(false)`: githost doesn't take this credential (401), so it was already off, or
    /// never this githost's. Anything else, or no answer, is an error, and the computer may still be on.
    pub fn leave(&self) -> Res<bool> {
        let url = format!("{}/api/runner", self.host);
        let mut r = self
            .http
            .delete(&url)
            .header("Authorization", format!("Bearer {}", self.token))
            .call()
            .map_err(|e| format!("couldn't reach {}: {e}", self.host))?;
        match r.status().as_u16() {
            204 | 200 => Ok(true),
            401 => Ok(false),
            status => {
                let mut s = String::new();
                let _ = r.body_mut().as_reader().read_to_string(&mut s);
                Err(format!(
                    "{} answered {status}: {}",
                    self.host,
                    s.chars().take(300).collect::<String>()
                ))
            }
        }
    }

    /// The runner's own socket (socket.rs): where, and its credential.
    /// `at`: another URL than the host's own, as the walk's proxy is (GITHOSTD_CHANNEL).
    pub fn channel(&self, at: Option<String>) -> crate::socket::Channel {
        let url = at.unwrap_or_else(|| crate::socket::channel_url(&self.host));
        crate::socket::Channel::open(url, self.token.clone())
    }

    /// Long-poll for a job, up to `wait` seconds.
    pub fn take(&self, wait: u64) -> Res<Option<Job>> {
        let v = self.post(
            "/api/runner/jobs/take",
            // The size of the container it runs in, as githost started it: a start asking for another
            // is held back from this one while nothing runs here, so it ends and the next is that size.
            &match std::env::var("GITHOST_SIZE") {
                Ok(size) if !size.is_empty() => serde_json::json!({ "wait": wait, "size": size }),
                _ => serde_json::json!({ "wait": wait }),
            },
        )?;
        let t: Take = serde_json::from_value(v).map_err(|e| format!("take: {e}"))?;
        Ok(t.job)
    }

    pub fn ack(&self, job: &str, result: &serde_json::Value) -> Res<()> {
        self.post(&format!("/api/runner/jobs/{job}/ack"), result)
            .map(|_| ())
    }

    /// Whether an error from a call here is githost's refusal (a 4xx), which asking again won't change;
    /// not 408 or 429, which ask for exactly that. A call that never arrived isn't one.
    pub fn refused(error: &str) -> bool {
        error
            .split_once("githost answered ")
            .and_then(|(_, rest)| rest.get(..3))
            .and_then(|status| status.parse::<u16>().ok())
            .is_some_and(|s| (400..500).contains(&s) && s != 408 && s != 429)
    }

    pub fn token(&self, session: &str) -> Res<Token> {
        let v = self.post(
            &format!("/api/runner/sessions/{session}/token"),
            &serde_json::json!({}),
        )?;
        serde_json::from_value(v).map_err(|e| format!("token: {e}"))
    }

    /// A move, said both ways: the old `state` and `why`, which auth reads until it takes the typed
    /// fields, and the typed report (`crate::cause::Report`). A plain move has only its status.
    pub fn state(&self, session: &str, state: &str, why: Option<&str>) -> Res<()> {
        let status = if state == "asleep" {
            crate::cause::WAITING
        } else {
            crate::cause::IN_PROGRESS
        };
        self.report_state(session, state, why, &crate::cause::Report::status(status))
    }

    /// A move with its report. For a sleep on a limit, `until` is when it resets (epoch ms): githost
    /// holds wakes until then and wakes the session itself at that time. A server that doesn't know
    /// the typed fields reads `state`, `why` and `until` as before.
    pub fn report_state(
        &self,
        session: &str,
        state: &str,
        why: Option<&str>,
        report: &crate::cause::Report,
    ) -> Res<()> {
        let mut b = serde_json::json!({ "state": state });
        if let Some(w) = why {
            b["why"] = w.into();
        }
        report.put(&mut b);
        self.post(&format!("/api/runner/sessions/{session}/state"), &b)
            .map(|_| ())
    }

    /// One report of a session's turns, as its plugin sends them (`POST /api/v3/user/sessions/:id/usage`),
    /// on a client holding that session's own token. githost counts each turn once.
    pub fn usage(&self, session: &str, turns: &[serde_json::Value]) -> Res<()> {
        self.post(
            &format!("/api/v3/user/sessions/{session}/usage"),
            &serde_json::json!({ "turns": turns }),
        )
        .map(|_| ())
    }

    /// A one-time sign-in to githost's pages for the session's browser, landing on `next`
    /// (`POST /api/v3/user/sessions/:id/web-session`), on a client holding that session's own
    /// token: the URL to send the browser to. A refusal keeps githost's status and its message.
    pub fn web_session(&self, session: &str, next: &str) -> Result<String, (u16, String)> {
        let path = format!("/api/v3/user/sessions/{session}/web-session");
        let mut r = self
            .http
            .post(format!("{}{path}", self.host))
            .header("Authorization", format!("Bearer {}", self.token))
            .send_json(serde_json::json!({ "next": next }))
            .map_err(|e| (502, format!("githost didn't answer: {e}")))?;
        let status = r.status().as_u16();
        let body: serde_json::Value = r.body_mut().read_json().unwrap_or_default();
        if (200..300).contains(&status)
            && let Some(url) = body.get("url").and_then(|u| u.as_str())
        {
            return Ok(url.to_string());
        }
        let said = body
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("no reason given");
        Err((
            if (400..500).contains(&status) {
                409
            } else {
                502
            },
            format!("githost didn't sign this browser in ({status}): {said}"),
        ))
    }

    pub fn report(&self, body: &serde_json::Value) -> Res<ReportAnswer> {
        let v = self.post("/api/runner/report", body)?;
        Ok(serde_json::from_value(v).unwrap_or_default())
    }

    /// Append transcript bytes at `offset`. On a 409 githost says how much it has, returned as `Err(Ok(have))`.
    pub fn transcript(
        &self,
        session: &str,
        offset: u64,
        bytes: &[u8],
        last: bool,
    ) -> Result<Option<Vec<String>>, Result<u64, String>> {
        let url = format!(
            "{}/api/runner/sessions/{session}/transcript?offset={offset}{}",
            self.host,
            if last { "&final=1" } else { "" }
        );
        let mut r = self
            .http
            .put(&url)
            .header("Authorization", format!("Bearer {}", self.token))
            .header("Content-Type", "application/x-ndjson")
            .send(bytes)
            .map_err(|e| Err(format!("transcript: {e}")))?;
        let status = r.status().as_u16();
        let mut s = String::new();
        let _ = r.body_mut().as_reader().read_to_string(&mut s);
        // Which sessions someone has open, when githost says (`ReportAnswer::watched`).
        let watched = |v: &serde_json::Value| -> Option<Vec<String>> {
            serde_json::from_value(v["watched"].clone()).ok()
        };
        match status {
            200..=299 => Ok(watched(&serde_json::from_str(&s).unwrap_or_default())),
            409 => {
                let v: serde_json::Value = serde_json::from_str(&s).unwrap_or_default();
                // Already closed: githost has the whole transcript and takes no more.
                if v["final"] == serde_json::json!(true) {
                    return Ok(watched(&v));
                }
                Err(v["have"]
                    .as_u64()
                    .ok_or_else(|| format!("transcript: 409 {s}")))
            }
            _ => Err(Err(format!("transcript: githost answered {status}: {s}"))),
        }
    }

    /// Register a runner with a person's token (`POST /api/v3/user/runners`).
    pub fn register(
        host: &str,
        person_token: &str,
        name: &str,
        capacity: usize,
    ) -> Res<(String, String)> {
        let c = Client::new(host, person_token);
        let v = c.post(
            "/api/v3/user/runners",
            &serde_json::json!({ "name": name, "kind": "local", "capacity": capacity }),
        )?;
        match (v["id"].as_str(), v["token"].as_str()) {
            (Some(i), Some(t)) => Ok((i.to_string(), t.to_string())),
            _ => Err(format!("register: unexpected answer {v}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Client;

    /// githost.ai is https. Built without TLS, the client refuses before it connects; with it, the
    /// call gets as far as a server that hangs up.
    #[test]
    fn https_is_spoken() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let hung_up = std::thread::spawn(move || l.accept().map(drop));
        let e = Client::new(&format!("https://127.0.0.1:{port}"), "t")
            .me()
            .unwrap_err();
        assert!(!e.contains("TLS required"), "{e}");
        hung_up.join().unwrap().unwrap();
    }
}
