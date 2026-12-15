//! Annotated tag objects for the API (`GET /repos/{o}/{r}/git/tags/{sha}`, releases).
//! `POST /repos/<repo>/tags {packs, oids}` → per oid, the tag object or null if it isn't one.

use gix::ObjectId;
use gix::bstr::ByteSlice;
use gix::objs::Kind;
use serde_json::{Value, json};

use super::Res;

pub fn tags(g: &gix::Repository, o: &Value) -> Res<Value> {
    let list = o.get("oids").and_then(Value::as_array).ok_or("missing oids")?;
    if list.len() > 100 {
        return Err("at most 100 oids".into());
    }
    let mut out = Vec::with_capacity(list.len());
    for v in list {
        let id = ObjectId::from_hex(v.as_str().ok_or("bad oid")?.as_bytes())?;
        out.push(tag(g, id).unwrap_or(Value::Null));
    }
    Ok(Value::Array(out))
}

pub(crate) fn tag(g: &gix::Repository, id: ObjectId) -> Option<Value> {
    let obj = g.try_find_object(id).ok()??;
    if obj.kind != Kind::Tag {
        return None;
    }
    let t = obj.try_into_tag().ok()?;
    let d = t.decode().ok()?;
    let tagger = d.tagger().ok().flatten().map(|s| {
        let secs = s.time().map(|t| t.seconds).unwrap_or(0);
        json!({"name": s.name.to_str_lossy(), "email": s.email.to_str_lossy(), "at": secs * 1000})
    });
    Some(json!({
        "sha": id.to_string(),
        "tag": d.name.to_str_lossy(),
        "message": d.message.to_str_lossy(),
        "tagger": tagger,
        "object": {"sha": d.target().to_string(), "type": d.target_kind.to_string()},
        "signature": d.signature.map(|s| s.to_str_lossy().into_owned()),
    }))
}
