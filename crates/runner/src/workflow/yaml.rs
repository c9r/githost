//! YAML to a small tree that remembers line numbers, on `saphyr` (YAML 1.2, maintained; the
//! successor of yaml-rust). Anchors and aliases resolve (with saphyr's expansion budget), and
//! duplicate keys are errors, as on GitHub.

use saphyr::{LoadableYamlNode, MarkedYaml, Scalar, YamlData};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq)]
pub enum N {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    Seq(Vec<Node>),
    Map(Vec<(Node, Node)>),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Node {
    pub line: usize,
    pub v: N,
}

pub fn load(src: &str) -> Result<Node, (usize, String)> {
    let docs = MarkedYaml::load_from_str(src).map_err(|e| (e.marker().line(), e.info().to_string()))?;
    match docs.len() {
        0 => Err((1, "the file is empty".into())),
        1 => convert(&docs[0]),
        _ => Err((docs[1].span.start.line(), "a workflow file holds one YAML document; remove the extra '---'".into())),
    }
}

fn convert(y: &MarkedYaml<'_>) -> Result<Node, (usize, String)> {
    let line = y.span.start.line().max(1);
    let v = match &y.data {
        YamlData::Value(s) => scalar(s),
        YamlData::Representation(s, _, _) => N::Str(s.to_string()),
        YamlData::Sequence(items) => N::Seq(items.iter().map(convert).collect::<Result<_, _>>()?),
        YamlData::Mapping(m) => N::Map(m.iter().map(|(k, v)| Ok((convert(k)?, convert(v)?))).collect::<Result<_, _>>()?),
        YamlData::Tagged(_, inner) => return convert(inner),
        YamlData::Alias(_) => return Err((line, "unresolved YAML alias".into())),
        YamlData::BadValue => return Err((line, "invalid YAML value".into())),
    };
    Ok(Node { line, v })
}

fn scalar(s: &Scalar<'_>) -> N {
    match s {
        Scalar::Null => N::Null,
        Scalar::Boolean(b) => N::Bool(*b),
        Scalar::Integer(i) => N::Int(*i),
        Scalar::FloatingPoint(f) => N::Float(f.into_inner()),
        Scalar::String(s) => N::Str(s.to_string()),
    }
}

impl Node {
    /// A scalar as text (numbers and booleans too); `None` for null, lists and maps.
    pub fn text(&self) -> Option<String> {
        match &self.v {
            N::Str(s) => Some(s.clone()),
            N::Int(i) => Some(i.to_string()),
            N::Float(f) => Some(crate::workflow::expr::fmt_number(*f)),
            N::Bool(b) => Some(b.to_string()),
            _ => None,
        }
    }
    pub fn is_null(&self) -> bool {
        matches!(self.v, N::Null)
    }
    pub fn map(&self) -> Option<&[(Node, Node)]> {
        match &self.v {
            N::Map(m) => Some(m),
            _ => None,
        }
    }
    pub fn kind(&self) -> &'static str {
        match self.v {
            N::Null => "null",
            N::Bool(_) => "a boolean",
            N::Int(_) | N::Float(_) => "a number",
            N::Str(_) => "a string",
            N::Seq(_) => "a list",
            N::Map(_) => "a mapping",
        }
    }
    /// Mapping keys as text. YAML 1.1 readers turn a bare `on` key into `true`; accept that too.
    pub fn key(&self) -> String {
        match &self.v {
            N::Bool(true) => "on".into(),
            _ => self.text().unwrap_or_default(),
        }
    }
    pub fn to_json(&self) -> Value {
        match &self.v {
            N::Null => Value::Null,
            N::Bool(b) => Value::Bool(*b),
            N::Int(i) => Value::from(*i),
            N::Float(f) => crate::workflow::expr::num(*f),
            N::Str(s) => Value::String(s.clone()),
            N::Seq(a) => Value::Array(a.iter().map(Node::to_json).collect()),
            N::Map(m) => Value::Object(m.iter().map(|(k, v)| (k.text().unwrap_or_default(), v.to_json())).collect()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_and_kinds() {
        let n = load("name: x\non:\n  push:\n    branches: [main]\njobs:\n  a: &a\n    runs-on: x\n  b: *a\n").unwrap();
        let m = n.map().unwrap();
        assert_eq!(m[0].0.key(), "name");
        assert_eq!(m[1].0.key(), "on");
        assert_eq!(m[1].0.line, 2);
        assert_eq!(m[2].1.map().unwrap()[1].1.to_json(), serde_json::json!({"runs-on": "x"}));
    }

    #[test]
    fn errors() {
        assert!(load("a: 1\na: 2\n").unwrap_err().1.contains("duplicate"));
        let (line, _) = load("a:\n  - x\n - y\n").unwrap_err();
        assert_eq!(line, 3);
        assert!(load("").is_err());
        assert!(load("a: 1\n---\nb: 2\n").is_err());
    }
}
