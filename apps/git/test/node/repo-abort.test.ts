// What git sees when repo's answer breaks mid-pack, read through a service binding in the Workers
// runtime. repo's answer() aborts its stream when a part fails (a stored pack's read, the engine's
// concat); whether that abort crosses the binding as a read error or as a clean end decides what git
// can say about it. Both are covered in renderFetch: an error goes to band 3 as cut short, and so does
// a clean end short of the `bytes` repo gave. This holds the first in workerd, with repo's own answer()
// and git's own renderFetch, so neither a copy nor Node's streams stand in for the runtime's.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fetchStream from "@githost/repo/fixtures/packs/fetch-stream.json" with { type: "json" };
import { COMPATIBILITY_DATE } from "../../../../config/worker-config.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const PACK = enc.encode("PACK....pretend pack bytes....trailer");
const CUT = 8;

/** The fixture's lines before the pack, then the pack line with its length. */
const HEAD = enc.encode(
  fetchStream.response
    .filter((l) => typeof l !== "string")
    .map((l) =>
      JSON.stringify("pack" in l ? { pack: true, bytes: PACK.length } : l),
    )
    .join("\n") + "\n",
);

const CALL = {
  v2: true,
  caps: fetchStream.request.head.caps,
  done: true,
  max: 65515,
};

// repo: answers HEAD, then the pack, which breaks after CUT bytes when asked to.
const REPO = `import { answer } from "./git-answer.ts";
export default {
  async fetch(request) {
    const head = new Uint8Array(await request.arrayBuffer());
    const pack = ${JSON.stringify(Array.from(PACK))};
    const cut = request.headers.get("x-cut") === "1";
    const bytes = new Uint8Array(cut ? pack.slice(0, ${String(CUT)}) : pack);
    let sent = false;
    const part = new ReadableStream({
      pull(c) {
        if (!sent) { sent = true; c.enqueue(bytes); return; }
        if (cut) c.error(new Error("the stored pack's read failed"));
        else c.close();
      },
    });
    return answer([head, part]);
  },
};`;

// git: calls repo through its binding, then reads the body raw (/raw) or renders it (/render).
const GIT = `import { Framed, renderFetch } from "./protocol.ts";
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const answer = await env.REPO.fetch("http://repo/git/fetch", {
      method: "POST",
      body: await request.arrayBuffer(),
      headers: { "x-cut": request.headers.get("x-cut") ?? "0" },
    });
    if (url.pathname === "/render")
      return new Response(renderFetch(new Framed(answer.body), ${JSON.stringify(CALL)}));
    const reader = answer.body.getReader();
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return Response.json({ ended: "clean", bytes });
        bytes += value.byteLength;
      }
    } catch (error) {
      return Response.json({ ended: "error", bytes, message: String(error) });
    }
  },
};`;

/** The wasm git's protocol imports stays a module of its own, as the bundler leaves it. */
const wasmExternal: Plugin = {
  name: "wasm-external",
  setup(b) {
    b.onResolve({ filter: /\.wasm$/ }, () => ({
      path: "./wire.wasm",
      external: true,
    }));
  },
};

async function bundle(contents: string, dir: string): Promise<string> {
  const built = await build({
    stdin: {
      contents,
      resolveDir: fileURLToPath(new URL(dir, import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    write: false,
    plugins: [wasmExternal],
  });
  return built.outputFiles[0]?.text ?? "";
}

let mf: Miniflare;

beforeAll(async () => {
  const wasm = new Uint8Array(
    await readFile(new URL("../../build/wire.wasm", import.meta.url)),
  );
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "git",
          compatibilityDate: COMPATIBILITY_DATE,
          env: { REPO: { type: "worker", worker: "repo" } },
          manifest: {
            mainModule: "git.js",
            modules: {
              "git.js": {
                type: "esm",
                contents: await bundle(GIT, "../../src"),
              },
              "wire.wasm": { type: "wasm", contents: wasm },
            },
          },
        },
      },
      {
        config: {
          name: "repo",
          compatibilityDate: COMPATIBILITY_DATE,
          manifest: {
            mainModule: "repo.js",
            modules: {
              "repo.js": {
                type: "esm",
                contents: await bundle(REPO, "../../../repo/src/git"),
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
}, 60_000);

afterAll(async () => {
  await mf.dispose();
});

async function ask(
  path: string,
  cut: boolean,
): Promise<{ status: number; body: Uint8Array }> {
  const r = await mf.dispatchFetch(`http://git${path}`, {
    method: "POST",
    body: HEAD,
    headers: { "x-cut": cut ? "1" : "0" },
  });
  return { status: r.status, body: new Uint8Array(await r.arrayBuffer()) };
}

describe("repo's answer, broken mid-pack, read by git through its binding", () => {
  it("arrives as a read error after the bytes sent, not as a clean end", async () => {
    const { body } = await ask("/raw", true);
    expect(JSON.parse(dec.decode(body))).toMatchObject({
      ended: "error",
      bytes: HEAD.length + CUT,
    });
  });

  it("comes through whole as a clean end when nothing breaks", async () => {
    const { body } = await ask("/raw", false);
    expect(JSON.parse(dec.decode(body))).toEqual({
      ended: "clean",
      bytes: HEAD.length + PACK.length,
    });
  });

  it("is told to the client on band 3 as cut short", async () => {
    const { status, body } = await ask("/render", true);
    expect(status).toBe(200);
    const text = dec.decode(body);
    expect(text).toContain("githost: the pack was cut short (");
    expect(text).toContain("); fetch again\n");
    expect(text.endsWith("0000")).toBe(false);
  });

  it("ends with the flush when the pack is whole", async () => {
    const { body } = await ask("/render", false);
    expect(dec.decode(body).endsWith("0000")).toBe(true);
  });
});
