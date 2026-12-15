// EngineDomain end to end: the engine Worker built as it deploys (`cf build`) and run in Miniflare,
// with the native engine standing in for the Container at ENGINE_URL and reaching R2 through
// EngineEgress on a direct socket, as the serve wires it. A real pack is pushed through
// /receive-pack under a push grant and read back through /code under a code grant; calls without a
// valid grant, or with one for another purpose, are refused before the engine sees them.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { readBuildOutput } from "@cloudflare/build-output-utils";
import { Miniflare } from "miniflare";
import type { Packs } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import {
  engineInbound,
  engineProxyKey,
  type EngineSecrets,
} from "../src/egress-auth.ts";
import type { Command, GrantScope, Purpose } from "../src/engine.ts";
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
): Promise<string> {
  const ring = keys.service.repo;
  assert.ok(ring !== undefined);
  const key = await importSigningKey(ring, { iss: "repo", ring: "service" });
  const sub: Packs = {
    kind: "packs",
    purpose,
    for: 1,
    repo: REPO,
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
): Promise<Response> {
  const ns = await mf.getDurableObjectNamespace("EngineDomain");
  const stub = ns.get(ns.idFromName(REPO));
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

before(async () => {
  execFileSync("npx", ["cf", "build", "--quiet", "--mode", "local"], {
    cwd: DIR,
    stdio: "pipe",
  });
  execFileSync("cargo", ["build", "-q", "-p", "githost-engine", "--offline"], {
    cwd: ROOT,
    stdio: "pipe",
  });
  const enginePort = await freePort();
  const egressPort = await freePort();
  const engineRing = keys.service.engine;
  assert.ok(engineRing !== undefined);
  const built = (await readBuildOutput(DIR)).workers.default;
  const o = workerOptions(built, {
    SERVICE_KEYS: engineRing,
    SERVICE_PUBLIC_KEYS: keys.servicePublic,
    PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
    ENGINE_URL: `http://127.0.0.1:${enginePort}`,
  });
  mf = new Miniflare({
    workers: [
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

void describe("EngineDomain", () => {
  const work = join(tmp, "work");
  let tip = "";
  const packKey = `${REPO}/1700000000000-0000-test.pack`;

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
    const r2 = await mf.getR2Bucket("packs");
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

  void it("refuses a call whose grant is for another purpose, or whose scope was changed", async () => {
    const scope: GrantScope = { read: [REPO], keys: [packKey], forget: [] };
    const fetchGrant = await grant("fetch", scope);
    const tree = { action: "tree", params: { commit: tip } };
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
  });
});
