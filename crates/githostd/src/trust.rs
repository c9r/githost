//! Claude Code's workspace trust for the agents' folders.
//!
//! `claude --bg` checks that its folder is trusted and exits with "Workspace not trusted" when it
//! isn't, with no flag to say otherwise (the first real run failed its first start on this).
//! Trust lives in the person's Claude Code state file, `.claude.json`, as
//! `projects[<folder>].hasTrustDialogAccepted`. A folder that isn't inside a git repository covers
//! its subfolders, so trusting the agents' root once covers every agent's folder.
//!
//! The file is the person's, so githostd changes only that one key, says what it changed and
//! where, and keeps a copy of the file as it was.

use serde_json::{Value, json};
use std::path::{Path, PathBuf};

/// The person's Claude Code state file: in `$CLAUDE_CONFIG_DIR` when that's set, else `~/.claude.json`.
pub fn state_file() -> PathBuf {
    match std::env::var_os("CLAUDE_CONFIG_DIR") {
        Some(d) if !d.is_empty() => PathBuf::from(d).join(".claude.json"),
        _ => PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".claude.json"),
    }
}

/// Whether `root` is trusted in `file`.
pub fn trusted(file: &Path, root: &Path) -> bool {
    std::fs::read(file)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .map(|v| v["projects"][root.display().to_string()]["hasTrustDialogAccepted"] == json!(true))
        .unwrap_or(false)
}

pub enum Outcome {
    Already,
    Trusted { backup: PathBuf },
}

/// Trust `root` (made if missing) in `file`. Refuses when the file doesn't exist (Claude Code
/// hasn't run on this login yet) or isn't JSON, rather than writing a file of its own.
pub fn trust(file: &Path, root: &Path) -> Result<Outcome, String> {
    let raw = std::fs::read(file).map_err(|e| {
        format!(
            "{}: {e}. Run `claude` once on this login first, then `githostd trust`",
            file.display()
        )
    })?;
    let mut v: Value = serde_json::from_slice(&raw)
        .map_err(|e| format!("{} isn't JSON ({e}); not changing it", file.display()))?;
    let key = root.display().to_string();
    if v["projects"][&key]["hasTrustDialogAccepted"] == json!(true) {
        return Ok(Outcome::Already);
    }
    let obj = v
        .as_object_mut()
        .ok_or("the state file isn't a JSON object")?;
    let projects = obj.entry("projects").or_insert_with(|| json!({}));
    let p = projects
        .as_object_mut()
        .ok_or("its `projects` isn't an object")?
        .entry(key)
        .or_insert_with(|| json!({}));
    p.as_object_mut()
        .ok_or("its entry for the folder isn't an object")?
        .insert("hasTrustDialogAccepted".into(), json!(true));
    let backup = file.with_file_name(".claude.json.githostd-backup");
    crate::util::write_private(&backup, &raw).map_err(|e| format!("{}: {e}", backup.display()))?;
    // Written whole and renamed into place, with the file's own mode.
    let mut out = serde_json::to_vec_pretty(&v).map_err(|e| e.to_string())?;
    out.push(b'\n');
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(file)
            .map(|m| m.permissions().mode() & 0o777)
            .unwrap_or(0o600)
    };
    let tmp = file.with_extension(format!("githostd{}", std::process::id()));
    std::fs::write(&tmp, &out).map_err(|e| format!("{}: {e}", tmp.display()))?;
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(mode));
    }
    std::fs::rename(&tmp, file).map_err(|e| format!("{}: {e}", file.display()))?;
    Ok(Outcome::Trusted { backup })
}

/// `trust` for the runner's agents' root, told to the person on stdout.
pub fn trust_root(root: &Path) -> Result<(), String> {
    std::fs::create_dir_all(root).map_err(|e| format!("{}: {e}", root.display()))?;
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    let file = state_file();
    match trust(&file, &root)? {
        Outcome::Already => println!(
            "Claude Code already trusts {} (in {})",
            root.display(),
            file.display()
        ),
        Outcome::Trusted { backup } => println!(
            "Claude Code now trusts {} for the agents' sessions: set projects[\"{}\"].hasTrustDialogAccepted = true in {} (the file as it was is in {}). Without it, `claude --bg` refuses to start there.",
            root.display(),
            root.display(),
            file.display(),
            backup.display()
        ),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trusts_the_root_once_and_keeps_everything_else() {
        let d = std::env::temp_dir().join(format!("githostd-trust-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join(".claude.json");
        let root = d.join("agents");
        assert!(
            trust(&f, &root).is_err(),
            "no file: refused, nothing written"
        );
        assert!(!f.exists());
        std::fs::write(
            &f,
            r#"{"numStartups": 3, "projects": {"/x": {"allowedTools": []}}}"#,
        )
        .unwrap();
        assert!(!trusted(&f, &root));
        assert!(matches!(trust(&f, &root).unwrap(), Outcome::Trusted { .. }));
        assert!(trusted(&f, &root));
        let v: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        assert_eq!(v["numStartups"], 3);
        assert_eq!(v["projects"]["/x"]["allowedTools"], json!([]));
        assert!(d.join(".claude.json.githostd-backup").exists());
        assert!(matches!(trust(&f, &root).unwrap(), Outcome::Already));
        std::fs::write(&f, "not json").unwrap();
        assert!(trust(&f, &d.join("other")).is_err());
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "not json");
        let _ = std::fs::remove_dir_all(&d);
    }
}
