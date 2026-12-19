// The engine Worker end to end: built as it deploys (`cf build`) and run in Miniflare, with the
// native engine standing in for the Container at ENGINE_URL and reaching R2 through EngineEgress on
// a direct socket, as the serve wires it.
// - EngineDomain: a real pack is pushed through /receive-pack under a push grant and read back
//   through /code under a code grant; calls without a valid grant, with one for another purpose or
//   for another repository, are refused before the engine sees them.
// - The clients (engine-client.ts), run in workerd by a Worker that binds the engine as repo does
//   (test/worker/client-worker.ts): a push, a fetch the engine builds (upload-pack, its pack streamed), a
//   streamed clone (concat), and collection (list, delete). git itself checks every pack.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { build as bundle } from "esbuild";
import { Miniflare } from "miniflare";
import type { Packs } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import { builtWorker } from "./built-worker.ts";
import { rootsMixed } from "./roots-mixed.ts";
import {
  engineInbound,
  engineProxyKey,
  type EngineSecrets,
  mintEgress,
} from "../src/egress-auth.ts";
import {
  type Command,
  type GrantScope,
  type Purpose,
  rootsDigest,
} from "../src/engine.ts";
import { scopeDigest } from "../src/grants.ts";

const DIR = resolve(import.meta.dirname, "..");
const ROOT = resolve(DIR, "../..");
const REPO = "r1";

const keys = makeKeys();
let mf: Miniflare;
let engine: ChildProcess;
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "engine-domain-"));

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() =>
        typeof a === "object" && a !== null
          ? ok(a.port)
          : fail(new Error("no port")),
      );
    });
  });
}

/** The engine Worker's SERVICE_KEYS entries as egress-auth takes them. */
function secretsOf(ring: string): EngineSecrets {
  const parsed: unknown = JSON.parse(ring);
  assert.ok(Array.isArray(parsed));
  return parsed.map((e: unknown) => {
    assert.ok(typeof e === "object" && e !== null);
    const kid: unknown = Reflect.get(e, "kid");
    const jwk: unknown = Reflect.get(e, "privateJwk");
    assert.ok(
      typeof kid === "string" && typeof jwk === "object" && jwk !== null,
    );
    const d: unknown = Reflect.get(jwk, "d");
    assert.ok(typeof d === "string");
    return `${kid}:${d}`;
  });
}

async function grant(
  purpose: Purpose,
  scope: GrantScope,
  write: string | null = null,
  repo = REPO,
): Promise<string> {
  const ring = keys.service.repo;
  assert.ok(ring !== undefined);
  const key = await importSigningKey(ring, { iss: "repo", ring: "service" });
  const sub: Packs = {
    kind: "packs",
    purpose,
    for: 1,
    repo,
    write,
    digest: await scopeDigest(scope),
  };
  return signClaims(key, {
    sub,
    aud: ["engine"],
    exp: Date.now() + 5 * 60_000,
    rid: "test",
  });
}

function framed(head: unknown, rest: Uint8Array): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(head));
  const out = new Uint8Array(4 + json.byteLength + rest.byteLength);
  new DataView(out.buffer).setUint32(0, json.byteLength);
  out.set(json, 4);
  out.set(rest, 4 + json.byteLength);
  return out;
}

async function domain(
  path: string,
  body: string | Uint8Array,
  repo = REPO,
): Promise<Response> {
  const ns = await mf.getDurableObjectNamespace(
    "EngineDomain",
    "githost-engine",
  );
  const stub = ns.get(ns.idFromName(repo));
  const res = await stub.fetch(`http://engine${path}`, {
    method: "POST",
    body,
  });
  // Miniflare's Response, read into Node's.
  return new Response(await res.arrayBuffer(), {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
  });
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();

/** A call through engine-client.ts, made in workerd by client-worker.ts. */
async function client(
  call: string,
  head: unknown,
  body: Uint8Array | null = null,
  more: Record<string, string> = {},
): Promise<Response> {
  const res = await mf.dispatchFetch("http://client/", {
    method: "POST",
    headers: { ...more, "x-call": call, "x-head": JSON.stringify(head) },
    body,
  });
  return new Response(await res.arrayBuffer(), {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
  });
}

/** git's own check of a pack: index-pack reads it whole and verifies its trailer (`strict`: and that no object is in it twice). */
function indexPack(pack: Uint8Array, strict = false): string {
  const file = join(tmp, `check-${String(Date.now())}.pack`);
  writeFileSync(file, pack);
  return execFileSync(
    "git",
    ["index-pack", ...(strict ? ["--strict"] : []), file],
    { encoding: "utf8" },
  ).trim();
}

before(async () => {
  const built = await builtWorker(DIR);
  execFileSync("cargo", ["build", "-q", "-p", "githost-engine", "--offline"], {
    cwd: ROOT,
    stdio: "pipe",
  });
  const enginePort = await freePort();
  const egressPort = await freePort();
  egressUrl = `http://127.0.0.1:${egressPort}`;
  const engineRing = keys.service.engine;
  assert.ok(engineRing !== undefined);
  const o = workerOptions(built, {
    SERVICE_KEYS: engineRing,
    SERVICE_PUBLIC_KEYS: keys.servicePublic,
    PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
    ENGINE_URL: `http://127.0.0.1:${enginePort}`,
  });
  const clientWorker = await bundle({
    entryPoints: [join(DIR, "test/worker/client-worker.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    external: ["cloudflare:*", "node:*"],
  });
  const script = clientWorker.outputFiles[0]?.text;
  assert.ok(script !== undefined);
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "client",
          compatibilityDate: built.config.compatibilityDate,
          env: {
            EngineDomain: {
              type: "durable-object",
              worker: built.config.name,
              exportName: "EngineDomain",
            },
            EngineReader: {
              type: "durable-object",
              worker: built.config.name,
              exportName: "EngineReader",
            },
            EngineService: { type: "worker", worker: built.config.name },
          },
          manifest: {
            mainModule: "client.js",
            modules: { "client.js": { type: "esm", contents: script } },
          },
        },
      },
      {
        config: {
          // repo's side of githost-pack-jobs, as far as the test needs: each report kept by job id.
          name: "jobs-sink",
          compatibilityDate: built.config.compatibilityDate,
          env: { REPORTS: { type: "kv", id: "reports" } },
          triggers: [
            { type: "queue", name: "githost-pack-jobs", maxBatchTimeout: 0 },
          ],
          manifest: {
            mainModule: "sink.js",
            modules: {
              "sink.js": {
                type: "esm",
                contents: `export default {
                  async queue(batch, env) {
                    for (const m of batch.messages) {
                      await env.REPORTS.put(m.body.job_id, JSON.stringify(m.body));
                      m.ack();
                    }
                  },
                };`,
              },
            },
          },
        },
      },
      {
        ...o,
        dev: {
          unsafeDirectSockets: [
            { host: "127.0.0.1", port: egressPort, entrypoint: "EngineEgress" },
          ],
        },
      },
    ],
    cf: false,
    enableDevRegistry: false,
  });
  await mf.ready;
  const secrets = secretsOf(engineRing);
  egressSecrets = secrets;
  const bin = join(
    process.env.CARGO_TARGET_DIR ?? join(ROOT, "target"),
    "debug",
    "githost-engine",
  );
  engine = spawn(
    bin,
    [
      "--listen",
      `127.0.0.1:${enginePort}`,
      "--data",
      join(tmp, "engine"),
      "--gateway",
      `http://127.0.0.1:${egressPort}`,
    ],
    {
      env: {
        ...process.env,
        GITHOST_ENGINE_SECRET: await engineInbound(secrets),
        GITHOST_PROXY_KEY: await engineProxyKey(secrets),
      },
      stdio: "ignore",
    },
  );
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${enginePort}/health`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("the native engine didn't start");
});

after(async () => {
  engine.kill("SIGTERM");
  await mf.dispose();
  rmSync(tmp, { recursive: true, force: true });
});

const work = join(tmp, "work");
let tip = "";
let first = 0;
const packKey = `${REPO}/1700000000000-0000-test.pack`;
/** EngineEgress's socket, and the secrets its tokens derive from (set by `before`). */
let egressUrl = "";
let egressSecrets: EngineSecrets = [];

/** Where a pack's index is stored: beside it. */
const indexOf = (key: string): string => key.replace(/\.pack$/, ".idx");

void describe("EngineDomain", () => {
  void it("stores a push's pack in R2 through the egress, under a push grant", async () => {
    git(tmp, "init", "-q", "-b", "main", work);
    writeFileSync(join(work, "README.md"), "hello\n");
    git(work, "add", "README.md");
    git(work, "commit", "-qm", "first");
    tip = git(work, "rev-parse", "HEAD");
    const pack = execFileSync("git", ["pack-objects", "--stdout", "--revs"], {
      cwd: work,
      input: `${tip}\n`,
    });
    const scope: GrantScope = { read: [REPO], keys: [], forget: [] };
    const commands: Command[] = [
      { ref: "refs/heads/main", old: "0".repeat(40), new: tip },
    ];
    const head = {
      grant: await grant("push", scope, REPO),
      scope,
      objects: 0,
      bytes: 0,
      key: packKey,
      commands,
      head: null,
      hooks: null,
      pathGrant: null,
    };
    const res = await domain(
      "/receive-pack",
      framed(head, new Uint8Array(pack)),
    );
    assert.equal(res.status, 200, await res.clone().text());
    const v: unknown = await res.json();
    assert.ok(typeof v === "object" && v !== null);
    assert.equal(Reflect.get(v, "error"), null);
    assert.equal(Reflect.get(v, "stored"), true);
    const objects: unknown = Reflect.get(v, "objects");
    assert.ok(typeof objects === "number" && objects > 0);
    first = objects;
    const r2 = await mf.getR2Bucket("packs", "githost-engine");
    assert.ok(
      (await r2.head(`packs/${packKey}`)) !== null,
      "the pack is in R2",
    );
  });

  void it("reads the pushed tree back under a code grant", async () => {
    const scope: GrantScope = { read: [REPO], keys: [packKey], forget: [] };
    const body = JSON.stringify({
      grant: await grant("code", scope),
      scope,
      // Its only pack as lazy: the tree names a commit no other pack holds, so it's filled anyway.
      lazy: [packKey],
      action: "tree",
      params: { commit: tip, path: "" },
    });
    const res = await domain("/code/tree", body);
    assert.equal(res.status, 200, await res.clone().text());
    const v: unknown = await res.json();
    assert.ok(typeof v === "object" && v !== null);
    const entries: unknown = Reflect.get(v, "entries");
    assert.ok(Array.isArray(entries));
    assert.deepEqual(
      entries.map((e: unknown): unknown =>
        typeof e === "object" && e !== null ? Reflect.get(e, "name") : null,
      ),
      ["README.md"],
    );
  });

  void it("builds an archive into tmp/ and streams it back, its size alone for head", async () => {
    const scope: GrantScope = { read: [REPO], keys: [packKey], forget: [] };
    const call = async (head: boolean): Promise<Response> =>
      domain(
        "/code/archive",
        JSON.stringify({
          grant: await grant("code", scope),
          scope,
          lazy: [],
          action: "archive",
          params: {
            commit: tip,
            format: "tar.gz",
            prefix: "acme-r-main/",
            ...(head ? { head: true } : {}),
          },
        }),
      );
    const res = await call(false);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("content-type"), "application/x-gzip");
    assert.equal(res.headers.get("x-githost-oid"), tip);
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.equal(res.headers.get("x-githost-size"), String(bytes.byteLength));
    const file = join(tmp, "archive.tar.gz");
    writeFileSync(file, bytes);
    assert.equal(
      execFileSync("tar", ["-tzf", file], { encoding: "utf8" }).trim(),
      "acme-r-main/README.md",
    );
    const sized = await call(true);
    assert.equal(sized.status, 200);
    assert.equal(sized.headers.get("x-githost-size"), String(bytes.byteLength));
    assert.equal((await sized.arrayBuffer()).byteLength, 0);
  });

  void it("refuses a call whose grant is for another purpose, whose scope was changed, or whose lazy packs it doesn't grant", async () => {
    const scope: GrantScope = { read: [REPO], keys: [packKey], forget: [] };
    const fetchGrant = await grant("fetch", scope);
    const tree = { action: "tree", params: { commit: tip }, lazy: [] };
    const wrongPurpose = await domain(
      "/warm",
      JSON.stringify({ grant: await grant("job", scope), scope }),
    );
    assert.equal(wrongPurpose.status, 403);
    const widened = await domain(
      "/code/tree",
      JSON.stringify({
        grant: fetchGrant,
        scope: { ...scope, read: [REPO, "r2"] },
        ...tree,
      }),
    );
    assert.equal(widened.status, 401);
    const none = await domain("/code/tree", JSON.stringify(tree));
    assert.equal(none.status, 401);
    // `lazy` narrows what's filled, never what's granted: a key the scope doesn't list is refused.
    const outside = await domain(
      "/code/tree",
      JSON.stringify({
        grant: await grant("code", scope),
        scope,
        ...tree,
        lazy: [`${REPO}/other.pack`],
      }),
    );
    assert.equal(outside.status, 400, await outside.clone().text());
  });

  void it("refuses a grant for another repository", async () => {
    const scope: GrantScope = { read: ["r2"], keys: [], forget: [] };
    const res = await domain(
      "/warm",
      JSON.stringify({
        grant: await grant("fetch", scope, null, "r2"),
        scope,
        objects: 0,
        bytes: 0,
      }),
    );
    assert.equal(res.status, 403);
    assert.match(await res.text(), /grant-repo/);
  });
});

/** A pkt-line. */
const pktLine = (text: string): string =>
  (text.length + 4).toString(16).padStart(4, "0") + text;

const record = (v: unknown): Record<string, unknown> => {
  assert.ok(typeof v === "object" && v !== null && !Array.isArray(v));
  return Object.fromEntries(Object.entries(v));
};

void describe("engine clients", () => {
  const second = `${REPO}/1700000000001-0000-test.pack`;
  let tip2 = "";
  let objects2 = 0;

  void it("pushes through EngineDomain's client, answered as the contract's ReceiveAnswer", async () => {
    writeFileSync(join(work, "NOTES.md"), "more\n");
    git(work, "add", "NOTES.md");
    git(work, "commit", "-qm", "second");
    tip2 = git(work, "rev-parse", "HEAD");
    const pack = execFileSync("git", ["pack-objects", "--stdout", "--revs"], {
      cwd: work,
      input: `${tip2}\n^${tip}\n`,
    });
    const scope: GrantScope = { read: [REPO], keys: [packKey], forget: [] };
    const commands: Command[] = [
      { ref: "refs/heads/main", old: tip, new: tip2 },
    ];
    const res = await client(
      "receivePack",
      {
        grant: await grant("push", scope, REPO),
        scope,
        objects: first,
        bytes: 0,
        key: second,
        commands,
        head: { ref: "refs/heads/main", oid: tip },
        hooks: null,
        pathGrant: null,
      },
      new Uint8Array(pack),
    );
    assert.equal(res.status, 200, await res.clone().text());
    const v = record(await res.json());
    assert.equal(v.kind, "received");
    assert.equal(v.error, null);
    assert.equal(v.stored, true);
    assert.deepEqual(v.forgotten, []);
    assert.ok(Array.isArray(v.tips) && v.tips.length === 1);
    assert.ok(typeof v.objects === "number" && v.objects > 0);
    // The one commit, carried by the one update (index 0 of `commands`).
    assert.deepEqual(v.commits, [tip2]);
    assert.deepEqual(v.carried_by, [0]);
    objects2 = v.objects;
  });

  void it("merges under a push grant into a pack under its prefix, and refuses a code grant", async () => {
    const scope: GrantScope = {
      read: [REPO],
      keys: [packKey, second],
      forget: [],
    };
    const key = `${REPO}/1700000000002-0000-merge.pack`;
    const merge = async (
      g: string,
      k: string,
      extra: Record<string, unknown> = {},
    ): Promise<Response> =>
      domain(
        "/code/merge",
        JSON.stringify({
          grant: g,
          scope,
          lazy: [],
          action: "merge",
          params: {
            key: k,
            ours: tip,
            theirs: tip2,
            method: "merge",
            // A merge commit even where main could fast-forward: something to write.
            fastForward: false,
            dryRun: false,
            message: "Merge",
            name: "octo",
            email: "octo@example.com",
            ...extra,
          },
        }),
      );
    assert.equal((await merge(await grant("code", scope), key)).status, 403);
    // Nor through params: EngineDomain sets `write` after them, from the grant alone.
    assert.equal(
      (await merge(await grant("code", scope), key, { write: REPO })).status,
      403,
    );
    // A push grant's write is its own repository, so no key elsewhere.
    const push = await grant("push", scope, REPO);
    assert.equal((await merge(push, "r999999/merge.pack")).status, 403);
    const res = await merge(push, key);
    assert.equal(res.status, 200, await res.clone().text());
    const v = record(await res.json());
    assert.equal(v.method, "merge");
    assert.deepEqual(v.rewritten, []);
    assert.equal(record(v.pack).key, key);
    const r2 = await mf.getR2Bucket("packs", "githost-engine");
    assert.ok(
      (await r2.head(`packs/${key}`)) !== null,
      "the merge's pack is in R2",
    );
    // Repo never committed it: gone, as an abandoned merge's pack is, for the listing below.
    await r2.delete([`packs/${key}`, `packs/${indexOf(key)}`]);
  });

  void it("fetches through upload-pack: the pack streams from the engine, and nothing is stored", async () => {
    const scope: GrantScope = {
      read: [REPO],
      keys: [packKey, second],
      forget: [],
    };
    const g = await grant("fetch", scope);
    const request = new TextEncoder().encode(
      pktLine(`want ${tip2} ofs-delta\n`) + "0000" + pktLine("done\n"),
    );
    const res = await client(
      "uploadPack",
      { grant: g, scope, tags: [], deepenNot: [], protocol: 0 },
      request,
    );
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("x-kind"), "stream");
    const lines: unknown = JSON.parse(res.headers.get("x-lines") ?? "null");
    assert.ok(Array.isArray(lines));
    assert.match(new TextDecoder().decode(new Uint8Array(lines)), /NAK/);
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.match(indexPack(bytes), /^[0-9a-f]{40}$/);
    const r2 = await mf.getR2Bucket("packs", "githost-engine");
    assert.deepEqual(
      (await r2.list({ prefix: "tmp/" })).objects
        .map((o) => o.key)
        .filter((k) => k.includes("/fetch-")),
      [],
      "no fetch pack in R2",
    );
  });

  void it("has a reader build a fetch for the grant's repository, any reader, and nothing stored", async () => {
    const scope: GrantScope = {
      read: [REPO],
      keys: [packKey, second],
      forget: [],
    };
    const g = await grant("fetch", scope);
    const request = new TextEncoder().encode(
      pktLine(`want ${tip2} ofs-delta\n`) + "0000" + pktLine("done\n"),
    );
    for (const reader of ["reader-0", "reader-3"]) {
      const res = await client(
        "readerUploadPack",
        {
          grant: g,
          scope,
          tags: [],
          deepenNot: [],
          protocol: 0,
          objects: first + objects2,
        },
        request,
        { "x-reader": reader, "x-last": "1" },
      );
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(res.headers.get("x-kind"), "stream");
      const bytes = new Uint8Array(await res.arrayBuffer());
      assert.match(indexPack(bytes), /^[0-9a-f]{40}$/);
    }
  });

  void it("has a reader refuse a grant that writes, one for another purpose, and every route but upload-pack", async () => {
    const scope: GrantScope = {
      read: [REPO],
      keys: [packKey, second],
      forget: [],
    };
    const request = new TextEncoder().encode(
      pktLine(`want ${tip2} ofs-delta\n`) + "0000" + pktLine("done\n"),
    );
    const head = (g: string) => ({
      grant: g,
      scope,
      tags: [],
      deepenNot: [],
      protocol: 0,
    });
    const writes = await client(
      "readerUploadPack",
      head(await grant("fetch", scope, REPO)),
      request,
    );
    assert.equal(writes.status, 403);
    assert.equal(
      ((await writes.json()) as { type?: string }).type,
      "grant-write",
    );
    const push = await client(
      "readerUploadPack",
      head(await grant("push", scope, REPO)),
      request,
    );
    assert.equal(push.status, 403);
    const ns = await mf.getDurableObjectNamespace(
      "EngineReader",
      "githost-engine",
    );
    const stub = ns.get(ns.idFromName("reader-0"));
    for (const path of ["/receive-pack", "/code/tree", "/jobs", "/import"]) {
      const res = await stub.fetch(`http://engine${path}`, {
        method: "POST",
        body: "{}",
      });
      assert.equal(res.status, 404, path);
      await res.arrayBuffer();
    }
  });

  void it("streams the stored packs as one through concat, which git accepts", async () => {
    const scope: GrantScope = {
      read: [REPO],
      keys: [packKey, second],
      forget: [],
    };
    const g = await grant("fetch", scope);
    const res = await client("concat", {
      grant: g,
      scope,
      packs: [packKey, second],
      objects: first + objects2,
    });
    assert.equal(res.status, 200, await res.clone().text());
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.match(indexPack(bytes), /^[0-9a-f]{40}$/);
    const refused = await client("concat", {
      grant: g,
      scope,
      packs: [`${REPO}/other.pack`],
      objects: 1,
    });
    assert.equal(refused.status, 403);
  });

  void it("runs a scan and a repack as jobs, each reported on githost-pack-jobs", async () => {
    const scope: GrantScope = {
      read: [REPO],
      keys: [packKey, second],
      forget: [],
    };
    const job = await grant("job", scope, REPO);
    const reports = await mf.getKVNamespace("REPORTS", "jobs-sink");
    const report = async (id: string): Promise<Record<string, unknown>> => {
      for (let i = 0; i < 200; i++) {
        const got = await reports.get(id, "text");
        if (got !== null) return record(JSON.parse(got));
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`no report for ${id}`);
    };
    // tip2 is the push test's commit, earlier in this describe. Run alone (--test-name-pattern),
    // it's empty: the roots below are then a bare newline, withRoots refuses it mid-stream, and the
    // engine reports only the body cut short ("EOF while parsing a list"), which read for a day as
    // Miniflare streaming R2 into the engine one chunk at a time.
    assert.notEqual(
      tip2,
      "",
      "run the whole describe: tip2 comes from the push test",
    );
    const bucket = await mf.getR2Bucket("packs", "githost-engine");
    // The Repo puts a job's roots beside its packs, one oid a line; EngineDomain streams them in.
    const rootsKey = `${REPO}/1700000000003-scan.roots`;
    await bucket.put(`packs/${rootsKey}`, `${tip2}\n`);
    const scan = await client("startJob", {
      grant: job,
      scope,
      objects: 0,
      bytes: 0,
      job_id: "scan-1",
      job: { kind: "scan", rootsKey },
    });
    assert.equal(scan.status, 200, await scan.clone().text());
    assert.deepEqual(record(await scan.json()), {
      job_id: "scan-1",
      forgotten: [],
    });
    const scanned = await report("scan-1");
    assert.equal(scanned.repo, REPO);
    assert.equal(scanned.kind, "scan");
    const sr = record(scanned.result);
    assert.equal(sr.ok, true, JSON.stringify(sr));
    assert.equal(record(sr.value).missing, 0);
    // It says what it was given: a Repo from before the roots log sends the whole list, uncounted.
    assert.deepEqual(scanned.roots, {
      key: rootsKey,
      count: null,
      digest: await rootsDigest({ key: rootsKey }),
    });
    // From a Repo that sends the roots log: the object, its count and its delta, said back.
    const sent = {
      key: rootsKey,
      count: 1,
      delta: { base: 1, visible: [], kept: [], removed: [] },
    };
    const counted = await client("startJob", {
      grant: job,
      scope,
      objects: 0,
      bytes: 0,
      job_id: "scan-2",
      job: { kind: "scan", roots: sent },
    });
    assert.equal(counted.status, 200, await counted.clone().text());
    const scanned2 = await report("scan-2");
    assert.equal(record(scanned2.result).ok, true, JSON.stringify(scanned2));
    assert.deepEqual(scanned2.roots, {
      key: rootsKey,
      count: 1,
      digest: await rootsDigest(sent),
    });
    // Roots that don't come to the count sent fail the job rather than run it on others.
    const miscounted = await client("startJob", {
      grant: job,
      scope,
      objects: 0,
      bytes: 0,
      job_id: "scan-3",
      job: { kind: "scan", roots: { key: rootsKey, count: 2 } },
    });
    assert.equal(miscounted.status, 200, await miscounted.clone().text());
    const short = record((await report("scan-3")).result);
    assert.equal(short.ok, false);
    assert.match(String(short.error), /gives 1 roots, not the 2/);
    // Named twice, the job is refused.
    const twice = await client("startJob", {
      grant: job,
      scope,
      objects: 0,
      bytes: 0,
      job_id: "scan-4",
      job: { kind: "scan", rootsKey, roots: { key: rootsKey, count: 1 } },
    });
    assert.equal(twice.status, 400);

    // What holds a commit, for removing it: the same roots, and the commit in the job.
    const reaches = (id: string, commit: string): Promise<Response> =>
      client("startJob", {
        grant: job,
        scope,
        objects: 0,
        bytes: 0,
        job_id: id,
        job: { kind: "reaches", rootsKey, commit, files: true },
      });
    const asked = await reaches("reaches-1", tip);
    assert.equal(asked.status, 200, await asked.clone().text());
    const held = record((await report("reaches-1")).result);
    assert.equal(held.ok, true, JSON.stringify(held));
    assert.equal(held.kind, "reaches");
    const holds = record(held.value);
    assert.equal(holds.stored, true);
    assert.deepEqual(holds.holding, [tip2], JSON.stringify(holds));
    assert.equal((await reaches("reaches-2", "main")).status, 400);

    // A clone's cover (cover.rs): one stored pack of what the roots reach, which concat streams and
    // git takes whole.
    const cover = `${REPO}/cover-1700000000004-a.pack`;
    const covered = await client("startJob", {
      grant: job,
      scope,
      objects: 0,
      bytes: 0,
      job_id: "cover-1",
      job: { kind: "cover", rootsKey, key: cover },
    });
    assert.equal(covered.status, 200, await covered.clone().text());
    const cr = record((await report("cover-1")).result);
    assert.equal(cr.ok, true, JSON.stringify(cr));
    assert.equal(cr.kind, "cover");
    const cv = record(cr.value);
    assert.equal(cv.key, cover);
    const stored = await bucket.head(`packs/${cover}`);
    assert.ok(stored !== null);
    assert.equal(cv.bytes, stored.size);
    assert.equal(typeof cv.objects, "number");
    const coverScope: GrantScope = {
      read: [REPO],
      keys: [packKey, second, cover],
      forget: [],
    };
    const streamed = await client("concat", {
      grant: await grant("fetch", coverScope),
      scope: coverScope,
      packs: [cover],
      objects: cv.objects,
    });
    assert.equal(streamed.status, 200, await streamed.clone().text());
    assert.match(
      indexPack(new Uint8Array(await streamed.arrayBuffer())),
      /^[0-9a-f]{40}$/,
    );
    // Only a key named cover-, new, under the repository's prefix.
    for (const key of [`${REPO}/other-1.pack`, packKey])
      assert.equal(
        (
          await client("startJob", {
            grant: job,
            scope,
            objects: 0,
            bytes: 0,
            job_id: `cover-bad-${key.length}`,
            job: { kind: "cover", rootsKey, key },
          })
        ).status,
        400,
      );
    // Every cover's index is stored beside it, and goes with it.
    assert.ok((await bucket.head(`packs/${indexOf(cover)}`)) !== null);
    for (const k of [cover, indexOf(cover)]) await bucket.delete(`packs/${k}`);

    // A base of the first tip, its index beside it, and a rest of the second beyond it: concat
    // streams the two as one pack that git's strict index-pack takes, nothing in it twice.
    const base = `${REPO}/cover-1700000000005-base.pack`;
    const rest = `${REPO}/cover-1700000000006-rest.pack`;
    const baseRoots = `${REPO}/1700000000005-base.roots`;
    await bucket.put(`packs/${baseRoots}`, `${tip}\n`);
    const built = async (
      id: string,
      j: Record<string, unknown>,
    ): Promise<{ objects: number; bytes: number }> => {
      const res = await client("startJob", {
        grant: job,
        scope,
        objects: 0,
        bytes: 0,
        job_id: id,
        job: { kind: "cover", ...j },
      });
      assert.equal(res.status, 200, await res.clone().text());
      const r = record((await report(id)).result);
      assert.equal(r.ok, true, JSON.stringify(r));
      const v = record(r.value);
      assert.ok(typeof v.objects === "number" && typeof v.bytes === "number");
      return { objects: v.objects, bytes: v.bytes };
    };
    const b = await built("cover-base", {
      rootsKey: baseRoots,
      key: base,
      index: true,
    });
    assert.ok(
      (await bucket.head(`packs/${REPO}/cover-1700000000005-base.idx`)) !==
        null,
      "the base's index is stored beside it",
    );
    const r = await built("cover-rest", {
      rootsKey,
      key: rest,
      beyond: { key: base, tip },
    });
    const bothScope: GrantScope = {
      read: [REPO],
      keys: [packKey, second, base, rest],
      forget: [],
    };
    const both = await client("concat", {
      grant: await grant("fetch", bothScope),
      scope: bothScope,
      packs: [base, rest],
      objects: b.objects + r.objects,
    });
    assert.equal(both.status, 200, await both.clone().text());
    assert.match(
      indexPack(new Uint8Array(await both.arrayBuffer()), true),
      /^[0-9a-f]{40}$/,
    );
    assert.equal(
      b.objects + r.objects,
      cv.objects,
      "base and rest hold what the whole cover did",
    );
    // A rest is built beyond another cover of this repository, never beside an index of its own.
    for (const [i, j] of [
      { rootsKey, key: rest, beyond: { key: packKey, tip } },
      { rootsKey, key: rest, beyond: { key: base, tip: "main" } },
      { rootsKey, key: rest, beyond: { key: base, tip }, index: true },
    ].entries())
      assert.equal(
        (
          await client("startJob", {
            grant: job,
            scope,
            objects: 0,
            bytes: 0,
            job_id: `cover-bad-rest-${String(i)}`,
            job: { kind: "cover", ...j },
          })
        ).status,
        400,
      );
    assert.ok(
      (await bucket.head(`packs/${indexOf(rest)}`)) !== null,
      "a rest's index is stored beside it too",
    );
    for (const k of [base, rest, baseRoots, indexOf(base), indexOf(rest)])
      await bucket.delete(`packs/${k}`);

    // A whole cover re-headed from the stored packs (rehead.rs), as a flight: their entries under
    // one header, nothing counted, which concat streams part by part and git takes strictly,
    // holding what the counted whole cover did.
    const prefix = `${REPO}/cover-1700000000007-rehead`;
    const sources = [];
    for (const key of [packKey, second]) {
      const head = await bucket.head(`packs/${key}`);
      assert.ok(head !== null);
      sources.push({ key, bytes: head.size });
    }
    const re = await client("startJob", {
      grant: job,
      scope,
      objects: 0,
      bytes: 0,
      job_id: "cover-rehead",
      job: {
        kind: "cover",
        rootsKey,
        key: prefix + ".pack",
        flight: { prefix, size: 8 << 20, sources },
      },
    });
    assert.equal(re.status, 200, await re.clone().text());
    const reReport = record((await report("cover-rehead")).result);
    assert.equal(reReport.ok, true, JSON.stringify(reReport));
    const rv = record(reReport.value);
    assert.equal(rv.reheaded, true, JSON.stringify(rv));
    assert.equal(rv.objects, cv.objects, "the counted whole cover's objects");
    const parted = record(rv.parted);
    const reScope: GrantScope = {
      read: [REPO],
      keys: [packKey, second, prefix],
      forget: [],
    };
    const reStreamed = await client("concat", {
      grant: await grant("fetch", reScope),
      scope: reScope,
      packs: [{ prefix, parts: parted.parts, total: parted.total }],
      objects: rv.objects,
    });
    assert.equal(reStreamed.status, 200, await reStreamed.clone().text());
    assert.match(
      indexPack(new Uint8Array(await reStreamed.arrayBuffer()), true),
      /^[0-9a-f]{40}$/,
    );
    // Only the grant's packs, each once.
    for (const [i, bad] of [
      [{ key: `${REPO}/1700000000003-other.pack`, bytes: 100 }],
      [sources[0], sources[0]],
    ].entries())
      assert.equal(
        (
          await client("startJob", {
            grant: job,
            scope,
            objects: 0,
            bytes: 0,
            job_id: `cover-bad-rehead-${String(i)}`,
            job: {
              kind: "cover",
              rootsKey,
              key: prefix + ".pack",
              flight: { prefix, size: 8 << 20, sources: bad },
            },
          })
        ).status,
        400,
      );
    // A part past PART is a multipart object (flight.rs part_size): a cover of 2.3 GiB asks for
    // parts of about 150 MiB, and is refused for nothing but its sources here; a size of 0 is.
    const refusal = async (size: number, srcs: unknown): Promise<string> => {
      const r = await client("startJob", {
        grant: job,
        scope,
        objects: 0,
        bytes: 0,
        job_id: `cover-size-${String(size)}`,
        job: {
          kind: "cover",
          rootsKey,
          key: prefix + ".pack",
          flight: { prefix, size, sources: srcs },
        },
      });
      assert.equal(r.status, 400);
      return r.text();
    };
    const large = await refusal(150 << 20, [sources[0], sources[0]]);
    assert.doesNotMatch(large, /size:/, large);
    assert.match(await refusal(0, sources), /size: a positive whole number/);
    for (const o of (await bucket.list({ prefix: `packs/${prefix}/` })).objects)
      await bucket.delete(o.key);

    const merged = `${REPO}/1700000000002-merged.pack`;
    const repack = await client("startJob", {
      grant: job,
      scope,
      objects: 0,
      bytes: 0,
      job_id: "repack-1",
      job: { kind: "repack", merge: [packKey, second], key: merged },
    });
    assert.equal(repack.status, 200, await repack.clone().text());
    const rr = record((await report("repack-1")).result);
    assert.equal(rr.ok, true, JSON.stringify(rr));
    assert.equal(record(rr.value).key, merged);
    assert.ok((await bucket.head(`packs/${merged}`)) !== null);
    // Repo would swap it in; here it goes, so the listing test below sees the two packs it made.
    // Its index was stored beside it.
    assert.ok((await bucket.head(`packs/${indexOf(merged)}`)) !== null);
    await bucket.delete([`packs/${merged}`, `packs/${indexOf(merged)}`]);

    const refused = await client("startJob", {
      grant: await grant("fetch", scope),
      scope,
      objects: 0,
      bytes: 0,
      job_id: "nope",
      job: { kind: "scan", rootsKey },
    });
    assert.equal(refused.status, 403);
    const elsewhere = await client("startJob", {
      grant: job,
      scope,
      objects: 0,
      bytes: 0,
      job_id: "elsewhere",
      job: { kind: "scan", rootsKey: "r999/1700000000003-scan.roots" },
    });
    assert.ok(
      elsewhere.status >= 400 && elsewhere.status < 500,
      String(elsewhere.status),
    );
    await bucket.delete(`packs/${rootsKey}`);

    // A job the engine fails is collected by a poll like any (jobs.rs), and reported as failed.
    const badRoots = `${REPO}/1700000000005-bad.roots`;
    await bucket.put(`packs/${badRoots}`, "not an object id\n");
    const bad = await client("startJob", {
      grant: job,
      scope,
      objects: 0,
      bytes: 0,
      job_id: "scan-bad",
      job: { kind: "scan", rootsKey: badRoots },
    });
    assert.equal(bad.status, 200, await bad.clone().text());
    const failed = record((await report("scan-bad")).result);
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(typeof failed.error, "string");
    await bucket.delete(`packs/${badRoots}`);
  });

  void it("takes a mirror job only well formed, and reports one with no Container to push from as failed", async () => {
    const scope: GrantScope = { read: [REPO], keys: [packKey], forget: [] };
    const job = await grant("job", scope, REPO);
    const reports = await mf.getKVNamespace("REPORTS", "jobs-sink");
    const key = {
      key: "r12.k1",
      name: "MIRROR_KEY",
      shape: { prefix: "gho_", length: 40, alphabet: "base62" },
      hosts: ["github.com"],
    };
    const mirror = {
      kind: "mirror",
      repoId: 12,
      remote: { host: "github.com", path: "c9r/githost" },
      refs: [["refs/heads/main", tip2]],
      key,
    };
    const start = (id: string, j: unknown) =>
      client("startJob", {
        grant: job,
        scope,
        objects: 0,
        bytes: 0,
        job_id: id,
        job: j,
      });
    for (const [why, bad] of [
      [
        "a path that isn't owner/name",
        { ...mirror, remote: { host: "github.com", path: "../x" } },
      ],
      [
        "a name that climbs",
        { ...mirror, remote: { host: "github.com", path: "c9r/.." } },
      ],
      [
        "a key that doesn't go to the host",
        { ...mirror, key: { ...key, hosts: ["example.com"] } },
      ],
      [
        "a ref outside heads and tags",
        { ...mirror, refs: [["refs/pull/1/head", tip2]] },
      ],
      ["no refs", { ...mirror, refs: [] }],
    ] as const) {
      const res = await start("mirror-bad", bad);
      assert.equal(res.status, 400, why);
      await res.body?.cancel();
    }
    // Here the engine runs natively: nothing stands between it and the internet, so no key, so no push.
    const started = await start("mirror-1", mirror);
    assert.equal(started.status, 200, await started.clone().text());
    let got: string | null = null;
    for (let i = 0; i < 200 && got === null; i++) {
      got = await reports.get("mirror-1", "text");
      if (got === null) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(got !== null, "no report for mirror-1");
    const reported = record(JSON.parse(got));
    assert.equal(reported.kind, "mirror");
    const result = record(reported.result);
    assert.equal(result.ok, false);
    assert.match(String(result.error), /only from a Container/);
  });

  void it("builds a code index as a job, searches it under a code grant, and collects its segments", async () => {
    const scope: GrantScope = {
      read: [REPO],
      keys: [packKey, second],
      forget: [],
    };
    const job = await grant("job", scope, REPO);
    const reports = await mf.getKVNamespace("REPORTS", "jobs-sink");
    let got: string | null = null;
    const started = await client("startJob", {
      grant: job,
      scope,
      objects: 0,
      bytes: 0,
      job_id: "index-1",
      job: {
        kind: "index",
        target: tip2,
        base: null,
        segments: [],
        prefix: `search/${REPO}/1700000000004-idx`,
      },
    });
    assert.equal(started.status, 200, await started.clone().text());
    for (let i = 0; i < 200 && got === null; i++) {
      got = await reports.get("index-1", "text");
      if (got === null) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(got !== null, "no report for index-1");
    const reported = record(JSON.parse(got));
    assert.equal(reported.kind, "index");
    const ir = record(reported.result);
    assert.equal(ir.ok, true, JSON.stringify(ir));
    const value = record(ir.value);
    assert.equal(value.indexed, tip2);
    assert.ok(Array.isArray(value.segments) && value.segments.length === 1);
    const segment = String(record(value.segments[0]).key);
    assert.match(segment, new RegExp(`^search/${REPO}/[A-Za-z0-9-]+\\.seg$`));
    const bucket = await mf.getR2Bucket("packs", "githost-engine");
    assert.ok((await bucket.head(segment)) !== null);

    // The query, under a code grant, over this repository's own segments.
    const code = await grant("code", { read: [REPO], keys: [], forget: [] });
    const query = (q: string, segments = [segment]) =>
      client("searchCode", {
        grant: code,
        scope: { read: [REPO], keys: [], forget: [] },
        commit: tip2,
        segments,
        q,
        page: 1,
        per_page: 10,
      });
    const found = await query("more");
    assert.equal(found.status, 200, await found.clone().text());
    const page = record(await found.json());
    assert.equal(page.total_count, 1);
    assert.ok(Array.isArray(page.items));
    assert.equal(record(page.items[0]).path, "NOTES.md");
    // Another repository's segments are refused.
    const elsewhere = await query("more", ["search/r999/1-x.seg"]);
    assert.ok(elsewhere.status >= 400 && elsewhere.status < 500);

    // Collection: listed whole under the job grant, and deleted.
    const listed = await client("list", {
      grant: job,
      scope,
      cursor: null,
      area: "search",
    });
    assert.equal(listed.status, 200, await listed.clone().text());
    const keys = (record(await listed.json()).objects as unknown[]).map((o) =>
      String(record(o).key),
    );
    assert.deepEqual(keys, [segment]);
    const deleted = await client("deleteKeys", {
      grant: job,
      scope,
      keys: [segment],
    });
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.equal(await bucket.head(segment), null);
    // Not another repository's.
    const outside = await client("deleteKeys", {
      grant: job,
      scope,
      keys: ["search/r999/1-x.seg"],
    });
    assert.equal(outside.status, 403);
  });

  void it("lists its flights' parts whole and deletes them under a job grant, never another repository's", async () => {
    const scope: GrantScope = { read: [REPO], keys: [], forget: [] };
    const job = await grant("job", scope, REPO);
    const bucket = await mf.getR2Bucket("packs", "githost-engine");
    const own = [`flights/${REPO}/f1/0`, `flights/${REPO}/f1/1`];
    const other = "flights/r999/f2/0";
    for (const k of [...own, other]) await bucket.put(k, "part");
    const listed = await client("list", {
      grant: job,
      scope,
      cursor: null,
      area: "flights",
    });
    assert.equal(listed.status, 200, await listed.clone().text());
    const keys = (record(await listed.json()).objects as unknown[]).map((o) =>
      String(record(o).key),
    );
    assert.deepEqual(keys, own);
    // The orphan sweep lists packs (no area): a flight is never one, so it skips flights on purpose;
    // their parts go with the engine's linger delete, the purge, or R2's lifecycle rule.
    const packs = await client("list", { grant: job, scope, cursor: null });
    assert.equal(packs.status, 200, await packs.clone().text());
    const packKeys = (record(await packs.json()).objects as unknown[]).map(
      (o) => String(record(o).key),
    );
    assert.ok(packKeys.every((k) => !k.includes("flights")));
    const outside = await client("deleteKeys", {
      grant: job,
      scope,
      keys: [other],
    });
    assert.equal(outside.status, 403);
    const deleted = await client("deleteKeys", {
      grant: job,
      scope,
      keys: own,
    });
    assert.equal(deleted.status, 200, await deleted.clone().text());
    for (const k of own) assert.equal(await bucket.head(k), null);
    assert.ok((await bucket.head(other)) !== null);
    await bucket.delete(other);
  });

  void it("lists and deletes the repository's packs under a job grant only", async () => {
    const scope: GrantScope = { read: [REPO], keys: [], forget: [] };
    const job = await grant("job", scope, REPO);
    const listed = async (): Promise<unknown[]> => {
      const res = await client("list", { grant: job, scope, cursor: null });
      assert.equal(res.status, 200, await res.clone().text());
      const page = record(await res.json());
      assert.equal(page.cursor, null);
      assert.ok(Array.isArray(page.objects));
      return page.objects
        .map((o: unknown) => String(record(o).key))
        .sort((a, b) => a.localeCompare(b));
    };
    // Each pack's index is beside it, and the listing names packs only.
    const bucket = await mf.getR2Bucket("packs", "githost-engine");
    for (const k of [packKey, second])
      await bucket.put(`packs/${indexOf(k)}`, "index");
    assert.deepEqual(await listed(), [packKey, second]);
    const fetchGrant = await grant("fetch", scope);
    const refused = await client("deleteKeys", {
      grant: fetchGrant,
      scope,
      keys: [second],
    });
    assert.equal(refused.status, 403);
    const res = await client("deleteKeys", {
      grant: job,
      scope,
      keys: [second],
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(record(await res.json()), { deleted: 1 });
    assert.deepEqual(await listed(), [packKey]);
    assert.equal(await bucket.head(`packs/${indexOf(second)}`), null);
    // An index left without its pack is listed as the pack, so collection can take it.
    const gone = `${REPO}/1700000000009-gone.pack`;
    await bucket.put(`packs/${indexOf(gone)}`, "index");
    assert.deepEqual(await listed(), [packKey, gone]);
    await client("deleteKeys", { grant: job, scope, keys: [gone] });
    assert.deepEqual(await listed(), [packKey]);
  });

  void it("lifts a forgotten pack's tombstone under a job grant, saying so, and only this repository's", async () => {
    const put = `${REPO}/1700000000010-put.pack`;
    const forgets: GrantScope = { read: [REPO], keys: [], forget: [put] };
    const first = await client("revive", {
      grant: await grant("job", forgets, REPO),
      scope: forgets,
      revive: [],
    });
    assert.equal(first.status, 200, await first.clone().text());
    assert.deepEqual(record(await first.json()), {
      revived: [],
      forgotten: [put],
    });
    const scope: GrantScope = { read: [REPO], keys: [], forget: [] };
    const fetched = await client("revive", {
      grant: await grant("fetch", scope),
      scope,
      revive: [put],
    });
    assert.equal(fetched.status, 403);
    const job = await grant("job", scope, REPO);
    const elsewhere = await client("revive", {
      grant: job,
      scope,
      revive: [put, "r2/1700000000010-put.pack"],
    });
    assert.equal(elsewhere.status, 400);
    // Asked again (an answer lost on the way back), it's said lifted again.
    for (let i = 0; i < 2; i++) {
      const res = await client("revive", { grant: job, scope, revive: [put] });
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(record(await res.json()), {
        revived: [put],
        forgotten: [],
      });
    }
  });

  void it("puts a pack Repo built under its own push grant, once, and nowhere else", async () => {
    const scope: GrantScope = { read: [REPO], keys: [], forget: [] };
    const push = await grant("push", scope, REPO);
    const key = `${REPO}/1700000000999-commit.pack`;
    // A real pack of the pushed history, as commit.wasm's would be: the engine stores bytes as given.
    const pack = new Uint8Array(
      execFileSync("git", ["-C", work, "pack-objects", "--stdout", "--revs"], {
        input: "HEAD\n",
      }),
    );
    const put = (g: string, k: string): Promise<Response> =>
      client("put", { grant: g, scope, key: k }, pack);
    const res = await put(push, key);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(record(await res.json()), { key, bytes: pack.byteLength });
    const stored = await (
      await mf.getR2Bucket("packs", "githost-engine")
    ).get(`packs/${key}`);
    assert.ok(stored !== null);
    assert.deepEqual(new Uint8Array(await stored.arrayBuffer()), pack);
    assert.equal((await put(push, key)).status, 409);
    assert.equal(
      (await put(await grant("fetch", scope), `${REPO}/other.pack`)).status,
      403,
    );
    assert.equal((await put(push, "r999999/other.pack")).status, 403);
    // A body shorter or longer than its head says fails the put, and stores nothing.
    for (const bytes of [pack.byteLength + 1, pack.byteLength - 1]) {
      const wrong = `${REPO}/1700000000999-wrong-${String(bytes)}.pack`;
      const res = await client(
        "putFramed",
        { grant: push, scope, key: wrong, bytes },
        pack,
      );
      assert.ok(res.status >= 400, `${String(bytes)}: ${String(res.status)}`);
      assert.equal(
        await (
          await mf.getR2Bucket("packs", "githost-engine")
        ).head(`packs/${wrong}`),
        null,
        "nothing stored",
      );
    }
    // With its index: stored beside the pack, after it; none with a refused pack, a job's roots,
    // or a length outside an index's.
    const file = join(tmp, "put-indexed.pack");
    writeFileSync(file, pack);
    execFileSync("git", ["index-pack", file]);
    const index = new Uint8Array(readFileSync(file.replace(/\.pack$/, ".idx")));
    const indexed = `${REPO}/1700000000999-indexed.pack`;
    const both = new Uint8Array(index.byteLength + pack.byteLength);
    both.set(index, 0);
    both.set(pack, index.byteLength);
    const withIndex = await client(
      "put",
      { grant: push, scope, key: indexed },
      both,
      {
        "x-index": String(index.byteLength),
      },
    );
    assert.equal(withIndex.status, 200, await withIndex.clone().text());
    const r2 = await mf.getR2Bucket("packs", "githost-engine");
    const packAt = await r2.get(`packs/${indexed}`);
    const indexAt = await r2.get(`packs/${indexOf(indexed)}`);
    assert.ok(packAt !== null && indexAt !== null);
    assert.deepEqual(new Uint8Array(await packAt.arrayBuffer()), pack);
    assert.deepEqual(new Uint8Array(await indexAt.arrayBuffer()), index);
    const again = await client(
      "put",
      { grant: push, scope, key: indexed },
      both,
      {
        "x-index": String(index.byteLength),
      },
    );
    assert.equal(again.status, 409);
    // An index that isn't whole, or is another pack's, is refused, and none is stored.
    const blob = execFileSync(
      "git",
      ["-C", work, "hash-object", "-w", "--stdin"],
      {
        input: "another pack\n",
        encoding: "utf8",
      },
    ).trim();
    const other = join(tmp, "put-other.pack");
    writeFileSync(
      other,
      execFileSync("git", ["-C", work, "pack-objects", "--stdout"], {
        input: blob + "\n",
      }),
    );
    execFileSync("git", ["index-pack", other]);
    const otherIndex = new Uint8Array(
      readFileSync(other.replace(/\.pack$/, ".idx")),
    );
    const flipped = index.slice();
    flipped[100] = (flipped[100] ?? 0) ^ 1;
    for (const [why, bad] of [
      ["not whole", flipped],
      ["another pack's", otherIndex],
    ] as const) {
      const k = `${REPO}/1700000000999-wrongindex-${why.replace(/\W/g, "")}.pack`;
      const body = new Uint8Array(bad.byteLength + pack.byteLength);
      body.set(bad, 0);
      body.set(pack, bad.byteLength);
      const res = await client("put", { grant: push, scope, key: k }, body, {
        "x-index": String(bad.byteLength),
      });
      assert.equal(res.status, 400, why);
      assert.equal(await r2.head(`packs/${indexOf(k)}`), null, why);
    }
    for (const [why, n] of [
      ["short of an index", 1071],
      ["past MAX_INDEX", 1024 * 1024 + 1],
    ] as const) {
      const k = `${REPO}/1700000000999-badindex-${String(n)}.pack`;
      const res = await client(
        "putFramed",
        { grant: push, scope, key: k, bytes: pack.byteLength, index: n },
        both,
      );
      assert.equal(res.status, 400, why);
      assert.equal(await r2.head(`packs/${k}`), null, why);
    }
    // With its index after it, as a pack made while it streams knows its index only at its end
    // (repo's blob-pack.ts): stored the same. An index after that isn't whole, is another pack's,
    // or has bytes past it is refused and not stored, and an index can't follow roots or nothing.
    const after = (bad: Uint8Array, extra = 0): Uint8Array => {
      const b = new Uint8Array(pack.byteLength + bad.byteLength + extra);
      b.set(pack, 0);
      b.set(bad, pack.byteLength);
      return b;
    };
    const trailed = `${REPO}/1700000000999-trailed.pack`;
    const trailedRes = await client(
      "putFramed",
      {
        grant: push,
        scope,
        key: trailed,
        bytes: pack.byteLength,
        index: index.byteLength,
        indexAfter: true,
      },
      after(index),
    );
    assert.equal(trailedRes.status, 200, await trailedRes.clone().text());
    assert.deepEqual(
      new Uint8Array(await (await r2.get(`packs/${trailed}`))!.arrayBuffer()),
      pack,
    );
    assert.deepEqual(
      new Uint8Array(
        await (await r2.get(`packs/${indexOf(trailed)}`))!.arrayBuffer(),
      ),
      index,
    );
    for (const [why, body, n] of [
      ["not whole", after(flipped), flipped.byteLength],
      ["another pack's", after(otherIndex), otherIndex.byteLength],
      ["bytes past it", after(index, 1), index.byteLength],
      [
        "short of it",
        after(index).subarray(0, pack.byteLength + index.byteLength - 1),
        index.byteLength,
      ],
    ] as const) {
      const k = `${REPO}/1700000000999-trailed-${why.replace(/\W/g, "")}.pack`;
      const res = await client(
        "putFramed",
        {
          grant: push,
          scope,
          key: k,
          bytes: pack.byteLength,
          index: n,
          indexAfter: true,
        },
        body,
      );
      assert.equal(res.status, 400, why);
      assert.equal(await r2.head(`packs/${indexOf(k)}`), null, why);
    }
    const noIndex = await client(
      "putFramed",
      {
        grant: push,
        scope,
        key: `${REPO}/1700000000999-trailed-none.pack`,
        bytes: pack.byteLength,
        indexAfter: true,
      },
      pack,
    );
    assert.equal(noIndex.status, 400, "only an index can follow its pack");
    // A job's roots go in under the job's grant only, and only whole lines of an oid each.
    const job = await grant("job", scope, REPO);
    const rootsKey = `${REPO}/1700000000999-job.roots`;
    const roots = new TextEncoder().encode(`${"a".repeat(40)}\n`);
    const putRoots = (
      g: string,
      k: string,
      body: Uint8Array,
    ): Promise<Response> =>
      client(
        "putFramed",
        { grant: g, scope, key: k, bytes: body.byteLength },
        body,
      );
    assert.equal((await putRoots(push, rootsKey, roots)).status, 403);
    assert.equal((await putRoots(job, key, roots)).status, 403);
    const rootsIndexed = await client(
      "putFramed",
      {
        grant: job,
        scope,
        key: rootsKey,
        bytes: roots.byteLength,
        index: 1072,
      },
      roots,
    );
    assert.equal(rootsIndexed.status, 400, "a job's roots have no index");
    assert.ok((await putRoots(job, rootsKey, roots.subarray(1))).status >= 400);
    const ok = await putRoots(job, rootsKey, roots);
    assert.equal(ok.status, 200, await ok.clone().text());
    const bucket = await mf.getR2Bucket("packs", "githost-engine");
    assert.equal(
      await (await bucket.get(`packs/${rootsKey}`))?.text(),
      `${"a".repeat(40)}\n`,
    );
    await bucket.delete(`packs/${rootsKey}`);
  });

  void it("lets a read's egress write only the tmp/ objects it builds, and a writing call's its packs", async () => {
    const call = async (
      writes: boolean,
      method: "PUT" | "DELETE" | "POST",
      key: string,
    ): Promise<number> => {
      const e = await mintEgress(egressSecrets, REPO, [], writes);
      assert.ok(e !== undefined);
      const res = await fetch(`${egressUrl}/internal/packs/${key}`, {
        method,
        headers: { "x-githost-egress": e.token },
        ...(method === "PUT" ? { body: "x" } : {}),
      });
      await res.body?.cancel();
      return res.status;
    };
    const r2 = await mf.getR2Bucket("packs", "githost-engine");
    const lasting = `${REPO}/1700000000003-0000-egress.pack`;
    assert.equal(await call(false, "PUT", lasting), 403);
    assert.equal(await call(false, "POST", `${lasting}/uploads`), 403);
    assert.equal(await r2.head(`packs/${lasting}`), null);
    const archive = `${REPO}/archive-${"a".repeat(40)}-${"b".repeat(16)}.zip`;
    assert.equal(await call(false, "PUT", archive), 201);
    assert.ok((await r2.head(`tmp/${archive}`)) !== null, "a read's archive");
    assert.equal(await call(true, "PUT", lasting), 201);
    assert.ok(
      (await r2.head(`packs/${lasting}`)) !== null,
      "a writing call's pack",
    );
    assert.equal(await call(false, "DELETE", lasting), 403);
    assert.equal(await call(true, "DELETE", lasting), 204);
    assert.equal(await call(true, "PUT", "r999999/1-x.pack"), 403);
    await r2.delete(`tmp/${archive}`);
  });

  void it("imports an uploaded bundle under a push grant, its refs answered, and refuses an object outside the repository", async () => {
    const r2 = await mf.getR2Bucket("packs", "githost-engine");
    const bundle = join(tmp, "import.bundle");
    git(work, "bundle", "create", bundle, "main");
    const object = `${REPO}/00000000-0000-4000-8000-000000000001`;
    await r2.put(`tmp/imports/${object}`, readFileSync(bundle));
    const key = `${REPO}/1700000000004-0000-import.pack`;
    const scope: GrantScope = { read: [REPO], keys: [], forget: [] };
    const main = git(work, "rev-parse", "main");
    const call = async (
      obj: string,
      updates: [string, string, string][] | null = null,
    ): Promise<Response> =>
      client("importPack", {
        grant: await grant("push", scope, REPO),
        scope,
        objects: 0,
        bytes: 0,
        object: obj,
        key,
        tips: [],
        updates,
        current: [],
        head: null,
        pathGrant: null,
      });
    const res = await call(object);
    assert.equal(res.status, 200, await res.clone().text());
    const v = record(await res.json());
    assert.equal(v.error, null);
    assert.equal(v.stored, true);
    assert.deepEqual(v.refs, [{ ref: "refs/heads/main", oid: main }]);
    assert.ok((await r2.head(`packs/${key}`)) !== null, "the pack is stored");
    // An update gets a push's protect check (protect.rs), answered beside the refs.
    const checked = record(
      await (await call(object, [["refs/heads/main", main, main]])).json(),
    );
    assert.equal(checked.error, null);
    assert.deepEqual(checked.protected, [
      { ref: "refs/heads/main", forced: false, merges: false },
    ]);
    const other = await call("r999999/00000000-0000-4000-8000-000000000001");
    assert.equal(other.status, 403);
    await other.body?.cancel();
    await r2.delete(`tmp/imports/${object}`);
  });

  void it("adopts what a head reaches in another repository of the network into a pack of its own, and refuses a source its grant doesn't name", async () => {
    // Another repository's (r2's) adoption of main from REPO's imported pack, as a base adopts a
    // deleted fork's pull head (repo's forks/adopt): its push grant reads REPO's pack.
    const bucket = await mf.getR2Bucket("packs", "githost-engine");
    const TARGET = "r2";
    const source = `${REPO}/1700000000004-0000-import.pack`;
    assert.ok((await bucket.head(`packs/${source}`)) !== null, "the source");
    const main = git(work, "rev-parse", "main");
    const scope: GrantScope = {
      read: [TARGET, REPO],
      keys: [source],
      forget: [],
    };
    const adopt = async (
      key: string,
      have: string[],
      from = [source],
      purpose: Purpose = "push",
      maxBytes?: number,
      packs: string[] = [],
    ): Promise<Response> => {
      const reads: GrantScope = { ...scope, keys: [...scope.keys, ...packs] };
      return client("adopt", {
        grant: await grant(purpose, reads, TARGET, TARGET),
        scope: reads,
        objects: 0,
        bytes: 0,
        source: REPO,
        from,
        head: [main],
        have,
        ancestor: null,
        key,
        maxBytes,
      });
    };
    const key = `${TARGET}/1700000000005-0000-adopt.pack`;
    const res = await adopt(key, []);
    assert.equal(res.status, 200, await res.clone().text());
    const v = record(await res.json());
    assert.equal(v.key, key);
    assert.ok(typeof v.objects === "number" && v.objects > 0, "objects");
    assert.ok(Array.isArray(v.commits) && v.commits.includes(main));
    assert.equal(v.fastForward, true);
    assert.ok((await bucket.head(`packs/${key}`)) !== null, "the pack");
    // The target reads its own pack now, under a code grant naming it alone.
    const own: GrantScope = { read: [TARGET], keys: [key], forget: [] };
    const tree = await domain(
      "/code/tree",
      JSON.stringify({
        grant: await grant("code", own, null, TARGET),
        scope: own,
        lazy: [],
        action: "tree",
        params: { commit: main, path: "" },
      }),
      TARGET,
    );
    assert.equal(tree.status, 200, await tree.clone().text());
    const entries = record(await tree.json()).entries;
    assert.ok(Array.isArray(entries));
    assert.ok(
      entries.some((e: unknown) => record(e).name === "README.md"),
      "README.md",
    );
    // What the target holds already: nothing new, nothing stored.
    const none = `${TARGET}/1700000000006-0000-adopt.pack`;
    const held = record(
      await (
        await adopt(none, [main], [source], "push", undefined, [key])
      ).json(),
    );
    assert.equal(held.objects, 0);
    assert.equal(held.tooLarge, false);
    assert.equal(await bucket.head(`packs/${none}`), null);
    // More bytes than the caller allows: said so, and nothing stored.
    const large = record(
      await (await adopt(none, [], [source], "push", 100)).json(),
    );
    assert.equal(large.tooLarge, true);
    assert.equal(large.objects, 0);
    assert.equal(await bucket.head(`packs/${none}`), null);
    // A fork of a fork that never pushed: the source is r4, which lists only REPO's pack, so the
    // grant reads that pack's prefix and the target's (repo's readPrefixes), never r4's.
    const forkOfFork: GrantScope = {
      read: [REPO, "r3"],
      keys: [source],
      forget: [],
    };
    const third = `r3/1700000000007-0000-adopt.pack`;
    const across = await client("adopt", {
      grant: await grant("push", forkOfFork, "r3", "r3"),
      scope: forkOfFork,
      objects: 0,
      bytes: 0,
      source: "r4",
      from: [source],
      head: [main],
      have: [],
      ancestor: null,
      key: third,
    });
    assert.equal(across.status, 200, await across.clone().text());
    const carried = record(await across.json());
    assert.equal(carried.headMissing, false);
    assert.equal(carried.objects, v.objects);
    assert.ok((await bucket.head(`packs/${third}`)) !== null, "r3's pack");
    // Nothing of the source's but what the target lists: the head is found there, and nothing's new.
    const listed = await adopt(none, [main], [], "push", undefined, [key]);
    assert.equal(listed.status, 200, await listed.clone().text());
    const nothing = record(await listed.json());
    assert.equal(nothing.headMissing, false);
    assert.equal(nothing.objects, 0);
    // And no pack of either's has the head: said so, for repo to keep the source's packs.
    const gone = await client("adopt", {
      grant: await grant("push", scope, TARGET, TARGET),
      scope,
      objects: 0,
      bytes: 0,
      source: REPO,
      from: [],
      head: ["e".repeat(40)],
      have: [],
      ancestor: null,
      key: none,
    });
    assert.equal(gone.status, 200, await gone.clone().text());
    assert.equal(record(await gone.json()).headMissing, true);
    // A pack of the target's that it no longer lists (it repacked) and the source still does: read
    // as the source's, and stored again, since the target's listed packs don't hold it.
    const again = `${TARGET}/1700000000008-0000-adopt.pack`;
    const old = await adopt(again, [], [key], "push", undefined, [key]);
    assert.equal(old.status, 200, await old.clone().text());
    const reread = record(await old.json());
    assert.equal(reread.headMissing, false);
    assert.equal(reread.objects, v.objects);
    assert.ok((await bucket.head(`packs/${again}`)) !== null, "stored again");
    // A source pack the grant doesn't name, and a grant that writes nothing, are refused.
    const outside = await adopt(none, [], [`${REPO}/1-unnamed.pack`]);
    assert.equal(outside.status, 403);
    await outside.body?.cancel();
    const reading = await adopt(none, [], [source], "code");
    assert.equal(reading.status, 403);
    await reading.body?.cancel();
  });
});

// The roots log's mixed versions (roots-mixed.ts), on this engine; scripts/roots-mixed.ts runs the
// same cases on the engine live before the roots log.
rootsMixed(
  {
    client: (c, head, body) => client(c, head, body ?? null),
    grant,
    git,
    mf: () => mf,
    tmp,
  },
  "this",
);
