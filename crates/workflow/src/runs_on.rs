//! Which jobs githost has a machine for, by what their `runs-on` asks.

use super::expr;
use serde_json::Value;

/// The sizes a job may ask for beside its runner, as Cloudflare names its Container instance types:
/// `runs-on: [githost, standard-4]`. One that asks for none gets the first that holds a job's
/// workspace and toolchain, [`DEFAULT_SIZE`].
pub const SIZES: [(&str, &str); 4] = [
    ("standard-1", "½ vCPU, 4 GiB"),
    ("standard-2", "1 vCPU, 6 GiB"),
    ("standard-3", "2 vCPU, 8 GiB"),
    ("standard-4", "4 vCPU, 12 GiB"),
];

/// What a job gets when its `runs-on` names no size (apps/engine's runner-start.ts starts it so).
pub const DEFAULT_SIZE: &str = "standard-2";

/// Why a job can't run here, from its evaluated `runs-on`: whether a pass here could be untrue. Another
/// system or processor is refused, and so is a label that asks for a machine we can't know, such as
/// `self-hosted`. Ubuntu on x86 in another version or size runs, and the log says what it got.
pub fn refusal(runs_on: &Value) -> Option<String> {
    machine(runs_on).err()
}

/// The size of machine a job's evaluated `runs-on` asks for (none: [`DEFAULT_SIZE`]), or why githost
/// can't run it. A size githost doesn't have is refused rather than rounded: a job that asked for
/// more than it got would pass or time out for reasons its file doesn't show.
pub fn machine(runs_on: &Value) -> Result<Option<&'static str>, String> {
    let labels: Vec<String> = match runs_on {
        Value::Array(l) => l.iter().map(expr::to_string).collect(),
        Value::Object(o) if o.contains_key("group") => {
            return Err("githost doesn't have runner groups yet. Use runs-on: ubuntu-latest if the job can run on x86 Linux.".into());
        }
        Value::Object(o) => return machine(o.get("labels").unwrap_or(&Value::Null)),
        v => vec![expr::to_string(v)],
    };
    refused(&labels).map_or_else(|| size(&labels), Err)
}

/// The size label among `labels`, if any: one at most, and one githost has.
fn size(labels: &[String]) -> Result<Option<&'static str>, String> {
    let asked: Vec<&String> = labels.iter().filter(|l| is_size(l)).collect();
    match asked.as_slice() {
        [] => Ok(None),
        [one] => SIZES.iter().find(|(name, _)| one.eq_ignore_ascii_case(name)).map(|(name, _)| Some(*name)).ok_or_else(|| format!("githost has no size called {one:?}. {}", sizes())),
        _ => Err(format!("it asks for {} sizes at once ({}). Name one. {}", asked.len(), asked.iter().map(|l| l.as_str()).collect::<Vec<_>>().join(", "), sizes())),
    }
}

/// `standard-` and anything: a size, known or not.
fn is_size(label: &str) -> bool {
    label.to_ascii_lowercase().starts_with("standard-")
}

fn sizes() -> String {
    let list: Vec<String> = SIZES.iter().map(|(name, what)| format!("{name} ({what})")).collect();
    format!("Its sizes are {}; with none, a job gets {DEFAULT_SIZE}.", list.join(", "))
}

fn refused(labels: &[String]) -> Option<String> {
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
    if labels.iter().all(|l| is_size(l)) {
        return Some(format!("{} is a size, not a runner. Use runs-on: [githost, {}].", labels[0], labels[0]));
    }
    let unknown = labels.iter().find(|l| !ours(l) && !is_size(l))?;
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

    #[test]
    fn a_job_may_ask_for_a_size_and_gets_exactly_that_or_a_refusal() {
        for (runs_on, size) in [
            (json!("githost"), None),
            (json!("ubuntu-latest-8-cores"), None),
            (json!(["githost", "standard-4"]), Some("standard-4")),
            (json!(["ubuntu-latest", "Standard-3"]), Some("standard-3")),
            (json!({"labels": ["githost", "standard-1"]}), Some("standard-1")),
            (json!(["githost", "standard-2"]), Some("standard-2")),
        ] {
            assert_eq!(machine(&runs_on), Ok(size), "{runs_on}");
        }
        for (runs_on, why) in [
            (json!(["githost", "standard-8"]), "no size called \"standard-8\""),
            (json!(["githost", "standard-4", "standard-2"]), "2 sizes at once"),
            (json!("standard-4"), "a size, not a runner"),
            (json!(["macos-latest", "standard-4"]), "doesn't have macOS runners"),
        ] {
            let m = machine(&runs_on).err().unwrap_or_default();
            assert!(m.contains(why), "{runs_on}: {m}");
        }
    }
}
