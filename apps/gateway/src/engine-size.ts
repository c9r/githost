// The engine's size, by the repository's object count and pack bytes (ARCHITECTURE.md "Engine sizing
// and the awake set"; program projects/platform/notebooks/engine-ceiling.md). A push's memory is
// about 100 MiB plus 200 bytes an object it indexes, and serving barely depends on the count; the
// disk holds the packs and a merge's output beside them. So at each container start the repository's
// size picks the instance type: the smallest class whose limits hold both. An empty repository, or
// one whose size isn't known yet, starts as the largest, so the first push of an imported project,
// the common way a big repository arrives, always fits.
//
// The size reaches the engine's Durable Object on the calls that know it (receive-pack and the
// repack: `x-githost-objects` and `x-githost-bytes`, the live packs'), and the Engine DO keeps the
// largest it has been told. (A repository that shrinks keeps its class; that only costs memory.)
// Every call it forwards says the running class's object limit (`x-githost-max-objects`). A push
// that would take the repository past it is refused before it's indexed, in git's own terms, and
// the engine answers `x-githost-needs-objects`: the Engine DO keeps that count and stops the
// container, so the next call, the client's "push again", starts the class that holds it. Bytes
// need no refusal: a push is at most MAX_REQUEST_BODY (100 MB), and each class's byte limit leaves
// its disk room for that and for a merge as large as the packs; the next start picks the larger
// class.
//
// Locally there is no Engine DO: engineFetch keeps the same size per repository in memory and sends
// the same limit, so the refusal and the retry can be tested end to end (ENGINE_CLASS_OBJECTS).

/** The repository's object count, on calls that know it. */
export const OBJECTS = "x-githost-objects";
/** The repository's pack bytes, on calls that know them. */
export const BYTES = "x-githost-bytes";
/** The running class's limit, on every call the engine gets (absent: no limit). */
export const MAX_OBJECTS = "x-githost-max-objects";
/** On a refused push: the count the repository needs a class for. */
export const NEEDS_OBJECTS = "x-githost-needs-objects";

export type EngineClass = {
  /** The Container instance type. */
  instance: "basic" | "standard-1" | "standard-2";
  /** The most objects it holds; null for the largest, which holds any. */
  maxObjects: number | null;
  /** The most pack bytes its disk holds with room for a push and a merge; null for the largest. */
  maxBytes: number | null;
  /** Its memory in bytes. */
  memory: number;
};

/** What the Engine DO knows of a repository: its object count and pack bytes, when told. */
export type EngineSize = {
  objects?: number | undefined;
  bytes?: number | undefined;
};

/**
 * The classes, smallest first. Object limits from the measured push memory (100 MiB + 200 B an
 * object): basic (1 GiB) under 2M objects, about 0.5 GiB; standard-1 (4 GiB) under 12M, about
 * 2.5 GiB. Byte limits from the disk (packs, a merge's output as large again, and a 100 MB push):
 * basic's 4 GB holds 1.5 GB of packs, standard-1's 8 GB holds 3.5 GB.
 */
export const ENGINE_CLASSES: readonly EngineClass[] = [
  {
    instance: "basic",
    maxObjects: 2_000_000,
    maxBytes: 1_500_000_000,
    memory: 2 ** 30,
  },
  {
    instance: "standard-1",
    maxObjects: 12_000_000,
    maxBytes: 3_500_000_000,
    memory: 4 * 2 ** 30,
  },
  {
    instance: "standard-2",
    maxObjects: null,
    maxBytes: null,
    memory: 6 * 2 ** 30,
  },
];

/**
 * The classes for `env`: `ENGINE_CLASS_OBJECTS` ("<basic limit>,<standard-1 limit>", for tests and
 * operators) replaces the two object limits; anything else is ignored.
 */
export function engineClasses(env: object): readonly EngineClass[] {
  const v = (env as { ENGINE_CLASS_OBJECTS?: string }).ENGINE_CLASS_OBJECTS;
  const [a, b] = (v ?? "").split(",").map(Number);
  if (
    a === undefined ||
    b === undefined ||
    !Number.isSafeInteger(a) ||
    !Number.isSafeInteger(b) ||
    a <= 0 ||
    b <= a
  )
    return ENGINE_CLASSES;
  return ENGINE_CLASSES.map((c, i) => ({
    ...c,
    maxObjects: [a, b][i] ?? null,
  }));
}

/**
 * The class for a repository of `size`: the smallest whose limits hold it; the largest when it's
 * empty or its object count unknown.
 */
export function classFor(
  size: EngineSize,
  classes: readonly EngineClass[],
): EngineClass {
  const largest = classes[classes.length - 1] ?? {
    instance: "standard-2",
    maxObjects: null,
    maxBytes: null,
    memory: 6 * 2 ** 30,
  };
  const { objects, bytes = 0 } = size;
  if (objects === undefined || !(objects > 0)) return largest;
  return (
    classes.find(
      (c) =>
        (c.maxObjects === null || objects <= c.maxObjects) &&
        (c.maxBytes === null || bytes <= c.maxBytes),
    ) ?? largest
  );
}

/** A count from a header: a non-negative integer, else undefined. */
export function countOf(v: string | null): number | undefined {
  if (v === null) return undefined;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** `headers` with the class's limit set (or removed for the largest). */
export function withLimit(
  headers: HeadersInit | undefined,
  c: EngineClass,
): Headers {
  const h = new Headers(headers);
  if (c.maxObjects === null) h.delete(MAX_OBJECTS);
  else h.set(MAX_OBJECTS, String(c.maxObjects));
  return h;
}

/**
 * `known` grown by what a request says (`x-githost-objects`, `x-githost-bytes`): each only grows, so
 * the retry of a refused push, which says the count from before it, doesn't start the small class
 * again and get refused again.
 */
export function grown(known: EngineSize, headers: Headers): EngineSize {
  const max = (a: number | undefined, b: number | undefined) =>
    a === undefined ? b : b === undefined ? a : Math.max(a, b);
  return {
    objects: max(known.objects, countOf(headers.get(OBJECTS))),
    bytes: max(known.bytes, countOf(headers.get(BYTES))),
  };
}

/** Local stand-in for the Engine DO's size: per repository, per isolate. */
const localSizes = new Map<string, EngineSize>();

/**
 * engineFetch without an Engine DO (local development and tests): the same count and limit, with
 * a refusal's count kept for the next call, as the Engine DO does across a container restart.
 */
export async function localSized(
  env: object,
  repo: string,
  url: string,
  init: RequestInit | undefined,
  send: (url: string, init: RequestInit) => Promise<Response>,
): Promise<Response> {
  const size = grown(localSizes.get(repo) ?? {}, new Headers(init?.headers));
  localSizes.set(repo, size);
  const cls = classFor(size, engineClasses(env));
  const res = await send(url, {
    ...init,
    headers: withLimit(init?.headers, cls),
  });
  const needs = countOf(res.headers.get(NEEDS_OBJECTS));
  if (needs !== undefined)
    localSizes.set(repo, {
      ...size,
      objects: Math.max(needs, size.objects ?? 0),
    });
  return res;
}

/**
 * Push bytes an engine takes in before it is restarted: half its memory. On macOS the engine's
 * anonymous memory grew by about a pack's size per push and stayed (program notebook
 * engine-ceiling.md, "Unexplained: anonymous memory that stays"), so a run of big pushes inside one
 * idle window could exhaust a basic engine. Until the first deploy's RssAnon check says whether
 * Linux keeps it too, the Engine DO restarts an engine past this, between requests.
 */
export function restartAfter(c: EngineClass): number {
  return c.memory / 2;
}

/**
 * When an engine may be stopped: the Engine DO's requests in flight, a response's body counting
 * until it has been read or cancelled, and a stop asked for while any is open waits for the last.
 */
export class Quiesce {
  private open = 0;
  private wanted = false;

  /** A request starts. */
  begin(): void {
    this.open++;
  }

  /** Ask for a stop: true when it can happen now, else it happens when the last request ends. */
  want(): boolean {
    if (this.open === 0) return true;
    this.wanted = true;
    return false;
  }

  /** Forget a wanted stop (it happened). */
  reset(): void {
    this.wanted = false;
  }

  /** A request ended: true when a stop was waiting for it. */
  end(): boolean {
    this.open = Math.max(0, this.open - 1);
    if (this.open > 0 || !this.wanted) return false;
    this.wanted = false;
    return true;
  }
}

/**
 * `body` passed through unchanged, natively (its length kept when `length` is known), with `done`
 * called once when it has been read to the end, failed or been cancelled. A cancel is noticed at
 * the source's next chunk, so a source that stalls never calls it: the Engine DO's stop has a
 * deadline for that.
 */
export function untilRead(
  body: ReadableStream,
  length: number | undefined,
  done: () => void,
): ReadableStream<Uint8Array> {
  const { readable, writable } =
    length !== undefined
      ? new FixedLengthStream(length)
      : new IdentityTransformStream();
  void body.pipeTo(writable).then(done, done);
  return readable;
}

/** `body` with each chunk's size told to `add` as it passes. */
export function counting(
  body: ReadableStream,
  add: (n: number) => void,
): ReadableStream<Uint8Array> {
  // Request and Response bodies are byte streams, though typed ReadableStream<any>.
  return (body as ReadableStream<Uint8Array>).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, c) {
        add(chunk.byteLength);
        c.enqueue(chunk);
      },
    }),
  );
}
