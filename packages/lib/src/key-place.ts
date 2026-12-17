// Where a saved key may go, as a person says it and as a request is held to it (program
// projects/keys/notebooks/where-a-key-lives.md). repo's keys Domain keeps a place beside each key and
// judges every use by it; the engine, which adds the key to the request, opens the key's box only for
// the same hosts. Both read this one module, so neither can take a place to mean something else.
//
// A path is matched as it's written, segment by segment, a slash at its end included: /a and /a/ are two
// paths, and only a pattern that ends in one takes the second. One that a service might read another way (an
// empty or dotted segment, an escaped dot) matches nothing: the request has to be refused and never
// tidied, or what was checked isn't what is sent. An escaped slash is ordinary in some services (npm
// writes a scoped package as /@scope%2fname), so a path with one goes only when both ways of reading it
// are named.

/** The most hosts one key goes to. */
const MAX_KEY_HOSTS = 8;
/** The most places in a request one key goes in, and the most calls it names. */
const MAX_KEY_HEADERS = 4;
const MAX_KEY_CALLS = 64;
/** A call's path pattern and its name, at most, in characters. */
const MAX_KEY_PATH = 512;
const MAX_KEY_CALL_NAME = 64;
/** A host's name, at most (DNS). */
const MAX_HOST = 253;

/** Methods a key may go with. Never TRACE, which answers with the request and so with the key. */
const KEY_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
type KeyMethod = (typeof KEY_METHODS)[number];

/**
 * How a header carries a key: `bearer` after "Bearer " or "token ", `basic` as the user or the password of Basic
 * sign-in, and `bare` as the header's whole value.
 */
const KEY_FORMS = ["bearer", "basic", "bare"] as const;
type KeyForm = (typeof KEY_FORMS)[number];

/** One place in a request that takes the key. */
interface KeyHeader {
  /** Lowercase. */
  readonly header: string;
  readonly how: KeyForm;
}

/** One kind of request a key may go with. */
interface KeyCall {
  /** What it does, as the record of use says it ("deploy"). The record never keeps the path itself. */
  readonly name: string;
  readonly method: KeyMethod;
  // Plain segments, `*` for exactly one, and `**` last for zero or more, as in every glob: /accounts/*/workers/**
  // takes /accounts/1/workers too. A slash at the end is still only a pattern's that writes one.
  readonly path: string;
}

/** Where a key may go. */
interface KeyPlace {
  /** Exact public host names, lowercase, sorted, each once. */
  readonly hosts: readonly string[];
  readonly headers: readonly KeyHeader[];
  /** Null: any request to those hosts, which is safe only where no page there repeats or makes keys. */
  readonly calls: readonly KeyCall[] | null;
}

/** A request, as far as a place can judge it. */
interface KeyRequest {
  readonly host: string;
  readonly method: string;
  /** The path exactly as it will be sent, without its query. */
  readonly path: string;
  /** Everywhere the caller put the key's stand-in: each has to be a place the key goes in. */
  readonly headers: readonly KeyHeader[];
}

/** Whether a request may carry the key: under which named call (null: the place names none), or why not. */
type KeyVerdict =
  | { readonly may: true; readonly call: string | null }
  | { readonly may: false; readonly why: KeyRefusal };

type KeyRefusal = "host" | "header" | "method" | "path";

/** A key's address: the repository (`r12`) or account (`a5`) that has it, and its number there. */
interface KeyId {
  readonly scope: string;
  readonly number: number;
}

const KEY_ID = /^([ra][1-9]\d{0,15})\.([1-9]\d{0,8})$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HEADER = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** A segment written plainly in a pattern: RFC 3986's pchar without escapes, and without `*`. */
const PLAIN = /^[A-Za-z0-9._~!$&'()+,;=:@-]+$/;
/** Names that never leave a network, so a key can't be pointed at something beside the engine. */
const PRIVATE_SUFFIXES = [
  "arpa",
  "home",
  "internal",
  "invalid",
  "lan",
  "local",
  "localhost",
  "onion",
  "test",
];
/** Headers that frame or route the request: a key in one would change where it goes or how it's read. */
const FRAMING = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "content-type",
  "expect",
  "host",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isMethod = (v: unknown): v is KeyMethod =>
  KEY_METHODS.some((m) => m === v);

const isForm = (v: unknown): v is KeyForm => KEY_FORMS.some((f) => f === v);

/** `r12.7` as its parts; undefined when it isn't a key's id. */
function parseKeyId(text: string): KeyId | undefined {
  const [, scope, number] = KEY_ID.exec(text) ?? [];
  return scope === undefined || number === undefined
    ? undefined
    : { scope, number: Number(number) };
}

const formatKeyId = (id: KeyId): string => id.scope + "." + String(id.number);

/** A public host's exact name, lowercase; undefined for an address, a port, a wildcard or a private name. */
function readHost(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_HOST) return undefined;
  const host = value.toLowerCase();
  const labels = host.split(".");
  const last = labels.at(-1) ?? "";
  return labels.length >= 2 &&
    labels.every((label) => LABEL.test(label)) &&
    // Every top-level name has a letter first; an IPv4 address's last part doesn't.
    /^[a-z]/.test(last) &&
    !PRIVATE_SUFFIXES.includes(last)
    ? host
    : undefined;
}

/** Why a pattern isn't one, or null. */
function patternWhy(pattern: string): string | null {
  if (pattern.length > MAX_KEY_PATH)
    return "is over " + String(MAX_KEY_PATH) + " characters";
  if (!pattern.startsWith("/")) return "starts with /";
  if (pattern === "/") return null;
  const segments = pattern.slice(1).split("/");
  // One slash at the end is its own: /legacy/
  if (segments.length > 1 && segments.at(-1) === "") segments.pop();
  for (const [i, segment] of segments.entries()) {
    if (segment === "**") {
      if (i !== segments.length - 1) return "has ** before its end";
    } else if (segment !== "*") {
      if (segment.includes("*")) return "has a * inside a segment";
      if (segment === "") return "has an empty segment";
      if (!PLAIN.test(segment) || isDotted(segment))
        return "has a segment that could be read another way";
    }
  }
  return null;
}

/** `.` and `..`, with or without what some servers drop after a `;`. */
function isDotted(segment: string): boolean {
  const name = segment.split(";")[0];
  return name === "." || name === "..";
}

/** `segments`, when each is one a service can only read as written; undefined otherwise. */
function readable(segments: readonly string[]): readonly string[] | undefined {
  return segments.every(
    (segment, i) =>
      (segment === "" && i > 0 && i === segments.length - 1) ||
      (segment !== "" &&
        !isDotted(segment) &&
        /^(?:[A-Za-z0-9._~!$&'()*+,;=:@-]|%[0-9A-Fa-f]{2})+$/.test(segment) &&
        // An escape may stay where it's ordinary text (%20): not a control, a percent sign, a dot, a
        // semicolon or a backslash. A slash is readingsOf's.
        !/%(?:[01][0-9a-f]|2[5e]|3b|5c|7f)/i.test(segment)),
  )
    ? segments
    : undefined;
}

/**
 * The ways a service may read `path`, as segments: one, or two when it has an escaped slash, which is
 * either text or a slash. Undefined when a reading isn't plain.
 */
function readingsOf(path: string): (readonly string[])[] | undefined {
  if (!path.startsWith("/")) return undefined;
  if (path === "/") return [[]];
  const written = readable(path.slice(1).split("/"));
  const split = readable(path.slice(1).split(/\/|%2f/i));
  return written === undefined || split === undefined
    ? undefined
    : written.length === split.length
      ? [written]
      : [written, split];
}

/** Whether `pattern` takes a path of these segments. */
function takes(pattern: string, segments: readonly string[]): boolean {
  const want = pattern === "/" ? [] : pattern.slice(1).split("/");
  const rest = want.at(-1) === "**";
  const fixed = rest ? want.slice(0, -1) : want;
  // `**` is zero or more segments, so /x/** takes /x.
  if (rest ? segments.length < fixed.length : segments.length !== want.length)
    return false;
  // A slash at the end is taken only by one written there, never by a wildcard.
  if (segments.at(-1) === "" && want.at(-1) !== "") return false;
  return fixed.every((w, i) => w === "*" || w === segments[i]);
}

const sameHeader = (a: KeyHeader, b: KeyHeader): boolean =>
  a.header === b.header && a.how === b.how;

/** Whether `request` may carry a key kept for `place`. */
function judge(place: KeyPlace, request: KeyRequest): KeyVerdict {
  if (!place.hosts.includes(request.host)) return { may: false, why: "host" };
  if (
    request.headers.length === 0 ||
    !request.headers.every((h) => place.headers.some((p) => sameHeader(p, h)))
  )
    return { may: false, why: "header" };
  if (!isMethod(request.method)) return { may: false, why: "method" };
  const { calls } = place;
  if (calls === null) return { may: true, call: null };
  const readings = readingsOf(request.path) ?? [];
  const named = readings.map((segments) =>
    calls.find((c) => c.method === request.method && takes(c.path, segments)),
  );
  const [call] = named;
  return call === undefined || named.includes(undefined)
    ? { may: false, why: "path" }
    : { may: true, call: call.name };
}

/** Whether every path `next` takes, `held` takes too. */
function covers(held: string, next: string): boolean {
  if (held === next) return true;
  const want = next === "/" ? [] : next.slice(1).split("/");
  // `*` and `**` stand for any segment, so only a wildcard takes them. `**` is zero or more, so `held`
  // has to take `next` without it too: /x/*/** doesn't cover /x/**, which takes /x.
  const open = want.at(-1) === "**";
  if (open && !held.endsWith("/**")) return false;
  return takes(held, want) && (!open || takes(held, want.slice(0, -1)));
}

/**
 * Whether `next` lets a key go only where `held` already does. A page that repeats a request, or makes
 * a key, gives the key away, so more than that takes the key again or whoever saved it.
 */
function isWithin(held: KeyPlace, next: KeyPlace): boolean {
  const { calls } = held;
  return (
    next.hosts.every((host) => held.hosts.includes(host)) &&
    next.headers.every((h) => held.headers.some((p) => sameHeader(p, h))) &&
    (calls === null ||
      (next.calls !== null &&
        next.calls.every((n) =>
          calls.some((c) => c.method === n.method && covers(c.path, n.path)),
        )))
  );
}

function readHeaders(value: unknown): readonly KeyHeader[] | string {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_KEY_HEADERS
  )
    return "headers: 1 to " + String(MAX_KEY_HEADERS);
  const out: KeyHeader[] = [];
  for (const v of value) {
    const header =
      isRecord(v) && typeof v.header === "string" ? v.header.toLowerCase() : "";
    const how = isRecord(v) ? v.how : undefined;
    if (!HEADER.test(header) || FRAMING.has(header) || !isForm(how))
      return (
        "headers: each a header's name, and how it carries the key (" +
        KEY_FORMS.join(", ") +
        ")"
      );
    if (how === "basic" && header !== "authorization")
      return "headers: basic goes in authorization";
    if (out.some((h) => sameHeader(h, { header, how })))
      return "headers: " + header + " is there twice";
    out.push({ header, how });
  }
  return out;
}

function readCalls(value: unknown): readonly KeyCall[] | null | string {
  if (value === null) return null;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_KEY_CALLS
  )
    return (
      "calls: the calls it may go with, 1 to " +
      String(MAX_KEY_CALLS) +
      ", or null for any: say which, since any is the widest"
    );
  const out: KeyCall[] = [];
  for (const v of value) {
    if (!isRecord(v)) return "calls: each a name, a method and a path";
    const { name, method, path } = v;
    if (
      typeof name !== "string" ||
      name.trim() !== name ||
      name.length === 0 ||
      name.length > MAX_KEY_CALL_NAME ||
      /\p{C}/u.test(name)
    )
      return "calls: each has a name, at most " + String(MAX_KEY_CALL_NAME);
    if (!isMethod(method))
      return "calls: each has a method, one of " + KEY_METHODS.join(", ");
    if (typeof path !== "string") return "calls: each has a path";
    const why = patternWhy(path);
    if (why !== null) return "calls: " + JSON.stringify(path) + " " + why;
    out.push({ name, method, path });
  }
  return out;
}

/** A place as someone gave it, checked and put in its one form; or the words for what's wrong with it. */
function readPlace(value: unknown): KeyPlace | string {
  if (!isRecord(value)) return "where: hosts, headers and calls";
  const { hosts } = value;
  if (
    !Array.isArray(hosts) ||
    hosts.length === 0 ||
    hosts.length > MAX_KEY_HOSTS
  )
    return "hosts: 1 to " + String(MAX_KEY_HOSTS);
  const names = new Set<string>();
  for (const given of hosts) {
    const host = readHost(given);
    if (host === undefined)
      return (
        "hosts: each a public host's whole name, such as api.example.com, " +
        "with no port, wildcard or address"
      );
    names.add(host);
  }
  const headers = readHeaders(value.headers);
  if (typeof headers === "string") return headers;
  const calls = readCalls(value.calls);
  if (typeof calls === "string") return calls;
  return { hosts: [...names].toSorted(), headers, calls };
}

/**
 * What a key's box is bound to (sealed-box.ts): the key, the hosts it was given for and where in a
 * request it goes. So a row changed to name another leaves a box that doesn't open, and a new one takes
 * the key itself again. The calls aren't in it: narrowing them is anyone's who manages the key.
 */
const boxContext = (
  keyId: string,
  place: {
    readonly hosts: KeyPlace["hosts"];
    readonly headers: KeyPlace["headers"];
  },
): string =>
  [
    "key",
    keyId,
    place.hosts.toSorted().join(","),
    place.headers
      .map((h) => h.header + ":" + h.how)
      .toSorted()
      .join(","),
  ].join(" ");

export type {
  KeyCall as Call,
  KeyForm as Form,
  KeyHeader as Header,
  KeyId as Id,
  KeyMethod as Method,
  KeyPlace as Place,
  KeyRefusal as Refusal,
  KeyRequest as Request,
  KeyVerdict as Verdict,
};
export {
  boxContext,
  formatKeyId,
  isForm,
  isWithin,
  judge,
  parseKeyId,
  readHost,
  readPlace,
};
