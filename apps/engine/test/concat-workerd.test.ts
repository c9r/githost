// The concat's length, pinned (engine.ts concatBytes): repo sends git the length of the pack the
// engine's POST /packs/concat will stream, and git counts what it relays against it, so a drift on
// either side would turn every working streamed clone into "cut short". Here git makes real packs,
// they're stored in R2, service.ts concatenated runs over them in the Workers runtime, and its
// answer is exactly concatBytes of their stored sizes long, and a pack git itself takes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "../../../config/worker-config.ts";

let mf: Miniflare;
/** The three packs' objects together: the concat's header count. */
let objects = 0;
const dir = mkdtempSync(join(tmpdir(), "concat-"));

function git(args: readonly string[], input?: string): Buffer {
  return execFileSync("git", ["-C", dir, ...args], {
    input,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  });
}

/** A commit of `n` files, each different enough that the pack has deltas and whole objects. */
function commit(n: number, tag: string): string {
  for (let i = 0; i < n; i++)
    writeFileSync(
      join(dir, `f${String(i)}.txt`),
      `${tag} ${String(i)}\n` + "line of text\n".repeat(50 + i),
    );
  git(["add", "-A"]);
  git(["commit", "-q", "-m", tag]);
  return git(["rev-parse", "HEAD"]).toString().trim();
}

/** The pack of what `revs` reach, as git writes it, and its object count. */
function pack(revs: string): { bytes: Uint8Array; objects: number } {
  const objects = git(["rev-list", "--objects", "--stdin"], revs)
    .toString()
    .trim()
    .split("\n");
  const bytes = git(["pack-objects", "--stdout", "--revs", "-q"], revs);
  return { bytes: new Uint8Array(bytes), objects: objects.length };
}

before(async () => {
  git(["init", "-q"]);
  const a = commit(20, "first");
  const b = commit(30, "second");
  const c = commit(25, "third");
  const packs = [pack(`${a}\n`), pack(`${b}\n^${a}\n`), pack(`${c}\n^${b}\n`)];
  const built = await build({
    stdin: {
      contents: `import { concatenated, streamedTail } from "./service.ts";
        import { concatBytes } from "./engine.ts";
        import { packKey } from "./packstore.ts";
        export default {
          async fetch(request, env) {
            const url = new URL(request.url);
            if (url.pathname === "/put") {
              await env.PACKS.put(packKey(url.searchParams.get("key")), await request.arrayBuffer());
              return new Response("ok");
            }
            const { keys, objects, tail, said, stall } = await request.json();
            const sizes = [];
            for (const k of keys)
              sizes.push(typeof k === "string" ? (await env.PACKS.head(packKey(k))).size : k.total);
            let t;
            let whole;
            if (tail !== undefined) {
              whole = Uint8Array.from(atob(tail), (c) => c.charCodeAt(0));
              // In 7-byte chunks, as a body may come: header, entries and trailer across them.
              let at = 0;
              const body = new ReadableStream({
                pull(c) {
                  // Stalled halfway, as a hop that stops sending would: no chunk, no end.
                  if (stall === true && at >= whole.length / 2) return new Promise(() => {});
                  if (at >= whole.length) return c.close();
                  c.enqueue(whole.slice(at, at + 7));
                  at += 7;
                },
              });
              try {
                t = await streamedTail(body, said ?? whole.length, stall === true ? 50 : undefined);
              } catch (e) {
                return new Response(e.message, { status: 400 });
              }
            }
            // The concat's own log lines, said back: a tail failing mid-stream must leave one.
            const logs = [];
            const log = console.log;
            console.log = (...args) => { logs.push(args.join(" ")); log(...args); };
            try {
              const body = new Uint8Array(await new Response(concatenated(env.PACKS, "r1", keys, objects, t)).arrayBuffer());
              const expected = concatBytes(sizes) + (whole === undefined ? 0 : whole.length - 32);
              return new Response(body, { headers: { "x-expected": String(expected) } });
            } catch (e) {
              return new Response(JSON.stringify({ error: e.message, logs }), { status: 502 });
            } finally {
              console.log = log;
            }
          },
        };`,
      resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    write: false,
    // node:* is workerd's own under nodejs_compat (the row meter's node:async_hooks).
    external: ["cloudflare:*", "node:*"],
  });
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "concat",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ["nodejs_compat"],
          env: { PACKS: { type: "r2" } },
          manifest: {
            mainModule: "concat.js",
            modules: {
              "concat.js": {
                type: "esm",
                contents: built.outputFiles[0]?.text ?? "",
              },
            },
          },
        },
      },
    ],
    cf: false,
    enableDevRegistry: false,
  });
  await mf.ready;
  for (const [i, p] of packs.entries()) {
    const put = await mf.dispatchFetch(
      `http://concat/put?key=r1/p${String(i)}.pack`,
      { method: "POST", body: p.bytes },
    );
    assert.equal(put.status, 200);
  }
  objects = packs.reduce((n, p) => n + p.objects, 0);
  third = packs[2] ?? { bytes: new Uint8Array(), objects: 0 };
  // The second pack again, as a cover written as a flight leaves it: PARTS parts under a prefix,
  // part 0 with the header, the last with the trailer, the cuts anywhere.
  const second = packs[1]?.bytes ?? new Uint8Array();
  const size = Math.ceil(second.length / PARTS);
  for (let n = 0; n < PARTS; n++) {
    const put = await mf.dispatchFetch(
      `http://concat/put?key=${PREFIX}/${String(n)}`,
      { method: "POST", body: second.slice(n * size, (n + 1) * size) },
    );
    assert.equal(put.status, 200);
  }
  partedTotal = second.length;
});

/** More parts than a planned flight's 16, so concat's get count is of parts, not packs. */
const PARTS = 17;
const PREFIX = "r1/cover-1-0b4c";
let partedTotal = 0;
/** The third pack, as git wrote it whole: a tail spliced after the first two. */
let third: { bytes: Uint8Array; objects: number } = {
  bytes: new Uint8Array(),
  objects: 0,
};
const b64 = (b: Uint8Array): string => Buffer.from(b).toString("base64");

after(async () => {
  await mf.dispose();
});

/** The concat of `keys`, checked as git checks it: its length, then index-pack --strict. */
async function concatChecked(keys: readonly unknown[]): Promise<void> {
  const res = await mf.dispatchFetch("http://concat/concat", {
    method: "POST",
    body: JSON.stringify({ keys, objects }),
  });
  const body = new Uint8Array(await res.arrayBuffer());
  assert.equal(res.status, 200, new TextDecoder().decode(body));
  assert.equal(body.length, Number(res.headers.get("x-expected")));
  const file = join(
    dir,
    `concat-${String(keys.length)}-${String(Date.now())}.pack`,
  );
  writeFileSync(file, body);
  execFileSync("git", ["-C", dir, "index-pack", "--strict", file]);
}

void describe("the concat's length, in the Workers runtime", () => {
  void it("reads a pack stored in parts as the pack it is, beside whole ones", async () => {
    await concatChecked([
      "r1/p0.pack",
      { prefix: PREFIX, parts: PARTS, total: partedTotal },
      "r1/p2.pack",
    ]);
  });

  void it("is concatBytes of the stored sizes, and git takes the pack", async () => {
    const keys = ["r1/p0.pack", "r1/p1.pack", "r1/p2.pack"];
    const res = await mf.dispatchFetch("http://concat/concat", {
      method: "POST",
      body: JSON.stringify({ keys, objects }),
    });
    const body = new Uint8Array(await res.arrayBuffer());
    assert.equal(res.status, 200, new TextDecoder().decode(body));
    assert.equal(body.length, Number(res.headers.get("x-expected")));
    const file = join(dir, "concat.pack");
    writeFileSync(file, body);
    execFileSync("git", ["-C", dir, "index-pack", "--strict", file]);
    const verified = execFileSync("git", [
      "-C",
      dir,
      "verify-pack",
      "-s",
      file.replace(/\.pack$/, ".idx"),
    ]).toString();
    assert.match(verified, /^non delta: \d+ objects/m);
  });

  void it("splices a tail's entries ahead of the packs', counted in the header, and git takes the pack", async () => {
    const keys = ["r1/p0.pack", "r1/p1.pack"];
    const res = await mf.dispatchFetch("http://concat/concat", {
      method: "POST",
      body: JSON.stringify({
        keys,
        objects: objects - third.objects,
        tail: b64(third.bytes),
      }),
    });
    const body = new Uint8Array(await res.arrayBuffer());
    assert.equal(res.status, 200, new TextDecoder().decode(body));
    assert.equal(body.length, Number(res.headers.get("x-expected")));
    assert.equal(new DataView(body.buffer).getUint32(8), objects);
    const file = join(dir, "tailed.pack");
    writeFileSync(file, body);
    execFileSync("git", ["-C", dir, "index-pack", "--strict", file]);
  });

  void it("refuses a tail that isn't a pack before the concat's first byte", async () => {
    const res = await mf.dispatchFetch("http://concat/concat", {
      method: "POST",
      body: JSON.stringify({
        keys: ["r1/p0.pack"],
        objects: 1,
        tail: b64(new TextEncoder().encode("not a pack, but 32 bytes or more")),
      }),
    });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /version 2 pack/);
  });

  void it("fails a tail corrupted, cut short, too long or stalled as it streams, and logs the repository and why", async () => {
    const bad = third.bytes.slice();
    bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 1;
    const cases: {
      tail: Uint8Array;
      said?: number;
      stall?: boolean;
      why: RegExp;
    }[] = [
      { tail: third.bytes, stall: true, why: /sent nothing for 50 ms/ },
      { tail: bad, why: /trailer isn't its checksum/ },
      {
        tail: third.bytes,
        said: third.bytes.length + 100,
        why: /ended after \d+ of its \d+ bytes/,
      },
      {
        tail: third.bytes,
        said: third.bytes.length - 100,
        why: /longer than its \d+ bytes/,
      },
    ];
    for (const { tail, said, stall, why } of cases) {
      const res = await mf.dispatchFetch("http://concat/concat", {
        method: "POST",
        body: JSON.stringify({
          keys: ["r1/p0.pack", "r1/p1.pack"],
          objects: objects - third.objects,
          tail: b64(tail),
          said,
          stall,
        }),
      });
      assert.equal(res.status, 502);
      const got = (await res.json()) as { error: string; logs: string[] };
      assert.match(got.error, why);
      assert.equal(got.logs.length, 1);
      assert.match(
        got.logs[0] ?? "",
        /^concat of r1: r1\/p0\.pack and 1 more, a tail of \d+ objects: failed \(/,
      );
      assert.match(got.logs[0] ?? "", why);
    }
  });
});
