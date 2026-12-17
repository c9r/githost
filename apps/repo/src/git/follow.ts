// A clone's pack, followed from R2 (program clone-via-r2.md). The engine builds the pack into a
// flight and stores it in parts at `flights/<repo>/<hash>/<n>`; this reads them in order and
// relays their bytes, so nothing a client reads passes through a Durable Object, and a reset of
// one (a deploy, a stop) cuts nothing.
//
// What passes through the Durable Object is the follow: the engine's events, which part is stored
// and when the pack ended, a few hundred bytes a minute. A follow cut, or silent past
// FOLLOW_SILENCE_MS, is opened again from the first part not yet seen stored, at most
// FOLLOW_REOPENS times. An engine that no longer knows the flight is asked no more: R2 is, part by
// part, with each part's own GET, and at most PART_LOOKS GETs of a part not there yet.
//
// Bounded by construction (tests/api/budget.ts): per clone, 1 + FOLLOW_REOPENS follow calls, one
// GET per part (at most PARTS_MAX), and at most PART_LOOKS GETs that find nothing, however large the
// pack or long the build. A part read is streamed, never held: the memory is one part's stream
// being relayed and the next one's opened.
//
// Every fault ends the stream in an error, which git's Worker says on band 3 ("cut short; fetch
// again"): a part missing, a length other than planned, a total or trailer that doesn't add up, a
// failed build, the follow lost, or past FOLLOW_CAP_MS waiting on the build. Never a short pack that looks whole.
import type {
  R2Bucket,
  R2ObjectBody,
  ReadableStream as CfReadableStream,
} from "@cloudflare/workers-types";
import { flightPartSize, type FlightPlan } from "@githost/engine/contract";
import {
  FOLLOW_CAP_MS,
  FOLLOW_OPENS,
  FOLLOW_STALL_MS,
  PART_LOOKS,
  PARTS_MAX,
} from "@githost/engine/flights";
import { Lines } from "./git-lines.ts";

/** How many times a cut follow is opened again: every open but the first. */
const FOLLOW_REOPENS = FOLLOW_OPENS - 1;

/** Silence that counts as a cut: the engine says something every 5 s, if only `{}`. */
export const FOLLOW_SILENCE_MS = 20_000;

/** Between GETs that found nothing, once the engine forgot the flight. */
export const LAST_RESORT_EVERY_MS = 3_000;

/** A follow's longest line: an inline pack (at most part 0, 1 MiB) in base64, and its words. */
const FOLLOW_LINE_BYTES = 2 << 20;

/** A pack's trailer: the SHA-1 of what came before it. */
const TRAILER_BYTES = 20;

/** A clone's flight's parts: `flights/<repo>/<hash>`, the engine's FLIGHT_PATH. */
export function flightPrefix(repo: string, hash: string): string {
  return `flights/${repo}/${hash}`;
}

/**
 * Part n's R2 key: a flight's parts lie under its own `flights/` prefix; a cover's are lasting pack
 * objects, under `packs/` as every stored pack is (packstore.ts packKey, concat's readStored).
 */
export function partKey(prefix: string, n: number | "end"): string {
  return prefix.startsWith("flights/")
    ? `${prefix}/${String(n)}`
    : `packs/${prefix}/${String(n)}`;
}

/** The two shapes a follow's parts may have, each under `repo`'s own name. */
const FLIGHT_HASH = /^[0-9a-f]{64}$/;
const COVER_NAME =
  /^cover-[0-9]+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Whether `prefix` names parts of `repo`'s own: its flight's, `flights/<repo>/<64 hex>`, or a
 * cover's, `<repo>/cover-<ms>-<uuid>`. An authority boundary: a follow reads only what this says.
 */
export function ownPrefix(repo: string, prefix: string): boolean {
  const flight = `flights/${repo}/`;
  if (prefix.startsWith(flight))
    return FLIGHT_HASH.test(prefix.slice(flight.length));
  const cover = `${repo}/`;
  return (
    prefix.startsWith(cover) && COVER_NAME.test(prefix.slice(cover.length))
  );
}

/** Why a followed pack was cut short: said to git on band 3. */
export class FollowError extends Error {}

/**
 * A cover's follow that ended before its pack began (`once`): the engine never knew its flight, or
 * its build failed or was cut before a byte. Nothing of the pack was said, so RepoService plans the
 * clone again (git-service.ts), as it did before covers were followed, rather than cut it.
 */
export class NotFollowed extends Error {}

export interface Follow {
  /** The packs bucket: parts are read from it, nothing written. */
  bucket: Pick<R2Bucket, "get">;
  /** The repository's storage key (`r7`): whose objects the follow may read, and nothing else. */
  repo: string;
  /**
   * Where the pack's parts are, `<prefix>/<n>`: a clone's flight, `flights/<repo>/<hash>`
   * (flightPrefix), or a cover built as one, `<repo>/cover-<ms>-<uuid>` (cover-flight.md). Checked
   * as the repository's own before any read (ownPrefix): a wait line can't point a follow elsewhere.
   */
  prefix: string;
  plan: FlightPlan;
  /** Open the follow from part `from`: the engine's NDJSON events, or "unknown". */
  open: (from: number) => Promise<CfReadableStream<Uint8Array> | "unknown">;
  /**
   * A cover's follow (cover-flight.md): an engine that still doesn't know the flight after one open
   * (it waits COVER_FOLLOW_WAIT for it) isn't asked again, and anything that ends the follow before
   * the pack's first byte is NotFollowed (followAnswer), so the clone is planned again.
   */
  once?: true;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

/** The followed pack's raw bytes, as a stream: an error in it is a cut. */
export function followPack(f: Follow): ReadableStream<Uint8Array> {
  const parts = follow(f);
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        try {
          for (;;) {
            const r = await parts.next();
            if (r.done === true) return c.close();
            if (r.value instanceof Uint8Array) return c.enqueue(r.value);
          }
        } catch (e) {
          c.error(e);
        }
      },
      async cancel() {
        await parts.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

/** How a follow's answer frames what isn't the pack: git's Worker reads them as lines. */
export interface Framing {
  /** A progress line, which git's Worker gives git on band 2 (none to a client that asked for none). */
  progress: (text: string) => Uint8Array;
  /** The line after which every byte is the pack's. */
  pack: Uint8Array;
  /**
   * Say, before the pack line, how long after this answer began its first byte left: the time the
   * engine's own line (in its head, main.rs `fly`) can't know, since the pack is followed here.
   */
  timed?: boolean | undefined;
}

/**
 * The follow as the answer's tail: while the engine is still counting, git's own "Counting
 * objects: n" (most of a large clone's wait, eng-flight /3), then the pack line and the pack's raw
 * bytes. An error in it is a cut, said on band 3.
 */
export function followAnswer(
  f: Follow,
  framing: Framing,
): ReadableStream<Uint8Array> {
  const parts = follow(f);
  const clock = f.now ?? Date.now;
  const began = clock();
  /** The last count said, so `done` closes the line git keeps rewriting; undefined while none was. */
  let said: number | undefined;
  let packed = false;
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        try {
          const r = await parts.next();
          if (r.done === true) {
            if (!packed) c.enqueue(framing.pack);
            return c.close();
          }
          if (!(r.value instanceof Uint8Array)) {
            // Nothing new for KEEPALIVE_MS. Before the engine has counted anything (a cover or a
            // pack still in its gate, or counting a large repository's first commits), git hears
            // how long it has waited, as git-routes' own wait lines tick; once it counts, the count
            // says it's alive, and git's Worker gives an empty line as a keepalive.
            if ("alive" in r.value)
              return c.enqueue(
                framing.progress(
                  said === undefined && !packed
                    ? `githost: waiting for the pack to be built, ${String(Math.round((clock() - began) / 1000))} s so far\r`
                    : "",
                ),
              );
            if ("filling" in r.value) {
              const f = r.value.filling;
              return c.enqueue(
                framing.progress(
                  `githost: filling the cache: ${String(f.packs)} of ${String(f.of)} packs, ${mib(f.bytes)}\r`,
                ),
              );
            }
            said = r.value.counted;
            return c.enqueue(
              framing.progress(`Counting objects: ${String(said)}\r`),
            );
          }
          if (!packed) {
            packed = true;
            if (said !== undefined)
              c.enqueue(
                framing.progress(`Counting objects: ${String(said)}, done.\n`),
              );
            if (framing.timed === true)
              c.enqueue(
                framing.progress(
                  `githost: first pack byte ${((clock() - began) / 1000).toFixed(1)} s after the engine's answer\n`,
                ),
              );
            c.enqueue(framing.pack);
          }
          c.enqueue(r.value);
        } catch (e) {
          // A cover's follow that ended before its pack: nothing said that a new plan can't follow.
          if (f.once === true && !packed)
            return c.error(
              e instanceof NotFollowed
                ? e
                : new NotFollowed(e instanceof Error ? e.message : String(e), {
                    cause: e,
                  }),
            );
          // In pack mode before the error, so git's Worker says it on band 3 whatever it does with a
          // line that breaks.
          if (!packed) {
            packed = true;
            c.enqueue(framing.pack);
          }
          c.error(e);
        }
      },
      async cancel() {
        await parts.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

/** The engine's count of the objects going into the pack, while it has written none of it. */
interface Counted {
  counted: number;
}

/** Nothing new, said so a hop between doesn't take the answer for idle: before the pack only. */
interface Alive {
  alive: true;
}

/** The engine filling its cache before the build (flight.rs `Filling`): packs of all, bytes so far. */
interface Filling {
  filling: { packs: number; of: number; bytes: number };
}

/**
 * How often a follow with nothing to say says so, before the pack's first byte. The engine writes a
 * line about every second, so this is ~5 s while it lives; one gone quiet is cut at FOLLOW_SILENCE_MS
 * and reopened. What git hears is git's Worker's own: a keepalive after its own KEEPALIVE_MS of
 * nothing from repo, before the pack and between its parts alike. This keeps repo's hop to it busy.
 */
export const KEEPALIVE_MS = 5_000;

/** How much of a part is left to relay when the next part's GET starts. */
export const PREFETCH_BYTES = 8 * 1024 * 1024;

interface End {
  total: number;
  trailer: string;
  parts: number;
}

type Event =
  | { kind: "stored"; n: number }
  | { kind: "end"; end: End }
  | { kind: "inline"; bytes: Uint8Array; end: End }
  | { kind: "counted"; n: number }
  | { kind: "filling"; packs: number; of: number; bytes: number }
  /** Any other progress (admitted, written): the build moved, nothing to say of it. */
  | { kind: "moved" }
  | { kind: "quiet" };

async function* follow(
  f: Follow,
): AsyncGenerator<Uint8Array | Counted | Alive | Filling, void> {
  const now = f.now ?? Date.now;
  const sleep =
    f.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  /**
   * Time spent waiting on the build, in take(): FOLLOW_CAP_MS bounds it, never the relay. A client
   * that reads a big pack slowly takes as long as it takes; only the wait for parts the build hasn't
   * stored yet is the build's, and an event already sent answers at once, adding nothing.
   */
  let waited = 0;
  /** `waited` when the build last moved: FOLLOW_STALL_MS past it with nothing new ends the follow. */
  let movedAt = 0;
  if (!ownPrefix(f.repo, f.prefix))
    throw new FollowError(
      `the pack's parts aren't this repository's (${f.prefix})`,
    );
  const key = (n: number): string => partKey(f.prefix, n);
  /** The highest part seen stored, in order. */
  let stored = -1;
  let end: End | undefined;
  let next = 0;
  let relayed = 0;
  let tail = new Uint8Array(0);
  let reopens = 0;
  /** GETs of a part R2 didn't have yet, once the engine forgot the flight. */
  let misses = 0;
  let events: Lines | "unknown" | "cut" = await opened(f, 0);
  /** Whether the engine has said anything of the flight but that it's there (`{}`). */
  let known = false;
  let ahead: { n: number; got: Promise<R2ObjectBody | null> } | undefined;
  let gets = 0;
  /** The last count yielded, so a count the engine says again isn't said again. */
  let counted0 = 0;
  /** When the follow last said anything before the pack: a keepalive after KEEPALIVE_MS of nothing. */
  let said = now();

  /**
   * Part n's GET, counted: past PARTS_MAX + PART_LOOKS, whatever the flight did, the follow ends
   * (band 3) rather than make one more, so /git/fetch's stated subrequests hold even for a broken one.
   */
  const get = (n: number): Promise<R2ObjectBody | null> => {
    if (gets >= PARTS_MAX + PART_LOOKS)
      throw new FollowError(
        `the pack's parts took more than ${String(PARTS_MAX + PART_LOOKS)} reads`,
      );
    gets++;
    return f.bucket.get(key(n));
  };

  /** Whether R2 has been asked for the flight's end object. */
  let endLooked = false;

  /** The flight's end object, if it has one: counted as a part's read is. */
  const endObject = async (): Promise<End | undefined> => {
    if (gets >= PARTS_MAX + PART_LOOKS)
      throw new FollowError(
        `the pack's parts took more than ${String(PARTS_MAX + PART_LOOKS)} reads`,
      );
    gets++;
    const got = await f.bucket.get(partKey(f.prefix, "end"));
    if (got === null) return undefined;
    const told: unknown = await got.json().catch(() => undefined);
    const total: unknown = Reflect.get(Object(told), "total");
    const trailer: unknown = Reflect.get(Object(told), "trailer");
    const parts: unknown = Reflect.get(Object(told), "parts");
    if (
      !count(total) ||
      typeof trailer !== "string" ||
      !/^[0-9a-f]{40}$/.test(trailer) ||
      !count(parts) ||
      parts < 1 ||
      parts > PARTS_MAX ||
      parts <= stored
    )
      throw new FollowError("the pack's end object doesn't add up");
    return { total, trailer, parts };
  };

  /** One event: from the follow, opened again when it's cut, or from R2 once it's unknown. */
  const take = async (): Promise<Event> => {
    const t0 = now();
    let e: Event = { kind: "quiet" };
    try {
      e = await event();
      return e;
    } finally {
      waited += now() - t0;
      if (e.kind !== "quiet") movedAt = waited;
    }
  };

  const event = async (): Promise<Event> => {
    if (waited > FOLLOW_CAP_MS)
      throw new FollowError(
        `the pack took longer than ${String(FOLLOW_CAP_MS / 60_000)} minutes to build`,
      );
    if (waited - movedAt > FOLLOW_STALL_MS)
      throw new FollowError(
        `the pack's build said nothing new for ${String(FOLLOW_STALL_MS / 1000)} s`,
      );
    // A cover's flight the engine never knew: a cover job that was busy, lost or failed before its
    // build began. Its waiters plan again rather than wait out every reopen (rev-eng).
    if (f.once === true && !known && (events === "cut" || events === "unknown"))
      throw new NotFollowed("the engine never knew this cover's flight");
    if (events === "cut") {
      if (reopens >= FOLLOW_REOPENS)
        throw new FollowError(
          `lost the engine's word on this pack ${String(reopens + 1)} times`,
        );
      reopens++;
      events = await opened(f, stored + 1);
      return { kind: "quiet" };
    }
    if (events === "unknown") return await fromR2();
    const read = await within(events.next(), FOLLOW_SILENCE_MS, sleep);
    if (read === "cut" || read.value === null) {
      await events.cancel("cut").catch(() => undefined);
      events = "cut";
      return { kind: "quiet" };
    }
    const e = eventOf(read.value, stored);
    if (e.kind !== "quiet") known = true;
    return e;
  };

  /**
   * The engine forgot the flight (an eviction, a restart): R2 itself, the next part's GET as the
   * look. A part found is the GET the relay makes anyway, kept for it, and its end is in its own
   * metadata; only a part not there yet counts against PART_LOOKS, each after a wait. So a finished
   * flight, all of it stored, is relayed whole however many parts are left.
   */
  const fromR2 = async (): Promise<Event> => {
    const n = stored + 1;
    const got = await get(n);
    if (got === null) {
      // A flight built in memory ends with a part whose size wasn't known when it began, so its
      // object has no total or trailer: its end is `<prefix>/end` (eng-flight's /11). Looked for
      // once, at the first part not there, as one of the reads `get` counts.
      if (!endLooked) {
        endLooked = true;
        const told = await endObject();
        if (told !== undefined) return { kind: "end", end: told };
      }
      misses++;
      if (misses >= PART_LOOKS)
        throw new FollowError("the engine no longer has this pack's build");
      await sleep(LAST_RESORT_EVERY_MS);
      return { kind: "quiet" };
    }
    if (ahead === undefined) ahead = { n, got: Promise.resolve(got) };
    else await got.body.cancel().catch(() => undefined);
    return { kind: "stored", n };
  };

  const apply = (e: Event): Uint8Array | undefined => {
    if (e.kind === "stored") stored = Math.max(stored, e.n);
    else if (e.kind === "end") {
      end = e.end;
      stored = Math.max(stored, e.end.parts - 1);
    } else if (e.kind === "inline") {
      if (next !== 0 || stored !== -1)
        throw new FollowError("an inline pack after its parts");
      end = e.end;
      return e.bytes;
    }
    return undefined;
  };

  /** Part n, from the GET started ahead for it, or now. */
  const part = (n: number): Promise<R2ObjectBody | null> => {
    if (ahead !== undefined && ahead.n === n) {
      const got = ahead.got;
      ahead = undefined;
      return got;
    }
    return get(n);
  };

  /** The next part's GET, started near this one's end (PREFETCH_BYTES), so a part costs no round trip. */
  const prefetch = (): void => {
    const n = next + 1;
    if (ahead !== undefined || n > stored) return;
    if (end !== undefined && n >= end.parts) return;
    const got = get(n);
    got.catch(() => undefined);
    ahead = { n, got };
  };

  /** The bytes relayed, and the last TRAILER_BYTES of them, copied only from a chunk's end. */
  const counted = (bytes: Uint8Array): void => {
    relayed += bytes.byteLength;
    if (bytes.byteLength >= TRAILER_BYTES) {
      tail = bytes.slice(bytes.byteLength - TRAILER_BYTES);
      return;
    }
    const joined = new Uint8Array(tail.byteLength + bytes.byteLength);
    joined.set(tail);
    joined.set(bytes, tail.byteLength);
    tail = joined.slice(Math.max(0, joined.byteLength - TRAILER_BYTES));
  };

  try {
    for (;;) {
      if (end !== undefined && next === end.parts) {
        whole(end, relayed, tail);
        return;
      }
      if (next > stored) {
        const e = await take();
        // Said only before the pack's first byte: once bytes go, git's line is the pack's.
        if (e.kind === "counted" && relayed === 0 && e.n > counted0) {
          counted0 = e.n;
          said = now();
          yield { counted: e.n };
          continue;
        }
        if (e.kind === "filling" && relayed === 0) {
          said = now();
          yield {
            filling: { packs: e.packs, of: e.of, bytes: e.bytes },
          };
          continue;
        }
        if (relayed === 0 && now() - said >= KEEPALIVE_MS) {
          said = now();
          yield { alive: true };
        }
        if (e.kind === "counted" || e.kind === "filling" || e.kind === "moved")
          continue;
        const inline = apply(e);
        if (inline !== undefined) {
          if (end === undefined)
            throw new FollowError("an inline pack ends nothing");
          counted(inline);
          whole(end, relayed, tail);
          yield inline;
          return;
        }
        continue;
      }
      if (next >= PARTS_MAX)
        throw new FollowError(
          `the pack has more than ${String(PARTS_MAX)} parts`,
        );
      const got = await part(next);
      if (got === null)
        throw new FollowError(`part ${String(next)} of the pack is missing`);
      // The last part says the pack's end itself (the engine's put), whatever the follow said.
      const meta = got.customMetadata ?? {};
      if (
        end === undefined &&
        meta.total !== undefined &&
        meta.trailer !== undefined
      )
        end = {
          total: Number(meta.total),
          trailer: meta.trailer,
          parts: next + 1,
        };
      const planned = flightPartSize(f.plan, next);
      if (got.size !== planned) {
        // Only the last part runs short of its plan: relayed once the end says it is the last.
        while (end === undefined) {
          const inline = apply(await take());
          if (inline !== undefined)
            throw new FollowError("an inline pack after its parts");
          // A part after it is stored: this one isn't the last, so it's short, whatever comes.
          if (stored > next) break;
        }
        if (end === undefined) {
          await got.body.cancel().catch(() => undefined);
          throw new FollowError(
            `part ${String(next)} holds ${String(got.size)} bytes, not the ${String(planned)} it should`,
          );
        }
        // The last part may be any size: a large one is one multipart object (flight-bounds.ts).
        if (next !== end.parts - 1 || got.size !== end.total - relayed) {
          await got.body.cancel().catch(() => undefined);
          throw new FollowError(
            `part ${String(next)} holds ${String(got.size)} bytes, not the ${String(next === end.parts - 1 ? end.total - relayed : planned)} it should`,
          );
        }
      }
      const reader = got.body.getReader();
      let read = 0;
      try {
        for (;;) {
          const r = await reader.read();
          if (r.done) break;
          const chunk: unknown = r.value;
          if (!(chunk instanceof Uint8Array))
            throw new FollowError(`part ${String(next)} isn't bytes`);
          read += chunk.byteLength;
          if (read > got.size)
            throw new FollowError(`part ${String(next)} runs past its length`);
          // The next part's GET once this one is nearly relayed, if it's known stored by then: its
          // round trip hidden behind the last PREFETCH_BYTES, never a body left unread while a slow
          // client takes this one. Events are read only as parts are needed, so that's seldom (the
          // end known, a reopen); otherwise the next part costs one round trip, which is all.
          if (got.size - read <= PREFETCH_BYTES) prefetch();
          counted(chunk);
          yield chunk;
        }
      } finally {
        reader.releaseLock();
      }
      if (read !== got.size)
        throw new FollowError(
          `part ${String(next)} ended at ${String(read)} of its ${String(got.size)} bytes`,
        );
      next++;
    }
  } finally {
    if (events instanceof Lines)
      await events.cancel("done").catch(() => undefined);
    if (ahead !== undefined)
      await ahead.got.then((b) => b?.body.cancel()).catch(() => undefined);
  }
}

/** The follow opened from `from`; "cut" when the call itself failed, to be tried again. */
async function opened(
  f: Follow,
  from: number,
): Promise<Lines | "unknown" | "cut"> {
  try {
    const events = await f.open(from);
    return events === "unknown"
      ? "unknown"
      : new Lines(events, FOLLOW_LINE_BYTES);
  } catch (e) {
    console.log(
      `follow ${f.prefix}: open from ${String(from)} failed: ${e instanceof Error ? e.message : String(e)}`,
    );
    return "cut";
  }
}

/** `p`'s value, or "cut" when it fails or `ms` passes first. */
async function within<T>(
  p: Promise<T>,
  ms: number,
  sleep: (ms: number) => Promise<void>,
): Promise<{ value: T } | "cut"> {
  const value = p.then(
    (v) => ({ value: v }),
    () => "cut" as const,
  );
  return await Promise.race([value, sleep(ms).then(() => "cut" as const)]);
}

/** One line of the follow, checked: anything the contract doesn't say is the engine's error. */
function eventOf(v: unknown, stored: number): Event {
  if (typeof v !== "object" || v === null)
    throw new FollowError(
      "the engine's follow sent a line that isn't an event",
    );
  const get = (k: string): unknown => Reflect.get(v, k);
  const stored0 = get("stored");
  if (stored0 !== undefined) {
    if (
      typeof stored0 !== "number" ||
      !Number.isSafeInteger(stored0) ||
      stored0 < 0 ||
      stored0 >= PARTS_MAX ||
      stored0 > stored + 1
    )
      throw new FollowError(
        `the engine's follow says part ${JSON.stringify(stored0)} out of order`,
      );
    return { kind: "stored", n: stored0 };
  }
  if (get("failed") === true) {
    const reason = get("reason");
    throw new FollowError(
      `the engine couldn't build the pack: ${typeof reason === "string" ? reason : "no reason given"}`,
    );
  }
  const total = get("total");
  const trailer = get("trailer");
  const ends =
    typeof total === "number" &&
    Number.isSafeInteger(total) &&
    total >= 0 &&
    typeof trailer === "string" &&
    /^[0-9a-f]{40}$/.test(trailer);
  if (get("done") === true) {
    const parts = get("parts");
    if (
      !ends ||
      typeof parts !== "number" ||
      !Number.isSafeInteger(parts) ||
      parts < 1 ||
      parts > PARTS_MAX
    )
      throw new FollowError(
        "the engine's follow ends with no total it can keep to",
      );
    return { kind: "end", end: { total, trailer, parts } };
  }
  const inline = get("inline");
  if (inline !== undefined) {
    if (typeof inline !== "string" || !ends)
      throw new FollowError(
        "the engine's follow sent an inline pack it can't check",
      );
    return {
      kind: "inline",
      bytes: Uint8Array.from(atob(inline), (c) => c.charCodeAt(0)),
      end: { total, trailer, parts: 0 },
    };
  }
  // A progress line or a keepalive: the engine is still there. While it has written nothing, its
  // count of the objects is what a person waits on.
  const progress = get("progress");
  if (typeof progress === "object" && progress !== null) {
    const n: unknown = Reflect.get(progress, "counted");
    const written: unknown = Reflect.get(progress, "written");
    if (
      typeof n === "number" &&
      Number.isSafeInteger(n) &&
      n > 0 &&
      written === 0
    )
      return { kind: "counted", n };
    const filling: unknown = Reflect.get(progress, "filling");
    if (typeof filling === "object" && filling !== null) {
      const packs: unknown = Reflect.get(filling, "packs");
      const of: unknown = Reflect.get(filling, "of");
      const bytes: unknown = Reflect.get(filling, "bytes");
      if (count(packs) && count(of) && count(bytes))
        return { kind: "filling", packs, of, bytes };
    }
    // Admitted, or written: the build moved (flight.rs says a progress only when one has).
    return { kind: "moved" };
  }
  return { kind: "quiet" };
}

/** The pack as relayed adds up: its length and its trailer, as the engine said them. */
function whole(end: End, relayed: number, tail: Uint8Array): void {
  if (relayed !== end.total)
    throw new FollowError(
      `${String(relayed)} of the pack's ${String(end.total)} bytes`,
    );
  const hex = [...tail].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (end.total > 0 && hex !== end.trailer)
    throw new FollowError("the pack's trailer isn't the one the engine built");
}

/**
 * `primary`'s bytes, or, when it fails with NotFollowed (before any of its pack was said), the
 * bytes of `fallback()`. Any other failure ends the answer, as it would have.
 */
export function orElse(
  primary: ReadableStream<Uint8Array>,
  fallback: () => Promise<ReadableStream<Uint8Array>>,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> = primary.getReader();
  let fell = false;
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      // Until a chunk or the end: a pull that enqueues nothing isn't called again.
      for (;;) {
        try {
          const r = await reader.read();
          if (r.done) return c.close();
          return c.enqueue(r.value);
        } catch (e) {
          if (fell || !(e instanceof NotFollowed)) return c.error(e);
          fell = true;
          reader = (await fallback()).getReader();
        }
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** A whole number a progress line may carry. */
function count(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** Bytes as git's own progress says them: MiB to two places. */
function mib(bytes: number): string {
  return `${(bytes / 2 ** 20).toFixed(2)} MiB`;
}
