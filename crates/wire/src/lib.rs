//! Git wire format: pkt-lines, ref advertisements, receive-pack commands, report-status.
//!
//! Pure Rust, no I/O. Built natively for the engine and for `wasm32-unknown-unknown`
//! for the gateway Worker, where [`wasm`] exposes a tiny C ABI (JSON in, bytes out).

use serde::{Deserialize, Serialize};

pub const ZERO_ID: &str = "0000000000000000000000000000000000000000";
pub const FLUSH: &[u8] = b"0000";
/// Largest payload of one side-band-64k packet (65520 minus 4 length bytes, minus 1 band byte).
pub const SIDEBAND_64K_MAX: usize = 65515;
pub const SIDEBAND_MAX: usize = 995;

/// Encode one pkt-line.
pub fn pkt(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + 4);
    push_pkt(&mut out, data);
    out
}

pub fn push_pkt(out: &mut Vec<u8>, data: &[u8]) {
    out.extend_from_slice(format!("{:04x}", data.len() + 4).as_bytes());
    out.extend_from_slice(data);
}

/// Frame `data` as side-band packets on `band`, appending to `out`.
pub fn push_sideband(out: &mut Vec<u8>, band: u8, data: &[u8], max: usize) {
    for chunk in data.chunks(max) {
        out.extend_from_slice(format!("{:04x}", chunk.len() + 5).as_bytes());
        out.push(band);
        out.extend_from_slice(chunk);
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Pkt<'a> {
    Data(&'a [u8]),
    Flush,
    Delim,
    ResponseEnd,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    /// More bytes are needed to finish the current packet.
    Incomplete,
    Invalid(String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Incomplete => f.write_str("incomplete pkt-line"),
            Error::Invalid(m) => write!(f, "invalid pkt-line: {m}"),
        }
    }
}
impl std::error::Error for Error {}

/// Decode the pkt-line at the start of `buf`; returns the packet and the bytes it used.
pub fn decode(buf: &[u8]) -> Result<(Pkt<'_>, usize), Error> {
    if buf.len() < 4 {
        return Err(Error::Incomplete);
    }
    let hex = std::str::from_utf8(&buf[..4]).map_err(|_| Error::Invalid("length".into()))?;
    let len = usize::from_str_radix(hex, 16).map_err(|_| Error::Invalid(format!("length {hex:?}")))?;
    match len {
        0 => Ok((Pkt::Flush, 4)),
        1 => Ok((Pkt::Delim, 4)),
        2 => Ok((Pkt::ResponseEnd, 4)),
        3 => Err(Error::Invalid("length 3".into())),
        n if n > 65520 => Err(Error::Invalid("too long".into())),
        n if buf.len() < n => Err(Error::Incomplete),
        n => Ok((Pkt::Data(&buf[4..n]), n)),
    }
}

/// Strip one trailing LF, as git does for text packets.
pub fn chomp(line: &[u8]) -> &[u8] {
    line.strip_suffix(b"\n").unwrap_or(line)
}

pub fn is_oid(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// A conservative subset of `git check-ref-format` for refs a client may update.
pub fn valid_ref_name(name: &str) -> bool {
    name.starts_with("refs/")
        && name.len() < 1024
        && !name.ends_with('/')
        && !name.ends_with(".lock")
        && !name.ends_with('.')
        && !name.contains("..")
        && !name.contains("//")
        && !name.contains("@{")
        && !name.split('/').any(|c| c.is_empty() || c.starts_with('.'))
        && name.bytes().all(|b| b > 0x20 && b != 0x7f && !b"~^:?*[\\".contains(&b))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Command {
    pub old: String,
    pub new: String,
    #[serde(rename = "ref")]
    pub name: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Commands {
    pub commands: Vec<Command>,
    pub capabilities: Vec<String>,
    /// Push options (`git push -o`), sent after the commands when `push-options` was negotiated.
    #[serde(default)]
    pub options: Vec<String>,
    /// A shallow clone's boundary, as its `shallow <oid>` lines name it before the commands: the
    /// commits whose parents it doesn't have. What it pushes is checked against the repository's own
    /// history, as any push is, so they change nothing that's stored; they explain a refusal.
    #[serde(default)]
    pub shallow: Vec<String>,
    /// Bytes of the request used by the command list (including its flush); the pack follows.
    pub consumed: usize,
}

/// Parse the command list that opens a receive-pack request.
/// `Err(Incomplete)` means the caller should read more of the body and try again.
pub fn receive_commands(buf: &[u8]) -> Result<Commands, Error> {
    let mut pos = 0;
    let mut commands = Vec::new();
    let mut capabilities = Vec::new();
    let mut shallow = Vec::new();
    loop {
        let (p, n) = decode(&buf[pos..])?;
        pos += n;
        let line = match p {
            Pkt::Flush => break,
            Pkt::Data(d) => chomp(d),
            _ => return Err(Error::Invalid("unexpected special packet".into())),
        };
        let line = if commands.is_empty() {
            match line.iter().position(|&b| b == 0) {
                Some(nul) => {
                    let caps = String::from_utf8_lossy(&line[nul + 1..]);
                    capabilities = caps.split(' ').filter(|c| !c.is_empty()).map(str::to_owned).collect();
                    &line[..nul]
                }
                None => line,
            }
        } else {
            line
        };
        let line = std::str::from_utf8(line).map_err(|_| Error::Invalid("command not UTF-8".into()))?;
        if let Some(oid) = line.strip_prefix("shallow ") {
            if !is_oid(oid) {
                return Err(Error::Invalid(format!("bad shallow line {line:?}")));
            }
            shallow.push(oid.to_owned());
            continue;
        }
        if line.starts_with("push-cert") {
            return Err(Error::Invalid(format!("unsupported: {line}")));
        }
        let mut parts = line.splitn(3, ' ');
        let (old, new, name) = match (parts.next(), parts.next(), parts.next()) {
            (Some(o), Some(n), Some(r)) if is_oid(o) && is_oid(n) => (o, n, r),
            _ => return Err(Error::Invalid(format!("bad command {line:?}"))),
        };
        commands.push(Command { old: old.into(), new: new.into(), name: name.into() });
    }
    let mut options = Vec::new();
    if capabilities.iter().any(|c| c == "push-options") {
        loop {
            let (p, n) = decode(&buf[pos..])?;
            pos += n;
            match p {
                Pkt::Flush => break,
                Pkt::Data(d) => options.push(String::from_utf8_lossy(chomp(d)).into_owned()),
                _ => return Err(Error::Invalid("unexpected special packet".into())),
            }
        }
    }
    Ok(Commands { commands, capabilities, options, shallow, consumed: pos })
}

#[derive(Debug, Serialize, Deserialize)]
pub struct AdvertisedRef {
    pub name: String,
    pub oid: String,
    /// For annotated tags: the object the tag finally points to.
    #[serde(default)]
    pub peeled: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Advertisement {
    /// `git-upload-pack` or `git-receive-pack`.
    pub service: String,
    pub refs: Vec<AdvertisedRef>,
    /// Target of HEAD, if it resolves to an existing ref.
    #[serde(default)]
    pub head: Option<String>,
    pub capabilities: Vec<String>,
}

/// The body of `GET info/refs?service=...` for the smart HTTP protocol (v0).
pub fn advertise(a: &Advertisement) -> Vec<u8> {
    let head = a.head.as_ref().and_then(|h| a.refs.iter().find(|r| &r.name == h));
    advertise_page(&a.service, &a.capabilities, head, &a.refs, true, true)
}

/// One page of a v0 advertisement, so a long ref list is encoded and sent a page at a time.
/// `first` writes the `# service` header, and the capabilities on the first line (with HEAD's
/// symref for upload-pack); `head` is HEAD's target, an existing ref, used on the first page only.
/// `last` writes the closing flush. Pages must come in ref order; an empty first-and-last page is
/// the empty repository's `capabilities^{}` line.
#[derive(Debug, Serialize, Deserialize)]
pub struct AdvertisePage {
    pub service: String,
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub head: Option<AdvertisedRef>,
    pub refs: Vec<AdvertisedRef>,
    pub first: bool,
    pub last: bool,
}

pub fn advertise_page(service: &str, capabilities: &[String], head: Option<&AdvertisedRef>, refs: &[AdvertisedRef], first: bool, last: bool) -> Vec<u8> {
    let upload = service == "git-upload-pack";
    let mut out = Vec::new();
    let mut caps = None;
    if first {
        push_pkt(&mut out, format!("# service={service}\n").as_bytes());
        out.extend_from_slice(FLUSH);
        let mut c = capabilities.join(" ");
        if let (true, Some(h)) = (upload, head) {
            c = format!("{c} symref=HEAD:{}", h.name);
        }
        caps = Some(c);
    }
    let mut line = |out: &mut Vec<u8>, oid: &str, name: &str| match caps.take() {
        Some(c) => push_pkt(out, format!("{oid} {name}\0{c}\n").as_bytes()),
        None => push_pkt(out, format!("{oid} {name}\n").as_bytes()),
    };
    if let (true, Some(h)) = (first && upload, head) {
        line(&mut out, &h.oid, "HEAD");
    }
    for r in refs {
        line(&mut out, &r.oid, &r.name);
        if let (true, Some(p)) = (upload, &r.peeled) {
            line(&mut out, p, &format!("{}^{{}}", r.name));
        }
    }
    if let Some(c) = caps.take() {
        push_pkt(&mut out, format!("{ZERO_ID} capabilities^{{}}\0{c}\n").as_bytes());
    }
    if last {
        out.extend_from_slice(FLUSH);
    }
    out
}

#[derive(Debug, Serialize, Deserialize)]
pub struct RefResult {
    #[serde(rename = "ref")]
    pub name: String,
    /// `None` for success, otherwise the reason it was refused.
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ReportStatus {
    /// `None` if the pack unpacked, otherwise the reason it didn't.
    #[serde(default)]
    pub unpack_error: Option<String>,
    pub results: Vec<RefResult>,
    /// 0 for none, otherwise the max side-band payload (995 or 65515).
    #[serde(default)]
    pub sideband: usize,
}

/// The receive-pack response for the `report-status` capability.
pub fn report_status(r: &ReportStatus) -> Vec<u8> {
    let mut body = Vec::new();
    match &r.unpack_error {
        None => push_pkt(&mut body, b"unpack ok\n"),
        Some(e) => push_pkt(&mut body, format!("unpack {}\n", one_line(e)).as_bytes()),
    }
    for res in &r.results {
        match &res.error {
            None => push_pkt(&mut body, format!("ok {}\n", res.name).as_bytes()),
            Some(e) => push_pkt(&mut body, format!("ng {} {}\n", res.name, one_line(e)).as_bytes()),
        }
    }
    body.extend_from_slice(FLUSH);
    if r.sideband == 0 {
        return body;
    }
    let mut out = Vec::new();
    push_sideband(&mut out, 1, &body, r.sideband);
    out.extend_from_slice(FLUSH);
    out
}

fn one_line(s: &str) -> String {
    s.replace(['\n', '\r'], " ")
}

/// Parsed `git-upload-pack` request (protocol v0/v1, stateless).
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct UploadRequest {
    pub wants: Vec<String>,
    pub haves: Vec<String>,
    pub capabilities: Vec<String>,
    pub done: bool,
    pub shallow: Vec<String>,
    /// `deepen <n>` or `deepen-since <t>`.
    pub deepen: Option<String>,
    /// The refs of every `deepen-not <ref>` line (git's `--shallow-exclude`), as the client sent them.
    #[serde(default)]
    pub deepen_not: Vec<String>,
    /// Depth counts from the client's shallow boundary (`deepen-relative`).
    #[serde(default)]
    pub deepen_relative: bool,
    pub filter: Option<String>,
    /// Whether the request has a negotiation section (a flush after the wants, or `done`).
    /// A stateless v0 request that only carries wants and `deepen` gets just the shallow list.
    #[serde(default)]
    pub negotiating: bool,
}

pub fn upload_request(buf: &[u8]) -> Result<UploadRequest, Error> {
    let mut req = UploadRequest::default();
    let mut pos = 0;
    let mut flushes = 0;
    while pos < buf.len() {
        let (p, n) = decode(&buf[pos..])?;
        pos += n;
        if p == Pkt::Flush {
            flushes += 1;
            if flushes >= 2 {
                req.negotiating = true;
            }
        }
        let Pkt::Data(d) = p else { continue };
        let line = std::str::from_utf8(chomp(d)).map_err(|_| Error::Invalid("not UTF-8".into()))?;
        if let Some(rest) = line.strip_prefix("want ") {
            let (oid, caps) = rest.split_once(' ').unwrap_or((rest, ""));
            if !is_oid(oid) {
                return Err(Error::Invalid(format!("bad want {oid:?}")));
            }
            if req.wants.is_empty() {
                req.capabilities = caps.split(' ').filter(|c| !c.is_empty()).map(str::to_owned).collect();
            }
            req.wants.push(oid.into());
        } else if let Some(oid) = line.strip_prefix("have ") {
            if is_oid(oid) {
                req.haves.push(oid.into());
            }
        } else if let Some(oid) = line.strip_prefix("shallow ") {
            req.shallow.push(oid.into());
        } else if line == "deepen-relative" {
            req.deepen_relative = true;
        } else if let Some(r) = line.strip_prefix("deepen-not ") {
            req.deepen_not.push(r.into());
        } else if line.starts_with("deepen") {
            req.deepen = Some(line.into());
        } else if let Some(f) = line.strip_prefix("filter ") {
            req.filter = Some(f.into());
        } else if line == "done" {
            req.done = true;
            req.negotiating = true;
        } else {
            return Err(Error::Invalid(format!("unexpected {line:?}")));
        }
    }
    Ok(req)
}

/// A protocol v2 request: `command=<name>`, capability lines, then (after a delim) arguments.
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct V2Request {
    pub command: String,
    pub capabilities: Vec<String>,
    pub args: Vec<String>,
}

pub fn v2_request(buf: &[u8]) -> Result<V2Request, Error> {
    let mut req = V2Request::default();
    let mut pos = 0;
    let mut in_args = false;
    while pos < buf.len() {
        let (p, n) = decode(&buf[pos..])?;
        pos += n;
        match p {
            Pkt::Delim => in_args = true,
            Pkt::Flush => break,
            Pkt::ResponseEnd => {}
            Pkt::Data(d) => {
                let line = String::from_utf8_lossy(chomp(d)).into_owned();
                if in_args {
                    req.args.push(line);
                } else if let Some(c) = line.strip_prefix("command=") {
                    req.command = c.to_owned();
                } else {
                    req.capabilities.push(line);
                }
            }
        }
    }
    Ok(req)
}

/// The arguments of a v2 `fetch`, in the same shape as a v0 request. Flag arguments
/// (`ofs-delta`, `include-tag`, `no-progress`, `thin-pack`, ...) land in `capabilities`.
pub fn upload_request_v2(args: &[String]) -> Result<UploadRequest, Error> {
    let mut req = UploadRequest { negotiating: true, ..Default::default() };
    for line in args {
        let line = line.as_str();
        if let Some(oid) = line.strip_prefix("want ") {
            if !is_oid(oid) {
                return Err(Error::Invalid(format!("bad want {oid:?}")));
            }
            req.wants.push(oid.into());
        } else if let Some(oid) = line.strip_prefix("have ") {
            if is_oid(oid) {
                req.haves.push(oid.into());
            }
        } else if let Some(oid) = line.strip_prefix("shallow ") {
            req.shallow.push(oid.into());
        } else if line == "deepen-relative" {
            req.deepen_relative = true;
        } else if let Some(r) = line.strip_prefix("deepen-not ") {
            req.deepen_not.push(r.into());
        } else if line.starts_with("deepen") {
            req.deepen = Some(line.into());
        } else if let Some(f) = line.strip_prefix("filter ") {
            req.filter = Some(f.into());
        } else if line == "done" {
            req.done = true;
        } else if line.starts_with("want-ref ") || line.starts_with("packfile-uris ") {
            return Err(Error::Invalid(format!("unsupported: {line}")));
        } else {
            req.capabilities.push(line.into());
        }
    }
    Ok(req)
}

#[derive(Debug, Serialize, Deserialize)]
pub struct LsRefs {
    pub refs: Vec<AdvertisedRef>,
    #[serde(default)]
    pub head: Option<String>,
    /// The `ls-refs` arguments: `peel`, `symrefs`, `unborn`, `ref-prefix <p>`.
    pub args: Vec<String>,
}

/// The response to a v2 `ls-refs`.
pub fn ls_refs(r: &LsRefs) -> Vec<u8> {
    let head = r.head.as_ref().and_then(|h| r.refs.iter().find(|x| &x.name == h));
    ls_refs_page(&r.args, head, &r.refs, true, true)
}

/// One page of an `ls-refs` response (see [`AdvertisePage`]): HEAD on the first page, the flush
/// on the last.
#[derive(Debug, Serialize, Deserialize)]
pub struct LsRefsPage {
    pub args: Vec<String>,
    #[serde(default)]
    pub head: Option<AdvertisedRef>,
    pub refs: Vec<AdvertisedRef>,
    pub first: bool,
    pub last: bool,
}

pub fn ls_refs_page(args: &[String], head: Option<&AdvertisedRef>, refs: &[AdvertisedRef], first: bool, last: bool) -> Vec<u8> {
    let peel = args.iter().any(|a| a == "peel");
    let symrefs = args.iter().any(|a| a == "symrefs");
    let prefixes: Vec<&str> = args.iter().filter_map(|a| a.strip_prefix("ref-prefix ")).collect();
    let wanted = |name: &str| prefixes.is_empty() || prefixes.iter().any(|p| name.starts_with(p));
    let mut out = Vec::new();
    if let (true, Some(target)) = (first && wanted("HEAD"), head) {
        let mut line = format!("{} HEAD", target.oid);
        if symrefs {
            line.push_str(&format!(" symref-target:{}", target.name));
        }
        line.push('\n');
        push_pkt(&mut out, line.as_bytes());
    }
    for x in refs.iter().filter(|x| wanted(&x.name)) {
        let mut line = format!("{} {}", x.oid, x.name);
        if peel && let Some(p) = &x.peeled {
            line.push_str(&format!(" peeled:{p}"));
        }
        line.push('\n');
        push_pkt(&mut out, line.as_bytes());
    }
    if last {
        out.extend_from_slice(FLUSH);
    }
    out
}

/// The v2 capability advertisement (body of `GET info/refs` with `Git-Protocol: version=2`).
pub fn advertise_v2(agent: &str) -> Vec<u8> {
    let mut out = Vec::new();
    for line in ["version 2", agent, "ls-refs", "fetch=shallow filter", "server-option", "object-format=sha1"] {
        push_pkt(&mut out, format!("{line}\n").as_bytes());
    }
    out.extend_from_slice(FLUSH);
    out
}

/// Header of a version-2 pack holding `objects` objects.
pub fn pack_header(objects: u32) -> [u8; 12] {
    let mut h = *b"PACK\0\0\0\x02\0\0\0\0";
    h[8..].copy_from_slice(&objects.to_be_bytes());
    h
}

/// Several stored packs streamed as one: each segment's 12-byte header and 20-byte trailer are
/// dropped, one header with the summed count goes first, and a new trailer is hashed as bytes pass.
/// Valid because stored packs are self-contained (`no-thin`) and OFS_DELTA offsets are relative.
pub struct PackConcat {
    hash: sha1::Sha1,
}

impl PackConcat {
    /// Starts the stream; returns the header to send first.
    pub fn new(objects: u32) -> (Self, [u8; 12]) {
        use sha1::Digest;
        let header = pack_header(objects);
        let mut hash = sha1::Sha1::new();
        hash.update(header);
        (PackConcat { hash }, header)
    }
    /// Feed segment bytes (without their own header and trailer) as they are sent.
    pub fn update(&mut self, data: &[u8]) {
        use sha1::Digest;
        self.hash.update(data);
    }
    /// The trailer to send last.
    pub fn finish(self) -> [u8; 20] {
        use sha1::Digest;
        self.hash.finalize().into()
    }
}

#[cfg(target_arch = "wasm32")]
pub mod wasm {
    //! C ABI for the gateway: `wire_alloc` a buffer, write input, call a function, read the
    //! result at `ptr = ret >> 32`, `len = ret & 0xffffffff`, then `wire_free` it.
    use super::*;

    #[unsafe(no_mangle)]
    pub extern "C" fn wire_alloc(len: usize) -> *mut u8 {
        let mut v = Vec::<u8>::with_capacity(len.max(1));
        let p = v.as_mut_ptr();
        std::mem::forget(v);
        p
    }

    /// # Safety
    /// `ptr`/`cap` must come from `wire_alloc` or a returned result.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_free(ptr: *mut u8, cap: usize) {
        unsafe { drop(Vec::from_raw_parts(ptr, 0, cap.max(1))) }
    }

    fn ret(mut v: Vec<u8>) -> u64 {
        v.shrink_to_fit();
        let (p, l) = (v.as_mut_ptr() as u64, v.len() as u64);
        std::mem::forget(v);
        (p << 32) | l
    }

    unsafe fn input<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
        unsafe { std::slice::from_raw_parts(ptr, len) }
    }

    fn json<T: Serialize>(r: Result<T, String>) -> Vec<u8> {
        let v = match r {
            Ok(v) => serde_json::json!({ "ok": v }),
            Err(e) => serde_json::json!({ "error": e }),
        };
        serde_json::to_vec(&v).unwrap()
    }

    /// Bytes in; JSON `{ok: Commands}` or `{error}` out. `{"error":"incomplete"}` asks for more input.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_receive_commands(ptr: *const u8, len: usize) -> u64 {
        let buf = unsafe { input(ptr, len) };
        ret(json(receive_commands(buf).map_err(|e| match e {
            Error::Incomplete => "incomplete".to_string(),
            e => e.to_string(),
        })))
    }

    /// JSON `Advertisement` in; pkt-line bytes out (empty on bad input).
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_advertise(ptr: *const u8, len: usize) -> u64 {
        let buf = unsafe { input(ptr, len) };
        ret(serde_json::from_slice::<Advertisement>(buf).map(|a| advertise(&a)).unwrap_or_default())
    }

    /// JSON `AdvertisePage` in; pkt-line bytes out (empty on bad input).
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_advertise_page(ptr: *const u8, len: usize) -> u64 {
        let buf = unsafe { input(ptr, len) };
        ret(serde_json::from_slice::<AdvertisePage>(buf)
            .map(|a| advertise_page(&a.service, &a.capabilities, a.head.as_ref(), &a.refs, a.first, a.last))
            .unwrap_or_default())
    }

    /// JSON `LsRefsPage` in; pkt-line bytes out (empty on bad input).
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_ls_refs_page(ptr: *const u8, len: usize) -> u64 {
        let buf = unsafe { input(ptr, len) };
        ret(serde_json::from_slice::<LsRefsPage>(buf).map(|r| ls_refs_page(&r.args, r.head.as_ref(), &r.refs, r.first, r.last)).unwrap_or_default())
    }

    /// JSON `ReportStatus` in; pkt-line bytes out (empty on bad input).
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_report_status(ptr: *const u8, len: usize) -> u64 {
        let buf = unsafe { input(ptr, len) };
        ret(serde_json::from_slice::<ReportStatus>(buf).map(|r| report_status(&r)).unwrap_or_default())
    }

    /// Ref name in (UTF-8); 1 if a client may update it, else 0.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_valid_ref_name(ptr: *const u8, len: usize) -> u32 {
        let buf = unsafe { input(ptr, len) };
        std::str::from_utf8(buf).map(valid_ref_name).unwrap_or(false) as u32
    }

    /// Upload-pack request bytes in; JSON `{ok: UploadRequest}` or `{error}` out.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_upload_request(ptr: *const u8, len: usize) -> u64 {
        let buf = unsafe { input(ptr, len) };
        ret(json(upload_request(buf).map_err(|e| e.to_string())))
    }

    /// v2 request bytes in; JSON `{ok: V2Request}` or `{error}` out.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_v2_request(ptr: *const u8, len: usize) -> u64 {
        let buf = unsafe { input(ptr, len) };
        ret(json(v2_request(buf).map_err(|e| e.to_string())))
    }

    /// v2 `fetch` request bytes in; JSON `{ok: UploadRequest}` or `{error}` out.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_upload_request_v2(ptr: *const u8, len: usize) -> u64 {
        let buf = unsafe { input(ptr, len) };
        ret(json(v2_request(buf).and_then(|r| upload_request_v2(&r.args)).map_err(|e| e.to_string())))
    }

    /// JSON `LsRefs` in; pkt-line bytes out (empty on bad input).
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_ls_refs(ptr: *const u8, len: usize) -> u64 {
        let buf = unsafe { input(ptr, len) };
        ret(serde_json::from_slice::<LsRefs>(buf).map(|r| ls_refs(&r)).unwrap_or_default())
    }

    /// Agent string in (e.g. `agent=githost/0.1`); v2 capability advertisement out.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_advertise_v2(ptr: *const u8, len: usize) -> u64 {
        let buf = unsafe { input(ptr, len) };
        ret(advertise_v2(&String::from_utf8_lossy(buf)))
    }

    /// Start a [`PackConcat`]; returns a handle. The 12-byte header is written to `out`.
    ///
    /// # Safety
    /// `out` must point to 12 writable bytes.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_concat_new(objects: u32, out: *mut u8) -> *mut PackConcat {
        let (c, header) = PackConcat::new(objects);
        unsafe { std::ptr::copy_nonoverlapping(header.as_ptr(), out, 12) };
        Box::into_raw(Box::new(c))
    }

    /// # Safety
    /// `h` must come from `wire_concat_new` and not be finished.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_concat_update(h: *mut PackConcat, ptr: *const u8, len: usize) {
        unsafe { (*h).update(input(ptr, len)) }
    }

    /// Consume the handle and write the 20-byte trailer to `out`.
    ///
    /// # Safety
    /// `h` from `wire_concat_new`; `out` 20 writable bytes.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wire_concat_finish(h: *mut PackConcat, out: *mut u8) {
        let t = unsafe { Box::from_raw(h) }.finish();
        unsafe { std::ptr::copy_nonoverlapping(t.as_ptr(), out, 20) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A pack's trailer is SHA-1 over its bytes, and clients check it: these are `shasum -a 1` of the
    /// same bytes, so a hash crate that changed a byte fails here.
    #[test]
    fn pack_trailer_is_sha1_of_the_bytes_sent() {
        let hex = |b: [u8; 20]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
        let (empty, _) = PackConcat::new(0);
        assert_eq!(hex(empty.finish()), "029d08823bd8a8eab510ad6ac75c823cfd3ed31e");
        let (mut p, header) = PackConcat::new(3);
        assert_eq!(&header, b"PACK\0\0\0\x02\0\0\0\x03");
        p.update(b"a");
        p.update(b"bc");
        assert_eq!(hex(p.finish()), "cb20e0a66c5b2e375fed3d7754969042c603d4da");
    }

    fn refs(n: usize) -> Vec<AdvertisedRef> {
        (0..n)
            .map(|i| AdvertisedRef { name: format!("refs/heads/b{i:05}"), oid: format!("{:040x}", i + 1), peeled: (i % 7 == 0).then(|| "e".repeat(40)) })
            .collect()
    }

    #[test]
    fn advertisement_pages_concatenate_to_the_whole() {
        let caps = vec!["ofs-delta".to_string(), "agent=x".to_string()];
        for (service, n) in [("git-upload-pack", 0), ("git-upload-pack", 1), ("git-upload-pack", 10), ("git-receive-pack", 10), ("git-receive-pack", 0)] {
            let rs = refs(n);
            let head = if n > 0 { Some(rs[n / 2].name.clone()) } else { None };
            let whole = advertise(&Advertisement { service: service.into(), refs: refs(n), head: head.clone(), capabilities: caps.clone() });
            let h = head.as_ref().and_then(|h| rs.iter().find(|r| &r.name == h));
            for size in [1, 3, 4, 100] {
                let chunks: Vec<&[AdvertisedRef]> = if rs.is_empty() { vec![&rs[..]] } else { rs.chunks(size).collect() };
                // A last page may also be empty (the list ended exactly on a page boundary).
                let mut paged: Vec<u8> = Vec::new();
                for (i, c) in chunks.iter().enumerate() {
                    paged.extend(advertise_page(service, &caps, h, c, i == 0, false));
                }
                paged.extend(advertise_page(service, &caps, h, &[], chunks.is_empty(), true));
                assert_eq!(String::from_utf8_lossy(&paged), String::from_utf8_lossy(&whole), "{service} n={n} size={size}");
            }
        }
    }

    #[test]
    fn ls_refs_pages_concatenate_to_the_whole() {
        let rs = refs(9);
        for args in [vec![], vec!["peel".to_string(), "symrefs".to_string(), "ref-prefix HEAD".to_string(), "ref-prefix refs/heads/b0000".to_string()]] {
            let whole = ls_refs(&LsRefs { refs: refs(9), head: Some(rs[3].name.clone()), args: args.clone() });
            let mut paged = Vec::new();
            for (i, c) in rs.chunks(4).enumerate() {
                paged.extend(ls_refs_page(&args, Some(&rs[3]), c, i == 0, false));
            }
            paged.extend(ls_refs_page(&args, Some(&rs[3]), &[], false, true));
            assert_eq!(paged, whole);
        }
    }

    #[test]
    fn commands_roundtrip() {
        let mut b = Vec::new();
        push_pkt(&mut b, format!("{ZERO_ID} {} refs/heads/main\0report-status side-band-64k\n", "a".repeat(40)).as_bytes());
        push_pkt(&mut b, format!("{} {ZERO_ID} refs/heads/x\n", "b".repeat(40)).as_bytes());
        b.extend_from_slice(FLUSH);
        b.extend_from_slice(b"PACK");
        let c = receive_commands(&b).unwrap();
        assert_eq!(c.commands.len(), 2);
        assert_eq!(c.capabilities, ["report-status", "side-band-64k"]);
        assert_eq!(&b[c.consumed..], b"PACK");
        assert_eq!(receive_commands(&b[..10]).unwrap_err(), Error::Incomplete);
    }

    /// A shallow clone names its boundary first; the capabilities are still the first command's.
    #[test]
    fn a_shallow_clones_commands() {
        let mut b = Vec::new();
        for c in ["c", "d"] {
            push_pkt(&mut b, format!("shallow {}", c.repeat(40)).as_bytes());
        }
        push_pkt(&mut b, format!("{ZERO_ID} {} refs/heads/main\0report-status\n", "a".repeat(40)).as_bytes());
        b.extend_from_slice(FLUSH);
        b.extend_from_slice(b"PACK");
        let c = receive_commands(&b).unwrap();
        assert_eq!(c.shallow, ["c".repeat(40), "d".repeat(40)]);
        assert_eq!((c.commands.len(), &c.capabilities[..]), (1, &["report-status".to_owned()][..]));
        assert_eq!(&b[c.consumed..], b"PACK");
        let mut bad = pkt(b"shallow main");
        bad.extend_from_slice(FLUSH);
        assert!(matches!(receive_commands(&bad), Err(Error::Invalid(_))));
    }

    #[test]
    fn v2_fetch() {
        let mut b = Vec::new();
        push_pkt(&mut b, b"command=fetch\n");
        push_pkt(&mut b, b"agent=git/2.50\n");
        b.extend_from_slice(b"0001");
        push_pkt(&mut b, format!("want {}\n", "a".repeat(40)).as_bytes());
        push_pkt(&mut b, b"deepen 1\n");
        push_pkt(&mut b, b"deepen-not v1\n");
        push_pkt(&mut b, b"deepen-not refs/heads/x\n");
        push_pkt(&mut b, b"ofs-delta\n");
        push_pkt(&mut b, b"done\n");
        b.extend_from_slice(FLUSH);
        let r = v2_request(&b).unwrap();
        assert_eq!(r.command, "fetch");
        let u = upload_request_v2(&r.args).unwrap();
        assert!(u.done && u.wants.len() == 1 && u.deepen.as_deref() == Some("deepen 1"));
        assert_eq!(u.deepen_not, ["v1", "refs/heads/x"]);
        assert_eq!(u.capabilities, ["ofs-delta"]);
    }

    /// A shallow clone's v2 fetch names its boundary and its haves, which the engine's have walk
    /// stops at (a want below the boundary is sent): the same fields v0 fills.
    #[test]
    fn v2_fetch_from_a_shallow_clone() {
        let mut b = Vec::new();
        push_pkt(&mut b, b"command=fetch\n");
        b.extend_from_slice(b"0001");
        push_pkt(&mut b, format!("want {}\n", "a".repeat(40)).as_bytes());
        push_pkt(&mut b, format!("shallow {}\n", "b".repeat(40)).as_bytes());
        push_pkt(&mut b, format!("have {}\n", "b".repeat(40)).as_bytes());
        push_pkt(&mut b, b"done\n");
        b.extend_from_slice(FLUSH);
        let u = upload_request_v2(&v2_request(&b).unwrap().args).unwrap();
        assert_eq!(u.shallow, ["b".repeat(40)]);
        assert_eq!(u.haves, ["b".repeat(40)]);
        assert!(u.done && u.wants == ["a".repeat(40)]);
    }

    #[test]
    fn concat_header() {
        let (c, h) = PackConcat::new(3);
        assert_eq!(&h, b"PACK\0\0\0\x02\0\0\0\x03");
        assert_eq!(c.finish().len(), 20);
    }

    #[test]
    fn ref_names() {
        assert!(valid_ref_name("refs/heads/feature/x-1"));
        for bad in ["HEAD", "refs/heads/a..b", "refs/heads/.x", "refs/heads/x.lock", "refs/heads/a b", "refs/heads/"] {
            assert!(!valid_ref_name(bad), "{bad}");
        }
    }
}
