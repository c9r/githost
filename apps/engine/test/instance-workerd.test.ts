// The instance's line (index.ts EngineService /instance, backup-domain.ts instance) in workerd: the
// engine Worker built as it deploys and run in Miniflare, called as api calls it for a site
// administrator, on S(api, backup). It holds no deploy record (api reads the deployments); another
// caller's seal is refused.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { Miniflare } from "miniflare";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import { builtWorker } from "./built-worker.ts";

const DIR = resolve(import.meta.dirname, "..");
const keys = makeKeys();
let mf: Miniflare;

async function seal(iss: "api" | "repo", purpose: string): Promise<string> {
  const ring = keys.service[iss];
  assert.ok(ring !== undefined);
  const key = await importSigningKey(ring, { iss, ring: "service" });
  return signClaims(key, {
    sub: { kind: "service", purpose, for: 1 },
    aud: ["engine"],
    exp: Date.now() + 60_000,
    rid: "test",
  });
}

before(async () => {
  const built = await builtWorker(DIR);
  const ring = keys.service.engine;
  assert.ok(ring !== undefined);
  mf = new Miniflare({
    workers: [
      workerOptions(built, {
        SERVICE_KEYS: ring,
        SERVICE_PUBLIC_KEYS: keys.servicePublic,
        PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
        RUNNER_GATEWAY: "https://githost.example",
        RUNNER_SECRET: "s".repeat(40),
      }),
    ],
    cf: false,
    enableDevRegistry: false,
  });
  await mf.ready;
});

after(async () => {
  await mf.dispose();
});

async function ask(
  method: "GET" | "POST",
  path: string,
  bearer: string,
  body?: string,
): Promise<{ status: number; json: unknown }> {
  const res = await mf.dispatchFetch("https://engine.local" + path, {
    method,
    headers: {
      authorization: "Bearer " + bearer,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body }),
  });
  const text = await res.text();
  return { status: res.status, json: text === "" ? null : JSON.parse(text) };
}

void describe("the instance's line in workerd", () => {
  void it("answers its version and no backup at first, and no deploy: that's api's", async () => {
    const admin = await seal("api", "backup");
    const first = await ask("GET", "/instance", admin);
    assert.equal(first.status, 200);
    const v = first.json;
    assert.ok(typeof v === "object" && v !== null);
    assert.deepEqual(
      [
        Reflect.get(v, "backup"),
        Reflect.get(v, "backup_running"),
        // The last deploy is api's to add, from the deployments.
        Reflect.has(v, "deploy"),
      ],
      [null, false, false],
    );
    const version: unknown = Reflect.get(v, "version");
    const deployedAt: unknown = Reflect.get(v, "deployed_at");
    assert.ok(typeof version === "string" || version === null);
    assert.ok(typeof deployedAt === "number" || deployedAt === null);
  });

  void it("has no deploy record of its own: POST /instance/deploy is gone", async () => {
    const admin = await seal("api", "backup");
    const gone = await ask(
      "POST",
      "/instance/deploy",
      admin,
      JSON.stringify({ version: "ad6", outcome: "held", why: null }),
    );
    assert.equal(gone.status, 404);
  });

  void it("answers only api's seal for a site administrator's backup calls", async () => {
    for (const bearer of [await seal("repo", "backup"), await seal("api", "x")])
      assert.ok(
        [401, 403].includes((await ask("GET", "/instance", bearer)).status),
      );
  });
});
