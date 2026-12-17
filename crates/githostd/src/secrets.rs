//! The agent's codespace secrets (program#394): named in `GITHOST_SECRET_ENV`, their values set in
//! the container's start environment by the engine. Taken out of githostd's own environment at
//! startup (`take`), so no child githostd starts without an explicit environment (git for clones and
//! memory, a session's environment probe) inherits them; githostd hands them on only where it means
//! to (runner.rs `base_env`, the session's `CLAUDE_ENV_FILE`, the machine door's shell).

/// The environment variable naming the agent's secrets, space-separated.
pub const NAMES_ENV: &str = "GITHOST_SECRET_ENV";

/// Names githostd sets or depends on itself, which no secret may replace: the start environment
/// `claude` runs from, and the variables its settings set. With the prefixes in `reserved`.
const RESERVED: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "ANTHROPIC_BASE_URL",
    "DISABLE_AUTOUPDATER",
];

/// The secrets `take` read, by name, in the order named.
static TAKEN: std::sync::OnceLock<Vec<(String, String)>> = std::sync::OnceLock::new();

/// Whether `name` is a shell variable's name, as GitHub requires a secret's to be.
pub fn valid(name: &str) -> bool {
    let mut b = name.bytes();
    matches!(b.next(), Some(c) if c.is_ascii_alphabetic() || c == b'_')
        && b.all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

/// Whether `name` is one githostd sets or depends on: GITHOST_* and GITHOSTD_*, Claude Code's own
/// CLAUDE_* (but CLAUDE_CODE_OAUTH_TOKEN, a secret people set), the start environment's, and any
/// in `pass_env`.
pub fn reserved(name: &str, pass_env: &[String]) -> bool {
    name.starts_with("GITHOST")
        || (name.starts_with("CLAUDE") && name != "CLAUDE_CODE_OAUTH_TOKEN")
        || RESERVED.contains(&name)
        || pass_env.iter().any(|k| k == name)
}

/// Read the secrets named in `GITHOST_SECRET_ENV` and take them, and the list, out of the
/// environment. Called at the top of `main`, while githostd is still one thread, which is what
/// makes removing a variable sound. A name that isn't a variable's is skipped, said by its position
/// alone, never its text.
pub fn take() {
    let names = std::env::var(NAMES_ENV).unwrap_or_default();
    let mut taken = Vec::new();
    for (i, k) in names.split_whitespace().enumerate() {
        if !valid(k) {
            eprintln!(
                "githostd: secret {} of {NAMES_ENV} isn't a variable's name; skipped",
                i + 1
            );
            continue;
        }
        if let Ok(v) = std::env::var(k) {
            taken.push((k.to_string(), v));
        }
        // SAFETY: called at the top of `main`, while githostd is still one thread.
        unsafe { std::env::remove_var(k) };
    }
    // SAFETY: as above.
    unsafe { std::env::remove_var(NAMES_ENV) };
    let _ = TAKEN.set(taken);
}

/// The secrets `take` read that the runner may hand on: none reserved (`reserved`), each said by
/// name when dropped. Empty when `take` never ran (githostd not in a container).
pub fn usable(pass_env: &[String]) -> Vec<(String, String)> {
    TAKEN
        .get()
        .map(|all| {
            all.iter()
                .filter(|(k, _)| {
                    let r = reserved(k, pass_env);
                    if r {
                        eprintln!("githostd: secret {k} is a name githostd sets itself; skipped");
                    }
                    !r
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_secret_is_a_variable_name_githostd_does_not_set() {
        for ok in [
            "DB_URL",
            "_x",
            "a1",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "ANTHROPIC_API_KEY",
        ] {
            assert!(valid(ok) && !reserved(ok, &[]), "{ok}");
        }
        for bad in ["", "1A", "X;curl x", "$(id)", "A-B", "A B", "A=B", "É"] {
            assert!(!valid(bad), "{bad}");
        }
        let pass = vec!["GH_TOKEN".to_string()];
        for r in [
            "GITHOST_MCP",
            "GITHOSTD_DOOR_KEY",
            "GITHOST_SECRET_ENV",
            "CLAUDE_ENV_FILE",
            "CLAUDE_CONFIG_DIR",
            "CLAUDE_CODE_MAX_RETRIES",
            "ANTHROPIC_BASE_URL",
            "PATH",
            "HOME",
            "GH_TOKEN",
        ] {
            assert!(reserved(r, &pass), "{r}");
        }
    }
}
