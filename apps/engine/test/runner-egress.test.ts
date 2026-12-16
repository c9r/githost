// RunnerEgress (runner-egress.ts): what a CI runner's Container can reach. The engine Worker built as
// it deploys and run in Miniflare, its egress called as the Container's interception calls it, with
// the dispatch in its props, and a server standing in at RUNNER_GATEWAY that records what arrives.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { resolve } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { Miniflare } from "miniflare";
import { importIssuerKeys, openClaims } from "@githost/lib/claims";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import { jobEgress, runnerEgress } from "../src/runner-egress.ts";
import { builtWorker } from "./built-worker.ts";

const DIR = resolve(import.meta.dirname, "..");
const keys = makeKeys();
const MINE = "0b9f6c1e-6f0e-4a53-9a53-0d3a5d1f2c11";
const OTHER = "7d2c8f3a-1b1c-4f5e-8a7d-3c9e5b6f4a22";
const CI = `/api/runner/ci/dispatches/${MINE}`;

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
  const egress = (dispatch?: string) => ({
    type: "worker" as const,
    worker: built.config.name,
    exportName: "RunnerEgress",
    props: dispatch === undefined ? {} : { dispatch },
  });
  const jobEgress = (job?: { repoId: number; jobId: number }) => ({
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
            Mine: egress(MINE),
            Unnamed: egress(),
            Job: jobEgress({ repoId: 501, jobId: 12 }),
            NoJob: jobEgress(),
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
  to = "Mine",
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

void describe("RunnerEgress", () => {
  void it("passes the dispatch's own calls and its checkout to the public origin", async () => {
    for (const [method, path] of [
      ["GET", `${CI}/workflows`],
      ["POST", `${CI}/runs`],
      ["POST", `${CI}/jobs/12/log/parts/3`],
      ["PUT", `${CI}/jobs/12/artifacts/7/parts/1`],
      ["GET", `${CI}/jobs/12/caches/9`],
      ["POST", "/acme/agent.name_1/git-upload-pack"],
    ] as const) {
      const body = method === "GET" ? {} : { body: "x" };
      const r = await call(method, path, body);
      assert.deepEqual([r.status, r.body], [200, "answer"], path);
      assert.deepEqual(
        [seen.at(-1)?.method, seen.at(-1)?.path],
        [method, path],
      );
      assert.equal(seen.at(-1)?.headers.host, base);
    }
  });

  void it("keeps the runner's headers and a body's length, and drops whatever else a job sends", async () => {
    await call("PUT", `${CI}/jobs/12/artifacts/7/parts/1`, {
      headers: {
        authorization: "Bearer t",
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
    assert.equal(h.authorization, "Bearer t");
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

  void it("refuses everything else, and says why", async () => {
    for (const [method, path] of [
      // Another dispatch's, which a token its author gave the job would open.
      ["POST", `/api/runner/ci/dispatches/${OTHER}/jobs/1/log`],
      ["POST", `${CI}/../${OTHER}/jobs/1/log`],
      ["POST", `${CI}/%2e%2e/${OTHER}/jobs/1/log`],
      ["POST", `${CI}%2F..%2F${OTHER}/jobs/1/log`],
      ["POST", `${CI}//jobs/1/log`],
      ["POST", CI],
      ["DELETE", `${CI}/jobs/12/artifacts/7`],
      // Other runners' routes, the API, and pushes.
      ["POST", "/api/runner/jobs/take"],
      ["POST", "/api/v3/repos/acme/widgets/issues"],
      ["POST", "/api/graphql"],
      ["POST", "/acme/widgets/git-receive-pack"],
      ["GET", "/acme/widgets/info/refs?service=git-upload-pack"],
      ["POST", "/acme/widgets/git-upload-pack?x=1"],
      ["POST", "/acme/sub/widgets/git-upload-pack"],
      ["GET", "/"],
      // Whatever Host a job gives.
      ["GET", `http://elsewhere.example${CI}/workflows`],
    ] as const) {
      const r = await call(method, path, method === "GET" ? {} : { body: "x" });
      assert.equal(r.status, 403, path);
      assert.match(r.body, /only a CI runner's own calls/);
    }
    assert.equal(
      (await call("GET", `${CI}/workflows`, {}, "Unnamed")).status,
      403,
      "an egress with no dispatch",
    );
    assert.equal(seen.length, 0, "nothing reached the origin");
  });

  void it("tells the runner's object of its own calls that githost accepted, and of no other", async () => {
    const heard: string[] = [];
    const ask = (
      path: string,
      { works = true, status = 200, method = "GET" } = {},
    ): Promise<Response> =>
      runnerEgress(new Request(`http://gateway.internal${path}`, { method }), {
        dispatch: MINE,
        gateway: `http://${base}`,
        heard: async (dispatch) => {
          heard.push(dispatch);
          if (!works) throw new Error("the object is restarting");
          await Promise.resolve();
        },
        send: () => Promise.resolve(new Response("sent", { status })),
      });
    assert.equal(await (await ask(`${CI}/workflows`)).text(), "sent");
    assert.deepEqual(heard, [MINE]);
    assert.equal((await ask("/api/v3/user")).status, 403);
    for (const status of [302, 401, 403, 404, 500])
      assert.equal((await ask(`${CI}/x`, { status })).status, status);
    const checkout = "/acme/widgets/git-upload-pack";
    assert.equal((await ask(checkout, { method: "POST" })).status, 200);
    // Any of these a process a job left behind can make without end.
    assert.deepEqual(heard, [MINE], "a refused call or a checkout isn't work");
    // Its failure never costs the runner its call.
    assert.equal(
      await (await ask(`${CI}/workflows`, { works: false })).text(),
      "sent",
    );
    assert.equal(heard.length, 2);
  });

  void it("hands a redirect back instead of following it", async () => {
    const r = await call("GET", `${CI}/artifacts/7/zip`);
    assert.equal(r.status, 302);
    assert.equal(
      new Headers(r.headers).get("location"),
      "https://elsewhere.example/zip",
    );
  });
});

void describe("JobEgress", () => {
  const OWN = "/api/runner/ci/jobs/501/12";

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
      ["POST", `${CI}/jobs/12/log`],
      ["POST", `${CI}/runs`],
      ["GET", `${CI}/workflows`],
      ["POST", "/api/runner/jobs/take"],
      ["POST", "/api/v3/repos/acme/widgets/issues"],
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
