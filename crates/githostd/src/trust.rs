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
///
/// Live sessions rewrite the file whole, often, so the write is a merge: read, add the one key,
/// write a copy beside it, then read the file again just before renaming the copy into place.
/// If it changed in between, a session wrote it, and the merge starts again from what it wrote.
/// That narrows the race to the instant between the last read and the rename; it can't close it,
/// because Claude Code takes no lock githostd could share (and has no command that sets trust).
pub fn trust(file: &Path, root: &Path) -> Result<Outcome, String> {
    trust_with(file, root, || {})
}

fn trust_with(file: &Path, root: &Path, before_rename: impl FnMut()) -> Result<Outcome, String> {
    let key = root.display().to_string();
    merge_with(
        file,
        |v| {
            if v["projects"][&key]["hasTrustDialogAccepted"] == json!(true) {
                return Ok(false);
            }
            let obj = v
                .as_object_mut()
                .ok_or("the state file isn't a JSON object")?;
            let projects = obj.entry("projects").or_insert_with(|| json!({}));
            let p = projects
                .as_object_mut()
                .ok_or("its `projects` isn't an object")?
                .entry(key.clone())
                .or_insert_with(|| json!({}));
            p.as_object_mut()
                .ok_or("its entry for the folder isn't an object")?
                .insert("hasTrustDialogAccepted".into(), json!(true));
            Ok(true)
        },
        before_rename,
    )
}

/// Take back `trust` for `root` and every folder inside it (each session's launch trusts its own
/// folder too): remove `hasTrustDialogAccepted` from those entries in `file`, and nothing else.
/// Claude Code keeps more of its own in them, and folders outside `root` are the person's.
/// `Already` when there's nothing to take back, the file included.
pub fn untrust(file: &Path, root: &Path) -> Result<Outcome, String> {
    if !file.exists() {
        return Ok(Outcome::Already);
    }
    let within = |key: &str| Path::new(key).starts_with(root);
    merge_with(
        file,
        |v| {
            let mut changed = false;
            if let Some(projects) = v["projects"].as_object_mut() {
                for (key, p) in projects.iter_mut() {
                    if within(key)
                        && let Some(p) = p.as_object_mut()
                    {
                        changed |= p.remove("hasTrustDialogAccepted").is_some();
                    }
                }
            }
            Ok(changed)
        },
        || {},
    )
}

/// The one-time "Enable Remote Control? (y/n)" answered yes, as a person answers it once at a
/// terminal: `remoteDialogSeen` in the state file. A session `claude --bg` starts has no terminal
/// to ask at, so it can't be asked there. Only for a session the owner opted in to Remote Control.
pub fn consent_to_remote_control(file: &Path) -> Result<Outcome, String> {
    merge_with(
        file,
        |v| {
            if v[REMOTE_DIALOG_SEEN] == json!(true) {
                return Ok(false);
            }
            v.as_object_mut()
                .ok_or("the state file isn't a JSON object")?
                .insert(REMOTE_DIALOG_SEEN.into(), json!(true));
            Ok(true)
        },
        || {},
    )
}

/// Claude Code's key for having answered "Enable Remote Control?".
pub const REMOTE_DIALOG_SEEN: &str = "remoteDialogSeen";

/// Change the state file with `apply` (false: nothing to change), as a merge.
fn merge_with(
    file: &Path,
    apply: impl Fn(&mut Value) -> Result<bool, String>,
    mut before_rename: impl FnMut(),
) -> Result<Outcome, String> {
    const TRIES: usize = 8;
    for _ in 0..TRIES {
        let raw = std::fs::read(file).map_err(|e| {
            format!(
                "{}: {e}. Run `claude` once on this login first, then `githostd trust`",
                file.display()
            )
        })?;
        let mut v: Value = serde_json::from_slice(&raw)
            .map_err(|e| format!("{} isn't JSON ({e}); not changing it", file.display()))?;
        if !apply(&mut v)? {
            return Ok(Outcome::Already);
        }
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
        before_rename();
        if std::fs::read(file).ok().as_deref() != Some(&raw[..]) {
            let _ = std::fs::remove_file(&tmp);
            std::thread::sleep(std::time::Duration::from_millis(50));
            continue;
        }
        let backup = file.with_file_name(".claude.json.githostd-backup");
        crate::util::write_private(&backup, &raw)
            .map_err(|e| format!("{}: {e}", backup.display()))?;
        std::fs::rename(&tmp, file).map_err(|e| format!("{}: {e}", file.display()))?;
        return Ok(Outcome::Trusted { backup });
    }
    Err(format!(
        "{} kept changing while githostd merged its change in ({TRIES} tries); not changing it. Try `githostd trust` again when fewer sessions are running",
        file.display()
    ))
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

    #[test]
    fn untrust_takes_back_only_its_own_key_inside_the_root() {
        let d = std::env::temp_dir().join(format!("githostd-untrust-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join(".claude.json");
        let root = d.join("agents");
        assert!(
            matches!(untrust(&f, &root).unwrap(), Outcome::Already),
            "no file: nothing to take back, nothing written"
        );
        assert!(!f.exists());
        std::fs::write(&f, r#"{"numStartups": 3, "projects": {}}"#).unwrap();
        trust(&f, &root).unwrap();
        let mut v: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        v["projects"][root.display().to_string()]["allowedTools"] = json!(["x"]);
        std::fs::write(&f, serde_json::to_vec(&v).unwrap()).unwrap();
        let agent = root.join("someone");
        let beside = d.join("agents-of-mine");
        trust(&f, &agent).unwrap();
        trust(&f, &beside).unwrap();
        assert!(matches!(
            untrust(&f, &root).unwrap(),
            Outcome::Trusted { .. }
        ));
        assert!(!trusted(&f, &root));
        assert!(
            !trusted(&f, &agent),
            "an agent's own folder, inside: taken back"
        );
        assert!(
            trusted(&f, &beside),
            "a folder beside it, outside: the person's"
        );
        let v: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        assert_eq!(v["numStartups"], 3);
        assert_eq!(
            v["projects"][root.display().to_string()],
            json!({"allowedTools": ["x"]}),
            "Claude Code's own keys stay"
        );
        assert!(matches!(untrust(&f, &root).unwrap(), Outcome::Already));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_session_writing_the_file_mid_merge_keeps_its_write() {
        let d = std::env::temp_dir().join(format!("githostd-trust-race-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join(".claude.json");
        let root = d.join("agents");
        std::fs::write(&f, r#"{"numStartups": 3}"#).unwrap();
        let mut n = 0;
        let out = trust_with(&f, &root, || {
            n += 1;
            if n == 1 {
                std::fs::write(&f, r#"{"numStartups": 4, "tipsHistory": {"x": 1}}"#).unwrap();
            }
        })
        .unwrap();
        assert!(matches!(out, Outcome::Trusted { .. }));
        assert_eq!(n, 2, "merged again after the session's write");
        let v: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        assert_eq!(v["numStartups"], 4);
        assert_eq!(v["tipsHistory"]["x"], 1);
        assert!(trusted(&f, &root));
        let always = trust_with(&f, &d.join("other"), || {
            let n: u64 = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos() as u64;
            std::fs::write(&f, format!(r#"{{"numStartups": {n}}}"#)).unwrap();
        });
        assert!(
            always.is_err(),
            "gives up rather than clobbering a busy file"
        );
        assert!(
            !d.join(".claude.githostd".to_string() + &std::process::id().to_string())
                .exists()
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn remote_control_is_consented_to_once_and_nothing_else_changes() {
        let d = std::env::temp_dir().join(format!("githostd-trust-rc-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join(".claude.json");
        assert!(consent_to_remote_control(&f).is_err(), "no file: refused");
        std::fs::write(&f, r#"{"numStartups": 3, "projects": {"/x": {"a": 1}}}"#).unwrap();
        assert!(matches!(
            consent_to_remote_control(&f).unwrap(),
            Outcome::Trusted { .. }
        ));
        let v: Value = serde_json::from_slice(&std::fs::read(&f).unwrap()).unwrap();
        assert_eq!(v[REMOTE_DIALOG_SEEN], true);
        assert_eq!(v["numStartups"], 3);
        assert_eq!(v["projects"]["/x"]["a"], 1);
        assert!(matches!(
            consent_to_remote_control(&f).unwrap(),
            Outcome::Already
        ));
        let _ = std::fs::remove_dir_all(&d);
    }
}
