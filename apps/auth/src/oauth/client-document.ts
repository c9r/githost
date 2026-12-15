// An OAuth client, as githost knows one: only by its client ID metadata document. `client_id` is the
// https URL of a JSON document naming the client and its redirect URIs; there's no registration
// endpoint. The document is a stranger's, fetched from a URL a stranger names, so the fetch is one
// request (no redirects followed, 16 KiB, 5 s), to a public address only, and cached per isolate.
// Ported from the gateway's oauth/oauth.ts and hooks/target.ts.

/** A client document's most bytes, and how long a fetch of one may take. */
const DOC_MAX = 16 * 1024;
const DOC_TIMEOUT_MS = 5_000;
/** How long a fetched client document is reused, per isolate. */
const DOC_CACHE_MS = 5 * 60_000;

/** The client a metadata document describes, as githost uses it. */
interface OAuthClient {
  readonly id: string;
  readonly name: string;
  readonly redirectUris: readonly string[];
}

const cache = new Map<string, { at: number; client: OAuthClient }>();

const loopbackHost = (host: string): boolean =>
  host === "localhost" || host === "127.0.0.1" || host === "[::1]";

function ipv4Private(a: number, b: number, c: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b < 128) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

/** Non-public IPv6, from the URL parser's canonical form (lowercase, `::` compressed). */
function ipv6Private(h: string): boolean {
  if (h === "::" || h === "::1") return true;
  if (
    h.startsWith("::ffff:") ||
    h.startsWith("64:ff9b:") ||
    h.startsWith("2002:")
  )
    return true;
  const head = h.split(":")[0];
  const first = parseInt(head === undefined || head === "" ? "0" : head, 16);
  return (
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xff00) === 0xff00 ||
    h.startsWith("::") ||
    first === 0x100 ||
    (first === 0x2001 && h.startsWith("2001:db8:"))
  );
}

/**
 * Why `url` isn't a public address, or null. URL parsing has already turned decimal, octal and hex
 * IPv4 forms into dotted quads. A name that resolves to a private address isn't caught here; on
 * Cloudflare, fetch() can't reach private addresses at all.
 */
function publicRefusal(url: URL): string | null {
  const host = url.hostname.replace(/\.$/, "");
  if (host.startsWith("["))
    return ipv6Private(host.slice(1, -1)) ? "is not a public address" : null;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4 !== null) {
    const [, a, b, c] = v4;
    if (a === undefined || b === undefined || c === undefined)
      return "is not a public address";
    return ipv4Private(Number(a), Number(b), Number(c))
      ? "is not a public address"
      : null;
  }
  if (!host.includes(".")) return "must be a fully qualified name";
  if (/(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/.test(host))
    return "is not a public name";
  return null;
}

/** Why `clientId` can't name a client document, or undefined. */
function clientIdRefusal(clientId: string): string | undefined {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return "client_id must be the URL of the client's metadata document";
  }
  if (url.protocol !== "https:") return "client_id must be an https URL";
  if (url.hash !== "" || url.username !== "" || url.password !== "")
    return "client_id must have no fragment or credentials";
  if (
    url.pathname === "/" ||
    url.pathname.split("/").some((s) => s === "." || s === "..")
  )
    return "client_id must have a path, with no dot segments";
  const refused = publicRefusal(url);
  return refused === null ? undefined : "client_id " + refused;
}

/**
 * A redirect githost will send a browser to: https, or http on a loopback host (a native app's local
 * listener, RFC 8252 §7.3), with no fragment and no credentials. Never `javascript:`, `data:` or an
 * app's own scheme.
 */
function usableRedirect(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash !== "" || url.username !== "" || url.password !== "")
    return false;
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && loopbackHost(url.hostname))
  );
}

/** `redirect` is one the client listed: exactly, or a loopback one with any port (RFC 8252 §7.3). */
function redirectListed(client: OAuthClient, redirect: string): boolean {
  if (client.redirectUris.includes(redirect)) return true;
  let r: URL;
  try {
    r = new URL(redirect);
  } catch {
    return false;
  }
  if (r.protocol !== "http:" || !loopbackHost(r.hostname)) return false;
  return client.redirectUris.some((listed) => {
    try {
      const u = new URL(listed);
      return (
        u.protocol === "http:" &&
        u.hostname === r.hostname &&
        u.pathname === r.pathname &&
        u.search === r.search
      );
    } catch {
      return false;
    }
  });
}

/**
 * A name from a stranger's document, safe to show: every run of whitespace, control, separator or
 * format character (bidi overrides, zero-width joiners) becomes one space; trimmed; at most 100
 * characters as people see them.
 */
function displayName(raw: string): string {
  const flat = raw.replace(/[\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  let out = "";
  let n = 0;
  for (const { segment } of new Intl.Segmenter().segment(flat)) {
    if (n === 100) break;
    out += segment;
    n++;
  }
  return out.trim();
}

/** At most DOC_MAX bytes of a response's body; undefined when it's longer. */
async function capped(response: Response): Promise<string | undefined> {
  if (response.body === null) return "";
  // A fetched body's chunks are bytes; the Workers types leave them untyped.
  const reader: ReadableStreamDefaultReader<Uint8Array> =
    response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value;
    size += chunk.byteLength;
    if (size > DOC_MAX) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(chunk);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** The client a metadata document describes (one fetch, cached per isolate), or why it can't be used. */
async function clientOf(
  clientId: string,
  now: number,
): Promise<OAuthClient | string> {
  const refused = clientIdRefusal(clientId);
  if (refused !== undefined) return refused;
  const cached = cache.get(clientId);
  if (cached !== undefined && now - cached.at < DOC_CACHE_MS)
    return cached.client;
  let response: Response;
  try {
    response = await fetch(clientId, {
      redirect: "manual",
      signal: AbortSignal.timeout(DOC_TIMEOUT_MS),
      headers: { Accept: "application/json" },
    });
  } catch {
    return "the client's metadata document couldn't be fetched";
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    return "the client's metadata document answered " + String(response.status);
  }
  const body = await capped(response);
  if (body === undefined)
    return "the client's metadata document is over 16 KiB";
  let doc: unknown;
  try {
    doc = JSON.parse(body);
  } catch {
    return "the client's metadata document isn't JSON";
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc))
    return "the client's metadata document isn't a JSON object";
  const field = (key: string): unknown => Reflect.get(doc, key);
  if (field("client_id") !== clientId)
    return "the client's metadata document names another client_id";
  const uris = field("redirect_uris");
  if (!Array.isArray(uris) || uris.length === 0)
    return "the client's metadata document lists no redirect_uris";
  const listed: unknown[] = uris;
  const usable = listed.flatMap((u) =>
    typeof u === "string" && usableRedirect(u) ? [u] : [],
  );
  if (usable.length === 0)
    return "the client's metadata document lists no https (or loopback http) redirect_uris";
  const method = field("token_endpoint_auth_method");
  if (method !== undefined && method !== "none")
    return "githost accepts public clients only (token_endpoint_auth_method none)";
  const named = field("client_name");
  const name =
    typeof named === "string" && displayName(named) !== ""
      ? displayName(named)
      : new URL(clientId).host;
  const client: OAuthClient = { id: clientId, name, redirectUris: usable };
  cache.set(clientId, { at: now, client });
  return client;
}

export type { OAuthClient };
export { clientOf, displayName, publicRefusal, redirectListed, usableRedirect };
