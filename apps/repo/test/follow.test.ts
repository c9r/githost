// follow.ts: a clone's pack followed from R2 (program clone-via-r2.md), against the test's own R2.
// The engine's follow is faked as NDJSON streams; the parts are real objects in the packs bucket.
import { env } from "cloudflare:workers";
import type { ReadableStream as CfReadableStream } from "@cloudflare/workers-types";
import { describe, expect, it, onTestFinished } from "vitest";
import type { FlightPlan } from "@githost/engine/contract";
import {
  FOLLOW_CAP_MS,
  FOLLOW_OPENS,
  PART_LOOKS,
  PARTS_MAX,
} from "@githost/engine/flights";
import {
  followAnswer,
  followPack,
  NotFollowed,
  orElse,
  ownPrefix,
  partKey,
} from "../src/git/follow.ts";
import { coverFollowed } from "../src/git/git-service.ts";
import type { UploadPackHead } from "@githost/engine/contract";

const encoder = new TextEncoder();

/** Part 0 of 8 bytes, then parts of 16, three planned. */
const PLAN = { part0: 8, size: 16, count: 3 };

let flights = 0;

/** A pack of `n` bytes, its parts stored as the plan cuts them, and its trailer. */
async function stored(
  n: number,
  opts: { meta?: boolean; skip?: number; short?: number } = {},
): Promise<{
  pack: Uint8Array;
  plan: FlightPlan;
  repo: string;
  trailer: string;
  parts: number;
}> {
  flights++;
  const repo = `r${String(9000 + flights)}`;
  const hash = flights.toString(16).padStart(64, "0");
  const pack = Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) % 251);
  const trailer = [...pack.slice(n - 20)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const cuts: number[] = [];
  let at = 0;
  for (let p = 0; at < n; p++) {
    const size = p === 0 ? PLAN.part0 : PLAN.size;
    cuts.push(at);
    at += size;
  }
  const keys: string[] = [];
  for (const [p, from] of cuts.entries()) {
    if (p === opts.skip) continue;
    const last = p === cuts.length - 1;
    let to = Math.min(n, from + (p === 0 ? PLAN.part0 : PLAN.size));
    if (p === opts.short) to -= 3;
    const key = `flights/${repo}/${hash}/${String(p)}`;
    keys.push(key);
    await env.packs.put(
      key,
      pack.slice(from, to),
      last && opts.meta === true
        ? { customMetadata: { total: String(n), trailer } }
        : {},
    );
  }
  onTestFinished(async () => {
    await env.packs.delete(keys);
  });
  return {
    pack,
    plan: { hash, ...PLAN },
    repo,
    trailer,
    parts: cuts.length,
  };
}

/** A follow answer: these events as NDJSON, then an end, a cut, or silence. */
function events(
  lines: readonly unknown[],
  then: "end" | "cut" | "silent" = "end",
): CfReadableStream<Uint8Array> {
  // One line a pull, then the end: an error in start would drop what was queued before it.
  const queue = lines.map((l) => encoder.encode(JSON.stringify(l) + "\n"));
  const stream = new ReadableStream<Uint8Array>({
    async pull(c) {
      const next = queue.shift();
      if (next !== undefined) c.enqueue(next);
      else if (then === "end") c.close();
      else if (then === "cut") c.error(new Error("Network connection lost"));
      // Silent: a pull that never answers.
      else await new Promise<void>(() => undefined);
    },
  });
  return stream;
}

/** Waits that pass at once, after whatever is already readable. */
const soon = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

async function read(s: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(s).arrayBuffer());
}

describe("followPack", () => {
  it("relays the parts in order as the follow says they're stored, and checks the end", async () => {
    const f = await stored(34);
    const opens: number[] = [];
    const out = await read(
      followPack({
        bucket: env.packs,
        repo: f.repo,
        prefix: `flights/${f.repo}/${f.plan.hash}`,
        plan: f.plan,
        sleep: soon,
        open: async (from) => {
          opens.push(from);
          return events([
            { stored: 0 },
            {},
            { progress: { written: 30 } },
            { stored: 1 },
            { stored: 2 },
            { done: true, total: 34, trailer: f.trailer, parts: f.parts },
          ]);
        },
      }),
    );
    expect(out).toEqual(f.pack);
    expect(opens).toEqual([0]);
  });

  it("relays a slow client's pack for as long as it takes: FOLLOW_CAP_MS bounds only the build", async () => {
    const f = await stored(34);
    // The client takes 25 minutes over each chunk; the build was done before the first.
    let t = 0;
    const reader = followPack({
      bucket: env.packs,
      repo: f.repo,
      prefix: `flights/${f.repo}/${f.plan.hash}`,
      plan: f.plan,
      sleep: soon,
      now: () => t,
      open: async () =>
        events([
          { stored: 0 },
          { stored: 1 },
          { stored: 2 },
          { done: true, total: 34, trailer: f.trailer, parts: f.parts },
        ]),
    }).getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      chunks.push(r.value);
      t += 25 * 60_000;
    }
    expect(t).toBeGreaterThan(FOLLOW_CAP_MS);
    expect(Uint8Array.from(chunks.flatMap((c) => [...c]))).toEqual(f.pack);
  });

  it("ends when the build itself keeps it waiting past FOLLOW_CAP_MS, though it keeps moving", async () => {
    const f = await stored(34);
    // A minute each time the clock is read: the build says it moved each time, but stores nothing.
    let t = 0;
    await expect(
      read(
        followPack({
          bucket: env.packs,
          repo: f.repo,
          prefix: `flights/${f.repo}/${f.plan.hash}`,
          plan: f.plan,
          sleep: soon,
          now: () => (t += 60_000),
          open: async () =>
            events(
              Array.from({ length: 80 }, (_, i) => ({
                progress: { counted: 9, written: i + 1 },
              })),
            ),
        }),
      ),
    ).rejects.toThrow(/longer than 60 minutes to build/);
  });

  it("ends when the build says nothing new for FOLLOW_STALL_MS: `{}`s alone aren't progress", async () => {
    const f = await stored(34);
    let t = 0;
    await expect(
      read(
        followPack({
          bucket: env.packs,
          repo: f.repo,
          prefix: `flights/${f.repo}/${f.plan.hash}`,
          plan: f.plan,
          sleep: soon,
          now: () => (t += 60_000),
          open: async () =>
            events([
              { progress: { filling: { packs: 0, of: 1, bytes: 0 } } },
              ...Array.from({ length: 40 }, () => ({})),
            ]),
        }),
      ),
    ).rejects.toThrow(/said nothing new for 150 s/);
  });

  it("keeps a long fill and admission going, and tells git the fill as it moves", async () => {
    const f = await stored(34);
    const framing = {
      progress: (text: string) => encoder.encode(`P:${text}`),
      pack: encoder.encode("PACK:"),
    };
    // Two minutes a read: past FOLLOW_STALL_MS between any two `{}`s, never between two moves.
    let t = 0;
    const out = await read(
      followAnswer(
        {
          bucket: env.packs,
          repo: f.repo,
          prefix: `flights/${f.repo}/${f.plan.hash}`,
          plan: f.plan,
          sleep: soon,
          now: () => (t += 120_000),
          open: async () =>
            events([
              { progress: { filling: { packs: 0, of: 1, bytes: 0 } } },
              {
                progress: { filling: { packs: 0, of: 1, bytes: 3 * 2 ** 20 } },
              },
              {
                progress: { filling: { packs: 1, of: 1, bytes: 6 * 2 ** 20 } },
              },
              { progress: { admitted: true } },
              { stored: 0 },
              { stored: 1 },
              { stored: 2 },
              { done: true, total: 34, trailer: f.trailer, parts: f.parts },
            ]),
        },
        framing,
      ),
    );
    const text = new TextDecoder("latin1").decode(out);
    expect(text).toContain(
      "P:githost: filling the cache: 0 of 1 packs, 3.00 MiB\r",
    );
    expect(text).toContain(
      "P:githost: filling the cache: 1 of 1 packs, 6.00 MiB\r",
    );
    expect(out.slice(text.indexOf("PACK:") + "PACK:".length)).toEqual(f.pack);
  });

  it("opens a cut follow again from the first part not seen stored", async () => {
    const f = await stored(34);
    const opens: number[] = [];
    const out = await read(
      followPack({
        bucket: env.packs,
        repo: f.repo,
        prefix: `flights/${f.repo}/${f.plan.hash}`,
        plan: f.plan,
        sleep: soon,
        open: async (from) => {
          opens.push(from);
          if (opens.length === 1) return events([{ stored: 0 }], "cut");
          if (opens.length === 2) throw new Error("the object was reset");
          if (opens.length === 3) return events([{ stored: 1 }], "silent");
          return events([
            { stored: 2 },
            { done: true, total: 34, trailer: f.trailer, parts: f.parts },
          ]);
        },
      }),
    );
    expect(out).toEqual(f.pack);
    expect(opens).toEqual([0, 1, 1, 2]);
  });

  it("gives up after FOLLOW_OPENS opens, with an error, not a short pack", async () => {
    const f = await stored(34);
    let opens = 0;
    await expect(
      read(
        followPack({
          bucket: env.packs,
          repo: f.repo,
          prefix: `flights/${f.repo}/${f.plan.hash}`,
          plan: f.plan,
          sleep: soon,
          open: async () => {
            opens++;
            return events([], "silent");
          },
        }),
      ),
    ).rejects.toThrow(/lost the engine's word/);
    expect(opens).toBe(FOLLOW_OPENS);
  });

  it("reads R2 itself when the engine no longer knows the flight, within PART_LOOKS", async () => {
    const f = await stored(34, { meta: true });
    const out = await read(
      followPack({
        bucket: env.packs,
        repo: f.repo,
        prefix: `flights/${f.repo}/${f.plan.hash}`,
        plan: f.plan,
        sleep: soon,
        open: async () => "unknown",
      }),
    );
    expect(out).toEqual(f.pack);

    const gone = await stored(34, { skip: 1 });
    await expect(
      read(
        followPack({
          bucket: env.packs,
          repo: gone.repo,
          prefix: `flights/${gone.repo}/${gone.plan.hash}`,
          plan: gone.plan,
          sleep: soon,
          open: async () => "unknown",
        }),
      ),
    ).rejects.toThrow(/no longer has this pack's build/);
  });

  it("ends a flight built in memory from its end object, whose last part carries no end of its own", async () => {
    // The last part, 10 bytes short of its plan, without metadata: its end is `<prefix>/end`.
    const f = await stored(34);
    const prefix = `flights/${f.repo}/${f.plan.hash}`;
    const follow = () =>
      read(
        followPack({
          bucket: env.packs,
          repo: f.repo,
          prefix,
          plan: f.plan,
          sleep: soon,
          open: async () => "unknown",
        }),
      );
    // Without it, the engine's forgotten flight has no end to give.
    await expect(follow()).rejects.toThrow(/no longer has this pack's build/);
    await env.packs.put(
      `${prefix}/end`,
      JSON.stringify({ total: 34, trailer: f.trailer, parts: f.parts }),
    );
    onTestFinished(async () => {
      await env.packs.delete(`${prefix}/end`);
    });
    expect(await follow()).toEqual(f.pack);
    // One that doesn't add up is said, never taken.
    await env.packs.put(
      `${prefix}/end`,
      JSON.stringify({ total: 34, trailer: "nope", parts: f.parts }),
    );
    await expect(follow()).rejects.toThrow(/end object doesn't add up/);
  });

  it("relays a finished flight the engine forgot whole from R2, however many parts are left, within PARTS_MAX + PART_LOOKS GETs", async () => {
    const f = await stored(8 + 21 * 16, { meta: true });
    expect(f.parts).toBe(22);
    let gets = 0;
    const bucket = {
      get: (key: string) => {
        gets++;
        return env.packs.get(key);
      },
    };
    let opens = 0;
    const out = await read(
      followPack({
        bucket,
        repo: f.repo,
        prefix: `flights/${f.repo}/${f.plan.hash}`,
        plan: { ...f.plan, count: 22 },
        sleep: soon,
        open: async () => {
          opens++;
          return opens === 1
            ? events([{ stored: 0 }, { stored: 1 }], "cut")
            : "unknown";
        },
      }),
    );
    expect(out).toEqual(f.pack);
    expect(gets).toBeLessThanOrEqual(PARTS_MAX + PART_LOOKS);
  });

  it("ends a broken flight the engine forgot (a short part that isn't the last) at once, within its stated reads", async () => {
    const f = await stored(8 + 21 * 16, { meta: true, short: 1 });
    let gets = 0;
    const bucket = {
      get: (key: string) => {
        gets++;
        return env.packs.get(key);
      },
    };
    await expect(
      read(
        followPack({
          bucket,
          repo: f.repo,
          prefix: `flights/${f.repo}/${f.plan.hash}`,
          plan: { ...f.plan, count: 22 },
          sleep: soon,
          open: async () => "unknown",
        }),
      ),
    ).rejects.toThrow(/part 1 holds 13 bytes, not the 16/);
    expect(gets).toBeLessThanOrEqual(PARTS_MAX + PART_LOOKS);
  });

  it("refuses a part shorter than planned, a missing one, a wrong total or trailer, and a failed build", async () => {
    const follow = (
      f: Awaited<ReturnType<typeof stored>>,
      lines: readonly unknown[],
    ) =>
      read(
        followPack({
          bucket: env.packs,
          repo: f.repo,
          prefix: `flights/${f.repo}/${f.plan.hash}`,
          plan: f.plan,
          sleep: soon,
          open: async () => events(lines),
        }),
      );
    const short = await stored(34, { short: 1 });
    await expect(
      follow(short, [
        { stored: 0 },
        { stored: 1 },
        { stored: 2 },
        { done: true, total: 34, trailer: short.trailer, parts: 3 },
      ]),
    ).rejects.toThrow(/part 1 holds 13 bytes/);

    const missing = await stored(34, { skip: 1 });
    await expect(
      follow(missing, [{ stored: 0 }, { stored: 1 }]),
    ).rejects.toThrow(/part 1 of the pack is missing/);

    const f = await stored(34);
    await expect(
      follow(f, [
        { stored: 0 },
        { stored: 1 },
        { stored: 2 },
        { done: true, total: 34, trailer: "0".repeat(40), parts: 3 },
      ]),
    ).rejects.toThrow(/trailer/);
    await expect(
      follow(f, [
        { stored: 0 },
        { failed: true, reason: "no disk for the flight" },
      ]),
    ).rejects.toThrow(/couldn't build the pack: no disk for the flight/);
  });

  it("takes a small pack inline, and checks it as a whole one", async () => {
    const pack = Uint8Array.from({ length: 30 }, (_, i) => i);
    const trailer = [...pack.slice(10)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const inline = btoa(String.fromCharCode(...pack));
    const plan = { hash: "f".repeat(64), ...PLAN };
    const follow = (t: string) =>
      read(
        followPack({
          bucket: env.packs,
          repo: "r1",
          prefix: `flights/r1/${plan.hash}`,
          plan,
          sleep: soon,
          open: async () => events([{}, { inline, total: 30, trailer: t }]),
        }),
      );
    expect(await follow(trailer)).toEqual(pack);
    await expect(follow("1".repeat(40))).rejects.toThrow(/trailer/);
  });
});

describe("followAnswer", () => {
  const framing = {
    progress: (text: string) => encoder.encode(`P:${text}`),
    pack: encoder.encode("PACK:"),
  };

  it("says when the first pack byte left, after the count and before the pack line, when timed", async () => {
    const f = await stored(34);
    const out = await read(
      followAnswer(
        {
          bucket: env.packs,
          repo: f.repo,
          prefix: `flights/${f.repo}/${f.plan.hash}`,
          plan: f.plan,
          sleep: soon,
          open: async () =>
            events([
              { progress: { counted: 120, written: 0 } },
              { stored: 0 },
              { stored: 1 },
              { stored: 2 },
              { done: true, total: 34, trailer: f.trailer, parts: f.parts },
            ]),
        },
        { ...framing, timed: true },
      ),
    );
    const text = new TextDecoder("latin1").decode(out);
    const head = text.slice(0, text.indexOf("PACK:") + "PACK:".length);
    expect(head).toMatch(
      /^P:Counting objects: 120\rP:Counting objects: 120, done\.\nP:githost: first pack byte \d+\.\d s after the engine's answer\nPACK:$/,
    );
  });

  it("says the engine's count while it writes nothing, closes it, then the pack line and the pack", async () => {
    const f = await stored(34);
    const out = await read(
      followAnswer(
        {
          bucket: env.packs,
          repo: f.repo,
          prefix: `flights/${f.repo}/${f.plan.hash}`,
          plan: f.plan,
          sleep: soon,
          open: async () =>
            events([
              { progress: { counted: 120, written: 0 } },
              { progress: { counted: 120, written: 0 } },
              { progress: { written: 0 } },
              { progress: { counted: 4000, written: 0 } },
              { stored: 0 },
              // Past the first byte, a count is the pack's business no more.
              { progress: { counted: 5000, written: 30 } },
              { stored: 1 },
              { stored: 2 },
              { done: true, total: 34, trailer: f.trailer, parts: f.parts },
            ]),
        },
        framing,
      ),
    );
    const text = new TextDecoder("latin1").decode(out);
    const head = text.slice(0, text.indexOf("PACK:") + "PACK:".length);
    expect(head).toBe(
      "P:Counting objects: 120\r" +
        "P:Counting objects: 4000\r" +
        "P:Counting objects: 4000, done.\n" +
        "PACK:",
    );
    expect(out.slice(head.length)).toEqual(f.pack);
  });

  it("is in pack mode before a build that failed after its count errors, so git hears why on band 3", async () => {
    const f = await stored(34);
    const reader = followAnswer(
      {
        bucket: env.packs,
        repo: f.repo,
        prefix: `flights/${f.repo}/${f.plan.hash}`,
        plan: f.plan,
        sleep: soon,
        open: async () =>
          events([
            { progress: { counted: 9, written: 0 } },
            { failed: true, reason: "out of disk" },
          ]),
      },
      framing,
    ).getReader();
    const got: string[] = [];
    let error: unknown;
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        got.push(new TextDecoder().decode(r.value));
      }
    } catch (e) {
      error = e;
    }
    expect(got).toEqual(["P:Counting objects: 9\r", "PACK:"]);
    expect(String(error)).toContain(
      "the engine couldn't build the pack: out of disk",
    );
  });

  it("says how long it has waited before the engine counts, then only that it's alive, until the pack's first byte", async () => {
    const f = await stored(34);
    // A clock that moves a second each time it's read: the quiet lines are seconds apart.
    let t = 0;
    const out = await read(
      followAnswer(
        {
          bucket: env.packs,
          repo: f.repo,
          prefix: `flights/${f.repo}/${f.plan.hash}`,
          plan: f.plan,
          sleep: soon,
          now: () => (t += 1_000),
          open: async () =>
            events([
              ...Array.from({ length: 12 }, () => ({})),
              { progress: { counted: 7, written: 0 } },
              ...Array.from({ length: 12 }, () => ({})),
              { stored: 0 },
              // Once the pack's bytes go, they keep git's line alive themselves.
              ...Array.from({ length: 12 }, () => ({})),
              { stored: 1 },
              { stored: 2 },
              { done: true, total: 34, trailer: f.trailer, parts: f.parts },
            ]),
        },
        framing,
      ),
    );
    const text = new TextDecoder("latin1").decode(out);
    const head = text.slice(0, text.indexOf("PACK:"));
    const [waited = "", counted = ""] = head.split("P:Counting objects: 7\r");
    // Before the count: how long, rewritten in place; a tick at least, none after a second's gap.
    const ticks = waited.split("P:").filter((l) => l !== "");
    expect(ticks.length).toBeGreaterThan(0);
    for (const t of ticks)
      expect(t).toMatch(
        /^githost: waiting for the pack to be built, \d+ s so far\r$/,
      );
    // After it: empty keepalives, then the count closed.
    expect(counted.replaceAll("P:", "")).toBe("Counting objects: 7, done.\n");
    expect(out.slice(head.length + "PACK:".length)).toEqual(f.pack);
  });

  it("gives the pack line alone when the engine counted nothing it said", async () => {
    const f = await stored(34);
    const out = await read(
      followAnswer(
        {
          bucket: env.packs,
          repo: f.repo,
          prefix: `flights/${f.repo}/${f.plan.hash}`,
          plan: f.plan,
          sleep: soon,
          open: async () =>
            events([
              { stored: 0 },
              { stored: 1 },
              { stored: 2 },
              { done: true, total: 34, trailer: f.trailer, parts: f.parts },
            ]),
        },
        framing,
      ),
    );
    expect(new TextDecoder("latin1").decode(out.slice(0, 5))).toBe("PACK:");
    expect(out.slice(5)).toEqual(f.pack);
  });
});

describe("partKey", () => {
  it("reads a flight's parts under its own prefix, and a cover's under packs/ as every stored pack", () => {
    const hash = "a".repeat(64);
    expect(partKey(`flights/r7/${hash}`, 2)).toBe(`flights/r7/${hash}/2`);
    expect(partKey("r7/cover-1-0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b", 0)).toBe(
      "packs/r7/cover-1-0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b/0",
    );
  });
});

describe("ownPrefix", () => {
  const hash = "a".repeat(64);
  const cover = "cover-1797465600000-0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b";

  it("takes the repository's own flight and its own cover", () => {
    expect(ownPrefix("r7", `flights/r7/${hash}`)).toBe(true);
    expect(ownPrefix("r7", `r7/${cover}`)).toBe(true);
  });

  it("refuses another repository's parts, however the name is bent", () => {
    for (const prefix of [
      `flights/r70/${hash}`,
      `flights/r8/${hash}`,
      `r70/${cover}`,
      `r8/${cover}`,
      `flights/r7/../r8/${hash}`,
      `flights/r7/${hash}/../../r8/${hash}`,
      `r7/${cover}/../../r8/${cover}`,
      `flights/r7/${hash.slice(1)}`,
      `flights/r7/${"A".repeat(64)}`,
      `r7/cover-x-0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b`,
      `r7/r7.pack`,
      "",
    ])
      expect(ownPrefix("r7", prefix), prefix).toBe(false);
  });

  it("ends a follow pointed elsewhere before any read, on band 3", async () => {
    const f = await stored(34);
    let opened = false;
    const failed = await read(
      followPack({
        bucket: env.packs,
        repo: "r1",
        prefix: `flights/${f.repo}/${f.plan.hash}`,
        plan: f.plan,
        sleep: soon,
        open: async () => {
          opened = true;
          return events([]);
        },
      }),
    ).then(
      () => "read",
      (e: unknown) => String(e),
    );
    expect(failed).toContain("aren't this repository's");
    expect(opened).toBe(false);
  });
});

describe("coverFollowed", () => {
  const head: UploadPackHead = {
    grant: "v2.test.grant",
    scope: { read: ["r4242"], keys: [], forget: [] },
    tags: [],
    deepenNot: [],
    protocol: 2,
  };
  const name = "cover-1797465600000-0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b";

  /** A cover's 34 bytes in parts at `packs/<repo>/<name>/<n>`, where the engine stores a cover's. */
  async function cover(
    repo: string,
  ): Promise<{ pack: Uint8Array; trailer: string; parts: number }> {
    const pack = Uint8Array.from({ length: 34 }, (_, i) => (i * 11 + 5) % 251);
    const trailer = [...pack.slice(14)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const cuts = [0, 8, 24, 34];
    const keys: string[] = [];
    for (let p = 0; p < 3; p++) {
      const key = `packs/${repo}/${name}/${String(p)}`;
      keys.push(key);
      await env.packs.put(key, pack.slice(cuts[p], cuts[p + 1]));
    }
    onTestFinished(async () => {
      await env.packs.delete(keys);
    });
    return { pack, trailer, parts: 3 };
  }

  it("follows a waiting clone's cover from its own parts, through EngineDomain under the cover's grant", async () => {
    const c = await cover("r4242");
    const asked: { grant: string; hash: string; from: number }[] = [];
    const plan = { hash: "c".repeat(64), ...PLAN };
    const out = await read(
      coverFollowed(
        env,
        {
          follow: async (_access, h, req) => {
            asked.push({ grant: h.grant, ...req });
            return events([
              { progress: { counted: 50, written: 0 } },
              { stored: 0 },
              { stored: 1 },
              { stored: 2 },
              { done: true, total: 34, trailer: c.trailer, parts: c.parts },
            ]);
          },
        },
        "r4242",
        { prefix: `r4242/${name}`, plan, head },
      ),
    );
    const text = new TextDecoder("latin1").decode(out);
    const at = text.indexOf('{"pack":true}\n') + '{"pack":true}\n'.length;
    expect(text.slice(0, at)).toBe(
      '{"progress":"Counting objects: 50\\r"}\n' +
        '{"progress":"Counting objects: 50, done.\\n"}\n' +
        '{"pack":true}\n',
    );
    expect(out.slice(at)).toEqual(c.pack);
    expect(asked).toEqual([
      { grant: head.grant, hash: plan.hash, from: 0, wait: true },
    ]);
  });

  /** The cover's follow, the engine's answers faked: what it said, or why it ended, and its opens. */
  async function unfollowed(
    answers: () => Promise<CfReadableStream<Uint8Array> | "unknown">,
  ): Promise<{ ended: unknown; opens: number }> {
    let opens = 0;
    const ended = await read(
      coverFollowed(
        env,
        {
          follow: async () => {
            opens++;
            return answers();
          },
        },
        "r4242",
        {
          prefix: `r4242/${name}`,
          plan: { hash: "c".repeat(64), ...PLAN },
          head,
        },
      ),
    ).then(
      () => "read",
      (e: unknown) => e,
    );
    return { ended, opens };
  }

  it("ends NotFollowed, before any pack, when the cover failed, or the engine never knew it or lost it", async () => {
    // The cover's build failed: the engine's follow says so (note_unflown, or the flight's own end).
    const failed = await unfollowed(async () =>
      events([{}, { failed: true, reason: "the readers are full" }]),
    );
    expect(failed.ended).toBeInstanceOf(NotFollowed);
    expect(String(failed.ended)).toContain("the readers are full");
    // Unknown after the wait (an engine restarted since the cover was asked for): no R2 looks.
    const unknown = await unfollowed(async () => "unknown");
    expect(unknown.ended).toBeInstanceOf(NotFollowed);
    expect(unknown.opens).toBe(1);
    // The follow's call failing before it said anything: planned again, never reopened.
    const cut = await unfollowed(() => Promise.reject(new Error("reset")));
    expect(cut.ended).toBeInstanceOf(NotFollowed);
    expect(cut.opens).toBe(1);
  });

  it("is reopened, as a clone's flight is, once the engine has said it knows the cover", async () => {
    const c = await cover("r4242");
    let n = 0;
    const out = await read(
      coverFollowed(
        env,
        {
          follow: async () => {
            n++;
            return n === 1
              ? events([{ progress: { counted: 50, written: 0 } }], "cut")
              : events([
                  { stored: 0 },
                  { stored: 1 },
                  { stored: 2 },
                  { done: true, total: 34, trailer: c.trailer, parts: c.parts },
                ]);
          },
        },
        "r4242",
        {
          prefix: `r4242/${name}`,
          plan: { hash: "c".repeat(64), ...PLAN },
          head,
        },
      ),
    );
    expect(n).toBe(2);
    expect(out.slice(out.length - 34)).toEqual(c.pack);
  });

  it("reads nothing, and asks the engine nothing, when the wait line names another repository's cover", async () => {
    await cover("r4243");
    let asked = false;
    const failed = await read(
      coverFollowed(
        env,
        {
          follow: async () => {
            asked = true;
            return events([]);
          },
        },
        "r4242",
        {
          prefix: `r4243/${name}`,
          plan: { hash: "c".repeat(64), ...PLAN },
          head,
        },
      ),
    ).then(
      () => "read",
      (e: unknown) => String(e),
    );
    expect(failed).toContain("aren't this repository's");
    expect(asked).toBe(false);
  });
});

describe("orElse", () => {
  const text = (t: string): ReadableStream<Uint8Array> =>
    new Response(t).body ?? new ReadableStream();
  const failing = (e: Error): ReadableStream<Uint8Array> =>
    new ReadableStream({
      start(c) {
        c.enqueue(encoder.encode("progress;"));
      },
      pull(c) {
        c.error(e);
      },
    });

  it("serves the fallback's bytes after a NotFollowed, and only then asks for them", async () => {
    let asked = 0;
    const out = await read(
      orElse(failing(new NotFollowed("never knew it")), async () => {
        asked++;
        return text("PACK the plan's");
      }),
    );
    expect(new TextDecoder().decode(out)).toBe("progress;PACK the plan's");
    expect(asked).toBe(1);
    const whole = await read(
      orElse(text("PACK the cover"), async () => {
        asked++;
        return text("never");
      }),
    );
    expect(new TextDecoder().decode(whole)).toBe("PACK the cover");
    expect(asked).toBe(1);
  });

  it("ends with any other failure, as the follow would have, and with the fallback's own", async () => {
    await expect(
      read(
        orElse(failing(new Error("cut mid-pack")), async () => text("never")),
      ),
    ).rejects.toThrow("cut mid-pack");
    await expect(
      read(
        orElse(failing(new NotFollowed("unknown")), async () =>
          failing(new NotFollowed("again")),
        ),
      ),
    ).rejects.toThrow("again");
  });
});
