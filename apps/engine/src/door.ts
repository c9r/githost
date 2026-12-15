// The door: how a call leaves carrying something its caller mustn't hold (program
// projects/runner/notebooks/hosted.md; projects/product/secrets.md). Who is calling, and what they may
// add, is settled before here. This knows nothing of containers, so anything that sends calls on for
// code it doesn't trust can use it.
//
// What it holds to, each the answer to a way a key gets out:
// - the place is one exact origin, with the methods and paths there, and nothing else;
// - only headers on the list go on, so a credential of the caller's own is dropped, not sent beside ours;
// - what's added goes in one header, never wherever a stand-in happens to appear;
// - a redirect is handed back, never followed with the key;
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
}

type DoorSend = (request: Request) => Promise<Response>;

/** Whether the place takes `method` on `path`. The path is a parsed URL's, its dots resolved. */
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

/** Send `request` on to the place with what's added, streamed both ways. One subrequest. */
async function passOn(
  place: DoorPlace,
  request: Request,
  call: DoorCall,
  send: DoorSend,
): Promise<Response> {
  if (!allows(place, request.method, call.path)) {
    await request.body?.cancel();
    throw new HttpError({
      status: 403,
      type: "not-allowed",
      message: "This call isn't one that may go there",
    });
  }
  const response = await send(
    new Request(new URL(call.path + call.search, place.origin), {
      method: request.method,
      headers: headersOf(place, request, call.add),
      body: request.body,
      redirect: "manual",
    }),
  );
  console.log(
    JSON.stringify({
      event: "door",
      who: call.who,
      host: new URL(place.origin).host,
      using: call.using,
      status: response.status,
    }),
  );
  return response;
}

export type { DoorCall as Call, DoorPlace as Place, DoorSend as Send };
export { allows, passOn };
