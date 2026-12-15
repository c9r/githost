// RunnerDomain end to end (runner-domain.ts): the engine Worker built as it deploys and run in
// Miniflare, with a native runner standing in at RUNNER_URL, as serve:system runs crates/runner. It
// takes repo's dispatch under repo's seal only, hands it to the runner behind the runner's door
// (x-githost-secret), once; passes a final refusal through and turns anything else into a 503 repo
// tries again; and passes a cancel on.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { Miniflare } from "miniflare";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import { builtWorker } from "./built-worker.ts";

const DIR = resolve(import.meta.dirname, "..");
const SECRET = "s".repeat(40);
const keys = makeKeys();
let mf: Miniflare;
let runner: Server;

/** What the stand-in runner was sent, and what it answers next. */
const seen: { path: string; secret: string | undefined; body: unknown }[] = [];
let answer = 200;

function read(req: IncomingMessage): Promise<string> {
  return new Promise((ok) => {
    let s = "";
    req.on("data", (c: Buffer) => (s += c.toString("utf8")));
    req.on("end", () => {
      ok(s);
    });
  });
}

/** A service seal from `iss` for `purpose`, addressed to the engine. */
async function seal(iss: "repo" | "api", purpose: string): Promise<string> {
  const ring = keys.service[iss];
  assert.ok(ring !== undefined);
  const key = await importSigningKey(ring, { iss, ring: "service" });
  return signClaims(key, {
    sub: { kind: "service", purpose, anonymous: true },
    aud: ["engine"],
    exp: Date.now() + 60_000,
    rid: "test",
  });
}

async function call(
  dispatchId: string,
  path: string,
  body: unknown,
  bearer: string,
): Promise<Response> {
  const ns = await mf.getDurableObjectNamespace(
    "RunnerDomain",
    "githost-engine",
  );
  const res = await ns.getByName(dispatchId).fetch(`https://runner${path}`, {
    method: "POST",
    headers: {
      authorization: "Bearer " + bearer,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return new Response(await res.arrayBuffer(), { status: res.status });
}

const dispatchOf = (id: string): Record<string, unknown> => ({
  dispatchId: id,
  repo: "acme/widgets",
  event: "push",
  sha: "a".repeat(40),
  ref: "refs/heads/main",
  actor: "ada",
});

before(async () => {
  runner = createServer((req, res) => {
    void read(req).then((text) => {
      const secret = req.headers["x-githost-secret"];
      seen.push({
        path: req.url ?? "",
        secret: typeof secret === "string" ? secret : undefined,
        body: JSON.parse(text === "" ? "null" : text),
      });
      res.writeHead(secret === SECRET ? answer : 401);
      res.end(answer === 200 ? "{}" : "refused");
    });
  });
  await new Promise<void>((ok) => runner.listen(0, "127.0.0.1", ok));
  const a = runner.address();
  assert.ok(typeof a === "object" && a !== null);
  const built = await builtWorker(DIR);
  const engineRing = keys.service.engine;
  assert.ok(engineRing !== undefined);
  mf = new Miniflare({
    workers: [
      workerOptions(built, {
        SERVICE_KEYS: engineRing,
        SERVICE_PUBLIC_KEYS: keys.servicePublic,
        PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
        RUNNER_URL: `http://127.0.0.1:${String(a.port)}`,
        RUNNER_SECRET: SECRET,
      }),
    ],
    cf: false,
    enableDevRegistry: false,
  });
  await mf.ready;
});

after(async () => {
  await mf.dispose();
  await new Promise((ok) => runner.close(ok));
});

void describe("RunnerDomain", () => {
  void it("hands repo's dispatch to the runner behind its door, once", async () => {
    const repo = await seal("repo", "runner.dispatch");
    const d = dispatchOf("d-1");
    const first = await call(
      "d-1",
      "/dispatch",
      { dispatch: d, token: "t" },
      repo,
    );
    assert.equal(first.status, 202);
    assert.deepEqual(seen.at(-1), {
      path: "/dispatch",
      secret: SECRET,
      body: { ...d, token: "t" },
    });
    // Repeated (repo's answer lost): taken already, and not sent again.
    const n = seen.length;
    const again = await call(
      "d-1",
      "/dispatch",
      { dispatch: d, token: "t" },
      repo,
    );
    assert.equal(again.status, 409);
    assert.equal(seen.length, n);
  });

  void it("takes only repo's seal, and only its own dispatch", async () => {
    const n = seen.length;
    const d = dispatchOf("d-2");
    const api = await seal("api", "runner.dispatch");
    assert.equal(
      (await call("d-2", "/dispatch", { dispatch: d, token: "t" }, api)).status,
      403,
    );
    const repo = await seal("repo", "runner.dispatch");
    const other = await call(
      "d-2",
      "/dispatch",
      { dispatch: dispatchOf("d-3"), token: "t" },
      repo,
    );
    assert.equal(other.status, 400);
    assert.equal(seen.length, n);
  });

  void it("passes a final refusal through, and makes anything else a 503 to try again", async () => {
    const repo = await seal("repo", "runner.dispatch");
    answer = 422;
    const final = await call(
      "d-4",
      "/dispatch",
      { dispatch: dispatchOf("d-4"), token: "t" },
      repo,
    );
    assert.equal(final.status, 422);
    answer = 500;
    const busy = await call(
      "d-5",
      "/dispatch",
      { dispatch: dispatchOf("d-5"), token: "t" },
      repo,
    );
    assert.equal(busy.status, 503);
    // Not taken: the retry hands it over.
    answer = 200;
    const retried = await call(
      "d-5",
      "/dispatch",
      { dispatch: dispatchOf("d-5"), token: "t" },
      repo,
    );
    assert.equal(retried.status, 202);
  });

  void it("passes a cancel on", async () => {
    const repo = await seal("repo", "runner.dispatch");
    const res = await call("d-1", "/cancel", { runId: 7 }, repo);
    assert.equal(res.status, 202);
    assert.deepEqual(seen.at(-1), {
      path: "/cancel",
      secret: SECRET,
      body: { runId: 7 },
    });
  });
});
