// The door: how a call leaves carrying something its caller mustn't hold (program
// projects/runner/notebooks/hosted.md; projects/product/secrets.md). Who is calling, and what they may
// add, is settled before here. This knows nothing of containers, so anything that sends calls on for
// code it doesn't trust can use it.
//
// What it holds to, each the answer to a way a key gets out:
// - the place is one exact origin, with the methods and paths there, and nothing else;
// - only headers on the list go on, so a credential of the caller's own is dropped, not sent beside ours;
// - what's added goes in one header, never wherever a stand-in happens to appear;
// - what's sent is what was checked: a path that would be read another way is refused, not tidied;
// - a redirect is handed back, never followed with the key;
// - the key is taken out of the answer. That's a second layer and no promise: a service that repeats a
//   request can encode it, which is why the paths are named;
// - the record keeps who, where and what was used, never the address or the value.
import { HttpError } from "@githost/lib/http-error";

/** One place a call may go, and what of it goes. */
interface DoorPlace {
  /** An origin, exactly: never from the request. */
  readonly origin: string;
  /** Each call allowed there: its method, and its whole path. */
  readonly calls: readonly (readonly [method: string, path: RegExp])[];
  /** Request headers passed on, lowercase; one ending in "-" is a prefix. */
  readonly headers: readonly string[];
}

/** A call on its way out. */
interface DoorCall {
  /** For the record: whose call it is. */
  readonly who: string;
  /** The path and query at the place. */
  readonly path: string;
  readonly search: string;
  /** What's added, by header: the credential, and what goes with it. */
  readonly add: Readonly<Record<string, string>>;
  /** For the record: what `add` is ("claude-key"), never its value. */
  readonly using: string;
  /** Values taken out of the answer: the key, where the caller mustn't see it. */
  readonly hide: readonly string[];
}

type DoorSend = (request: Request) => Promise<Response>;

/** Whether the place takes `method` on `path`. */
function allows(place: DoorPlace, method: string, path: string): boolean {
  return place.calls.some(([m, p]) => m === method && p.test(path));
}

/** `request`'s headers the place takes, with what's added over them. */
function headersOf(
  place: DoorPlace,
  request: Request,
  add: DoorCall["add"],
): Headers {
  const out = new Headers();
  for (const [name, value] of request.headers)
    if (
      place.headers.some((h) =>
        h.endsWith("-") ? name.startsWith(h) : name === h,
      )
    )
      out.set(name, value);
  for (const [name, value] of Object.entries(add)) out.set(name, value);
  return out;
}

/** The address at the place, exactly `path` there; undefined when a URL would read it another way. */
function addressOf(
  place: DoorPlace,
  path: string,
  search: string,
): URL | undefined {
  const url = new URL(place.origin);
  url.pathname = path;
  url.search = search;
  return url.origin === new URL(place.origin).origin && url.pathname === path
    ? url
    : undefined;
}

const HIDDEN = new TextEncoder().encode("[hidden]");

/** Where `secret` starts in `bytes` at or after `from`, or where a start of it runs off the end. */
function findIn(bytes: Uint8Array, secret: Uint8Array, from: number): number {
  for (
    let at = bytes.indexOf(secret[0] ?? -1, from);
    at !== -1;
    at = bytes.indexOf(secret[0] ?? -1, at + 1)
  ) {
    const span = Math.min(secret.length, bytes.length - at);
    let same = 1;
    while (same < span && bytes[at + same] === secret[same]) same++;
    if (same === span) return at;
  }
  return -1;
}

/**
 * `secret` taken out of a stream as it passes. Only bytes that may be the start of it wait for the next
 * chunk, so an answer that streams still arrives as it's written.
 */
function without(secret: string): TransformStream {
  const key = new TextEncoder().encode(secret);
  let held = new Uint8Array(0);
  return new TransformStream({
    transform(chunk: Uint8Array, out) {
      const bytes = new Uint8Array(held.length + chunk.length);
      bytes.set(held);
      bytes.set(chunk, held.length);
      let from = 0;
      for (;;) {
        const at = findIn(bytes, key, from);
        const end = at === -1 ? bytes.length : at;
        if (end > from) out.enqueue(bytes.slice(from, end));
        if (at === -1 || at + key.length > bytes.length) {
          held = bytes.slice(end);
          return;
        }
        out.enqueue(HIDDEN);
        from = at + key.length;
      }
    },
    flush(out) {
      if (held.length > 0) out.enqueue(held);
    },
  });
}

/** `response` with each of `hide` taken out of its headers and body. */
function hiding(response: Response, hide: readonly string[]): Response {
  if (hide.length === 0) return response;
  const headers = new Headers();
  for (const [name, value] of response.headers)
    headers.append(
      name,
      hide.reduce((text, secret) => text.replaceAll(secret, "[hidden]"), value),
    );
  // The body's length may change, and it's read decoded.
  headers.delete("content-length");
  headers.delete("content-encoding");
  let { body } = response;
  if (body !== null)
    for (const secret of hide) body = body.pipeThrough(without(secret));
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Send `request` on to the place with what's added, streamed both ways. One subrequest. */
async function passOn(
  place: DoorPlace,
  request: Request,
  call: DoorCall,
  send: DoorSend,
): Promise<Response> {
  const address = addressOf(place, call.path, call.search);
  if (address === undefined || !allows(place, request.method, call.path)) {
    await request.body?.cancel();
    throw new HttpError({
      status: 403,
      type: "not-allowed",
      message: "This call isn't one that may go there",
    });
  }
  const headers = headersOf(place, request, call.add);
  // Asked for plain, so what's hidden can be found.
  if (call.hide.length > 0) headers.set("accept-encoding", "identity");
  const response = await send(
    new Request(address, {
      method: request.method,
      headers,
      body: request.body,
      redirect: "manual",
    }),
  );
  console.log(
    JSON.stringify({
      event: "door",
      who: call.who,
      host: address.host,
      using: call.using,
      status: response.status,
    }),
  );
  return hiding(response, call.hide);
}

export type { DoorCall as Call, DoorPlace as Place, DoorSend as Send };
export { allows, passOn };
