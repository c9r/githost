// JobEgress (runner-egress.ts): what a CI job's Container can reach of githost. The engine Worker built
// as it deploys and run in Miniflare, its egress called as the Container's interception calls it, with
// the job in its props, and a server standing in at RUNNER_GATEWAY that records what arrives.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { resolve } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { Miniflare } from "miniflare";
import { importIssuerKeys, openClaims } from "@githost/lib/claims";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import { jobEgress } from "../src/runner-egress.ts";
import { builtWorker } from "./built-worker.ts";

const DIR = resolve(import.meta.dirname, "..");
const keys = makeKeys();
const DISPATCH =
  "/api/runner/ci/dispatches/0b9f6c1e-6f0e-4a53-9a53-0d3a5d1f2c11";
const OWN = "/api/runner/ci/jobs/501/12";

let mf: Miniflare;
let origin: Server;
let base = "";
const seen: {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
}[] = [];

before(async () => {
  origin = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      seen.push({
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(parts).toString("utf8"),
      });
      if (req.url?.endsWith("/zip") === true)
        res.writeHead(302, { location: "https://elsewhere.example/zip" }).end();
      else res.writeHead(200, { "x-from": "origin" }).end("answer");
    });
  });
  await new Promise<void>((ok) => origin.listen(0, "127.0.0.1", ok));
  const a = origin.address();
  assert.ok(typeof a === "object" && a !== null);
  base = `127.0.0.1:${String(a.port)}`;
  const built = await builtWorker(DIR);
  const ring = keys.service.engine;
  assert.ok(ring !== undefined);
  const egress = (job?: { repoId: number; jobId: number }) => ({
    type: "worker" as const,
    worker: built.config.name,
    exportName: "JobEgress",
    props: job === undefined ? {} : { job },
  });
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "container",
          compatibilityDate: built.config.compatibilityDate,
          env: {
            Job: egress({ repoId: 501, jobId: 12 }),
            NoJob: egress(),
          },
          manifest: {
            mainModule: "container.js",
            modules: {
              "container.js": {
                type: "esm",
                // Whole bodies, so each call has its length, as the runner's do.
                contents: `export default {
                  async fetch(req, env) {
                    const { to, url, init } = await req.json();
                    const res = await env[to].fetch(url, { ...init, redirect: "manual" });
                    return Response.json({ status: res.status, headers: [...res.headers], body: await res.text() });
                  },
                };`,
              },
            },
          },
        },
      },
      workerOptions(built, {
        SERVICE_KEYS: ring,
        SERVICE_PUBLIC_KEYS: keys.servicePublic,
        PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
        RUNNER_GATEWAY: `http://${base}`,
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
  await new Promise((ok) => origin.close(ok));
});

beforeEach(() => {
  seen.length = 0;
});

interface Answer {
  status: number;
  headers: [string, string][];
  body: string;
}

const isAnswer = (v: unknown): v is Answer =>
  typeof v === "object" &&
  v !== null &&
  typeof Reflect.get(v, "status") === "number" &&
  typeof Reflect.get(v, "body") === "string" &&
  Array.isArray(Reflect.get(v, "headers"));

/** A call the Container makes, to http://gateway.internal unless `path` is a whole URL. */
async function call(
  method: string,
  path: string,
  init: { headers?: Record<string, string>; body?: string } = {},
  to = "Job",
): Promise<Answer> {
  const res = await mf.dispatchFetch("http://container/", {
    method: "POST",
    body: JSON.stringify({
      to,
      url: path.startsWith("http") ? path : `http://gateway.internal${path}`,
      init: { method, ...init },
    }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const v: unknown = await res.json();
  assert.ok(isAnswer(v));
  return v;
}

void describe("JobEgress", () => {
  void it("sends the job's own calls on under a claim made here for that job, whatever the job sent", async () => {
    const published = await importIssuerKeys(
      keys.principalPublic,
      keys.servicePublic,
    );
    const made = new Set<string>();
    for (const [method, path] of [
      ["POST", OWN],
      ["POST", `${OWN}/log`],
      ["POST", `${OWN}/log/parts/3`],
      ["PUT", `${OWN}/artifacts/7/parts/1`],
      ["GET", `${OWN}/caches/9`],
      ["GET", `${OWN}/runs/8/artifacts`],
    ] as const) {
      const r = await call(
        method,
        path,
        {
          headers: { authorization: "Bearer another-jobs", cookie: "a=b" },
          ...(method === "GET" ? {} : { body: "x" }),
        },
        "Job",
      );
      assert.equal(r.status, 200, path);
      const got = seen.at(-1);
      assert.deepEqual([got?.method, got?.path], [method, path]);
      assert.equal(got?.headers.cookie, undefined);
      const token = /^Bearer (\S+)$/.exec(
        got?.headers.authorization ?? "",
      )?.[1];
      assert.ok(token !== undefined);
      made.add(token);
      for (const self of ["api", "repo"] as const)
        assert.deepEqual(
          (await openClaims(token, { keys: published, self, now: Date.now() }))
            .claims,
          { kind: "report", repoId: 501, job: 12 },
        );
      // Nowhere else takes it, and not for long.
      for (const self of ["git", "auth", "web", "mcp", "engine"] as const)
        await assert.rejects(
          openClaims(token, { keys: published, self, now: Date.now() }),
        );
      await assert.rejects(
        openClaims(token, {
          keys: published,
          self: "repo",
          now: Date.now() + 70_000,
        }),
      );
      assert.doesNotMatch(r.body, /v2\./, "the job never sees it");
    }
    assert.equal(made.size, 6, "one a call");
  });

  void it("says the job was heard when githost accepted a call of its own, and for nothing else", async () => {
    const job = { repoId: 501, jobId: 12 };
    const heard: unknown[] = [];
    const ask = async (
      path: string,
      status: number,
      works = true,
    ): Promise<number> =>
      (
        await jobEgress(
          new Request("http://gateway.internal" + path, { method: "POST" }),
          {
            job,
            gateway: `http://${base}`,
            mint: () => Promise.resolve("t"),
            heard: (j) => {
              heard.push(j);
              return works
                ? Promise.resolve()
                : Promise.reject(new Error("the object is restarting"));
            },
            send: () => Promise.resolve(new Response("sent", { status })),
          },
        )
      ).status;
    assert.equal(await ask(OWN, 200), 200);
    assert.deepEqual(heard, [job]);
    // Once the job is over githost refuses its calls, and then nothing keeps its Container.
    for (const status of [302, 401, 403, 500])
      assert.equal(await ask(OWN, status), status);
    assert.equal(await ask("/acme/widgets/git-upload-pack", 200), 200);
    assert.equal(await ask("/api/v3/user", 200), 403);
    assert.equal(heard.length, 1);
    assert.equal(await ask(OWN, 200, false), 200);
  });

  void it("sends a checkout on with the token the job was given, and no claim", async () => {
    const r = await call(
      "POST",
      "/acme/widgets/git-upload-pack",
      { headers: { authorization: "Basic am9i" }, body: "x" },
      "Job",
    );
    assert.equal(r.status, 200);
    assert.equal(seen.at(-1)?.headers.authorization, "Basic am9i");
  });

  void it("keeps the runner's headers and a body's length, and drops whatever else a job sends", async () => {
    await call("PUT", `${OWN}/artifacts/7/parts/1`, {
      headers: {
        "content-type": "application/octet-stream",
        "x-githost-upload-id": "u1",
        "x-githost-secret": "no",
        "x-forwarded-for": "1.2.3.4",
        "cf-connecting-ip": "1.2.3.4",
        cookie: "session=no",
      },
      body: "twelve bytes",
    });
    const h = seen.at(-1)?.headers ?? {};
    assert.equal(h.host, base);
    assert.equal(h["content-type"], "application/octet-stream");
    assert.equal(h["x-githost-upload-id"], "u1");
    assert.equal(h["content-length"], "12");
    assert.equal(h["transfer-encoding"], undefined);
    for (const dropped of [
      "x-githost-secret",
      "x-forwarded-for",
      "cf-connecting-ip",
      "cookie",
    ])
      assert.equal(h[dropped], undefined, dropped);
    assert.equal(seen.at(-1)?.body, "twelve bytes");
  });

  void it("hands a redirect back instead of following it", async () => {
    const r = await call("GET", `${OWN}/artifacts/7/zip`);
    assert.equal(r.status, 302);
    assert.equal(
      new Headers(r.headers).get("location"),
      "https://elsewhere.example/zip",
    );
  });

  void it("refuses another job's address however it's written, and everything that isn't its own", async () => {
    for (const [method, path] of [
      ["POST", "/api/runner/ci/jobs/501/13"],
      ["POST", "/api/runner/ci/jobs/501/123/log"],
      ["POST", "/api/runner/ci/jobs/502/12/log"],
      ["POST", `${OWN}/../13/log`],
      ["POST", `${OWN}/%2e%2e/13/log`],
      ["POST", `${OWN}/..%2F13/log`],
      ["POST", `${OWN}%2F..%2F13/log`],
      ["POST", `${OWN}//log`],
      ["POST", `${OWN}/`],
      ["POST", `${OWN}/log?x=1`],
      ["DELETE", `${OWN}/artifacts/7`],
      ["POST", `${DISPATCH}/jobs/12/log`],
      ["POST", `${DISPATCH}/runs`],
      ["GET", `${DISPATCH}/workflows`],
      ["POST", "/api/runner/jobs/take"],
      ["POST", "/api/v3/repos/acme/widgets/issues"],
      ["POST", "/api/graphql"],
      ["GET", "/acme/widgets/info/refs?service=git-upload-pack"],
      ["POST", "/acme/widgets/git-upload-pack?x=1"],
      ["POST", "/acme/sub/widgets/git-upload-pack"],
      ["GET", "/"],
      ["POST", "/acme/widgets/git-receive-pack"],
      ["POST", `http://elsewhere.example${OWN}/log`],
    ] as const) {
      const r = await call(
        method,
        path,
        method === "GET" ? {} : { body: "x" },
        "Job",
      );
      assert.equal(r.status, 403, path);
      assert.match(r.body, /only this job's own reports/);
    }
    assert.equal((await call("POST", OWN, { body: "x" }, "NoJob")).status, 403);
    assert.equal(seen.length, 0, "nothing reached the origin");
  });
});
