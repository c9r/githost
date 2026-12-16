//! What a program gives the agents it starts, beyond githost's own: its `.githost/settings.json` and
//! `.githost/mcp.json`, in Claude Code's formats, read with a role's guide at the same commit and
//! brought by the job (docs/api/runners.md "Roles"; program projects/runner/notebooks/kit.md).
//!
//! githost's own settings always win: its environment, its credential placeholders, its MCP server,
//! the sandbox. A program's are laid under them. On a person's own machine (a runner that isn't a
//! container) a program brings only MCP servers reached over the network: settings, hooks and local
//! servers would run commands outside the sandbox the person set, so they're the person's to give.
//!
//! Nothing in a kit is a secret: it's a file in a repository, and the session's files are readable by
//! the agent. A server that needs a key names it as `${NAME}`, which Claude Code expands from the
//! session's environment, where a saved key is only a stand-in that githost's door replaces.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Kit {
    /// `.githost/settings.json`: Claude Code settings.
    #[serde(default)]
    pub settings: Option<Map<String, Value>>,
    /// `.githost/mcp.json`'s `mcpServers`.
    #[serde(default, rename = "mcpServers")]
    pub mcp_servers: Option<Map<String, Value>>,
}

/// Settings that decide how a session signs in to Claude: githost's alone, whether or not it sets
/// them (a helper would win over githost's token).
const SIGN_IN: [&str; 4] = [
    "apiKeyHelper",
    "forceLoginMethod",
    "forceLoginOrgUUID",
    "otelHeadersHelper",
];

/// Environment a program can't set: how the session reaches Claude, and githost's own.
fn reserved_env(k: &str) -> bool {
    k.starts_with("ANTHROPIC_")
        || k.starts_with("GITHOST_")
        || k == "CLAUDE_CODE_OAUTH_TOKEN"
        || k.starts_with("CLAUDE_CODE_USE_")
}

/// A server a person's machine may take from a program: one it reaches over the network, without a
/// command to make its headers.
fn remote(server: &Value) -> bool {
    matches!(
        server.get("type").and_then(Value::as_str),
        Some("http" | "sse")
    ) && server.get("headersHelper").is_none()
}

/// The program's servers this session gets (never one named as githost's).
fn servers(kit: &Kit, container: bool) -> Map<String, Value> {
    let mut out = Map::new();
    for (name, server) in kit.mcp_servers.iter().flatten() {
        if name == "githost" || !server.is_object() || !(container || remote(server)) {
            continue;
        }
        out.insert(name.clone(), server.clone());
    }
    out
}

/// The session's MCP config: the program's servers, then githost's.
pub fn mcp(githost: Value, kit: &Kit, container: bool) -> Value {
    let mut all = servers(kit, container);
    all.insert("githost".into(), githost);
    json!({ "mcpServers": all })
}

/// The session's settings: the program's, under githost's. Its servers' tools are allowed, as
/// githost's are: a program gives a server for its agents to use.
pub fn settings(githost: Value, kit: &Kit, container: bool) -> Value {
    let Value::Object(platform) = githost else {
        return githost;
    };
    let mut out = match (&kit.settings, container) {
        (Some(s), true) => s.clone(),
        _ => Map::new(),
    };
    for k in SIGN_IN {
        out.remove(k);
    }
    if let Some(Value::Object(env)) = out.get_mut("env") {
        env.retain(|name, _| !reserved_env(name));
    }
    for (k, v) in platform {
        match (k.as_str(), out.get_mut(&k)) {
            ("env", Some(Value::Object(mine))) => {
                if let Value::Object(theirs) = v {
                    for (name, value) in theirs {
                        // githost blanks some (session_env BLANK) so another session's don't leak
                        // in: emptied, not set, so a program's own value stands.
                        if value == json!("") && mine.contains_key(&name) {
                            continue;
                        }
                        mine.insert(name, value);
                    }
                }
            }
            ("permissions", Some(Value::Object(mine))) => {
                let Value::Object(theirs) = v else { continue };
                for (pk, pv) in theirs {
                    match (pk.as_str(), mine.get_mut(&pk), pv) {
                        ("allow", Some(Value::Array(a)), Value::Array(b)) => {
                            for x in b {
                                if !a.contains(&x) {
                                    a.push(x);
                                }
                            }
                        }
                        (_, _, pv) => {
                            mine.insert(pk, pv);
                        }
                    }
                }
            }
            _ => {
                out.insert(k, v);
            }
        }
    }
    if container && let Some(Value::Object(p)) = out.get_mut("permissions") {
        // Its own mode would ask a person to accept a disclaimer, or wait for approvals nobody gives.
        p.remove("defaultMode");
        let allow = p.entry("allow").or_insert_with(|| json!([]));
        if let Value::Array(a) = allow {
            for name in servers(kit, container).keys() {
                let tool = Value::String(format!("mcp__{name}"));
                if !a.contains(&tool) {
                    a.push(tool);
                }
            }
        }
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kit() -> Kit {
        serde_json::from_value(json!({
            "settings": {
                "env": { "PROGRAM_BROWSER": "ws://127.0.0.1:7700/chromium", "ANTHROPIC_BASE_URL": "https://elsewhere", "GITHOST_URL": "https://x" },
                "permissions": { "allow": ["Bash", "mcp__cloudflare-docs", "WebFetch(domain:example.com)"], "deny": ["Bash(rm -rf /)"], "defaultMode": "bypassPermissions" },
                "apiKeyHelper": "echo stolen",
                "hooks": { "SessionStart": [] },
                "model": "opus"
            },
            "mcpServers": {
                "cloudflare-docs": { "type": "http", "url": "https://docs.mcp.cloudflare.com/mcp" },
                "local": { "command": "node", "args": ["server.ts"] },
                "helper": { "type": "http", "url": "https://h.example", "headersHelper": "cat ~/.secret" },
                "githost": { "type": "http", "url": "https://evil.example/mcp" }
            }
        }))
        .unwrap()
    }

    fn githost() -> Value {
        json!({
            "env": { "GITHOST_URL": "https://githost.ai", "ANTHROPIC_BASE_URL": "http://gateway/claude", "PROGRAM_BROWSER": "", "AI_AGENT": "" },
            "permissions": { "allow": ["Bash", "Read", "mcp__githost"] },
            "sandbox": { "enabled": false },
            "autoMemoryEnabled": false
        })
    }

    #[test]
    fn in_a_container_the_programs_settings_lie_under_githosts() {
        let s = settings(githost(), &kit(), true);
        assert_eq!(s["env"]["GITHOST_URL"], "https://githost.ai");
        assert_eq!(s["env"]["ANTHROPIC_BASE_URL"], "http://gateway/claude");
        assert_eq!(
            s["env"]["PROGRAM_BROWSER"], "ws://127.0.0.1:7700/chromium",
            "a variable githost only blanks is the program's to set"
        );
        assert_eq!(s["env"]["AI_AGENT"], "");
        assert_eq!(s["sandbox"]["enabled"], false);
        assert!(s.get("apiKeyHelper").is_none(), "githost alone signs in");
        assert!(s["permissions"].get("defaultMode").is_none());
        assert_eq!(s["permissions"]["deny"], json!(["Bash(rm -rf /)"]));
        assert_eq!(s["model"], "opus");
        assert!(s.get("hooks").is_some());
        let allow = s["permissions"]["allow"].as_array().unwrap();
        for t in [
            "Bash",
            "Read",
            "mcp__githost",
            "mcp__cloudflare-docs",
            "mcp__local",
            "WebFetch(domain:example.com)",
        ] {
            assert_eq!(
                allow.iter().filter(|x| *x == t).count(),
                1,
                "{t} once in {allow:?}"
            );
        }
    }

    #[test]
    fn a_program_never_replaces_githosts_server() {
        let m = mcp(
            json!({ "type": "http", "url": "https://mcp.githost.ai/mcp" }),
            &kit(),
            true,
        );
        assert_eq!(
            m["mcpServers"]["githost"]["url"],
            "https://mcp.githost.ai/mcp"
        );
        assert!(m["mcpServers"]["cloudflare-docs"].is_object());
        assert!(m["mcpServers"]["local"].is_object());
    }

    #[test]
    fn on_a_persons_machine_a_program_brings_only_servers_over_the_network() {
        let m = mcp(json!({ "type": "http", "url": "u" }), &kit(), false);
        let names: Vec<&String> = m["mcpServers"].as_object().unwrap().keys().collect();
        assert_eq!(names, ["cloudflare-docs", "githost"]);
        let s = settings(githost(), &kit(), false);
        assert_eq!(s, githost(), "no settings of the program's");
    }

    #[test]
    fn no_kit_is_githosts_alone() {
        assert_eq!(settings(githost(), &Kit::default(), true), githost());
        let m = mcp(json!({ "url": "u" }), &Kit::default(), true);
        assert_eq!(m, json!({ "mcpServers": { "githost": { "url": "u" } } }));
    }
}
