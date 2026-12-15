// Packs in R2: one object per pack, `packs/<key>`. The engine writes them through the
// gateway's /internal/packs routes: a single put when the pack fits in one request (PART), or a
// multipart upload, one part of at most PART bytes per request, with the engine driving the
// loop. Every read here is one R2 get, whatever the pack's size (charter: bounded subrequests).
import type { Env } from "./env";

/** Most packs a streamed clone reads (one R2 get each); the engine repacks to stay under. */
export const MAX_STREAM_PACKS = 8;

/**
 * CPU a streamed fetch spends per GiB it carries (ms), measured over 1 MiB slices: native SHA-1
 * for the trailer, as crypto.DigestStream hashes (0.57 s), and side-band framing (0.17 s), in V8
 * on Apple silicon, 2026-12-15 (program projects/platform/notebooks/mainfix.md). Hashing in
 * wasm, as it did before, cost 2.1 s.
 */
export const STREAM_CPU_MS_PER_GIB = 750;

/** How much more a production core, and R2 handing over the bytes, may cost than measured. */
export const STREAM_CPU_MARGIN = 4;

/**
 * Most bytes one streamed fetch carries; a larger one goes to the engine. A stream is one Worker
 * request, so its CPU grows with its bytes, and past the request's CPU limit (resources.ts
 * WORKER_CPU_MS) the runtime cuts the pack off mid-stream: the client reads "early EOF".
 * MAX_STREAM_PACKS full packs at the default merge cap fit, with STREAM_CPU_MARGIN to spare
 * (test/stream-cost.test.ts).
 */
export const MAX_STREAM_BYTES = 32 * 2 ** 30;

/** Most bytes one Worker request carries to R2: a single put, or one multipart part. */
export const PART = 64 << 20;

/**
 * The R2 key of a pack. Temporary fetch packs (`<repo>/fetch-<id>.pack`, written by the engine
 * for one response) live under `tmp/`, where an R2 lifecycle rule expires any a failed
 * response left behind (docs/selfhost/deploy.md).
 */
export const packKey = (key: string) =>
  /\/(fetch|archive)-[^/]*$/.test(key) ? `tmp/${key}` : `packs/${key}`;

/**
 * Pack keys are `<repo>/<id>.pack`. Archives the engine builds (src/code/archive.ts) share the
 * same door: `<repo>/archive-<tree>-<prefix hash>.(tar.gz|zip)`, kept under `tmp/` too.
 */
export const validPackKey = (key: string) =>
  /^[^/]+\/[A-Za-z0-9-]+\.pack$/.test(key) ||
  /^[^/]+\/archive-[0-9a-f]{40}-[0-9a-f]{16}\.(tar\.gz|zip)$/.test(key);

/** Chunk size readPack emits. */
const SLICE = 1 << 20;

/**
 * Stream bytes [offset, offset + length) of a stored pack with one ranged get. The body is read
 * through a BYOB reader in 1 MiB `readAtLeast` steps: R2 bodies arrive in small chunks, and
 * handing those through a JS stream one at a time costs far more than the bytes.
 */
export function readPack(
  env: Env,
  key: string,
  offset: number,
  length: number,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamBYOBReader | undefined;
  let left = length;
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        if (left <= 0) return c.close();
        if (reader === undefined) {
          const obj = await env.packs.get(packKey(key), {
            range: { offset, length },
          });
          if (obj === null) return c.error(new Error(`missing pack ${key}`));
          reader = obj.body.getReader({ mode: "byob" });
        }
        const want = Math.min(SLICE, left);
        const { value, done } = await reader.readAtLeast(
          want,
          new Uint8Array(want),
        );
        if (done || value.byteLength === 0)
          return c.error(new Error(`short pack ${key}`));
        left -= value.byteLength;
        c.enqueue(value);
        if (left <= 0) c.close();
      },
      async cancel() {
        await reader?.cancel();
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * `body` re-chunked into 1 MiB slices, read with a BYOB reader's `readAtLeast`, which fills
 * each slice natively. Byte streams that arrive in small pieces (R2 bodies; a push from git,
 * sent chunked in pieces of ~8 KB) otherwise cross every later hop one piece at a time, and
 * each hop pays per piece: under CPU contention that, not the bytes, set the time. A stream
 * that isn't a byte stream (a decompressed body) passes through as it is.
 *
 * `first`, when given, is the size of the first slice, sent as soon as it has all come: the
 * engine's protocol lines before a pack (engineStream), which git should have before the engine
 * has counted. workerd hands a fetch's body to JS in pieces of about 4 KiB, and a stream passed
 * on one piece at a time moved 3 MB/s where 1 MiB slices moved 67 MB/s (miniflare, 2026-12-15;
 * the dogfood's fetches crawled at 111 KB/s each with the engine far ahead).
 */
export function sliced(
  body: ReadableStream<Uint8Array>,
  first?: number | undefined,
): ReadableStream<Uint8Array> {
  let next = first !== undefined && first > 0 ? first : SLICE;
  let reader: ReadableStreamBYOBReader;
  try {
    reader = body.getReader({ mode: "byob" });
  } catch {
    return body;
  }
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        const size = next;
        next = SLICE;
        const { value, done } = await reader.readAtLeast(
          size,
          new Uint8Array(size),
        );
        if (value !== undefined && value.byteLength > 0) c.enqueue(value);
        if (done) c.close();
      },
      async cancel(reason) {
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/** Delete packs in one batched call (R2 takes up to 1000 keys). */
export async function deletePacks(env: Env, keys: string[]): Promise<void> {
  if (keys.length > 0) await env.packs.delete(keys.map(packKey));
}

/**
 * Default merge cap (R_max): the most pack bytes one repack merges. The engine copies a merge one
 * entry at a time (main.rs repack, chunk_size 1), so its memory is about the largest object, not
 * the merge (program notebooks/engine-ceiling.md: +63 MiB for a 453 MB merge of 48 MiB blobs,
 * where 50-entry chunks held 1.8x the merge). What the cap bounds is the engine's disk and a
 * repack's time: a merge's inputs and its one output (streamed into the indexer, main.rs
 * store_counts) are both on the container's disk while it runs, beside the repository's other
 * packs. Each engine class holds repositories small enough that their packs, a merge and a clone
 * fit its disk at once (engine-size.ts).
 */
export const REPACK_MAX_BYTES = 4 * 2 ** 30;

/** The merge cap from the environment (`REPACK_MAX_BYTES`, bytes), else the default. */
export function repackMax(env: { REPACK_MAX_BYTES?: string }): number {
  const v = Number(env.REPACK_MAX_BYTES);
  return Number.isFinite(v) && v > 0 ? v : REPACK_MAX_BYTES;
}

/**
 * Geometric repack plan: the indexes of the packs to merge into one (oldest first), or null if
 * no repack is due. `packs` is the live list, oldest first.
 *
 * A pack over half the merge cap `rMax` is frozen: it never merges again, so no repack reads
 * more than `rMax` bytes and any two unfrozen packs fit in one merge. The plan looks only at
 * the unfrozen packs, wherever they sit among frozen ones (a merge is any set of live packs;
 * its output is appended). A repack is due when there are more unfrozen packs than their
 * share of MAX_STREAM_PACKS (what frozen packs leave, but at least half, so frozen packs never
 * make every push repack), or an unfrozen pack overlaps earlier ones (duplicates > 0). Over
 * the unfrozen packs, the merged suffix is the smallest that brings them within their share
 * and takes in every overlapping one; it is shrunk from its old end until it fits under `rMax`,
 * then grown while each kept pack is under twice the size of everything after it and the merge
 * still fits (as `git repack --geometric=2`). With no cap (rMax = Infinity) nothing is frozen,
 * and this is the uncapped geometric plan.
 *
 * Frozen packs count toward MAX_STREAM_PACKS: past it, full clones go to the engine instead of
 * streaming from R2 (git.ts). That happens from MAX_STREAM_PACKS / 2 + 1 frozen packs (the
 * unfrozen packs keep a share of at least half), a repository of more than
 * (MAX_STREAM_PACKS / 2 + 1) × rMax / 2 bytes: 10 GiB at the default. No repack collects
 * unreachable objects, frozen or not: a merge copies every object of the packs it merges except
 * those a kept pack holds (main.rs repack), so it drops duplicates only. The frozen-pack rewrite
 * (reclaimPick below, engine reclaim.rs) collects them.
 */
export function repackPlan(
  packs: { bytes: number; duplicates: number }[],
  max = MAX_STREAM_PACKS,
  rMax = Infinity,
): number[] | null {
  const kept = packs.flatMap((p, i) => (p.bytes > rMax / 2 ? [] : [{ p, i }]));
  const idx = kept.map((k) => k.i);
  const u = kept.map((k) => k.p);
  const n = u.length;
  /** The kept pack at `i`: the loops below stay within [0, n). */
  const at = (i: number) => {
    const p = u[i];
    if (p === undefined) throw new Error(`repackPlan: no pack at ${i} of ${n}`);
    return p;
  };
  const share = Math.max(max - (packs.length - n), Math.ceil(max / 2));
  const firstDup = u.findIndex((p) => p.duplicates > 0);
  if (n <= share && firstDup < 0) return null;
  let from = Math.min(n - 1, share - 1, firstDup < 0 ? n : firstDup);
  let tail = u.slice(from).reduce((a, p) => a + p.bytes, 0);
  while (tail > rMax && from < n - 1) tail -= at(from++).bytes;
  while (
    from > 0 &&
    at(from - 1).bytes < 2 * tail &&
    tail + at(from - 1).bytes <= rMax
  ) {
    from--;
    tail += at(from).bytes;
  }
  // Merging one pack only helps if it overlaps earlier packs.
  if (n - from < 2 && at(from).duplicates === 0) return null;
  return idx.slice(from);
}

/**
 * A pack as the reclaim scan found it: its bytes, those reachable that no older pack holds
 * (`live`), those nothing reaches (`unreachable`), and how many of its entries an older pack
 * holds (`duplicates`, exact). The bytes neither live nor unreachable are duplicated.
 */
export type PackLive = {
  key: string;
  bytes: number;
  live: number;
  unreachable: number;
  duplicates: number;
};

/** Duplicated bytes a repository keeps without a rewrite, at least: below it, a rewrite costs more than it frees. */
export const RECLAIM_DUP_FLOOR = 64 * 2 ** 20;

/**
 * The pack the rewrite takes next (`key`), or none, and why either way (`why`: the log, and the
 * administrator's GET /api/admin/repos/:r/reclaim). ARCHITECTURE.md "Frozen-pack rewrite";
 * program projects/platform/notebooks/packs.md, "The design, settled". In order:
 * 1. Any pack holding unreachable bytes, the most first, with no threshold: one byte of a
 *    pushed-away secret is reason enough, and unreachable bytes appear only after a deletion or a
 *    forced update. Frozen or not: a merge copies unreachable objects along.
 * 2. Any frozen pack (over `rMax / 2`) with duplicates, the most duplicated bytes first, with no
 *    threshold: a merge never takes it in, and while it overlaps an earlier pack every full
 *    clone goes to the engine instead of streaming (git.ts).
 * 3. Duplicates in unfrozen packs, which merges also drop: a pack under half live, or the most
 *    duplicated pack once all the packs' duplicated bytes pass max(live / 8, RECLAIM_DUP_FLOOR).
 *    So what a repository stores converges to about 9/8 of what it holds, whatever its size. The
 *    trigger was rMax / 2 (2 GiB at the default cap), which let a repository far smaller than
 *    that keep as much overlap: r1 on the dogfood stored 2.46 GB for about 1.16 GB.
 */
export function reclaimVerdict(
  scanned: PackLive[],
  rMax: number,
): { key: string | undefined; why: string } {
  const most = (ps: PackLive[], by: (p: PackLive) => number) =>
    ps.reduce<PackLive | undefined>(
      (a, p) => (by(p) > 0 && (a === undefined || by(p) > by(a)) ? p : a),
      undefined,
    )?.key;
  if (scanned.length === 0) return { key: undefined, why: "nothing scanned" };
  const garbage = most(scanned, (p) => p.unreachable);
  if (garbage !== undefined)
    return { key: garbage, why: "it holds unreachable bytes" };
  const dup = (p: PackLive) => Math.max(0, p.bytes - p.live - p.unreachable);
  const frozen = most(
    scanned.filter((p) => p.bytes > rMax / 2 && p.duplicates > 0),
    (p) => Math.max(dup(p), 1),
  );
  if (frozen !== undefined)
    return { key: frozen, why: "a frozen pack overlaps an older one" };
  const under = most(
    scanned.filter((p) => p.live * 2 < p.bytes),
    dup,
  );
  if (under !== undefined) return { key: under, why: "it is under half live" };
  const total = scanned.reduce((a, p) => a + dup(p), 0);
  const live = scanned.reduce((a, p) => a + p.live, 0);
  const threshold = Math.max(live / 8, RECLAIM_DUP_FLOOR);
  const over = total > threshold ? most(scanned, dup) : undefined;
  const say = `${total} duplicated bytes of ${live} live, threshold ${Math.round(threshold)}`;
  return over === undefined
    ? { key: undefined, why: `under threshold: ${say}` }
    : { key: over, why: `over threshold: ${say}` };
}

/** The pack the rewrite takes next, or undefined (reclaimVerdict's `key`). */
export function reclaimPick(
  scanned: PackLive[],
  rMax: number,
): string | undefined {
  return reclaimVerdict(scanned, rMax).key;
}
