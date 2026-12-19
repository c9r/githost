// The mirror in the Workers runtime (mirror/mirror-ops.ts): set up, a push started as a Container job on
// a fake engine with the default branch and v* tags only, its report swapped into how the push ended, and
// a start that fails tried again later. The keys object's say-so (KeysClient.mirrorKey) is faked here, and
// read through the seams (mirror-seams.ts) as the mirror reads it.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it, vi } from "vitest";
import type {
  JobRequest,
  MirrorKey,
  MirrorResult,
  PackJobReport,
} from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import type * as KeysClient from "../src/keys/keys-client.ts";
import * as JobsOps from "../src/packs/jobs-ops.ts";
import * as MirrorOps from "../src/mirror/mirror-ops.ts";
import * as MirrorSql from "../src/mirror/mirror-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { listPack } from "./fixtures/packs.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const KEY: MirrorKey = {
  key: "r1.k1",
  name: "GITHUB_MIRROR",
  shape: { prefix: "gho_", length: 40, alphabet: "base62" },
  hosts: ["github.com"],
};

/** What the keys object answers: the key given to the mirror (by name). */
const seams = vi.hoisted(() => ({
  given: new Set<string>(["GITHUB_MIRROR"]),
  giver: 11,
  asked: [] as number[],
}));
vi.mock("../src/keys/keys-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof KeysClient>()),
  mirrorKey: (_a: unknown, home: { repoId: number }, name: string) => {
    seams.asked.push(home.repoId);
    return Promise.resolve(
      seams.given.has(name)
        ? { key: { ...KEY, name }, givenBy: seams.giver }
        : { key: null, givenBy: null },
    );
  },
}));

const oid = (n: number): string => n.toString(16).padStart(40, "0");

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

async function inRepo<T>(
  repoId: number,
  fn: (context: Repo.Context) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(stub(repoId), async (instance: RepoDomain) => {
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });
}

/** A repository with a pack, main, a dev branch and tags v1 and nightly; its engine's starts recorded. */
async function repository(
  repoId: number,
  visibility: "public" | "private",
  started: JobRequest[],
  engine: { down: boolean } = { down: false },
): Promise<void> {
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    const ports = instance.portsOf();
    instance.ports = {
      ...ports,
      engine: {
        ...noEngine,
        startJob(req) {
          started.push(req);
          return engine.down
            ? Promise.reject(new Error("engine unreachable"))
            : Promise.resolve({ job_id: req.job_id, forgotten: [] });
        },
      },
    };
  });
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repoId).fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + construct,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: 11,
      tenantId: 11,
      name: "mirror" + String(repoId),
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  await inRepo(repoId, (context) => {
    context.storage.transactionSync(() => {
      listPack(
        context.sql,
        {
          key: `r${String(repoId)}/1700000000000-p0.pack`,
          objects: 10,
          bytes: 1000,
          duplicates: 0,
          agent: "acme",
          cut: null,
          merged: null,
        },
        1,
      );
      for (const [name, n] of [
        ["refs/heads/main", 1],
        ["refs/heads/dev", 2],
        ["refs/tags/v1", 3],
        ["refs/tags/nightly", 4],
      ] as const)
        context.sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL)",
          name,
          oid(n),
        );
    });
  });
}

async function post(
  repoId: number,
  jobId: string,
  body: PackJobReport,
): Promise<Response> {
  const token = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "pack-jobs", anonymous: true },
  });
  return stub(repoId).fetch(`https://repo/packs/jobs/${jobId}`, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

/** Report `value` for the mirror job `req` started, and swap it. */
async function reportAndSwap(
  repoId: number,
  req: JobRequest,
  value: MirrorResult,
): Promise<void> {
  const report: PackJobReport = {
    repo: "r" + String(repoId),
    job_id: req.job_id,
    kind: "mirror",
    result: { ok: true, kind: "mirror", value },
  };
  expect((await post(repoId, req.job_id, report)).status).toBe(200);
  await inRepo(repoId, async (c) => {
    await JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id });
  });
}

/** Run the wanted push now, whenever it was wanted for. */
async function pushNow(repoId: number): Promise<void> {
  await inRepo(repoId, async (c) => {
    c.sql.exec("UPDATE mirror SET due_at = 0 WHERE due_at IS NOT NULL");
    await MirrorOps.start(c);
  });
}

const ok = (refs: [string, string][], bytes: number): MirrorResult => ({
  refs: refs.map(([ref, sha]) => ({
    ref,
    old: "0".repeat(40),
    new: sha,
    ok: true,
    message: "",
  })),
  bytes,
  ms: 900,
});

describe("mirror", () => {
  it("pushes the default branch and v* tags, with the key given to the mirror", async () => {
    const started: JobRequest[] = [];
    await repository(9601, "public", started);
    const set = await inRepo(9601, (c) =>
      MirrorOps.put(
        c,
        { remote: "https://github.com/c9r/githost.git", key: "GITHUB_MIRROR" },
        11,
      ),
    );
    expect(set.created).toBe(true);
    expect(set.view.remote).toEqual({
      host: "github.com",
      path: "c9r/githost",
    });
    expect(set.view.pending).toBe(true);
    await pushNow(9601);
    expect(started).toHaveLength(1);
    const [req] = started;
    if (req === undefined) throw new Error("not started");
    expect(req.job).toEqual({
      kind: "mirror",
      repoId: 9601,
      remote: { host: "github.com", path: "c9r/githost" },
      refs: [
        ["refs/heads/main", oid(1)],
        ["refs/tags/v1", oid(3)],
      ],
      key: KEY,
    });
    // The key is asked of this repository's own keys object, and only of it.
    expect(new Set(seams.asked)).toEqual(new Set([9601]));
    await reportAndSwap(
      9601,
      req,
      ok(
        [
          ["refs/heads/main", oid(1)],
          ["refs/tags/v1", oid(3)],
        ],
        4096,
      ),
    );
    const v = await inRepo(9601, (c) => MirrorOps.view(c.sql, "main"));
    expect(v?.pending).toBe(false);
    expect(v?.lastPush).toMatchObject({
      sha: oid(1),
      ok: true,
      bytes: 4096,
      ms: 900,
      error: null,
    });
  });

  it("wants a push when the default branch or a v* tag moves, and not for others", async () => {
    await repository(9602, "public", []);
    await inRepo(9602, async (c) => {
      await MirrorOps.put(
        c,
        { remote: "github.com/c9r/x", key: "GITHUB_MIRROR" },
        11,
      );
      MirrorSql.clearDue(c.sql);
      const now = 1_800_000_000_000;
      MirrorOps.noteRefs(
        c.sql,
        "main",
        ["refs/heads/dev", "refs/tags/nightly"],
        now,
      );
      expect(MirrorSql.select(c.sql)?.dueAt).toBe(null);
      MirrorOps.noteRefs(c.sql, "main", ["refs/tags/v2"], now);
      expect(MirrorSql.select(c.sql)?.dueAt).toBe(now + MirrorOps.DELAY_MS);
      MirrorOps.noteRefs(c.sql, "main", ["refs/heads/main"], now - 5_000);
      expect(MirrorSql.select(c.sql)?.dueAt).toBe(
        now - 5_000 + MirrorOps.DELAY_MS,
      );
    });
  });

  it("is set up only by the key's giver; given again by someone else, or taken away, the next push stops", async () => {
    const started: JobRequest[] = [];
    await repository(9607, "public", started);
    // Another admin can't point someone's key anywhere.
    await expect(
      inRepo(9607, (c) =>
        MirrorOps.put(
          c,
          { remote: "github.com/b/private-thing", key: "GITHUB_MIRROR" },
          12,
        ),
      ),
    ).rejects.toMatchObject({ status: 403, type: "not-giver" });
    expect(await inRepo(9607, (c) => MirrorOps.view(c.sql, "main"))).toBe(null);
    await inRepo(9607, (c) =>
      MirrorOps.put(c, { remote: "github.com/b/x", key: "GITHUB_MIRROR" }, 11),
    );
    // Given to the mirror again, by someone else: it lapses until they set it up.
    seams.giver = 12;
    await pushNow(9607);
    const lapsed = await inRepo(9607, (c) => MirrorSql.select(c.sql));
    expect(lapsed?.lastPush?.error).toMatch(/by someone else since/);
    expect(lapsed?.dueAt).toBe(null);
    seams.giver = 11;
    // Taken away by its giver (or the key removed): the next start finds no giving, and stops.
    seams.given.delete("GITHUB_MIRROR");
    await inRepo(9607, (c) => {
      MirrorOps.pushNow(c);
    });
    await pushNow(9607);
    const taken = await inRepo(9607, (c) => MirrorSql.select(c.sql));
    expect(taken?.lastPush?.error).toMatch(/isn't given to the mirror/);
    expect(taken?.dueAt).toBe(null);
    seams.given.add("GITHUB_MIRROR");
    expect(started).toHaveLength(0);
  });

  it("is refused for a private repository, and for a key not given to the mirror or not for the host", async () => {
    await repository(9604, "private", []);
    await expect(
      inRepo(9604, (c) =>
        MirrorOps.put(
          c,
          { remote: "github.com/c9r/x", key: "GITHUB_MIRROR" },
          11,
        ),
      ),
    ).rejects.toMatchObject({ status: 409, type: "not-public" });
    await repository(9605, "public", []);
    for (const [remote, key] of [
      ["github.com/c9r/x", "NOT_GIVEN"],
      ["gitlab.com/c9r/x", "GITHUB_MIRROR"],
    ] as const)
      await expect(
        inRepo(9605, (c) => MirrorOps.put(c, { remote, key }, 11)),
      ).rejects.toMatchObject({ status: 422, type: "key-not-given" });
    for (const remote of [
      "github.com/c9r",
      "github.com/../x",
      "github.com/c9r/..",
    ])
      await expect(
        inRepo(9605, (c) =>
          MirrorOps.put(c, { remote, key: "GITHUB_MIRROR" }, 11),
        ),
      ).rejects.toBeInstanceOf(HttpError);
    expect(await inRepo(9605, (c) => MirrorOps.view(c.sql, "main"))).toBe(null);
  });

  it("records a start that fails, and tries again later; a key taken away isn't tried again", async () => {
    const started: JobRequest[] = [];
    const engine = { down: true };
    await repository(9606, "public", started, engine);
    await inRepo(9606, (c) =>
      MirrorOps.put(
        c,
        { remote: "github.com/c9r/x", key: "GITHUB_MIRROR" },
        11,
      ),
    );
    const before = Date.now();
    await pushNow(9606);
    const failed = await inRepo(9606, (c) => MirrorSql.select(c.sql));
    expect(failed?.lastPush?.error).toMatch(/not started: engine unreachable/);
    expect(failed?.dueAt).toBeGreaterThanOrEqual(before + MirrorOps.RETRY_MS);
    // The pack job slot is free again.
    engine.down = false;
    seams.given.delete("GITHUB_MIRROR");
    await pushNow(9606);
    const taken = await inRepo(9606, (c) => MirrorSql.select(c.sql));
    expect(taken?.lastPush?.error).toMatch(/isn't given to the mirror/);
    expect(taken?.dueAt).toBe(null);
    seams.given.add("GITHUB_MIRROR");
  });
});
