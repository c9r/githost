// JobDomain end to end (job-domain.ts): the engine Worker built as it deploys and run in Miniflare,
// with a native runner standing in at RUNNER_URL. It takes one job, its own, under repo's seal only;
// hands it to the runner behind its door, once, with claims for that job and no other; tries again
// what failed and stays with what was refused for good; and once the job is over, starts nothing.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Miniflare } from "miniflare";
import { importIssuerKeys, openClaims } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import { builtWorker } from "./built-worker.ts";

const DIR = resolve(import.meta.dirname, "..");
const SECRET = "s".repeat(40);
const SERVICE = "a value only the job may have";
const keys = makeKeys();
let mf: Miniflare;
let runner: Server;
/** Where the objects' storage is kept, for the test that reads it. */
let state: string;

interface Seen {
  readonly path: string;
  readonly secret: string | undefined;
  readonly body: Record<string, unknown>;
}
/** What the stand-in runner was sent, what it answers, and how long it takes to. */
const seen: Seen[] = [];
let answer = 202;
let slow: Promise<void> = Promise.resolve();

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
  name: string,
  path: string,
  body: unknown = {},
  bearer?: string,
): Promise<{ status: number; body: unknown }> {
  const ns = await mf.getDurableObjectNamespace("JobDomain", "githost-engine");
  const res = await ns.getByName(name).fetch("https://job" + path, {
    method: "POST",
    headers: {
      authorization: "Bearer " + (bearer ?? (await seal("repo", "runner.job"))),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const jobOf = (jobId: number): Record<string, unknown> => ({
  repoId: "501",
  jobId,
  repo: "acme/widgets",
  sha: "a".repeat(40),
  job: "test",
  secrets: { SERVICE },
});

/** Once `when` holds; a start goes on after its answer. */
async function until(when: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await when()) return;
    await sleep(25);
  }
  assert.fail("it never came");
}

/** Ask for the job until it's answered `status` with `handed`. */
async function untilHanded(jobId: number): Promise<void> {
  await until(async () => {
    const r = await call("501-" + String(jobId), "/job", jobOf(jobId));
    return Reflect.get(Object(r.body), "handed") === true;
  });
}

before(async () => {
  state = await mkdtemp(join(tmpdir(), "job-domain-"));
  runner = createServer((req, res) => {
    void read(req).then(async (text) => {
      const secret = req.headers["x-githost-secret"];
      seen.push({
        path: req.url ?? "",
        secret: typeof secret === "string" ? secret : undefined,
        body: JSON.parse(text === "" ? "{}" : text) as Record<string, unknown>,
      });
      await slow;
      res.writeHead(answer);
      res.end(answer < 300 ? "{}" : "refused");
    });
  });
  await new Promise<void>((ok) => runner.listen(0, "127.0.0.1", ok));
  const a = runner.address();
  assert.ok(typeof a === "object" && a !== null);
  const built = await builtWorker(DIR);
  const ring = keys.service.engine;
  assert.ok(ring !== undefined);
  mf = new Miniflare({
    workers: [
      workerOptions(built, {
        SERVICE_KEYS: ring,
        SERVICE_PUBLIC_KEYS: keys.servicePublic,
        PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
        RUNNER_URL: `http://127.0.0.1:${String(a.port)}`,
        RUNNER_SECRET: SECRET,
      }),
    ],
    cf: false,
    enableDevRegistry: false,
    resourcePersistencePath: state,
  });
  await mf.ready;
});

after(async () => {
  await mf.dispose();
  await new Promise((ok) => runner.close(ok));
  await rm(state, { recursive: true, force: true });
});

beforeEach(() => {
  seen.length = 0;
  answer = 202;
  slow = Promise.resolve();
});

void describe("JobDomain", () => {
  void it("answers before the job is handed over, and hands it over once", async () => {
    const gate = Promise.withResolvers<void>();
    slow = gate.promise;
    const first = await call("501-1", "/job", jobOf(1));
    assert.deepEqual(first, { status: 202, body: { handed: false } });
    // Sent again while it starts: the same start.
    await until(() => seen.length === 1);
    assert.equal((await call("501-1", "/job", jobOf(1))).status, 202);
    gate.resolve();
    await untilHanded(1);
    assert.equal(seen.length, 1);
    const [sent] = seen;
    assert.ok(sent !== undefined);
    assert.equal(sent.path, "/job");
    assert.equal(sent.secret, SECRET);
    const { reportToken, ...job } = sent.body;
    assert.deepEqual(job, jobOf(1));
    // The native runner calls githost itself: with claims for this job, at api and repo.
    const { claims } = await openClaims(String(reportToken), {
      keys: await importIssuerKeys(keys.principalPublic, keys.servicePublic),
      self: "api",
      now: Date.now(),
    });
    assert.deepEqual(claims, { kind: "report", repoId: 501, job: 1 });
  });

  void it("takes only repo's seal for a job, and only its own job", async () => {
    const refused = [
      await call("501-2", "/job", jobOf(2), await seal("api", "runner.job")),
      await call(
        "501-2",
        "/job",
        jobOf(2),
        await seal("repo", "runner.dispatch"),
      ),
    ];
    assert.deepEqual(
      refused.map((r) => r.status),
      [403, 403],
    );
    assert.equal((await call("501-2", "/job", jobOf(3))).status, 400);
    assert.equal(
      (await call("501-2", "/job", { ...jobOf(2), repoId: "502" })).status,
      400,
    );
    assert.equal(seen.length, 0);
  });

  void it("takes its own job, and no other, when it started without its name", async () => {
    const ns = await mf.getDurableObjectNamespace(
      "JobDomain",
      "githost-engine",
    );
    // Started by its id alone, it has no name, and calls by name after that find it as it is.
    const id = ns.idFromString(ns.idFromName("501-7").toString());
    assert.equal((await ns.get(id).fetch("https://job/")).status, 404);
    assert.equal((await call("501-7", "/job", jobOf(8))).status, 400);
    await untilHanded(7);
    assert.equal(seen.length, 1);
  });

  void it("tries again what failed, when it's asked again", async () => {
    answer = 500;
    await call("501-4", "/job", jobOf(4));
    await until(() => seen.length === 1);
    answer = 202;
    await untilHanded(4);
    assert.ok(seen.length >= 2);
  });

  void it("keeps a final refusal, and says why", async () => {
    answer = 422;
    await call("501-5", "/job", jobOf(5));
    await until(
      async () => (await call("501-5", "/job", jobOf(5))).status === 422,
    );
    assert.deepEqual((await call("501-5", "/job", jobOf(5))).body, {
      message: "The runner answered 422: refused",
    });
    assert.equal(seen.length, 1);
  });

  void it("tells the runner of a cancel, only when it has the job", async () => {
    assert.deepEqual(await call("501-6", "/cancel"), {
      status: 202,
      body: { told: false },
    });
    assert.equal(seen.length, 0);
    await untilHanded(6);
    assert.deepEqual(await call("501-6", "/cancel"), {
      status: 202,
      body: { told: true },
    });
    assert.deepEqual(seen.at(-1), {
      path: "/cancel",
      secret: SECRET,
      body: { repoId: "501", jobId: 6 },
    });
  });

  void it("starts nothing once the job is over, however often it's asked", async () => {
    await untilHanded(7);
    assert.equal((await call("501-7", "/stop")).status, 200);
    // The native runner can't be destroyed, so it's asked to end the job.
    assert.equal(seen.at(-1)?.path, "/cancel");
    const n = seen.length;
    assert.equal((await call("501-7", "/stop")).status, 200);
    assert.equal((await call("501-7", "/job", jobOf(7))).status, 409);
    assert.equal(seen.length, n);
    // Nor one that ended before it was ever started.
    assert.equal((await call("501-8", "/stop")).status, 200);
    assert.equal((await call("501-8", "/job", jobOf(8))).status, 409);
    assert.equal(seen.length, n);
  });

  void it("never writes the job down", async () => {
    // Every file the objects keep, the write-ahead logs too.
    const kept = async (): Promise<string> => {
      const files = await readdir(state, {
        recursive: true,
        withFileTypes: true,
      });
      const texts = await Promise.all(
        files
          .filter((file) => file.isFile())
          .map((file) => readFile(join(file.parentPath, file.name), "latin1")),
      );
      return texts.join("");
    };
    const gate = Promise.withResolvers<void>();
    slow = gate.promise;
    await call("501-9", "/job", jobOf(9));
    await until(() => seen.length === 1);
    assert.ok(!(await kept()).includes(SERVICE));
    gate.resolve();
    await untilHanded(9);
    const after = await kept();
    assert.match(after, /handed/);
    assert.ok(!after.includes(SERVICE));
  });
});

void describe("RunnerDomain, retired (runner-domain.ts)", () => {
  void it("refuses an older repo's dispatch and cancel for good, and starts nothing", async () => {
    const ns = await mf.getDurableObjectNamespace(
      "RunnerDomain",
      "githost-engine",
    );
    const before = seen.length;
    for (const path of ["/dispatch", "/cancel"]) {
      const res = await ns.getByName("d-1").fetch("https://runner" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dispatch: "d-1", token: "t" }),
      });
      // 422: the old runner port's answer that means never, so it stops asking.
      assert.equal(res.status, 422, path);
      assert.match(
        String(Reflect.get(Object(await res.json()), "message")),
        /Re-run it/,
      );
    }
    assert.equal(seen.length, before);
  });
});
