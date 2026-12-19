// git's protocol against repo's fixtures (apps/repo/test/fixtures/packs): each request git builds is
// the fixture's request, and each answer, replayed, becomes what a git client reads.
import { describe, expect, it } from "vitest";
import refsReceiveV0 from "@githost/repo/fixtures/packs/refs-receive-v0.json" with { type: "json" };
import refsUploadV2 from "@githost/repo/fixtures/packs/refs-upload-v2.json" with { type: "json" };
import refsUnborn from "@githost/repo/fixtures/packs/refs-unborn.json" with { type: "json" };
import fetchStream from "@githost/repo/fixtures/packs/fetch-stream.json" with { type: "json" };
import fetchEngine from "@githost/repo/fixtures/packs/fetch-engine.json" with { type: "json" };
import fetchRefused from "@githost/repo/fixtures/packs/fetch-refused.json" with { type: "json" };
import receiveOk from "@githost/repo/fixtures/packs/receive-ok.json" with { type: "json" };
import receiveRefused from "@githost/repo/fixtures/packs/receive-refused.json" with { type: "json" };
import {
  Framed,
  infoRefsBody,
  isFetchLine,
  isReceiveLine,
  lsRefsBody,
  ListTooLong,
  MAX_RECEIVE_HEAD,
  readReceive,
  readUpload,
  refsForInfo,
  refsForLsRefs,
  renderFetch,
  type Quiet,
  renderReceive,
  terminated,
} from "../src/protocol.ts";
import type { RefsResult } from "@githost/repo/packs";
import { pkt, WireError } from "../src/wire/wire.ts";

const repo = { owner: "acme", name: "widgets" };
const enc = new TextEncoder();
const dec = new TextDecoder();

/** A fixture's answer as repo sends it: JSON lines, and each string naming raw bytes as those bytes. */
function answer(
  lines: readonly unknown[],
  raw: (name: string) => Uint8Array,
): ReadableStream<Uint8Array> {
  const parts = lines.map((l) =>
    typeof l === "string" ? raw(l) : enc.encode(`${JSON.stringify(l)}\n`),
  );
  return new ReadableStream({
    start(c) {
      // One byte at a time for the first part, so a line split across chunks is read whole.
      parts.forEach((p, i) => {
        if (i > 0) return c.enqueue(p);
        for (const b of p) c.enqueue(new Uint8Array([b]));
      });
      c.close();
    },
  });
}

async function all(s: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** pkt-lines, decoded: text for data lines, "0000"/"0001" for flush and delim, bands kept as `<band>|text`. */
function pkts(b: Uint8Array, bands = false): string[] {
  const out: string[] = [];
  let at = 0;
  while (at < b.length) {
    const n = Number.parseInt(dec.decode(b.subarray(at, at + 4)), 16);
    if (n === 0 || n === 1) {
      out.push(n === 0 ? "0000" : "0001");
      at += 4;
      continue;
    }
    const body = b.subarray(at + 4, at + n);
    out.push(
      bands ? `${body[0]}|${dec.decode(body.subarray(1))}` : dec.decode(body),
    );
    at += n;
  }
  return out;
}

function fail(what: string): never {
  throw new Error(`fixture: ${what}`);
}

const PACK = enc.encode("PACK....pretend pack bytes....trailer");

function raw(name: string): Uint8Array {
  if (name === "the raw pack") return PACK;
  const m = /^(\d+) bytes/.exec(name);
  if (m !== null) {
    // The engine's own lines: a NAK, padded with a shallow line to the stated length.
    const nak = pkt("NAK\n");
    const pad = Number(m[1]) - nak.length;
    return new Uint8Array([
      ...pkt(`shallow ${"3".repeat(pad - 13)}\n`),
      ...nak,
    ]);
  }
  throw new Error(`fixture names bytes this test doesn't make: ${name}`);
}

describe("refs", () => {
  it("asks /git/refs what the fixtures ask, for info/refs and ls-refs", () => {
    expect(refsForInfo(repo, "receive-pack", false)).toEqual(
      refsReceiveV0.request,
    );
    expect(
      refsForLsRefs(repo, [
        "symrefs",
        "peel",
        "unborn",
        "ref-prefix refs/heads/",
      ]),
    ).toEqual(refsUploadV2.request);
    expect(refsForLsRefs(repo, ["symrefs", "peel", "unborn"])).toEqual(
      refsUnborn.request,
    );
  });

  it("advertises receive-pack with repo's capabilities and peeled tags", () => {
    const lines = pkts(
      infoRefsBody("receive-pack", false, refsReceiveV0.response),
    );
    expect(lines[0]).toBe("# service=git-receive-pack\n");
    expect(lines[1]).toBe("0000");
    expect(lines[2]).toMatch(/^2{40} refs\/heads\/main\0/);
    const caps = (lines[2] ?? "").split("\0")[1]?.trim().split(" ") ?? [];
    expect(caps).toEqual(
      expect.arrayContaining(["report-status", "atomic", "push-options"]),
    );
    expect(caps.at(-1)).toBe("agent=githost/0.1");
    expect(lines).toContain(`${"5".repeat(40)} refs/tags/v1\n`);
    // receive-pack never advertises peeled tags; upload-pack does.
    expect(lines.some((l) => l.includes("^{}"))).toBe(false);
    expect(lines.at(-1)).toBe("0000");
    const upload = pkts(
      infoRefsBody("upload-pack", false, refsReceiveV0.response),
    );
    expect(upload).toContain(`${"1".repeat(40)} refs/tags/v1^{}\n`);
    expect(upload[2]).toMatch(/symref=HEAD:refs\/heads\/main/);
  });

  it("answers v2 info/refs with the capability advertisement only", () => {
    const lines = pkts(
      infoRefsBody("upload-pack", true, refsUploadV2.response),
    );
    expect(lines[0]).toBe("version 2\n");
    expect(lines.some((l) => l.startsWith("ls-refs"))).toBe(true);
    expect(lines.some((l) => l.startsWith("fetch"))).toBe(true);
  });

  it("lists refs for ls-refs, and nothing but the flush for an unborn HEAD", () => {
    const r: RefsResult = refsUploadV2.response;
    // A ref-prefix that HEAD doesn't match leaves HEAD out, as git's own server does.
    expect(pkts(lsRefsBody(["symrefs", "ref-prefix refs/heads/"], r))).toEqual([
      `${"2".repeat(40)} refs/heads/main\n`,
      "0000",
    ]);
    expect(pkts(lsRefsBody(["symrefs"], r))).toEqual([
      `${"2".repeat(40)} HEAD symref-target:refs/heads/main\n`,
      `${"2".repeat(40)} refs/heads/main\n`,
      "0000",
    ]);
    expect(
      pkts(lsRefsBody(["symrefs", "unborn"], refsUnborn.response)),
    ).toEqual(["0000"]);
  });

  it("answers HEAD for `ref-prefix HEAD` alone, though the refs came narrowed to it (git fetch origin HEAD)", () => {
    const r: RefsResult = { ...refsUploadV2.response, refs: [] };
    expect(pkts(lsRefsBody(["symrefs", "ref-prefix HEAD"], r))).toEqual([
      `${"2".repeat(40)} HEAD symref-target:refs/heads/main\n`,
      "0000",
    ]);
  });
});

describe("fetch", () => {
  it("reads a v0 shallow fetch into the fixture's head", () => {
    const body = new Uint8Array([
      ...pkt(
        `want ${"2".repeat(40)} multi_ack_detailed side-band-64k ofs-delta shallow\n`,
      ),
      ...pkt("deepen 1\n"),
      ...enc.encode("0000"),
      ...pkt("done\n"),
    ]);
    const call = readUpload(repo, body, false);
    expect(call.kind).toBe("fetch");
    if (call.kind !== "fetch") return;
    expect(call.head).toEqual(fetchEngine.request.head);
    expect(call.max).toBe(65515);
  });

  it("refuses a request it can't parse, as WireError", () => {
    expect(() => readUpload(repo, enc.encode("zzzz"), false)).toThrow(
      WireError,
    );
  });

  it("renders a streamed fetch: packfile, then the pack on band 1, then the flush", async () => {
    const out = await all(
      renderFetch(new Framed(answer(fetchStream.response, raw)), {
        v2: true,
        caps: fetchStream.request.head.caps,
        done: true,
        max: 65515,
      }),
    );
    expect(pkts(out, true)).toEqual([
      `${"packfile\n".charCodeAt(0)}|${"packfile\n".slice(1)}`,
      `1|${dec.decode(PACK)}`,
      "0000",
    ]);
  });

  it("writes the engine's lines verbatim, progress on band 2, the pack on the band it names", async () => {
    const out = await all(
      renderFetch(new Framed(answer(fetchEngine.response, raw)), {
        v2: false,
        caps: fetchEngine.request.head.caps,
        done: true,
        max: 65515,
      }),
    );
    const engine = raw("53 bytes");
    expect(out.subarray(0, engine.length)).toEqual(engine);
    expect(pkts(out.subarray(engine.length), true)).toEqual([
      "2|Counting objects: 3, done.\n",
      `1|${dec.decode(PACK)}`,
      "0000",
    ]);
  });

  it("turns repo's refusal into git's ERR line", async () => {
    const out = await all(
      renderFetch(new Framed(answer(fetchRefused.response, raw)), {
        v2: false,
        caps: [],
        done: true,
        max: 0,
      }),
    );
    const [line] = pkts(out);
    expect(line).toMatch(/^ERR /);
  });

  it("says on band 3 why a pack broke after it started, so git names the cause", async () => {
    const parts = fetchStream.response.map((l) =>
      typeof l === "string" ? raw(l) : enc.encode(`${JSON.stringify(l)}\n`),
    );
    // The head, the pack's first bytes, then the connection drops: on a later read, as it does.
    const sent = [...parts.slice(0, -1), PACK.subarray(0, 8)];
    const broken = new ReadableStream<Uint8Array>({
      pull(c) {
        const next = sent.shift();
        if (next === undefined) c.error(new Error("Network connection lost."));
        else c.enqueue(next);
      },
    });
    const out = await all(
      renderFetch(new Framed(broken), {
        v2: true,
        caps: fetchStream.request.head.caps,
        done: true,
        max: 65515,
      }),
    );
    expect(pkts(out, true).at(-1)).toBe(
      "3|githost: the pack was cut short (Network connection lost.); fetch again\n",
    );
  });

  it("says on band 3 that an answer which ends in the packfile section before its pack was cut short", async () => {
    // The stream's head, then nothing: the object relaying it was reset before the pack began.
    const head = fetchStream.response[0];
    const ended = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(`${JSON.stringify(head)}\n`));
        c.close();
      },
    });
    const out = await all(
      renderFetch(new Framed(ended), {
        v2: true,
        caps: fetchStream.request.head.caps,
        done: true,
        max: 65515,
      }),
    );
    expect(pkts(out, true).at(-1)).toBe(
      "3|githost: the pack was cut short (it ended before the pack); fetch again\n",
    );
  });

  it("says in an ERR line that an answer broke before its packfile section began", async () => {
    // A progress line, then the connection drops before the stream's head.
    const sent = [
      enc.encode(`${JSON.stringify({ progress: "Counting\n" })}\n`),
    ];
    const broken = new ReadableStream<Uint8Array>({
      pull(c) {
        const next = sent.shift();
        if (next === undefined) c.error(new Error("Network connection lost."));
        else c.enqueue(next);
      },
    });
    const out = await all(
      renderFetch(new Framed(broken), {
        v2: true,
        caps: fetchStream.request.head.caps,
        done: true,
        max: 65515,
      }),
    );
    expect(pkts(out).at(-1)).toBe(
      "ERR githost: the answer was cut short (Network connection lost.); fetch again\n",
    );
  });

  it("sends no keepalive in a v2 round that ends at its NAK, where no pack follows", async () => {
    // No `done` and nothing in common: the engine answers its acknowledgments, NAK and a flush,
    // with no sideband, and git reads them as pkt-lines; a band byte there would be an error.
    const nak = new Uint8Array([
      ...pkt("acknowledgments\n"),
      ...pkt("NAK\n"),
      ...enc.encode("0000"),
    ]);
    for (const answer of [
      // As repo answers it: the engine's whole body, unframed.
      [{ engine: { bytes: 0, sideband: 0 } }, { pack: true }, nak],
      // And as if it came with a sideband: no `packfile` header, so no section either.
      [{ engine: { bytes: nak.length, sideband: 2 } }, nak],
    ]) {
      let letGo = (): void => undefined;
      const gate = new Promise<void>((r) => {
        letGo = r;
      });
      const sent: (Uint8Array | Promise<void>)[] = [
        ...answer.map((l) =>
          l instanceof Uint8Array ? l : enc.encode(`${JSON.stringify(l)}\n`),
        ),
        gate,
      ];
      const body = new ReadableStream<Uint8Array>({
        async pull(c) {
          const next = sent.shift();
          if (next === undefined) return c.close();
          if (next instanceof Promise) await next;
          else c.enqueue(next);
        },
      });
      let spells = 0;
      const quiet: Quiet = () => {
        spells++;
        return { done: Promise.resolve(), cancel: () => undefined };
      };
      const reader = renderFetch(
        new Framed(body),
        {
          v2: true,
          caps: [...fetchEngine.request.head.caps, "no-progress"],
          done: false,
          max: 65515,
        },
        quiet,
      ).getReader();
      const chunks: Uint8Array[] = [];
      const drained = (async () => {
        for (;;) {
          const r = await reader.read();
          if (r.done) return;
          chunks.push(r.value);
        }
      })();
      // Repo goes quiet after the NAK: any wait raced against a quiet spell would win here.
      await new Promise((r) => setTimeout(r, 0));
      letGo();
      await drained;
      expect(spells).toBe(0);
      const out = new Uint8Array(chunks.flatMap((c) => [...c]));
      expect(out.subarray(0, nak.length)).toEqual(nak);
    }
  });

  it("in v2, sends its first keepalive only after the engine's `packfile` header", async () => {
    // The engine's v2 answer for a `done` fetch is the section header alone: its lines end with it,
    // so a quiet spell after them (the count, before the pack line) is inside the section.
    const header = pkt("packfile\n");
    let letGo = (): void => undefined;
    const gate = new Promise<void>((r) => {
      letGo = r;
    });
    const sent: (Uint8Array | Promise<void>)[] = [
      enc.encode(
        `${JSON.stringify({ engine: { bytes: header.length, sideband: 2 } })}\n`,
      ),
      header,
      gate,
      enc.encode(`${JSON.stringify({ pack: true, bytes: PACK.length })}\n`),
      PACK,
    ];
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        const next = sent.shift();
        if (next === undefined) return c.close();
        if (next instanceof Promise) await next;
        else c.enqueue(next);
      },
    });
    const spells: (() => void)[] = [];
    const quiet: Quiet = () => {
      let end = (): void => undefined;
      const done = new Promise<void>((r) => {
        end = r;
      });
      spells.push(end);
      return { done, cancel: () => undefined };
    };
    const reader = renderFetch(
      new Framed(body),
      {
        v2: true,
        caps: [...fetchEngine.request.head.caps, "no-progress"],
        done: true,
        max: 65515,
      },
      quiet,
    ).getReader();
    const first = await reader.read();
    // Before the engine's line, nothing waited on a quiet spell: git still reads pkt-lines there.
    expect(spells).toHaveLength(0);
    const alive = reader.read();
    await new Promise((r) => setTimeout(r, 0));
    spells.at(-1)?.();
    const second = await alive;
    letGo();
    const chunks = [first.value, second.value];
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      chunks.push(r.value);
    }
    const out = new Uint8Array(
      chunks.reduce((n, b) => n + (b?.length ?? 0), 0),
    );
    let at = 0;
    for (const b of chunks) {
      if (b === undefined) continue;
      out.set(b, at);
      at += b.length;
    }
    expect(pkts(out.subarray(0, header.length))).toEqual(["packfile\n"]);
    expect(pkts(out.subarray(header.length), true)).toEqual([
      "1|",
      `1|${dec.decode(PACK)}`,
      "0000",
    ]);
  });

  it("sends git a keepalive for each quiet spell between a pack's parts, and loses no byte", async () => {
    // The engine's bytes, the pack line and the pack's first half; then repo goes quiet until let go.
    const half = PACK.length >> 1;
    let letGo = (): void => undefined;
    const gate = new Promise<void>((r) => {
      letGo = r;
    });
    const sent: (Uint8Array | Promise<void>)[] = [
      enc.encode(`${JSON.stringify({ engine: { bytes: 53, sideband: 2 } })}\n`),
      raw("53 bytes"),
      enc.encode(`${JSON.stringify({ pack: true, bytes: PACK.length })}\n`),
      PACK.subarray(0, half),
      gate,
      PACK.subarray(half),
    ];
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        const next = sent.shift();
        if (next === undefined) return c.close();
        if (next instanceof Promise) {
          await next;
          const after = sent.shift();
          if (after !== undefined && !(after instanceof Promise))
            c.enqueue(after);
          return;
        }
        c.enqueue(next);
      },
    });
    // Quiet spells that end when the test says: each one a keepalive, if the read is still waiting.
    const spells: (() => void)[] = [];
    const quiet: Quiet = () => {
      let end = (): void => undefined;
      const done = new Promise<void>((r) => {
        end = r;
      });
      spells.push(end);
      return { done, cancel: () => undefined };
    };
    const reader = renderFetch(
      new Framed(body),
      {
        v2: false,
        caps: [...fetchEngine.request.head.caps, "no-progress"],
        done: true,
        max: 65515,
      },
      quiet,
    ).getReader();
    const chunks: Uint8Array[] = [];
    const take = async (): Promise<void> => {
      const r = await reader.read();
      if (!r.done) chunks.push(r.value);
    };
    await take(); // the engine's own bytes
    await take(); // the first half, on band 1
    const next = take();
    await new Promise((r) => setTimeout(r, 0));
    spells.at(-1)?.();
    await next;
    const again = take();
    await new Promise((r) => setTimeout(r, 0));
    spells.at(-1)?.();
    await again;
    letGo();
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      chunks.push(r.value);
    }
    const out = new Uint8Array(chunks.reduce((n, b) => n + b.length, 0));
    let at = 0;
    for (const b of chunks) {
      out.set(b, at);
      at += b.length;
    }
    const engine = raw("53 bytes");
    expect(out.subarray(0, engine.length)).toEqual(engine);
    expect(pkts(out.subarray(engine.length), true)).toEqual([
      `1|${dec.decode(PACK.subarray(0, half))}`,
      "1|",
      "1|",
      `1|${dec.decode(PACK.subarray(half))}`,
      "0000",
    ]);
  });

  it("keeps a quiet client's answer alive inside the pack section, and never before it", async () => {
    // Before the engine's bytes, an empty line says nothing; after them, a count the client asked
    // not to hear, and an empty line, are each git's keepalive: an empty band-1 packet.
    const sent = [
      enc.encode(`${JSON.stringify({ progress: "" })}\n`),
      enc.encode(`${JSON.stringify({ engine: { bytes: 53, sideband: 2 } })}\n`),
      raw("53 bytes"),
      enc.encode(`${JSON.stringify({ progress: "Counting objects: 7\r" })}\n`),
      enc.encode(`${JSON.stringify({ progress: "" })}\n`),
      enc.encode(`${JSON.stringify({ pack: true, bytes: PACK.length })}\n`),
      PACK,
    ];
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        const next = sent.shift();
        if (next === undefined) c.close();
        else c.enqueue(next);
      },
    });
    const out = await all(
      renderFetch(new Framed(body), {
        v2: false,
        caps: [...fetchEngine.request.head.caps, "no-progress"],
        done: true,
        max: 65515,
      }),
    );
    const engine = raw("53 bytes");
    expect(out.subarray(0, engine.length)).toEqual(engine);
    expect(pkts(out.subarray(engine.length), true)).toEqual([
      "1|",
      "1|",
      `1|${dec.decode(PACK)}`,
      "0000",
    ]);
  });

  it("says on band 3 an answer that broke after the engine's bytes, before its pack line", async () => {
    // A flight's follow: the engine's lines opened the packfile section, its count went on band 2,
    // then the build failed before the pack's first byte.
    const sent = [
      enc.encode(`${JSON.stringify({ engine: { bytes: 53, sideband: 2 } })}\n`),
      raw("53 bytes"),
      enc.encode(`${JSON.stringify({ progress: "Counting objects: 7\r" })}\n`),
    ];
    const broken = new ReadableStream<Uint8Array>({
      pull(c) {
        const next = sent.shift();
        if (next === undefined)
          c.error(new Error("the engine couldn't build the pack: out of disk"));
        else c.enqueue(next);
      },
    });
    const out = await all(
      renderFetch(new Framed(broken), {
        v2: false,
        caps: fetchEngine.request.head.caps,
        done: true,
        max: 65515,
      }),
    );
    const engine = raw("53 bytes");
    expect(pkts(out.subarray(engine.length), true)).toEqual([
      "2|Counting objects: 7\r",
      "3|githost: the pack was cut short (the engine couldn't build the pack: out of disk); fetch again\n",
    ]);
  });

  /** fetchStream's answer with the pack line saying `bytes`, then `pack` as its bytes, then a clean end. */
  function counted(
    bytes: number,
    pack: Uint8Array,
  ): ReadableStream<Uint8Array> {
    const parts = fetchStream.response.map((l) =>
      typeof l === "string"
        ? raw(l)
        : enc.encode(
            `${JSON.stringify("pack" in l ? { pack: true, bytes } : l)}\n`,
          ),
    );
    const sent = [...parts.slice(0, -1), pack];
    return new ReadableStream<Uint8Array>({
      pull(c) {
        const next = sent.shift();
        if (next === undefined) c.close();
        else c.enqueue(next);
      },
    });
  }

  const v2Call = {
    v2: true,
    caps: fetchStream.request.head.caps,
    done: true,
    max: 65515,
  };

  it("says on band 3 that a pack which ends cleanly short of its length was cut short", async () => {
    const out = await all(
      renderFetch(
        new Framed(counted(PACK.length, PACK.subarray(0, 8))),
        v2Call,
      ),
    );
    expect(pkts(out, true).at(-1)).toBe(
      `3|githost: the pack was cut short (8 of ${String(PACK.length)} bytes); fetch again\n`,
    );
  });

  it("ends a pack of exactly its length as before, with the flush", async () => {
    const out = await all(
      renderFetch(new Framed(counted(PACK.length, PACK)), v2Call),
    );
    expect(pkts(out, true).at(-1)).toBe("0000");
  });

  it("says an error after a clone's wait on band 3, inside the packfile section, never as ERR", async () => {
    const stream = fetchStream.response.find(
      (l) => typeof l !== "string" && "stream" in l,
    );
    const lines = [
      stream,
      { progress: "githost: building one pack for this repository's clones" },
      {
        error:
          "githost: the pack for this clone couldn't be built (out of disk); try again",
      },
    ];
    const out = pkts(
      await all(
        renderFetch(
          new Framed(
            new Response(lines.map((l) => JSON.stringify(l) + "\n").join(""))
              .body ?? new ReadableStream(),
          ),
          v2Call,
        ),
      ),
      true,
    );
    // Said without an ending, it reaches the wire as a line git prints at once.
    expect(out).toContain(
      "2|githost: building one pack for this repository's clones\n",
    );
    expect(out.at(-1)).toBe(
      "3|githost: the pack for this clone couldn't be built (out of disk); try again\n",
    );
    expect(out.some((p) => p.startsWith("ERR "))).toBe(false);
  });

  it("ends a progress line with \\n when it has no ending, keeping \\r, \\n and the keepalive as they are", async () => {
    const stream = fetchStream.response.find(
      (l) => typeof l !== "string" && "stream" in l,
    );
    const lines = [
      stream,
      { progress: "githost: waiting, 5 s so far" },
      { progress: "Counting objects: 7\r" },
      { progress: "Counting objects: 7, done.\n" },
      { progress: "" },
      { error: "githost: stop here" },
    ];
    const out = pkts(
      await all(
        renderFetch(
          new Framed(
            new Response(lines.map((l) => JSON.stringify(l) + "\n").join(""))
              .body ?? new ReadableStream(),
          ),
          v2Call,
        ),
      ),
      true,
    );
    const band2 = out.filter((p) => p.startsWith("2|"));
    expect(band2).toEqual([
      "2|githost: waiting, 5 s so far\n",
      "2|Counting objects: 7\r",
      "2|Counting objects: 7, done.\n",
    ]);
    expect(terminated("")).toBe("");
  });

  it("takes a pack line with or without its length, and nothing else in it", () => {
    expect(isFetchLine({ pack: true })).toBe(true);
    expect(isFetchLine({ pack: true, bytes: 1234 })).toBe(true);
    expect(isFetchLine({ pack: true, bytes: -1 })).toBe(false);
    expect(isFetchLine({ pack: true, bytes: "12" })).toBe(false);
  });

  it("refuses a line from repo that isn't a FetchLine", async () => {
    const s = renderFetch(
      new Framed(answer([{ stream: { acks: "no" } }], raw)),
      {
        v2: false,
        caps: [],
        done: true,
        max: 0,
      },
    );
    await expect(all(s)).rejects.toThrow(/unexpected line/);
  });

  it("checks every fixture's lines", () => {
    for (const l of [
      ...fetchStream.response,
      ...fetchEngine.response,
      ...fetchRefused.response,
    ])
      if (typeof l !== "string") expect(isFetchLine(l)).toBe(true);
    for (const l of [...receiveOk.response, ...receiveRefused.response])
      expect(isReceiveLine(l)).toBe(true);
  });
});

describe("receive", () => {
  const cmd =
    receiveOk.request.head.commands[0] ?? fail("receive-ok has a command");

  function pushBody(
    caps: string,
    pack: Uint8Array,
  ): ReadableStream<Uint8Array> {
    return answer(["commands", "pack"], (n) =>
      n === "commands"
        ? new Uint8Array([
            ...pkt(`${cmd.old} ${cmd.new} ${cmd.ref}\0${caps}\n`),
            ...enc.encode("0000"),
          ])
        : pack,
    );
  }

  it("reads the command list into the fixture's head and leaves the pack unread", async () => {
    const call = await readReceive(
      repo,
      new Framed(
        pushBody("report-status side-band-64k agent=git/2.50.0", PACK),
      ),
      2048,
    );
    expect(call.head).toEqual(receiveOk.request.head);
    expect(call.max).toBe(65515);
    expect(call.pack).not.toBeNull();
    expect(await all(call.pack!)).toEqual(PACK);
  });

  it("passes a ref name git wouldn't accept to repo, which refuses that ref alone", async () => {
    const bad = answer(
      ["c"],
      () =>
        new Uint8Array([
          ...pkt(`${cmd.old} ${cmd.new} refs/heads/a..b\0report-status\n`),
          ...enc.encode("0000"),
        ]),
    );
    const call = await readReceive(repo, new Framed(bad));
    expect(call.head.commands.map((c) => c.ref)).toEqual(["refs/heads/a..b"]);
  });

  it("refuses a command list longer than its bound, with the capabilities it asked for", async () => {
    const first = pkt(
      `${cmd.old} ${cmd.new} refs/heads/a\0report-status side-band-64k\n`,
    );
    const line = pkt(`${cmd.old} ${cmd.new} refs/heads/${"x".repeat(900)}\n`);
    const many = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(first);
        for (let n = 0; n <= MAX_RECEIVE_HEAD / line.length + 1; n++)
          c.enqueue(line);
        c.close();
      },
    });
    const refused = await readReceive(repo, new Framed(many)).catch(
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(ListTooLong);
    expect(refused instanceof ListTooLong ? refused.capabilities : []).toEqual([
      "report-status",
      "side-band-64k",
    ]);
  });

  it("reads a shallow clone's push, and the capabilities behind its boundary when its list is too long", async () => {
    const shallow = pkt(`shallow ${"c".repeat(40)}`);
    const first = pkt(`${cmd.old} ${cmd.new} refs/heads/a\0report-status\n`);
    const body = answer(
      ["c"],
      () => new Uint8Array([...shallow, ...first, ...enc.encode("0000")]),
    );
    const call = await readReceive(repo, new Framed(body));
    expect(call.shallow).toBe(true);
    expect(call.head.commands.map((c) => c.ref)).toEqual(["refs/heads/a"]);
    const line = pkt(`${cmd.old} ${cmd.new} refs/heads/${"x".repeat(900)}\n`);
    const many = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(shallow);
        c.enqueue(first);
        for (let n = 0; n <= MAX_RECEIVE_HEAD / line.length + 1; n++)
          c.enqueue(line);
        c.close();
      },
    });
    const refused = await readReceive(repo, new Framed(many)).catch(
      (e: unknown) => e,
    );
    expect(refused instanceof ListTooLong ? refused.capabilities : []).toEqual([
      "report-status",
    ]);
  });

  it("tells a shallow clone how to push history the repository doesn't have", async () => {
    const render = async (shallow: boolean): Promise<string> =>
      dec.decode(
        await all(
          renderReceive(
            new Framed(
              answer(
                [
                  {
                    report: {
                      unpack: `missing object ${"b".repeat(40)}`,
                      refs: [{ ref: "refs/heads/a", error: "unpacker error" }],
                    },
                  },
                ],
                raw,
              ),
            ),
            {
              max: 65515,
              quiet: false,
              shallow,
              site: "https://githost.example/acme/kiosk",
            },
          ),
        ),
      );
    expect(await render(true)).toContain("git fetch --unshallow");
    expect(await render(false)).not.toContain("shallow");
  });

  it("says on band 3 why a push's answer broke or ended before its report, so git doesn't just hang up", async () => {
    const call = {
      max: 65515,
      quiet: false,
      shallow: false,
      site: "https://githost.example/acme/kiosk",
    };
    const progress = enc.encode(
      `${JSON.stringify({ progress: "Resolving deltas\n" })}\n`,
    );
    let sent = false;
    const broken = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent) return c.error(new Error("Network connection lost."));
        sent = true;
        c.enqueue(progress);
      },
    });
    const cut = pkts(await all(renderReceive(new Framed(broken), call)), true);
    expect(cut).toEqual([
      "2|Resolving deltas\n",
      "3|githost: the push's answer was cut short (Network connection lost.); fetch to see whether it arrived, then push again\n",
    ]);
    const ended = pkts(
      await all(renderReceive(new Framed(answer([], raw)), call)),
      true,
    );
    expect(ended).toEqual([
      "3|githost: the push's answer was cut short (it ended before its report); fetch to see whether it arrived, then push again\n",
    ]);
  });

  it("renders progress on band 2 and the report as report-status", async () => {
    const out = await all(
      renderReceive(new Framed(answer(receiveOk.response, raw)), {
        max: 65515,
        quiet: false,
        shallow: false,
        site: "https://githost.example/acme/kiosk",
      }),
    );
    const lines = pkts(out, true);
    expect(lines[0]).toBe("2|Resolving deltas: 100% (2/2), done.\n");
    const report = lines
      .slice(1)
      .filter((l) => l.startsWith("1|"))
      .map((l) => l.slice(2))
      .join("");
    expect(pkts(enc.encode(report))).toEqual([
      "unpack ok\n",
      "ok refs/heads/main\n",
      "0000",
    ]);
  });

  it("writes the report's messages on band 2 before report-status, to a quiet client too", async () => {
    const out = await all(
      renderReceive(
        new Framed(
          answer(
            [
              { progress: "Resolving deltas\n" },
              {
                report: {
                  unpack: "ok",
                  refs: [{ ref: "refs/heads/geo", ok: true }],
                  messages: ["overlap: src/map.ts also changing on maps"],
                  links: [
                    {
                      text: "Opened pull request #13 (refs/for/main)",
                      path: "/pull/13",
                    },
                    {
                      text: "If they held a secret, change it first, then have an administrator remove them for good",
                      path: "/docs/api/archived-refs#removing-one-for-good",
                      root: true,
                    },
                  ],
                  link: {
                    text: "overlap: see pull request #12",
                    path: "/pull/12/files",
                  },
                },
              },
            ],
            raw,
          ),
        ),
        {
          max: 65515,
          quiet: true,
          shallow: false,
          site: "https://githost.example/acme/kiosk",
        },
      ),
    );
    const lines = pkts(out, true);
    expect(lines[0]).toBe(
      "2|overlap: src/map.ts also changing on maps\n" +
        "Opened pull request #13 (refs/for/main): https://githost.example/acme/kiosk/pull/13\n" +
        "If they held a secret, change it first, then have an administrator remove them for good: https://githost.example/docs/api/archived-refs#removing-one-for-good\n" +
        "overlap: see pull request #12: https://githost.example/acme/kiosk/pull/12/files\n",
    );
    expect(lines.slice(1).every((l) => !l.startsWith("2|"))).toBe(true);
  });

  it("writes no control character a path may hold: no fake remote: line, no terminal escape", async () => {
    const out = await all(
      renderReceive(
        new Framed(
          answer(
            [
              {
                report: {
                  unpack: "ok",
                  refs: [{ ref: "refs/heads/geo", ok: true }],
                  messages: [
                    "overlap: a\nremote: fake\x1b[31m\u009b1m.ts also changing on maps",
                  ],
                  link: {
                    text: "overlap: see \r x",
                    path: "/pull/1/files\x7f",
                  },
                },
              },
            ],
            raw,
          ),
        ),
        {
          max: 65515,
          quiet: false,
          shallow: false,
          site: "https://githost.example/acme/kiosk",
        },
      ),
    );
    const band2 = pkts(out, true).filter((l) => l.startsWith("2|"));
    expect(band2).toEqual([
      "2|overlap: a?remote: fake?[31m?1m.ts also changing on maps\n" +
        "overlap: see ? x: https://githost.example/acme/kiosk/pull/1/files?\n",
    ]);
  });
});

describe("Framed's slices", () => {
  it("reads its lines as they come, then the rest through its slicer, from the first byte after them", async () => {
    const enc = new TextEncoder();
    const pieces = [
      enc.encode('{"pack":true}\n'),
      enc.encode("ab"),
      enc.encode("cd"),
      enc.encode("ef"),
    ];
    const seen: Uint8Array[][] = [];
    // A slicer that hands the rest on as one chunk, and records what it was given.
    const whole = (body: ReadableStream<Uint8Array>) =>
      new ReadableStream<Uint8Array>({
        async start(c) {
          const got: Uint8Array[] = [];
          for await (const b of body) got.push(b);
          seen.push(got);
          c.enqueue(new Uint8Array(got.flatMap((b) => [...b])));
          c.close();
        },
      });
    const framed = new Framed(
      new ReadableStream<Uint8Array>({
        start(c) {
          for (const p of pieces) c.enqueue(p);
          c.close();
        },
      }),
      whole,
    );
    expect(
      await framed.line((v): v is { pack: true } => typeof v === "object"),
    ).toEqual({ pack: true });
    // Nothing was sliced to read the line.
    expect(seen).toEqual([]);
    expect(new TextDecoder().decode((await framed.read()) ?? undefined)).toBe(
      "abcdef",
    );
    expect(await framed.read()).toBeNull();
    expect(seen).toHaveLength(1);
  });
});
