// A concat with a tail across real service bindings, as githost.ai runs it: repo's client
// (engineService.concat) from a Worker whose answer is already streaming (git-service.ts storedPack
// runs inside answerAfter), to EngineService, which asks the engine for the tail (engineDomain.tail)
// and streams it ahead of the cover (service.ts streamedTail, concatenated), the engine's answer coming
// in small chunks. The first tailed clone on githost.ai (r23, 2026-12-17) got its headers and then
// nothing for 900 s, so each call here has a deadline: a hang fails the test instead of stalling
// it. git checks what comes out (index-pack --strict).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "../../../config/worker-config.ts";

let mf: Miniflare;
const DEADLINE_MS = 10_000;
const dir = mkdtempSync(join(tmpdir(), "concat-tail-"));
/** The cover's objects, and the tail's. */
let objects = 0;
let tailObjects = 0;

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

/** A commit of `n` files of 8 KiB each that don't compress, so the tail spans many of the engine's chunks. */
function commit(n: number, tag: string): string {
  for (let i = 0; i < n; i++)
    writeFileSync(
      join(dir, `f${String(i)}.txt`),
      `${tag} ${String(i)}\n` + randomBytes(4096).toString("hex"),
    );
  git(["add", "-A"]);
  git(["commit", "-q", "-m", tag]);
  return git(["rev-parse", "HEAD"]).toString().trim();
}

function pack(revs: string): { bytes: Uint8Array; objects: number } {
  const listed = git(["rev-list", "--objects", "--stdin"], revs)
    .toString()
    .trim()
    .split("\n");
  const bytes = git(
    [
      "pack-objects",
      "--stdout",
      "--revs",
      "-q",
      "--no-reuse-delta",
      "--window=0",
    ],
    revs,
  );
  return { bytes: new Uint8Array(bytes), objects: listed.length };
}

async function bundle(contents: string): Promise<string> {
  const built = await build({
    stdin: {
      contents,
      resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    write: false,
    // node:* is workerd's own under nodejs_compat (the row meter's node:async_hooks).
    external: ["cloudflare:*", "node:*"],
  });
  return built.outputFiles[0]?.text ?? "";
}

const worker = (
  name: string,
  contents: string,
  env: Record<string, unknown> = {},
  more: Record<string, unknown> = {},
) => ({
  config: {
    name,
    compatibilityDate: COMPATIBILITY_DATE,
    compatibilityFlags: ["nodejs_compat"],
    env,
    manifest: {
      mainModule: name + ".js",
      modules: { [name + ".js"]: { type: "esm" as const, contents } },
    },
  },
  ...more,
});

before(async () => {
  git(["init", "-q"]);
  const a = commit(10, "cover");
  const b = commit(40, "tail");
  const cover = pack(`${a}\n`);
  const tail = pack(`${b}\n^${a}\n`);
  objects = cover.objects;
  tailObjects = tail.objects;
  // The engine: the tail, in 4000-byte chunks with a pause between, its length said as tail.rs
  // says it; or, at /tail?cut, cut short after half of it, as a container dying mid-answer would.
  const engine = `export default {
    async fetch(request) {
      const whole = Uint8Array.from(atob(${JSON.stringify(Buffer.from(tail.bytes).toString("base64"))}), (c) => c.charCodeAt(0));
      const body = await request.json();
      const end = body.cut === true ? Math.floor(whole.length / 2) : whole.length;
      let at = 0;
      const stream = new ReadableStream({
        async pull(c) {
          if (at >= end) {
            if (end < whole.length) return c.error(new Error("the engine went away"));
            return c.close();
          }
          await new Promise((r) => setTimeout(r, 1));
          c.enqueue(whole.slice(at, Math.min(at + 4000, end)));
          at += 4000;
        },
      });
      return new Response(stream, { headers: { "x-githost-bytes": String(whole.length) } });
    },
  };`;
  // EngineService: the cover from R2, the tail from the engine (its binding standing in for
  // EngineDomain's stub), streamed after it; its log lines said back on a second route.
  const service =
    await bundle(`import { engineDomain } from "./engine-client.ts";
    import { concatenated, streamedTail } from "./service.ts";
    import { packKey } from "./packstore.ts";
    const logs = [];
    const log = console.log;
    console.log = (...args) => { logs.push(args.join(" ")); log(...args); };
    export default {
      async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname === "/put") {
          await env.PACKS.put(packKey("r1/cover-1-a.pack"), await request.arrayBuffer());
          return new Response("ok");
        }
        if (url.pathname === "/logs") return Response.json(logs.splice(0));
        const req = await request.json();
        const pack = await engineDomain.tail({ EngineDomain: { getByName: () => env.ENGINE } }, req.tail.request);
        const tail = await streamedTail(pack.body, pack.bytes);
        return new Response(concatenated(env.PACKS, "r1", req.packs, req.objects, tail), {
          headers: { "x-githost-tail-bytes": String(pack.bytes - 32) },
        });
      },
    };`);
  // repo's side: the client's concat with a tail, at once or after its own answer has begun.
  const caller =
    await bundle(`import { engineService } from "./engine-client.ts";
    export default {
      async fetch(request, env) {
        const url = new URL(request.url);
        // A grant of repository r1: its payload's repo is all the client reads of it.
        const grant = "v2." + btoa(JSON.stringify({ sub: { repo: "r1" } })).replace(/=+$/, "").replace(/\\+/g, "-").replace(/\\//g, "_") + ".sig";
        const req = {
          grant, scope: { read: [], keys: [], forget: [] },
          packs: ["r1/cover-1-a.pack"], objects: Number(url.searchParams.get("objects")),
          tail: { request: { grant, scope: { read: [], keys: [], forget: [] }, wants: [], haves: [], exclude: [], cut: url.searchParams.has("cut") }, room: 2 ** 30 },
        };
        const call = async () => {
          const { pack, tailBytes } = await engineService.concat({ EngineService: env.SERVICE }, req);
          return { pack, tailBytes };
        };
        if (url.pathname === "/at-once") {
          const { pack, tailBytes } = await call();
          return new Response(pack, { headers: { "x-tail-bytes": String(tailBytes) } });
        }
        const { readable, writable } = new IdentityTransformStream();
        (async () => {
          const w = writable.getWriter();
          await w.write(new TextEncoder().encode("first\\n"));
          const { pack } = await call();
          const r = pack.getReader();
          for (;;) {
            const { done, value } = await r.read();
            if (done) break;
            await w.write(value);
          }
          await w.close();
        })().catch(async (e) => { await writable.abort(e); });
        return new Response(readable);
      },
    };`);
  mf = new Miniflare({
    workers: [
      worker("caller", caller, { SERVICE: { type: "worker", worker: "svc" } }),
      worker("svc", service, {
        PACKS: { type: "r2" },
        ENGINE: { type: "worker", worker: "engine" },
      }),
      worker("engine", engine),
    ],
    cf: false,
    enableDevRegistry: false,
  } as never);
  await mf.ready;
  const put = await (
    await mf.getWorker("svc")
  ).fetch("http://svc/put", {
    method: "POST",
    body: cover.bytes,
  });
  assert.equal(put.status, 200);
});

after(async () => {
  await mf.dispose();
});

/** `run` raced against DEADLINE_MS: a hang fails the test instead of stalling it. */
async function within<T>(what: string, run: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${what}: no end in ${String(DEADLINE_MS)} ms`));
    }, DEADLINE_MS);
  });
  try {
    return await Promise.race([run, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** `bytes` checked as git checks a clone's pack. */
function gitTakes(bytes: Uint8Array, name: string): void {
  const file = join(dir, `${name}.pack`);
  writeFileSync(file, bytes);
  execFileSync("git", ["-C", dir, "index-pack", "--strict", file]);
}

void describe("a concat with a tail, through service bindings", () => {
  void it("streams the cover and the engine's tail as one pack git takes, and ends", async () => {
    const res = await within(
      "/at-once",
      mf.dispatchFetch(`http://caller/at-once?objects=${String(objects)}`),
    );
    const body = new Uint8Array(await within("its body", res.arrayBuffer()));
    assert.equal(res.status, 200, new TextDecoder().decode(body));
    assert.equal(new DataView(body.buffer).getUint32(8), objects + tailObjects);
    // Longer than the cover alone by the tail's entries, as EngineService said.
    const tailBytes = Number(res.headers.get("x-tail-bytes"));
    assert.ok(tailBytes > 100_000, `a tail of ${String(tailBytes)} bytes`);
    gitTakes(body, "at-once");
  });

  void it("streams it from inside an answer already streaming", async () => {
    const res = await within(
      "/after",
      mf.dispatchFetch(`http://caller/after?objects=${String(objects)}`),
    );
    const body = new Uint8Array(await within("its body", res.arrayBuffer()));
    const first = new TextEncoder().encode("first\n");
    assert.deepEqual(body.subarray(0, first.length), first);
    gitTakes(body.subarray(first.length), "after");
  });

  void it("fails the stream when the engine's tail is cut short, and logs the repository and why", async () => {
    await (
      await (await mf.getWorker("svc")).fetch("http://svc/logs")
    ).arrayBuffer();
    const res = await within(
      "/at-once?cut",
      mf.dispatchFetch(`http://caller/at-once?cut&objects=${String(objects)}`),
    );
    assert.equal(res.status, 200);
    await assert.rejects(within("its body", res.arrayBuffer()));
    const logs: unknown = await within(
      "the logs",
      (await (await mf.getWorker("svc")).fetch("http://svc/logs")).json(),
    );
    assert.ok(Array.isArray(logs));
    const failed = logs.filter(
      (l): l is string => typeof l === "string" && l.includes(": failed ("),
    );
    assert.equal(failed.length, 1, JSON.stringify(logs));
    assert.match(
      failed[0] ?? "",
      /^concat of r1: r1\/cover-1-a\.pack, a tail of \d+ objects: failed \(/,
    );
  });
});
