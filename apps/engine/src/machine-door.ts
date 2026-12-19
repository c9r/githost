// A person's way into an agent's machine (program#394, journey 1): ContainerDomain hands a sealed call on
// to githostd's machine door inside the container (crates/githostd/src/machine_door.rs), on DOOR_PORT.
// Who may reach it is decided before here, by repo (its runner-queue's machine route); this only carries
// the call through, adds the door's key, and counts a visit as work so the container isn't stopped as
// idle while someone is in it.
//
// The door's guard: a key fresh at each start of the container (GITHOSTD_DOOR_KEY, which githostd doesn't
// pass on to sessions), sent as `x-githost-door`, and any request with an `Origin` refused. The agent's
// own browser could otherwise be steered by a page to a WebSocket on 127.0.0.1, which CORS doesn't block;
// a page can't set a header on one.
//
// A shell is one WebSocket held from the browser to the door: a fixed number of calls, whatever is typed.
// The object relays it, so it knows when the visit ends.

/** The door's port in the container (machine_door.rs). */
const DOOR_PORT = 7703;
/** The header carrying the door's key. */
const DOOR_HEADER = "x-githost-door";
/** Who a machine call is by: the person auth let in, carried by repo beside its seal for the agent. */
const BY_HEADER = "x-githost-by";

/**
 * Whether a call `by` (BY_HEADER's value) may open a machine whose start opened `holds`'s own codespace
 * secrets (container-domain.ts SECRETS_OF): anyone when it holds none, else that person alone. Anything
 * unreadable either side refuses.
 */
function mayOpenHolding(holds: unknown, by: string | null): boolean {
  if (holds === undefined) return true;
  if (typeof holds !== "number" || by === null || !/^[1-9]\d*$/.test(by))
    return false;
  return Number(by) === holds;
}
/** A visit with nothing done for this long is over (the design's "10 minutes with nothing done"). */
const VISIT_IDLE_MS = 10 * 60_000;

/** What a machine call may ask of the door: its own paths, no others. */
const OPS = new Set([
  "shell",
  "tunnel",
  "ls",
  "file",
  "tar",
  "lately",
  "health",
]);
type MachineOp =
  | "shell"
  | "tunnel"
  | "ls"
  | "file"
  | "tar"
  | "lately"
  | "health";

const isMachineOp = (v: string): v is MachineOp => OPS.has(v);

/** The method each op takes: `file` both reads and writes. */
function allowed(op: MachineOp, method: string): boolean {
  if (op === "file") return method === "GET" || method === "PUT";
  return method === "GET";
}

/** A fresh door key: 256 bits, hex. */
function newDoorKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Relays a shell's socket from the door (machine-shell.ts, which only a Worker compiles): the answer to give
 * the caller, `touch` on each keystroke and `ended` once when either end closes.
 */
type ShellPipe = (
  door: unknown,
  on: { readonly touch: () => void; readonly ended: () => void },
) => Response;

/** What a relay uses of the container's port: workers-types' `Fetcher` from `getTcpPort`. */
interface DoorPort {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

/** The query a machine call may pass to the door: only these names, each once. */
const PASSED = ["path", "offset", "length", "within", "cols", "rows"];

function doorUrl(op: MachineOp, search: URLSearchParams): string {
  const out = new URLSearchParams();
  for (const name of PASSED) {
    const value = search.get(name);
    if (value !== null) out.set(name, value.slice(0, 4096));
  }
  const q = out.toString();
  return "http://door/" + op + (q === "" ? "" : "?" + q);
}

/** The visits under way in this object: open shells, and when anything was last done. */
class Visits {
  #shells = 0;
  #lastAt = 0;

  touch(now: number): void {
    this.#lastAt = now;
  }

  opened(now: number): void {
    this.#shells += 1;
    this.#lastAt = now;
  }

  closed(now: number): void {
    this.#shells = Math.max(0, this.#shells - 1);
    this.#lastAt = now;
  }

  /** Whether someone is in the machine: a shell open, or something done lately. */
  under(now: number): boolean {
    return this.#shells > 0 || now - this.#lastAt < VISIT_IDLE_MS;
  }
}

/**
 * Carry one call to the door. A shell is relayed by `pipe` through a pair this object holds, so the visit's
 * end is seen; everything else is passed through as it comes, body streamed both ways.
 */
async function relay(
  port: DoorPort,
  key: string,
  op: MachineOp,
  request: Request,
  visits: Visits,
  now: () => number,
  pipe: ShellPipe,
): Promise<Response> {
  const url = doorUrl(op, new URL(request.url).searchParams);
  const headers = new Headers({ [DOOR_HEADER]: key });
  visits.touch(now());
  if (op === "shell" || op === "tunnel") {
    headers.set("Upgrade", "websocket");
    const res = await port.fetch(url, { headers });
    const door: unknown = Reflect.get(res, "webSocket");
    if (res.status !== 101 || door === null || door === undefined) {
      return new Response(await res.text(), {
        status: res.status === 101 ? 502 : res.status,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    visits.opened(now());
    return pipe(door, {
      touch: () => visits.touch(now()),
      ended: () => visits.closed(now()),
    });
  }
  // `content-digest` both ways: the door keeps nothing damaged on its way in, and the page checks
  // what it reads.
  for (const name of [
    "content-type",
    "content-length",
    "content-digest",
    "if-none-match",
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const res = await port.fetch(url, {
    method: request.method,
    headers,
    ...(request.method === "PUT" ? { body: request.body } : {}),
  });
  // Only what the page needs of the door's answer: never anything it sets for itself.
  const out = new Headers();
  for (const name of [
    "content-type",
    "content-length",
    "content-digest",
    "x-size",
    "x-mtime",
    "x-truncated",
  ]) {
    const value = res.headers.get(name);
    if (value !== null) out.set(name, value);
  }
  return new Response(res.body, { status: res.status, headers: out });
}

export {
  BY_HEADER,
  mayOpenHolding,
  DOOR_HEADER,
  DOOR_PORT,
  VISIT_IDLE_MS,
  Visits,
  allowed,
  doorUrl,
  isMachineOp,
  newDoorKey,
  relay,
  type DoorPort,
  type MachineOp,
  type ShellPipe,
};
