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
      contents: `import { concatenated } from "./service.ts";
        import { concatBytes } from "./engine.ts";
        import { packKey } from "./packstore.ts";
        export default {
          async fetch(request, env) {
            const url = new URL(request.url);
            if (url.pathname === "/put") {
              await env.PACKS.put(packKey(url.searchParams.get("key")), await request.arrayBuffer());
              return new Response("ok");
            }
            const { keys, objects } = await request.json();
            const sizes = [];
            for (const k of keys)
              sizes.push(typeof k === "string" ? (await env.PACKS.head(packKey(k))).size : k.total);
            const body = new Uint8Array(await new Response(concatenated(env.PACKS, keys, objects)).arrayBuffer());
            return new Response(body, { headers: { "x-expected": String(concatBytes(sizes)) } });
          },
        };`,
      resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    write: false,
    external: ["cloudflare:*"],
  });
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "concat",
          compatibilityDate: COMPATIBILITY_DATE,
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
});
