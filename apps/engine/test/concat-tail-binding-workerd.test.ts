// A concat with a tail, as repo sends it: engineService.concat through a real service binding, from
// a Worker whose answer is already streaming (git-service.ts storedPack runs inside answerAfter),
// to a Worker that reads the framed body as concatTailRoute does (readFramed, then the rest to its
// end). The first tailed clone on githost.ai (r23, 2026-12-17) got its headers and then nothing for
// 900 s: the tail went as a stream piped through two IdentityTransformStreams, whose end the callee
// never saw. Each call here has a deadline, so a hang fails the test instead of stalling it.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "../../../config/worker-config.ts";

let mf: Miniflare;
const DEADLINE_MS = 10_000;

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
});

before(async () => {
  // The callee: the framed head, then the rest read to its end, said back.
  const service = await bundle(`import { readFramed } from "./engine-domain.ts";
    export default {
      async fetch(request) {
        const { head, rest } = await readFramed(request.body);
        const reader = rest.getReader();
        let bytes = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
        }
        return new Response(JSON.stringify({ head, bytes }));
      },
    };`);
  // The caller: the client's concat with a tail of a few chunks, at once or after its own answer
  // has begun streaming.
  const caller =
    await bundle(`import { engineService } from "./engine-client.ts";
    export default {
      async fetch(request, env) {
        const sizes = new URL(request.url).searchParams.get("sizes").split(",").map(Number);
        const tail = sizes.map((n, i) => new Uint8Array(n).fill(i + 1));
        const call = async () =>
          new Response(await engineService.concat({ EngineService: env.SERVICE }, { packs: ["r1/p.pack"] }, tail)).text();
        if (new URL(request.url).pathname === "/at-once") {
          const text = await call();
          // The chunks were taken once the body held them: the tail is held once, not twice.
          return new Response(JSON.stringify({ ...JSON.parse(text), left: tail.length }));
        }
        const { readable, writable } = new IdentityTransformStream();
        (async () => {
          const w = writable.getWriter();
          await w.write(new TextEncoder().encode("first\\n"));
          await w.write(new TextEncoder().encode(await call()));
          await w.close();
        })().catch(async (e) => { await writable.abort(e); });
        return new Response(readable);
      },
    };`);
  mf = new Miniflare({
    workers: [
      worker("caller", caller, { SERVICE: { type: "worker", worker: "svc" } }),
      worker("svc", service),
    ],
    cf: false,
    enableDevRegistry: false,
  } as never);
  await mf.ready;
});

after(async () => {
  await mf.dispose();
});

/** The caller's answer at `path`, or a failure once DEADLINE_MS pass without its end. */
async function within(path: string): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${path}: no end in ${String(DEADLINE_MS)} ms`));
    }, DEADLINE_MS);
  });
  try {
    return await Promise.race([
      mf.dispatchFetch(`http://caller${path}`).then((r) => r.text()),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

void describe("a concat with a tail, through a service binding", () => {
  void it("reaches the callee whole, and ends", async () => {
    const got: unknown = JSON.parse(await within("/at-once?sizes=30,10,5000"));
    assert.deepEqual(got, {
      head: { packs: ["r1/p.pack"] },
      bytes: 5040,
      left: 0,
    });
  });

  void it("reaches the callee whole from inside an answer already streaming", async () => {
    const got = await within("/after?sizes=30,10,5000,1048576");
    assert.equal(
      got,
      `first\n${JSON.stringify({ head: { packs: ["r1/p.pack"] }, bytes: 1053616 })}`,
    );
  });
});
