//! The machine door (program#394, codespaces): its key, which githost sets for a container's start.
//! The door itself comes in the next change; its key is kept from every child of githostd now.

/// The environment variable that holds the door's key.
pub const KEY_ENV: &str = "GITHOSTD_DOOR_KEY";

/// The door's key, read once at startup (`take_key`).
static KEY: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// Read the door's key from the environment and take it out, so no process githostd starts (a
/// shell, Claude Code, its hooks, git) inherits it. Called first thing in `main`, before any thread
/// exists, which is what makes removing a variable sound.
pub fn take_key() {
    let key = std::env::var(KEY_ENV).unwrap_or_default();
    // SAFETY: called at the top of `main`, while githostd is still one thread.
    unsafe { std::env::remove_var(KEY_ENV) };
    let _ = KEY.set(key);
}

/// The key `take_key` read: empty when none was set.
pub fn key() -> &'static str {
    KEY.get().map_or("", String::as_str)
}
