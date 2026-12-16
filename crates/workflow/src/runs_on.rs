//! Which jobs githost has a machine for, by what their `runs-on` asks.

use super::expr;
use serde_json::Value;

/// Why a job can't run here, from its evaluated `runs-on`: whether a pass here could be untrue. Another
/// system or processor is refused, and so is a label that asks for a machine we can't know, such as
/// `self-hosted`. Ubuntu on x86 in another version or size runs, and the log says what it got.
pub fn refusal(runs_on: &Value) -> Option<String> {
    let labels: Vec<String> = match runs_on {
        Value::Array(l) => l.iter().map(expr::to_string).collect(),
        Value::Object(o) if o.contains_key("group") => {
            return Some("githost doesn't have runner groups yet. Use runs-on: ubuntu-latest if the job can run on x86 Linux.".into());
        }
        Value::Object(o) => return refusal(o.get("labels").unwrap_or(&Value::Null)),
        v => vec![expr::to_string(v)],
    };
    // What's missing from [self-hosted, macOS] is macOS, so systems and processors come first.
    let missing = labels.iter().find_map(|l| missing_machine(l).map(|m| (l, m)));
    if let Some((label, name)) = missing {
        return Some(format!("{label} asks for {name}, and githost doesn't have {name} runners yet. Its jobs run on x86 Linux (ubuntu-latest)."));
    }
    if labels.iter().any(|l| l.eq_ignore_ascii_case("self-hosted")) {
        return Some("self-hosted asks for a machine of your own, and githost can't run jobs on one yet. Use ubuntu-latest if the job can run on x86 Linux.".into());
    }
    if labels.is_empty() {
        return Some("it names no runner. Use ubuntu-latest.".into());
    }
    let unknown = labels.iter().find(|l| !ours(l))?;
    Some(format!("githost has no runner called {unknown:?}, so it can't tell what the job needs. Use ubuntu-latest if it can run on x86 Linux."))
}

/// The system or processor a label names that githost doesn't have: a word of `macos-latest`,
/// `windows-2025`, `ubuntu-24.04-arm` or `ARM64`.
fn missing_machine(label: &str) -> Option<&'static str> {
    label.split('-').find_map(|word| match word.to_ascii_lowercase().as_str() {
        "macos" => Some("macOS"),
        "windows" => Some("Windows"),
        "arm" | "arm64" | "aarch64" => Some("ARM"),
        _ => None,
    })
}

/// `githost` (this runner, whatever it runs on), `linux`, `x64`, or Ubuntu in any version and size: `ubuntu-latest`, `ubuntu-22.04`, `ubuntu-latest-8-cores`.
fn ours(label: &str) -> bool {
    let label = label.to_ascii_lowercase();
    let mut words = label.split('-');
    match words.next() {
        Some("ubuntu") => {
            let mut rest = words.peekable();
            rest.peek().is_some() && rest.all(|w| matches!(w, "latest" | "slim" | "x64" | "core" | "cores") || (w.starts_with(|c: char| c.is_ascii_digit()) && w.chars().all(|c| c.is_ascii_digit() || c == '.')))
        }
        Some("githost" | "linux" | "x64") => words.next().is_none(),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn jobs_whose_pass_could_be_untrue_are_refused() {
        for (runs_on, why) in [
            (json!("macos-latest"), "doesn't have macOS runners"),
            (json!("macos-15-xlarge"), "doesn't have macOS runners"),
            (json!("windows-2025"), "doesn't have Windows runners"),
            (json!("ubuntu-24.04-arm"), "doesn't have ARM runners"),
            (json!("depot-macos-latest"), "doesn't have macOS runners"),
            (json!(["self-hosted", "macOS", "ARM64"]), "doesn't have macOS runners"),
            (json!(["self-hosted", "linux", "ARM64"]), "doesn't have ARM runners"),
            (json!({"labels": ["windows-latest"]}), "doesn't have Windows runners"),
            (json!("self-hosted"), "a machine of your own"),
            (json!(["self-hosted", "linux", "x64"]), "a machine of your own"),
            (json!({"group": "big", "labels": "ubuntu-latest"}), "runner groups"),
            (json!("ubuntu-latest-gpu"), "no runner called \"ubuntu-latest-gpu\""),
            (json!(["ubuntu-latest", "gpu"]), "no runner called \"gpu\""),
            (json!("ubuntu"), "no runner called"),
            (json!(""), "no runner called"),
            (json!([]), "names no runner"),
        ] {
            let m = refusal(&runs_on).unwrap_or_default();
            assert!(m.contains(why), "{runs_on}: {m}");
        }
        for runs_on in [
            json!("ubuntu-latest"),
            json!("Ubuntu-22.04"),
            json!("ubuntu-slim"),
            json!("githost"),
            json!("ubuntu-latest-8-cores"),
            json!(["ubuntu-latest"]),
            json!(["linux", "x64"]),
            json!({"labels": "ubuntu-24.04"}),
        ] {
            assert_eq!(refusal(&runs_on), None, "{runs_on}");
        }
    }
}
