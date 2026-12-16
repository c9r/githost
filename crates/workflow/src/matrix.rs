//! `strategy.matrix` expansion with GitHub's include/exclude rules.

use super::expr::{self, Scope};
use serde_json::{Map, Value};

/// GitHub's limit on jobs one matrix may produce.
pub const MAX_COMBINATIONS: usize = 256;

/// Expand a matrix (already a mapping, or a `${{ }}` string) into its combinations, in order.
/// Templates inside it are evaluated with `scope` (github, inputs, vars at dispatch time).
pub fn expand(matrix: &Value, scope: &Scope) -> Result<Vec<Map<String, Value>>, String> {
    let m = expr::eval_deep(matrix, scope).map_err(|e| format!("strategy.matrix: {e}"))?;
    let Value::Object(m) = m else { return Err(format!("strategy.matrix must be a mapping, got {}", expr::to_json(&m))) };
    let mut keys = Vec::new();
    let mut lists = Vec::new();
    let mut include = Vec::new();
    let mut exclude = Vec::new();
    for (k, v) in &m {
        let list = match v {
            Value::Array(a) => a.clone(),
            other => return Err(format!("strategy.matrix.{k} must be a list, got {}", expr::to_json(other))),
        };
        match k.as_str() {
            "include" => include = objects(list, "include")?,
            "exclude" => exclude = objects(list, "exclude")?,
            _ => {
                if list.is_empty() {
                    return Err(format!("strategy.matrix.{k} is an empty list"));
                }
                keys.push(k.clone());
                lists.push(list);
            }
        }
    }
    // Cartesian product, first key varying slowest.
    let mut combos: Vec<Map<String, Value>> = if keys.is_empty() { Vec::new() } else { vec![Map::new()] };
    for (k, list) in keys.iter().zip(&lists) {
        let mut next = Vec::with_capacity(combos.len() * list.len());
        for c in &combos {
            for v in list {
                let mut c = c.clone();
                c.insert(k.clone(), v.clone());
                next.push(c);
            }
            if next.len() > MAX_COMBINATIONS * 16 {
                return Err(format!("strategy.matrix has more than {MAX_COMBINATIONS} combinations"));
            }
        }
        combos = next;
    }
    combos.retain(|c| !exclude.iter().any(|e| partial_match(e, c)));
    let base = combos.len();
    for inc in include {
        let mut added = false;
        for c in combos.iter_mut().take(base) {
            // Applies where it agrees with every original matrix value it names.
            let agrees = inc.iter().all(|(k, v)| !keys.contains(k) || c.get(k).is_some_and(|cv| json_match(v, cv)));
            if agrees {
                for (k, v) in &inc {
                    if !keys.contains(k) {
                        c.insert(k.clone(), v.clone());
                    }
                }
                added = true;
            }
        }
        if !added {
            combos.push(inc);
        }
    }
    if combos.is_empty() {
        return Err("strategy.matrix produces no jobs (everything was excluded, or it is empty)".into());
    }
    if combos.len() > MAX_COMBINATIONS {
        return Err(format!("strategy.matrix produces {} jobs; the limit is {MAX_COMBINATIONS}", combos.len()));
    }
    Ok(combos)
}

fn objects(list: Vec<Value>, what: &str) -> Result<Vec<Map<String, Value>>, String> {
    list.into_iter()
        .map(|v| match v {
            Value::Object(o) => Ok(o),
            other => Err(format!("strategy.matrix.{what} entries must be mappings, got {}", expr::to_json(&other))),
        })
        .collect()
}

/// An exclude entry matches when every key it names matches (objects match partially too).
fn partial_match(pattern: &Map<String, Value>, c: &Map<String, Value>) -> bool {
    pattern.iter().all(|(k, v)| c.get(k).is_some_and(|cv| json_match(v, cv)))
}

fn json_match(p: &Value, v: &Value) -> bool {
    match (p, v) {
        (Value::Object(po), Value::Object(vo)) => partial_match(po, vo),
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        _ => p == v,
    }
}

/// GitHub's default name for a matrix job: `id (v1, v2)`, scalar values only.
pub fn default_name(id: &str, combo: &Map<String, Value>) -> String {
    if combo.is_empty() {
        return id.to_string();
    }
    let vals: Vec<String> = combo
        .values()
        .map(|v| match v {
            Value::Object(_) | Value::Array(_) => serde_json::to_string(v).unwrap_or_default(),
            v => expr::to_string(v),
        })
        .collect();
    format!("{id} ({})", vals.join(", "))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ex(m: Value) -> Vec<Value> {
        expand(&m, &Scope::default()).unwrap().into_iter().map(Value::Object).collect()
    }

    #[test]
    fn product_order() {
        assert_eq!(
            ex(json!({"os": ["a", "b"], "v": [1, 2]})),
            vec![json!({"os": "a", "v": 1}), json!({"os": "a", "v": 2}), json!({"os": "b", "v": 1}), json!({"os": "b", "v": 2})]
        );
    }

    #[test]
    fn exclude_and_include() {
        // GitHub's documented example.
        let m = json!({
            "fruit": ["apple", "pear"],
            "animal": ["cat", "dog"],
            "include": [
                {"color": "green"},
                {"color": "pink", "animal": "cat"},
                {"fruit": "apple", "shape": "circle"},
                {"fruit": "banana"},
                {"fruit": "banana", "animal": "cat"}
            ]
        });
        assert_eq!(
            ex(m),
            vec![
                json!({"fruit": "apple", "animal": "cat", "color": "pink", "shape": "circle"}),
                json!({"fruit": "apple", "animal": "dog", "color": "green", "shape": "circle"}),
                json!({"fruit": "pear", "animal": "cat", "color": "pink"}),
                json!({"fruit": "pear", "animal": "dog", "color": "green"}),
                json!({"fruit": "banana"}),
                json!({"fruit": "banana", "animal": "cat"}),
            ]
        );
        let m = json!({"os": ["mac", "win"], "v": [12, 14], "exclude": [{"os": "mac", "v": 12}]});
        assert_eq!(ex(m).len(), 3);
        let m = json!({"include": [{"site": "prod"}, {"site": "dev"}]});
        assert_eq!(ex(m), vec![json!({"site": "prod"}), json!({"site": "dev"})]);
    }

    #[test]
    fn templates_and_errors() {
        let mut s = Scope::default();
        s.set("inputs", json!({"list": "[\"x\",\"y\"]"}));
        let m = json!({"v": "${{ fromJSON(inputs.list) }}"});
        assert_eq!(expand(&m, &s).unwrap().len(), 2);
        let m = json!("${{ fromJSON('{\"a\":[1,2,3]}') }}");
        assert_eq!(expand(&m, &s).unwrap().len(), 3);
        assert!(expand(&json!({"a": [1], "exclude": [{"a": 1}]}), &s).is_err());
        assert!(expand(&json!({"a": []}), &s).is_err());
        let big: Vec<i32> = (0..20).collect();
        assert!(expand(&json!({"a": big, "b": big}), &s).is_err());
        assert_eq!(default_name("test", &Map::new()), "test");
        let c = expand(&json!({"os": ["linux"], "node": [18]}), &s).unwrap();
        assert_eq!(default_name("test", &c[0]), "test (linux, 18)");
    }
}
