//! `${{ }}` expressions: GitHub Actions' expression language.
//!
//! Values are JSON values. Semantics follow GitHub's documentation: loose equality that coerces
//! mismatched types to numbers, case-insensitive string comparison, `&&`/`||` returning an
//! operand, the `.*` object filter, and the functions contains, startsWith, endsWith, format,
//! join, toJSON, fromJSON, success, failure, always and cancelled.

use serde_json::{Map, Value};
use std::fmt;

#[derive(Debug, Clone, PartialEq)]
pub struct ExprError(pub String);

impl fmt::Display for ExprError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ExprError {}

fn err<T>(s: impl Into<String>) -> Result<T, ExprError> {
    Err(ExprError(s.into()))
}

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Num(f64),
    Str(String),
    Ident(String),
    Null,
    True,
    False,
    LParen,
    RParen,
    LBracket,
    RBracket,
    Comma,
    Dot,
    Star,
    Not,
    Lt,
    Le,
    Gt,
    Ge,
    Eq,
    Ne,
    And,
    Or,
}

fn lex(src: &str) -> Result<Vec<Tok>, ExprError> {
    let b: Vec<char> = src.chars().collect();
    let mut i = 0;
    let mut out = Vec::new();
    while i < b.len() {
        let c = b[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        let two = |n: char| b.get(i + 1) == Some(&n);
        let operand_pos = !matches!(
            out.last(),
            Some(Tok::Num(_) | Tok::Str(_) | Tok::Ident(_) | Tok::Null | Tok::True | Tok::False | Tok::RParen | Tok::RBracket | Tok::Star)
        );
        match c {
            '(' => out.push(Tok::LParen),
            ')' => out.push(Tok::RParen),
            '[' => out.push(Tok::LBracket),
            ']' => out.push(Tok::RBracket),
            ',' => out.push(Tok::Comma),
            '*' => out.push(Tok::Star),
            '.' if !b.get(i + 1).is_some_and(|c| c.is_ascii_digit()) || !operand_pos => out.push(Tok::Dot),
            '!' if two('=') => {
                out.push(Tok::Ne);
                i += 1;
            }
            '!' => out.push(Tok::Not),
            '<' if two('=') => {
                out.push(Tok::Le);
                i += 1;
            }
            '<' => out.push(Tok::Lt),
            '>' if two('=') => {
                out.push(Tok::Ge);
                i += 1;
            }
            '>' => out.push(Tok::Gt),
            '=' if two('=') => {
                out.push(Tok::Eq);
                i += 1;
            }
            '&' if two('&') => {
                out.push(Tok::And);
                i += 1;
            }
            '|' if two('|') => {
                out.push(Tok::Or);
                i += 1;
            }
            '\'' => {
                let mut s = String::new();
                i += 1;
                loop {
                    match b.get(i) {
                        None => return err("unterminated string literal: strings use single quotes, and '' for a quote inside"),
                        Some('\'') if b.get(i + 1) == Some(&'\'') => {
                            s.push('\'');
                            i += 2;
                        }
                        Some('\'') => break,
                        Some(&c) => {
                            s.push(c);
                            i += 1;
                        }
                    }
                }
                out.push(Tok::Str(s));
            }
            '"' => return err("double-quoted strings aren't allowed in expressions: use single quotes"),
            c if c.is_ascii_digit() || ((c == '-' || c == '+' || c == '.') && operand_pos) => {
                let start = i;
                i += 1;
                while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == '.' || ((b[i] == '-' || b[i] == '+') && matches!(b[i - 1], 'e' | 'E'))) {
                    i += 1;
                }
                let text: String = b[start..i].iter().collect();
                let n = parse_number(&text).ok_or_else(|| ExprError(format!("invalid number {text:?}")))?;
                out.push(Tok::Num(n));
                continue;
            }
            c if c.is_alphabetic() || c == '_' => {
                let start = i;
                while i < b.len() && (b[i].is_alphanumeric() || b[i] == '_' || b[i] == '-') {
                    i += 1;
                }
                let word: String = b[start..i].iter().collect();
                out.push(match word.as_str() {
                    "null" => Tok::Null,
                    "true" => Tok::True,
                    "false" => Tok::False,
                    _ => Tok::Ident(word),
                });
                continue;
            }
            c => return err(format!("unexpected character {c:?} in expression")),
        }
        i += 1;
    }
    Ok(out)
}

/// Numbers as GitHub reads them: decimal, exponent, hex (`0x`), octal (`0o`), with sign.
pub fn parse_number(s: &str) -> Option<f64> {
    let t = s.trim();
    if t.is_empty() {
        return Some(0.0);
    }
    let (neg, body) = match t.as_bytes()[0] {
        b'-' => (true, &t[1..]),
        b'+' => (false, &t[1..]),
        _ => (false, t),
    };
    let v = if let Some(h) = body.strip_prefix("0x") {
        i64::from_str_radix(h, 16).ok()? as f64
    } else if let Some(o) = body.strip_prefix("0o") {
        i64::from_str_radix(o, 8).ok()? as f64
    } else if body.eq_ignore_ascii_case("infinity") {
        f64::INFINITY
    } else {
        if !body.bytes().all(|c| c.is_ascii_digit() || matches!(c, b'.' | b'e' | b'E' | b'-' | b'+')) {
            return None;
        }
        body.parse::<f64>().ok()?
    };
    Some(if neg { -v } else { v })
}

#[derive(Debug, Clone, PartialEq)]
pub enum Expr {
    Lit(Value),
    Context(String),
    Prop(Box<Expr>, String),
    Index(Box<Expr>, Box<Expr>),
    Filter(Box<Expr>),
    Not(Box<Expr>),
    Bin(Box<Expr>, BinOp, Box<Expr>),
    Call(String, Vec<Expr>),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum BinOp {
    And,
    Or,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

/// GitHub's limits on one expression: its characters, and how deep it nests.
const MAX_LENGTH: usize = 21_000;
const MAX_DEPTH: usize = 50;
/// The most operators and property reads in one, which the tree they make nests by.
const MAX_OPS: usize = 250;
/// The longest text an expression or a template may make.
const MAX_TEXT: usize = 4 << 20;

struct Parser {
    toks: Vec<Tok>,
    pos: usize,
    depth: usize,
    ops: usize,
}

const FUNCTIONS: &[(&str, usize, usize)] = &[
    ("contains", 2, 2),
    ("startswith", 2, 2),
    ("endswith", 2, 2),
    ("format", 1, usize::MAX),
    ("join", 1, 2),
    ("tojson", 1, 1),
    ("fromjson", 1, 1),
    ("success", 0, 0),
    ("failure", 0, 0),
    ("always", 0, 0),
    ("cancelled", 0, 0),
    ("hashfiles", 1, usize::MAX),
];

impl Parser {
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.pos)
    }
    fn next(&mut self) -> Option<Tok> {
        let t = self.toks.get(self.pos).cloned();
        self.pos += 1;
        t
    }
    fn eat(&mut self, t: &Tok) -> bool {
        if self.peek() == Some(t) {
            self.pos += 1;
            true
        } else {
            false
        }
    }
    /// One more operator, so that no expression's tree outgrows the stack that walks it.
    fn op(&mut self) -> Result<(), ExprError> {
        self.ops += 1;
        if self.ops > MAX_OPS { err(format!("an expression has at most {MAX_OPS} operators")) } else { Ok(()) }
    }
    fn or(&mut self) -> Result<Expr, ExprError> {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return err(format!("an expression nests at most {MAX_DEPTH} deep"));
        }
        let mut l = self.and()?;
        while self.eat(&Tok::Or) {
            self.op()?;
            l = Expr::Bin(Box::new(l), BinOp::Or, Box::new(self.and()?));
        }
        self.depth -= 1;
        Ok(l)
    }
    fn and(&mut self) -> Result<Expr, ExprError> {
        let mut l = self.eq()?;
        while self.eat(&Tok::And) {
            self.op()?;
            l = Expr::Bin(Box::new(l), BinOp::And, Box::new(self.eq()?));
        }
        Ok(l)
    }
    fn eq(&mut self) -> Result<Expr, ExprError> {
        let mut l = self.cmp()?;
        loop {
            let op = match self.peek() {
                Some(Tok::Eq) => BinOp::Eq,
                Some(Tok::Ne) => BinOp::Ne,
                _ => return Ok(l),
            };
            self.pos += 1;
            self.op()?;
            l = Expr::Bin(Box::new(l), op, Box::new(self.cmp()?));
        }
    }
    fn cmp(&mut self) -> Result<Expr, ExprError> {
        let mut l = self.unary()?;
        loop {
            let op = match self.peek() {
                Some(Tok::Lt) => BinOp::Lt,
                Some(Tok::Le) => BinOp::Le,
                Some(Tok::Gt) => BinOp::Gt,
                Some(Tok::Ge) => BinOp::Ge,
                _ => return Ok(l),
            };
            self.pos += 1;
            self.op()?;
            l = Expr::Bin(Box::new(l), op, Box::new(self.unary()?));
        }
    }
    fn unary(&mut self) -> Result<Expr, ExprError> {
        if self.eat(&Tok::Not) {
            self.op()?;
            return Ok(Expr::Not(Box::new(self.unary()?)));
        }
        self.postfix()
    }
    fn postfix(&mut self) -> Result<Expr, ExprError> {
        let mut e = self.primary()?;
        loop {
            if matches!(self.peek(), Some(Tok::Dot | Tok::LBracket)) {
                self.op()?;
            }
            if self.eat(&Tok::Dot) {
                match self.next() {
                    Some(Tok::Ident(p)) => e = Expr::Prop(Box::new(e), p),
                    Some(Tok::Star) => e = Expr::Filter(Box::new(e)),
                    Some(Tok::Null) => e = Expr::Prop(Box::new(e), "null".into()),
                    Some(Tok::True) => e = Expr::Prop(Box::new(e), "true".into()),
                    Some(Tok::False) => e = Expr::Prop(Box::new(e), "false".into()),
                    _ => return err("expected a property name after '.'"),
                }
            } else if self.eat(&Tok::LBracket) {
                if self.eat(&Tok::Star) {
                    e = Expr::Filter(Box::new(e));
                } else {
                    let i = self.or()?;
                    e = Expr::Index(Box::new(e), Box::new(i));
                }
                if !self.eat(&Tok::RBracket) {
                    return err("expected ']'");
                }
            } else {
                return Ok(e);
            }
        }
    }
    fn primary(&mut self) -> Result<Expr, ExprError> {
        match self.next() {
            Some(Tok::Num(n)) => Ok(Expr::Lit(num(n))),
            Some(Tok::Str(s)) => Ok(Expr::Lit(Value::String(s))),
            Some(Tok::Null) => Ok(Expr::Lit(Value::Null)),
            Some(Tok::True) => Ok(Expr::Lit(Value::Bool(true))),
            Some(Tok::False) => Ok(Expr::Lit(Value::Bool(false))),
            Some(Tok::LParen) => {
                let e = self.or()?;
                if !self.eat(&Tok::RParen) {
                    return err("expected ')'");
                }
                Ok(e)
            }
            Some(Tok::Ident(name)) => {
                if self.eat(&Tok::LParen) {
                    let lname = name.to_ascii_lowercase();
                    let Some(&(_, min, max)) = FUNCTIONS.iter().find(|f| f.0 == lname) else {
                        return err(format!("unknown function {name}()"));
                    };
                    let mut args = Vec::new();
                    if !self.eat(&Tok::RParen) {
                        loop {
                            args.push(self.or()?);
                            if self.eat(&Tok::RParen) {
                                break;
                            }
                            if !self.eat(&Tok::Comma) {
                                return err(format!("expected ',' or ')' in arguments of {name}()"));
                            }
                        }
                    }
                    if args.len() < min || args.len() > max {
                        return err(format!("{name}() takes {} arguments, got {}", if min == max { min.to_string() } else if max == usize::MAX { format!("at least {min}") } else { format!("{min} to {max}") }, args.len()));
                    }
                    Ok(Expr::Call(lname, args))
                } else {
                    Ok(Expr::Context(name.to_ascii_lowercase()))
                }
            }
            Some(t) => err(format!("unexpected {t:?}")),
            None => err("unexpected end of expression"),
        }
    }
}

pub fn parse(src: &str) -> Result<Expr, ExprError> {
    if src.len() > MAX_LENGTH {
        return err(format!("an expression has at most {MAX_LENGTH} characters"));
    }
    let toks = lex(src)?;
    if toks.is_empty() {
        return err("empty expression");
    }
    let mut p = Parser { toks, pos: 0, depth: 0, ops: 0 };
    let e = p.or()?;
    if p.pos < p.toks.len() {
        return err(format!("unexpected {:?} after the expression", p.toks[p.pos]));
    }
    Ok(e)
}

impl Expr {
    /// Whether the expression calls a status function (success, failure, always, cancelled).
    pub fn has_status_fn(&self) -> bool {
        match self {
            Expr::Call(n, a) => matches!(n.as_str(), "success" | "failure" | "always" | "cancelled") || a.iter().any(Expr::has_status_fn),
            Expr::Prop(e, _) | Expr::Filter(e) | Expr::Not(e) => e.has_status_fn(),
            Expr::Index(a, b) | Expr::Bin(a, _, b) => a.has_status_fn() || b.has_status_fn(),
            Expr::Lit(_) | Expr::Context(_) => false,
        }
    }
    /// The context names the expression reads.
    pub fn contexts(&self, out: &mut Vec<String>) {
        match self {
            Expr::Context(n) => out.push(n.clone()),
            Expr::Call(_, a) => a.iter().for_each(|e| e.contexts(out)),
            Expr::Prop(e, _) | Expr::Filter(e) | Expr::Not(e) => e.contexts(out),
            Expr::Index(a, b) | Expr::Bin(a, _, b) => {
                a.contexts(out);
                b.contexts(out)
            }
            Expr::Lit(_) => {}
        }
    }
}

/// The status of the job (or, for a job's `if`, of the jobs it needs) that status functions read.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Status {
    pub failed: bool,
    pub cancelled: bool,
    /// A job's dependency was skipped or cancelled: `success()` is false, `failure()` too.
    pub blocked: bool,
}

/// What an expression can read: named contexts and the status for status functions.
#[derive(Debug, Clone, Default)]
pub struct Scope {
    pub contexts: Map<String, Value>,
    pub status: Status,
}

impl Scope {
    pub fn set(&mut self, name: &str, v: Value) {
        self.contexts.insert(name.to_ascii_lowercase(), v);
    }
    /// The same scope with the contexts `names` lists and no others.
    pub fn only(&self, names: &[&str]) -> Scope {
        let contexts = self.contexts.iter().filter(|(k, _)| names.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect();
        Scope { contexts, ..self.clone() }
    }
    pub fn get(&self, name: &str) -> Option<&Value> {
        self.contexts.get(&name.to_ascii_lowercase())
    }
}

/// A value, or the array an object filter (`.*`) produced, whose properties map over elements.
enum V {
    One(Value),
    Many(Vec<Value>),
}

impl V {
    fn value(self) -> Value {
        match self {
            V::One(v) => v,
            V::Many(v) => Value::Array(v),
        }
    }
}

pub fn num(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9.0e15 {
        Value::from(n as i64)
    } else {
        serde_json::Number::from_f64(n).map(Value::Number).unwrap_or(Value::Null)
    }
}

fn prop(v: &Value, key: &str) -> Value {
    match v {
        Value::Object(m) => m
            .get(key)
            .or_else(|| m.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v))
            .cloned()
            .unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

fn index(v: &Value, i: &Value) -> Value {
    match (v, i) {
        (Value::Array(a), _) => {
            let n = to_number(i);
            if n.is_finite() && n >= 0.0 {
                a.get(n.trunc() as usize).cloned().unwrap_or(Value::Null)
            } else {
                Value::Null
            }
        }
        (Value::Object(_), _) => prop(v, &to_string(i)),
        _ => Value::Null,
    }
}

pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub fn to_number(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => parse_number(s).unwrap_or(f64::NAN),
        Value::Array(_) | Value::Object(_) => f64::NAN,
    }
}

pub fn fmt_number(n: f64) -> String {
    if n.is_nan() {
        "NaN".into()
    } else if n.is_infinite() {
        if n > 0.0 { "Infinity".into() } else { "-Infinity".into() }
    } else if n.fract() == 0.0 && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    }
}

/// A value as text, the way `${{ }}` interpolation writes it.
pub fn to_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => fmt_number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(_) => "Array".into(),
        Value::Object(_) => "Object".into(),
    }
}

fn same_kind(a: &Value, b: &Value) -> bool {
    std::mem::discriminant(a) == std::mem::discriminant(b)
}

fn loose_eq(a: &Value, b: &Value) -> bool {
    if same_kind(a, b) {
        return match (a, b) {
            (Value::String(x), Value::String(y)) => x.to_lowercase() == y.to_lowercase(),
            (Value::Number(_), Value::Number(_)) => to_number(a) == to_number(b),
            (Value::Array(_) | Value::Object(_), _) => a == b,
            _ => a == b,
        };
    }
    let (x, y) = (to_number(a), to_number(b));
    x == y
}

fn compare(a: &Value, b: &Value) -> Option<std::cmp::Ordering> {
    if let (Value::String(x), Value::String(y)) = (a, b) {
        return Some(x.to_lowercase().cmp(&y.to_lowercase()));
    }
    to_number(a).partial_cmp(&to_number(b))
}

pub fn to_json(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_default()
}

impl Expr {
    pub fn eval(&self, scope: &Scope) -> Result<Value, ExprError> {
        Ok(self.eval_v(scope)?.value())
    }

    fn eval_v(&self, scope: &Scope) -> Result<V, ExprError> {
        Ok(match self {
            Expr::Lit(v) => V::One(v.clone()),
            Expr::Context(name) => match scope.contexts.get(name) {
                Some(v) => V::One(v.clone()),
                None => {
                    let known = scope.contexts.keys().cloned().collect::<Vec<_>>().join(", ");
                    return err(format!("unrecognized named-value '{name}' (available here: {known})"));
                }
            },
            Expr::Prop(e, p) => match e.eval_v(scope)? {
                V::One(v) => V::One(prop(&v, p)),
                V::Many(vs) => V::Many(vs.iter().map(|v| prop(v, p)).collect()),
            },
            Expr::Index(e, i) => {
                let i = i.eval(scope)?;
                match e.eval_v(scope)? {
                    V::One(v) => V::One(index(&v, &i)),
                    V::Many(vs) => V::Many(vs.iter().map(|v| index(v, &i)).collect()),
                }
            }
            Expr::Filter(e) => {
                let items = |v: Value| match v {
                    Value::Array(a) => a,
                    Value::Object(m) => m.into_iter().map(|(_, v)| v).collect(),
                    _ => Vec::new(),
                };
                match e.eval_v(scope)? {
                    V::One(v) => V::Many(items(v)),
                    V::Many(vs) => V::Many(vs.into_iter().flat_map(items).collect()),
                }
            }
            Expr::Not(e) => V::One(Value::Bool(!truthy(&e.eval(scope)?))),
            Expr::Bin(l, op, r) => {
                let a = l.eval(scope)?;
                match op {
                    BinOp::And => V::One(if truthy(&a) { r.eval(scope)? } else { a }),
                    BinOp::Or => V::One(if truthy(&a) { a } else { r.eval(scope)? }),
                    _ => {
                        let b = r.eval(scope)?;
                        use std::cmp::Ordering::*;
                        let o = compare(&a, &b);
                        V::One(Value::Bool(match op {
                            BinOp::Eq => loose_eq(&a, &b),
                            BinOp::Ne => !loose_eq(&a, &b),
                            BinOp::Lt => o == Some(Less),
                            BinOp::Le => matches!(o, Some(Less | Equal)),
                            BinOp::Gt => o == Some(Greater),
                            BinOp::Ge => matches!(o, Some(Greater | Equal)),
                            BinOp::And | BinOp::Or => unreachable!(),
                        }))
                    }
                }
            }
            Expr::Call(name, args) => V::One(call(name, args, scope)?),
        })
    }
}

fn call(name: &str, args: &[Expr], scope: &Scope) -> Result<Value, ExprError> {
    let st = scope.status;
    match name {
        "success" => return Ok(Value::Bool(!st.failed && !st.cancelled && !st.blocked)),
        "failure" => return Ok(Value::Bool(st.failed && !st.cancelled)),
        "always" => return Ok(Value::Bool(true)),
        "cancelled" => return Ok(Value::Bool(st.cancelled)),
        _ => {}
    }
    let a: Vec<Value> = args.iter().map(|e| e.eval(scope)).collect::<Result<_, _>>()?;
    Ok(match name {
        "contains" => Value::Bool(match &a[0] {
            Value::Array(items) => items.iter().any(|i| loose_eq(i, &a[1])),
            v => to_string(v).to_lowercase().contains(&to_string(&a[1]).to_lowercase()),
        }),
        "startswith" => Value::Bool(to_string(&a[0]).to_lowercase().starts_with(&to_string(&a[1]).to_lowercase())),
        "endswith" => Value::Bool(to_string(&a[0]).to_lowercase().ends_with(&to_string(&a[1]).to_lowercase())),
        "format" => Value::String(format(&to_string(&a[0]), &a[1..])?),
        "join" => {
            let sep = a.get(1).map(to_string).unwrap_or_else(|| ",".into());
            match &a[0] {
                Value::Array(items) => {
                    let mut out = String::new();
                    for (i, v) in items.iter().enumerate() {
                        if i > 0 {
                            out.push_str(&sep);
                        }
                        add(&mut out, &to_string(v))?;
                    }
                    Value::String(out)
                }
                v => Value::String(to_string(v)),
            }
        }
        "tojson" => Value::String(to_json(&a[0])),
        // The job's workspace (github.workspace): where a step's hashFiles looks.
        "hashfiles" => {
            let ws = scope.get("github").and_then(|g| g.get("workspace")).and_then(Value::as_str).filter(|w| !w.is_empty());
            let Some(ws) = ws else { return err("hashFiles() only works in steps, once the job has a workspace") };
            let pats: Vec<String> = a.iter().map(to_string).collect();
            Value::String(super::hashfiles::hash_files(std::path::Path::new(ws), &pats).map_err(ExprError)?)
        }
        "fromjson" => {
            let s = to_string(&a[0]);
            serde_json::from_str(&s).map_err(|e| ExprError(format!("fromJSON: invalid JSON {s:?}: {e}")))?
        }
        _ => return err(format!("unknown function {name}()")),
    })
}

/// `more` after `out`, within MAX_TEXT: a short expression can ask for any amount.
fn add(out: &mut String, more: &str) -> Result<(), ExprError> {
    if out.len() + more.len() > MAX_TEXT {
        return err(format!("an expression's text is at most {} MiB", MAX_TEXT >> 20));
    }
    out.push_str(more);
    Ok(())
}

fn format(fmt: &str, args: &[Value]) -> Result<String, ExprError> {
    let c: Vec<char> = fmt.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < c.len() {
        match c[i] {
            '{' if c.get(i + 1) == Some(&'{') => {
                out.push('{');
                i += 2;
            }
            '}' if c.get(i + 1) == Some(&'}') => {
                out.push('}');
                i += 2;
            }
            '{' => {
                let end = c[i..].iter().position(|&x| x == '}').map(|p| p + i).ok_or_else(|| ExprError(format!("format: unclosed '{{' in {fmt:?}")))?;
                let n: String = c[i + 1..end].iter().collect();
                let n: usize = n.trim().parse().map_err(|_| ExprError(format!("format: invalid placeholder {{{n}}} in {fmt:?}")))?;
                let v = args.get(n).ok_or_else(|| ExprError(format!("format: {{{n}}} but only {} arguments", args.len())))?;
                add(&mut out, &to_string(v))?;
                i = end + 1;
            }
            '}' => return err(format!("format: unmatched '}}' in {fmt:?}")),
            ch => {
                out.push(ch);
                i += 1;
            }
        }
    }
    Ok(out)
}

/// A string that may contain `${{ }}` templates, split into literal text and expressions.
#[derive(Debug, Clone, PartialEq)]
pub enum Part {
    Text(String),
    Expr(Expr),
}

/// Split `s` into text and `${{ }}` expressions. `}}` inside a quoted string doesn't end one.
pub fn template(s: &str) -> Result<Vec<Part>, ExprError> {
    let mut parts = Vec::new();
    let mut rest = s;
    while let Some(start) = rest.find("${{") {
        if start > 0 {
            parts.push(Part::Text(rest[..start].to_string()));
        }
        let body = &rest[start + 3..];
        let mut in_str = false;
        let mut end = None;
        let bytes = body.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            match bytes[i] {
                b'\'' => in_str = !in_str,
                b'}' if !in_str && bytes.get(i + 1) == Some(&b'}') => {
                    end = Some(i);
                    break;
                }
                _ => {}
            }
            i += 1;
        }
        let end = end.ok_or_else(|| ExprError("'${{' without a closing '}}'".into()))?;
        let e = parse(&body[..end]).map_err(|e| ExprError(format!("in ${{{{{}}}}}: {e}", shown(&body[..end]))))?;
        parts.push(Part::Expr(e));
        rest = &body[end + 2..];
    }
    if !rest.is_empty() {
        parts.push(Part::Text(rest.to_string()));
    }
    Ok(parts)
}

/// An expression as an error quotes it: its start, when it's long.
fn shown(src: &str) -> String {
    let mut out: String = src.chars().take(200).collect();
    if out.len() < src.len() {
        out.push('…');
    }
    out
}

pub fn has_template(s: &str) -> bool {
    s.contains("${{")
}

/// Evaluate a templated string. A string that is exactly one `${{ }}` keeps the expression's
/// type (so `${{ fromJSON(x) }}` can be a list); anything else is text.
pub fn eval_template(s: &str, scope: &Scope) -> Result<Value, ExprError> {
    let parts = template(s)?;
    if let [Part::Expr(e)] = parts.as_slice() {
        return e.eval(scope);
    }
    let mut out = String::new();
    for p in parts {
        match p {
            Part::Text(t) => add(&mut out, &t)?,
            Part::Expr(e) => add(&mut out, &to_string(&e.eval(scope)?))?,
        }
    }
    Ok(Value::String(out))
}

pub fn eval_string(s: &str, scope: &Scope) -> Result<String, ExprError> {
    if !has_template(s) {
        return Ok(s.to_string());
    }
    Ok(to_string(&eval_template(s, scope)?))
}

/// Evaluate every string inside a JSON value as a template (keys too).
pub fn eval_deep(v: &Value, scope: &Scope) -> Result<Value, ExprError> {
    Ok(match v {
        Value::String(s) if has_template(s) => eval_template(s, scope)?,
        Value::Array(a) => Value::Array(a.iter().map(|v| eval_deep(v, scope)).collect::<Result<_, _>>()?),
        Value::Object(m) => {
            let mut o = Map::new();
            for (k, v) in m {
                o.insert(eval_string(k, scope)?, eval_deep(v, scope)?);
            }
            Value::Object(o)
        }
        v => v.clone(),
    })
}

/// Parse an `if:` condition: bare or wrapped in one `${{ }}`; implicitly `success() && (...)`
/// unless it calls a status function. Empty means `success()`.
pub fn parse_condition(s: &str) -> Result<Expr, ExprError> {
    let t = s.trim();
    let e = if t.is_empty() {
        Expr::Call("success".into(), vec![])
    } else if t.starts_with("${{") && t.ends_with("}}") && t.matches("${{").count() == 1 {
        parse(&t[3..t.len() - 2])?
    } else if has_template(t) {
        // Mixed text and templates: the result is a string, true when non-empty.
        let parts = template(t)?;
        let mut e: Option<Expr> = None;
        for p in parts {
            let x = match p {
                Part::Text(s) => Expr::Lit(Value::String(s)),
                Part::Expr(e) => Expr::Call("format".into(), vec![Expr::Lit(Value::String("{0}".into())), e]),
            };
            e = Some(match e {
                None => x,
                Some(prev) => Expr::Call("format".into(), vec![Expr::Lit(Value::String("{0}{1}".into())), prev, x]),
            });
        }
        e.unwrap_or(Expr::Lit(Value::Null))
    } else {
        parse(t)?
    };
    Ok(if e.has_status_fn() { e } else { Expr::Bin(Box::new(Expr::Call("success".into(), vec![])), BinOp::And, Box::new(e)) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hostile_expressions_are_refused() {
        let refused = |src: String, why: &str| {
            let e = parse(&src).and_then(|e| e.eval(&Scope::default())).unwrap_err().0;
            assert!(e.contains(why), "{e}");
        };
        refused("(".repeat(20_000), "deep");
        refused("!".repeat(20_000) + "1", "operators");
        refused("1".to_string() + &"||1".repeat(5_000), "operators");
        refused("github".to_string() + &".a".repeat(5_000), "operators");
        refused("1".repeat(30_000), "characters");
        refused("format('{0}{0}{0}{0}{0}{0}{0}{0}{0}{0}',".repeat(9) + "'xxxxxxxxxx'" + &")".repeat(9), "MiB");
        refused("join(fromJSON('[1,2,3,4,5,6,7,8,9]'), format('{0}{0}{0}{0}{0}{0}{0}{0}{0}{0}',".to_string() + &"format('{0}{0}{0}{0}{0}{0}{0}{0}{0}{0}',".repeat(5) + "'x'" + &")".repeat(7), "MiB");
        // The most allowed is walked in the stack a thread has (2 MiB), in this build too.
        let most = "1==".repeat(MAX_OPS) + &"(".repeat(49) + "1" + &")".repeat(49);
        let walk = std::thread::Builder::new().stack_size(2 << 20).spawn(move || parse(&most).unwrap().eval(&Scope::default()).is_ok());
        assert!(walk.unwrap().join().unwrap());
    }
    use serde_json::json;

    fn scope() -> Scope {
        let mut s = Scope::default();
        s.set("github", json!({"ref": "refs/heads/main", "event_name": "push", "event": {"commits": [{"id": "a", "author": {"name": "X"}}, {"id": "b", "author": {"name": "Y"}}]}}));
        s.set("matrix", json!({"os": "linux", "n": 3}));
        s.set("steps", json!({"my-step": {"outputs": {"v": "42"}, "outcome": "success"}}));
        s
    }

    fn ev(src: &str) -> Value {
        parse(src).unwrap_or_else(|e| panic!("{src}: {e}")).eval(&scope()).unwrap_or_else(|e| panic!("{src}: {e}"))
    }

    #[test]
    fn literals() {
        assert_eq!(ev("null"), Value::Null);
        assert_eq!(ev("true"), json!(true));
        assert_eq!(ev("711"), json!(711));
        assert_eq!(ev("-9.2"), json!(-9.2));
        assert_eq!(ev("0xff"), json!(255));
        assert_eq!(ev("-2.99e-2"), json!(-0.0299));
        assert_eq!(ev("'It''s open source!'"), json!("It's open source!"));
    }

    #[test]
    fn contexts_and_properties() {
        assert_eq!(ev("github.ref"), json!("refs/heads/main"));
        assert_eq!(ev("GITHUB.Event_Name"), json!("push"));
        assert_eq!(ev("github['ref']"), json!("refs/heads/main"));
        assert_eq!(ev("steps.my-step.outputs.v"), json!("42"));
        assert_eq!(ev("github.nope.deeper"), Value::Null);
        assert_eq!(ev("github.event.commits.*.author.name"), json!(["X", "Y"]));
        assert_eq!(ev("github.event.commits[1].id"), json!("b"));
        assert!(parse("vars.x").unwrap().eval(&scope()).is_err());
    }

    #[test]
    fn operators() {
        assert_eq!(ev("github.ref == 'REFS/heads/MAIN'"), json!(true));
        assert_eq!(ev("matrix.n == '3'"), json!(true));
        assert_eq!(ev("null == 0"), json!(true));
        assert_eq!(ev("true == 1"), json!(true));
        assert_eq!(ev("'' == 0"), json!(true));
        assert_eq!(ev("'abc' == 0"), json!(false));
        assert_eq!(ev("'abc' != 0"), json!(true));
        assert_eq!(ev("matrix.n > 2 && matrix.n <= 3"), json!(true));
        assert_eq!(ev("'a' < 'B'"), json!(true));
        assert_eq!(ev("matrix.os && 'yes'"), json!("yes"));
        assert_eq!(ev("'' || 'fallback'"), json!("fallback"));
        assert_eq!(ev("!matrix.os"), json!(false));
        assert_eq!(ev("!(1 == 2) && (2 > 1)"), json!(true));
        assert_eq!(ev("github.event_name == 'push' || github.event_name == 'pull_request'"), json!(true));
    }

    #[test]
    fn functions() {
        assert_eq!(ev("contains('Hello world', 'LLO')"), json!(true));
        assert_eq!(ev("contains(fromJSON('[\"push\", \"pull_request\"]'), github.event_name)"), json!(true));
        assert_eq!(ev("contains(github.event.commits.*.author.name, 'y')"), json!(true));
        assert_eq!(ev("startsWith(github.ref, 'refs/heads/')"), json!(true));
        assert_eq!(ev("endsWith('Hello world', 'LD')"), json!(true));
        assert_eq!(ev("format('Hello {0} {1} {2}', 'Mona', 'the', 'Octocat')"), json!("Hello Mona the Octocat"));
        assert_eq!(ev("format('{{Hello {0}}}', 'x')"), json!("{Hello x}"));
        assert_eq!(ev("join(fromJSON('[1,2]'), '-')"), json!("1-2"));
        assert_eq!(ev("join(fromJSON('[\"a\",\"b\"]'))"), json!("a,b"));
        assert_eq!(ev("toJSON(matrix)"), json!("{\n  \"os\": \"linux\",\n  \"n\": 3\n}"));
        assert_eq!(ev("fromJSON('{\"a\": [1, true]}').a[1]"), json!(true));
        // hashFiles parses; outside a step (no github.workspace) it says so.
        assert!(parse("hashFiles('**/*.lock', '!x')").is_ok());
        let no_ws = Scope { contexts: Map::new(), status: Default::default() };
        assert!(parse("hashFiles('x')").unwrap().eval(&no_ws).unwrap_err().0.contains("workspace"));
        assert!(parse("format()").is_err());
        assert!(parse("contains('a')").is_err());
        assert!(parse("\"x\"").is_err());
        assert!(parse("a ==").is_err());
        assert!(parse("1 2").is_err());
    }

    #[test]
    fn status_functions() {
        let mut s = scope();
        let c = parse_condition("github.ref == 'refs/heads/main'").unwrap();
        assert_eq!(c.eval(&s).unwrap(), json!(true));
        s.status.failed = true;
        assert_eq!(c.eval(&s).unwrap(), json!(false));
        assert_eq!(parse_condition("${{ failure() }}").unwrap().eval(&s).unwrap(), json!(true));
        assert_eq!(parse_condition("always()").unwrap().eval(&s).unwrap(), json!(true));
        assert_eq!(parse_condition("").unwrap().eval(&s).unwrap(), json!(false));
        s.status.cancelled = true;
        assert_eq!(parse_condition("failure()").unwrap().eval(&s).unwrap(), json!(false));
        assert_eq!(parse_condition("cancelled()").unwrap().eval(&s).unwrap(), json!(true));
    }

    #[test]
    fn templates() {
        let s = scope();
        assert_eq!(eval_template("os=${{ matrix.os }}, n=${{ matrix.n }}", &s).unwrap(), json!("os=linux, n=3"));
        assert_eq!(eval_template("${{ matrix.n }}", &s).unwrap(), json!(3));
        assert_eq!(eval_template("${{ '}}' }}", &s).unwrap(), json!("}}"));
        assert_eq!(eval_template("${{ fromJSON('[1]') }}", &s).unwrap(), json!([1]));
        assert_eq!(eval_string("plain", &s).unwrap(), "plain");
        assert!(eval_template("${{ matrix.os", &s).is_err());
        assert_eq!(to_string(&json!(1.5)), "1.5");
        assert_eq!(to_string(&json!({})), "Object");
    }
}
