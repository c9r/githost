// The instance's line (index.ts EngineService /instance, backup-domain.ts instance and deployed) in
// workerd: the engine Worker built as it deploys and run in Miniflare, called as api calls it for a site
// administrator, on S(api, backup). A deploy the deploying tool records is read back; any other shape,
// or another caller's seal, is refused.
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
  void it("answers no backup and no deploy at first, then the deploy the tool recorded", async () => {
    const admin = await seal("api", "backup");
    const first = await ask("GET", "/instance", admin);
    assert.equal(first.status, 200);
    const v = first.json;
    assert.ok(typeof v === "object" && v !== null);
    assert.deepEqual(
      [
        Reflect.get(v, "backup"),
        Reflect.get(v, "backup_running"),
        Reflect.get(v, "deploy"),
      ],
      [null, false, null],
    );
    const version: unknown = Reflect.get(v, "version");
    const deployedAt: unknown = Reflect.get(v, "deployed_at");
    assert.ok(typeof version === "string" || version === null);
    assert.ok(typeof deployedAt === "number" || deployedAt === null);

    const t = Date.now();
    const rolled = await ask(
      "POST",
      "/instance/deploy",
      admin,
      JSON.stringify({
        version: "17f0fb9baddb",
        outcome: "rolled_back",
        why: "gh-repo didn't answer its health check in 5 minutes",
      }),
    );
    assert.equal(rolled.status, 201);
    const after = await ask("GET", "/instance", admin);
    const deploy: unknown = Reflect.get(Object(after.json), "deploy");
    assert.ok(typeof deploy === "object" && deploy !== null);
    assert.deepEqual(
      [
        Reflect.get(deploy, "version"),
        Reflect.get(deploy, "outcome"),
        Reflect.get(deploy, "why"),
      ],
      [
        "17f0fb9baddb",
        "rolled_back",
        "gh-repo didn't answer its health check in 5 minutes",
      ],
    );
    const at: unknown = Reflect.get(deploy, "at");
    assert.ok(typeof at === "number" && at >= t);
  });

  void it("refuses a deploy of another shape: a rollback says why, a hold says nothing", async () => {
    const admin = await seal("api", "backup");
    for (const body of [
      { version: "17f0fb9baddb", outcome: "rolled_back", why: null },
      { version: "17f0fb9baddb", outcome: "held", why: 3 },
      { version: "", outcome: "held", why: null },
      { version: "ad6", outcome: "kept", why: null },
    ])
      assert.equal(
        (await ask("POST", "/instance/deploy", admin, JSON.stringify(body)))
          .status,
        400,
        JSON.stringify(body),
      );
    const held = await ask(
      "POST",
      "/instance/deploy",
      admin,
      JSON.stringify({ version: "ad6", outcome: "held", why: "fine" }),
    );
    assert.equal(held.status, 201);
    assert.equal(Reflect.get(Object(held.json), "why"), null);
  });

  void it("answers only api's seal for a site administrator's backup calls", async () => {
    for (const bearer of [await seal("repo", "backup"), await seal("api", "x")])
      assert.ok(
        [401, 403].includes((await ask("GET", "/instance", bearer)).status),
      );
  });
});
