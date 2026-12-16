//! An action's own file, action.yml: its inputs, its outputs, and what it runs.

use super::{Errors, N, Node, P, ParseError, Step, StepKind, yaml};
use serde_json::{Map, Value};

/// What a step's `uses:` names.
#[derive(Debug, Clone, PartialEq)]
pub enum Uses {
    /// `./path`: an action in the workspace.
    Local(String),
    /// `owner/repo[/path]@ref`: an action published on GitHub.
    Remote(Remote),
    /// `docker://image`.
    Docker(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Remote {
    /// `owner/repo`.
    pub repo: String,
    /// Where the action is in it ("" for its root).
    pub path: String,
    /// A branch, tag or commit.
    pub git_ref: String,
}

impl Uses {
    pub fn parse(uses: &str) -> Result<Uses, String> {
        let uses = uses.trim();
        if let Some(image) = uses.strip_prefix("docker://") {
            return Ok(Uses::Docker(image.into()));
        }
        if uses.starts_with("./") || uses == "." {
            return Ok(Uses::Local(uses.into()));
        }
        let wrong = || format!("uses: {uses} must be owner/repository@ref, owner/repository/path@ref, or ./path for an action in this repository");
        let (name, git_ref) = uses.split_once('@').ok_or_else(wrong)?;
        let mut parts = name.trim_end_matches('/').splitn(3, '/');
        let (owner, repo, path) = (parts.next().unwrap_or_default(), parts.next().unwrap_or_default(), parts.next().unwrap_or_default());
        let plain = |s: &str| !s.is_empty() && s != "." && s != ".." && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
        // A ref goes into a URL and a directory's name: what git allows in one, less what either would read as more.
        let ref_ok = !git_ref.is_empty() && git_ref.split('/').all(|s| !s.is_empty() && s != "." && s != "..") && git_ref.chars().all(|c| c.is_ascii_alphanumeric() || "-_./+@".contains(c));
        if !plain(owner) || !plain(repo) || !ref_ok || path.split('/').any(|s| s == "..") {
            return Err(wrong());
        }
        Ok(Uses::Remote(Remote { repo: format!("{owner}/{repo}"), path: path.into(), git_ref: git_ref.into() }))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Action {
    pub name: String,
    pub inputs: Vec<Input>,
    /// A composite action's outputs: each name and the expression that gives its value.
    pub outputs: Vec<(String, String)>,
    pub runs: Runs,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Input {
    pub name: String,
    pub default: Option<String>,
    pub required: bool,
    pub deprecated: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Runs {
    Node(NodeRuns),
    Composite(Vec<Step>),
    Docker(DockerRuns),
    /// Something this runner can't run, and why.
    Unsupported(String),
}

/// A JavaScript action's files (paths in the action's directory) and the conditions on its two ends.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct NodeRuns {
    pub pre: Option<String>,
    pub pre_if: Option<String>,
    pub main: String,
    pub post: Option<String>,
    pub post_if: Option<String>,
}

/// A Docker action: an image to pull (`docker://…`) or a Dockerfile of its own to build, and how to run it.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct DockerRuns {
    pub image: String,
    pub entrypoint: Option<String>,
    pub args: Vec<String>,
    pub env: Map<String, Value>,
    pub pre: Option<String>,
    pub pre_if: Option<String>,
    pub post: Option<String>,
    pub post_if: Option<String>,
}

/// Parse an action.yml; `file` is how errors name it.
pub fn parse(file: &str, src: &str) -> Result<Action, Errors> {
    let mut p = P { file: file.to_string(), errors: Vec::new() };
    let one = |line: usize, message: String| Errors(vec![ParseError { file: file.to_string(), line, message }]);
    let root = yaml::load(src).map_err(|(line, msg)| one(line, format!("invalid YAML: {msg}")))?;
    let mut a = Action { name: file.to_string(), inputs: Vec::new(), outputs: Vec::new(), runs: Runs::Unsupported("it has no runs:".into()) };
    // Keys this doesn't know (author, branding) say nothing about running it.
    for (k, v) in p.map(&root, "an action's file") {
        match k.key().as_str() {
            "name" => a.name = v.text().unwrap_or(a.name),
            "inputs" => a.inputs = inputs(&mut p, v),
            "outputs" => {
                for (name, o) in p.map(v, "outputs") {
                    let value = o.map().and_then(|m| m.iter().find(|(k, _)| k.key() == "value")).and_then(|(_, v)| v.text());
                    if let Some(value) = value {
                        p.check_template(o.line, &value, "outputs");
                        a.outputs.push((name.key(), value));
                    }
                }
            }
            "runs" => a.runs = runs(&mut p, v),
            _ => {}
        }
    }
    if p.errors.is_empty() { Ok(a) } else { Err(Errors(p.errors)) }
}

fn inputs(p: &mut P, n: &Node) -> Vec<Input> {
    let mut out = Vec::new();
    for (k, v) in p.map(n, "inputs") {
        let mut i = Input { name: k.text().unwrap_or_default(), default: None, required: false, deprecated: None };
        for (f, x) in v.map().unwrap_or_default() {
            match f.key().as_str() {
                "default" => i.default = x.text(),
                "required" => i.required = x.text().as_deref() == Some("true"),
                "deprecationMessage" => i.deprecated = x.text(),
                _ => {}
            }
        }
        out.push(i);
    }
    out
}

fn runs(p: &mut P, n: &Node) -> Runs {
    let m = p.map(n, "runs");
    let field = |name: &str| m.iter().find(|(k, _)| k.key() == name).map(|(_, v)| v);
    let text = |name: &str| field(name).and_then(Node::text);
    let using = text("using").unwrap_or_default().to_ascii_lowercase();
    match using.as_str() {
        "composite" => {
            let mut steps = Vec::new();
            match field("steps").map(|s| (&s.v, s.line)) {
                Some((N::Seq(items), _)) => {
                    for (i, item) in items.iter().enumerate() {
                        if let Some(s) = p.step(item, "composite", i) {
                            if matches!(&s.kind, StepKind::Run { shell: None, .. }) {
                                p.err(s.line, format!("runs.steps[{i}]: a composite action's run needs shell:"));
                            }
                            steps.push(s);
                        }
                    }
                }
                _ => p.err(n.line, "runs: a composite action needs a list of steps"),
            }
            Runs::Composite(steps)
        }
        "docker" => {
            for k in ["pre-if", "post-if"] {
                if let Some(v) = field(k) {
                    p.check_cond(v.line, &v.text().unwrap_or_default(), k);
                }
            }
            let args = field("args").map(|v| p.strings(v, "runs.args")).unwrap_or_default();
            let env = field("env").map(|v| p.env(v, "runs.env")).unwrap_or_default();
            match text("image") {
                Some(image) => Runs::Docker(DockerRuns { image, entrypoint: text("entrypoint"), args, env, pre: text("pre-entrypoint"), pre_if: text("pre-if"), post: text("post-entrypoint"), post_if: text("post-if") }),
                None => {
                    p.err(n.line, "runs: a Docker action needs an image:");
                    Runs::Unsupported("it has no image:".into())
                }
            }
        }
        u if u.starts_with("node") => {
            for k in ["pre-if", "post-if"] {
                if let Some(v) = field(k) {
                    p.check_cond(v.line, &v.text().unwrap_or_default(), k);
                }
            }
            match text("main") {
                Some(main) => Runs::Node(NodeRuns { pre: text("pre"), pre_if: text("pre-if"), main, post: text("post"), post_if: text("post-if") }),
                None => {
                    p.err(n.line, "runs: a JavaScript action needs main:");
                    Runs::Unsupported("it has no main:".into())
                }
            }
        }
        other => Runs::Unsupported(format!("it runs with {other:?}, which githost's runner doesn't know")),
    }
}

/// `with` as an action sees it: every input it declares (the step's value, else the default, else
/// empty) and any other the step gave, all as text. `default` evaluates a default's expression.
pub fn inputs_of(action: &Action, with: &Value, default: &dyn Fn(&str) -> Result<String, String>) -> Result<Vec<(String, String)>, String> {
    let text = super::expr::to_string;
    let given: Vec<(String, String)> = with.as_object().map(|m| m.iter().map(|(k, v)| (k.clone(), text(v))).collect()).unwrap_or_default();
    let mut out = Vec::new();
    for i in &action.inputs {
        let v = match given.iter().find(|(k, _)| k.eq_ignore_ascii_case(&i.name)) {
            Some((_, v)) => v.clone(),
            None => match &i.default {
                Some(d) => default(d).map_err(|e| format!("the default of {}: {e}", i.name))?,
                None => String::new(),
            },
        };
        out.push((i.name.clone(), v));
    }
    out.extend(given.into_iter().filter(|(k, _)| !action.inputs.iter().any(|i| i.name.eq_ignore_ascii_case(k))));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn what_uses_names() {
        let remote = |repo: &str, path: &str, git_ref: &str| Ok(Uses::Remote(Remote { repo: repo.into(), path: path.into(), git_ref: git_ref.into() }));
        assert_eq!(Uses::parse("actions/setup-node@v4"), remote("actions/setup-node", "", "v4"));
        assert_eq!(Uses::parse("github/codeql-action/init@releases/v3"), remote("github/codeql-action", "init", "releases/v3"));
        assert_eq!(Uses::parse("./.github/actions/x"), Ok(Uses::Local("./.github/actions/x".into())));
        assert_eq!(Uses::parse("docker://alpine:3"), Ok(Uses::Docker("alpine:3".into())));
        for bad in ["actions/setup-node", "x@v1", "a/b@", "a/b@../../x", "../b@v1", "a/b/../../c@v1", "a/b@v1?x=1", "a/b@v 1"] {
            assert!(Uses::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn javascript_action() {
        let a = parse("action.yml", "name: Set up\ninputs:\n  node-version:\n    description: which\n  token:\n    default: ${{ github.token }}\n  always:\n    default: true\nruns:\n  using: node20\n  main: dist/index.js\n  post: dist/save.js\n  post-if: success()\nbranding: {icon: x}\n").unwrap();
        let Runs::Node(n) = &a.runs else { panic!("{a:?}") };
        assert_eq!((n.main.as_str(), n.post.as_deref(), n.post_if.as_deref()), ("dist/index.js", Some("dist/save.js"), Some("success()")));
        let got = inputs_of(&a, &json!({"Node-Version": 22, "extra": false}), &|d| Ok(format!("<{d}>"))).unwrap();
        let want = [("node-version", "22"), ("token", "<${{ github.token }}>"), ("always", "<true>"), ("extra", "false")];
        assert_eq!(got, want.map(|(k, v)| (k.to_string(), v.to_string())));
    }

    #[test]
    fn composite_and_the_rest() {
        let a = parse("action.yml", "outputs:\n  v: {value: \"${{ steps.a.outputs.v }}\"}\nruns:\n  using: composite\n  steps:\n    - id: a\n      run: echo\n      shell: bash\n    - uses: a/b@v1\n    - run: Write-Host\n      shell: pwsh\n      if: runner.os == 'Windows'\n").unwrap();
        assert!(matches!(&a.runs, Runs::Composite(s) if s.len() == 3));
        assert_eq!(a.outputs, [("v".to_string(), "${{ steps.a.outputs.v }}".to_string())]);
        let e = parse("action.yml", "runs:\n  using: composite\n  steps:\n    - run: echo\n").unwrap_err();
        assert!(format!("{:?}", e.0).contains("needs shell"), "{e:?}");
        let d = parse("action.yml", "runs: {using: docker, image: Dockerfile}\n").unwrap();
        assert!(matches!(d.runs, Runs::Docker(_)), "{:?}", d.runs);
        let d = parse("a", "name: D\nruns: {using: docker, image: Dockerfile, args: ['${{ inputs.who }}'], env: {A: b}, post-entrypoint: /end.sh}\n").unwrap();
        let Runs::Docker(r) = d.runs else { panic!("{:?}", d.runs) };
        assert_eq!((r.image.as_str(), r.args.len(), r.post.as_deref()), ("Dockerfile", 1, Some("/end.sh")));
        assert!(parse("a", "name: D\nruns: {using: docker}\n").unwrap_err().to_string().contains("needs an image"));
    }
}
