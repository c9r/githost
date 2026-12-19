// A run from its push to its end, each job in a container of its own: which jobs go next
// (ci-step-ops.ts), their places and containers (ci-pump-ops.ts), what each is handed, and every way
// a job or a run ends. The planner and the containers are fakes (fixtures/ci-world.ts); tests/system
// has the real ones.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import * as CiCancelOps from "../src/ci/ci-cancel-ops.ts";
import * as CiPumpOps from "../src/ci/ci-pump-ops.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSecretsOps from "../src/ci/ci-secrets-ops.ts";
import * as CiStepOps from "../src/ci/ci-step-ops.ts";
import { sealValue } from "../src/ci/secret-seal.ts";
import * as KeysClient from "../src/keys/keys-client.ts";
import { mintRepoSeal } from "../src/repo/mint.ts";
import { openClaims, importIssuerKeys } from "@githost/lib/claims";
import {
  A,
  B,
  OWNER,
  ZERO,
  contextOf,
  drive,
  ends,
  jobsNow,
  pushed,
  rows,
  runNow,
  says,
  sendCharges,
  step,
  withAccess,
  world,
  type World,
} from "./fixtures/ci-world.ts";
import { type FakeWorkflow, workflow } from "./fixtures/planner-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import type * as Codespaces from "../src/codespaces/codespaces.ts";

const MINUTE = 60_000;

/** While on, the keys object can't be reached to end a job's keys. */
const keysAway = vi.hoisted(() => ({ on: false }));
vi.mock("../src/keys/keys-client.ts", async (original) => {
  const real = await original<typeof KeysClient>();
  return {
    ...real,
    endJob: (...args: Parameters<typeof real.endJob>) =>
      keysAway.on
        ? Promise.reject(new Error("the keys object is away"))
        : real.endJob(...args),
  };
});

/** A repository whose push started `w`'s run, as far as it goes by itself. */
async function running(...files: FakeWorkflow[]): Promise<World> {
  const w = await world();
  w.files = files.map((f, i) =>
    workflow(f, `.github/workflows/${String(i)}.yml`),
  );
  await pushed(w, "refs/heads/main", ZERO, A);
  await drive(w);
  return w;
}

const idOf = async (w: World, key: string): Promise<number> => {
  const id = (await jobsNow(w))[key]?.id;
  if (id === undefined) throw new Error("no job " + key);
  return id;
};
const phases = async (w: World) =>
  Object.fromEntries(
    Object.entries(await jobsNow(w)).map(([k, j]) => [k, j.phase]),
  );
const conclusions = async (w: World) =>
  Object.fromEntries(
    Object.entries(await jobsNow(w)).map(([k, j]) => [k, j.conclusion]),
  );
/** The repository keeps these secrets. */
const keeps = (w: World, secrets: { readonly [name: string]: string }) =>
  withAccess(w, async ({ context }) => {
    for (const [name, value] of Object.entries(secrets))
      await CiSecretsOps.putSecret(
        context,
        name,
        await CiSecretsOps.sealedFor(context, value),
        1,
      );
  });
/** The repository's owner saves a key, as Repo's key route would for them (keys-http.ts). */
const savesKey = (w: World, name: string, workflows = true) =>
  withAccess(w, async ({ context }) => {
    const { entity, env: repoEnv } = context;
    const keys: KeysClient.Access = {
      KeysDomain: repoEnv.KeysDomain,
      token: await mintRepoSeal(repoEnv.SERVICE_KEYS, {
        sub: { kind: "service", purpose: "keys", for: OWNER },
        rid: crypto.randomUUID(),
      }),
    };
    return await KeysClient.save(
      keys,
      { repoId: entity.repoId },
      {
        name,
        about: "",
        value: "made-up-" + "j".repeat(32),
        workflows,
        sure: false,
        where: {
          hosts: ["api.example.com"],
          headers: [{ header: "authorization", how: "bearer" }],
          calls: null,
        },
        tenantId: entity.tenantId,
        generation: entity.generation,
        actor: {
          by: { kind: "user", id: OWNER, owner: null, chain: [] },
          through: { kind: "signed-in", id: null, session: null },
          login: "owner",
        },
      },
    );
  });
const startedKeys = (w: World) => w.started.map((j) => j.key);

describe("a run's jobs, one after another", () => {
  it("starts what needs nothing, then what needed it with its outputs, and ends with the last", async () => {
    const w = await running({
      jobs: { build: {}, lint: {}, test: { needs: ["build", "lint"] } },
    });
    expect(startedKeys(w)).toEqual(["build", "lint"]);
    expect(await phases(w)).toEqual({
      build: "starting",
      lint: "starting",
      test: "waiting",
    });
    expect((await runNow(w)).status).toBe("queued");

    await ends(w, await idOf(w, "build"), "success", { version: "1.2" });
    await drive(w);
    expect(startedKeys(w)).toEqual(["build", "lint"]);
    expect((await runNow(w)).status).toBe("in_progress");
    await ends(w, await idOf(w, "lint"));
    await drive(w);
    expect(startedKeys(w)).toEqual(["build", "lint", "test"]);
    expect(w.started[2]?.needs).toEqual({
      build: { result: "success", outputs: { version: "1.2" } },
      lint: { result: "success", outputs: {} },
    });
    await ends(w, await idOf(w, "test"));
    await drive(w);
    expect(await runNow(w)).toMatchObject({
      status: "completed",
      conclusion: "success",
    });
    // Each container is stopped once, by us, though each job said itself that it was over.
    expect(w.stopped).toEqual(w.started.map((j) => j.jobId));
    expect(await phases(w)).toEqual({
      build: "over",
      lint: "over",
      test: "over",
    });
    // The places are given back, and nothing's asked again for a repository with nothing to run.
    expect(w.asks.at(-1)).toMatchObject({ holds: [], wants: [] });
    const asks = w.asks.length;
    await drive(w, Date.now() + 60 * MINUTE);
    expect(w.asks).toHaveLength(asks);
  });

  it("skips what needed a job that failed, and still runs what always runs", async () => {
    const w = await running({
      jobs: {
        build: {},
        test: { needs: ["build"] },
        clean: { needs: ["build"], always: true },
      },
    });
    await ends(w, await idOf(w, "build"), "failure");
    await drive(w);
    expect(await conclusions(w)).toEqual({
      build: "failure",
      test: "skipped",
      clean: null,
    });
    expect(startedKeys(w)).toEqual(["build", "clean"]);
    await ends(w, await idOf(w, "clean"));
    await drive(w);
    expect((await runNow(w)).conclusion).toBe("failure");
    // A job that never started has no container to stop.
    expect(w.stopped).toEqual(w.started.map((j) => j.jobId));
  });

  it("makes a late matrix's jobs once it knows them, and what needs it waits for them all", async () => {
    const w = await running({
      jobs: {
        plan: {},
        shard: { needs: ["plan"], matrix: "late" },
        report: { needs: ["shard"] },
      },
    });
    const stood = await idOf(w, "shard");
    await ends(w, await idOf(w, "plan"), "success", {
      values: JSON.stringify(["a", "b", "c"]),
    });
    await drive(w);
    const jobs = await jobsNow(w);
    expect(Object.keys(jobs)).toEqual([
      "plan",
      "shard (a)",
      "report",
      "shard (b)",
      "shard (c)",
    ]);
    expect(jobs["shard (a)"]?.id).toBe(stood);
    expect(JSON.parse(jobs["report"]?.needs ?? "")).toEqual([
      "shard (a)",
      "shard (b)",
      "shard (c)",
    ]);
    for (const v of ["a", "b"]) await ends(w, await idOf(w, `shard (${v})`));
    await drive(w);
    expect((await phases(w))["report"]).toBe("waiting");
    await ends(w, await idOf(w, "shard (c)"));
    await drive(w);
    expect(startedKeys(w).at(-1)).toBe("report");
  });

  it("stops the rest of a matrix when one fails: those running are told, those waiting never start", async () => {
    const w = await world();
    w.places = 2;
    w.files = [workflow({ jobs: { t: { matrix: ["a", "b", "c"] } } })];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    const [a, b] = [await idOf(w, "t (a)"), await idOf(w, "t (b)")];
    expect(startedKeys(w)).toEqual(["t (a)", "t (b)"]);
    expect((await says(w, b, { status: "in_progress" })).status).toBe(200);
    await ends(w, a, "failure");
    await drive(w);
    expect(w.cancelled).toEqual([b]);
    expect((await jobsNow(w))["t (c)"]).toMatchObject({
      status: "completed",
      conclusion: "cancelled",
      phase: "over",
    });
    const told = await says(w, b, { status: "in_progress" });
    expect(await told.json()).toEqual({ cancel: true });
    await says(w, b, { status: "completed", conclusion: "cancelled" });
    await drive(w);
    expect(await runNow(w)).toMatchObject({
      status: "completed",
      conclusion: "failure",
    });
    expect(startedKeys(w)).not.toContain("t (c)");
  });
});

describe("what a job is handed", () => {
  it("has its organization's Actions secrets, and its repository's own of the same name instead", async () => {
    const w = await world();
    const ownerId = await withAccess(
      w,
      ({ context }) => context.entity.ownerId,
    );
    // The owner's Actions secrets, as api's REST keeps them on auth's claim: one for every repository, one
    // selected for another repository only.
    const token = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose: "codespaces", for: ownerId },
    });
    const org = env.KeysDomain.getByName("o" + String(ownerId));
    // Sealed to the organization's public key, as gh seals it: the keys object takes nothing else.
    const k = await (
      await org.fetch("https://keys.local/codespaces/public-key", {
        headers: { Authorization: "Bearer " + token },
      })
    ).json<{ keyId: string; key: string }>();
    const sealed = (value: string) => {
      const encrypted = sealValue(value, k.key);
      if (encrypted === undefined) throw new Error("no public key");
      return { encrypted, keyId: k.keyId };
    };
    for (const [name, body] of [
      [
        "ORG_ONLY",
        { by: ownerId, value: sealed("from the org"), visibility: "all" },
      ],
      [
        "SHARED",
        { by: ownerId, value: sealed("the org's"), visibility: "all" },
      ],
      [
        "HERE",
        { by: ownerId, value: sealed("selected"), selected: [w.repoId] },
      ],
      [
        "ELSEWHERE",
        {
          by: ownerId,
          value: sealed("not here"),
          selected: [w.repoId + 999],
        },
      ],
      // Held back by default as a Codespaces secret, where an agent uses it; a job reads the value itself. Not
      // "made-up-": later tests share this organization, and one checks no such value reaches its job.
      [
        "ANTHROPIC_API_KEY",
        { by: ownerId, value: sealed("the org's key"), visibility: "all" },
      ],
    ] as const) {
      const res = await org.fetch(
        "https://keys.local/codespaces/secrets/" + name,
        {
          method: "PUT",
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
      );
      const text = await res.text();
      expect(res.status, name + ": " + text).toBe(201);
      expect(
        (JSON.parse(text) as Codespaces.PutAnswer).secret.place,
        name,
      ).toBeNull();
    }
    await keeps(w, { SHARED: "the repository's" });
    w.files = [workflow({ jobs: { every: { allSecrets: true } } })];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    const every = w.started.find((j) => j.job === "every");
    expect(every?.secrets).toEqual({
      ORG_ONLY: "from the org",
      ANTHROPIC_API_KEY: "the org's key",
      HERE: "selected",
      SHARED: "the repository's",
    });
  });

  it("keeps an organization's Actions secrets from a machine's start, and its Codespaces secrets from a job", async () => {
    const id = 987_001;
    const ask = async (
      object: string,
      iss: "api" | "repo",
      purpose: string,
    ) => {
      const res = await env.KeysDomain.getByName(object).fetch(
        "https://keys.local/codespaces/start",
        {
          method: "POST",
          headers: {
            Authorization:
              "Bearer " +
              (await testSeal({
                iss,
                key:
                  iss === "api" ? TEST_KEYS.apiPrivate : TEST_KEYS.repoPrivate,
                sub: { kind: "service", purpose, anonymous: true },
              })),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ repoId: 1, private: true }),
        },
      );
      await res.text();
      return res.status;
    };
    expect(await ask("o" + String(id), "repo", "actions-job")).toBe(200);
    expect(await ask("a" + String(id), "api", "codespaces-start")).toBe(200);
    expect(await ask("o" + String(id), "api", "codespaces-start")).toBe(403);
    expect(await ask("a" + String(id), "repo", "actions-job")).toBe(403);
    expect(await ask("r" + String(id), "repo", "actions-job")).toBe(403);
  });

  it("takes GitHub's names for an organization's Actions secret, and refuses to hold one back", async () => {
    const id = 987_002;
    const token = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose: "codespaces", for: id },
    });
    const put = async (object: string, name: string, more: object) => {
      const stub = env.KeysDomain.getByName(object);
      // Sealed to that object's key, as gh seals it.
      const k = await (
        await stub.fetch("https://keys.local/codespaces/public-key", {
          headers: { Authorization: "Bearer " + token },
        })
      ).json<{ keyId: string; key: string }>();
      const encrypted = sealValue("made-up", k.key);
      if (encrypted === undefined) throw new Error("no public key");
      const res = await stub.fetch(
        "https://keys.local/codespaces/secrets/" + name,
        {
          method: "PUT",
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            by: id,
            value: { encrypted, keyId: k.keyId },
            ...more,
          }),
        },
      );
      await res.text();
      return res.status;
    };
    expect(await put("o" + String(id), "GITHOST_TOKEN", {})).toBe(201);
    expect(await put("a" + String(id), "GITHOST_TOKEN", {})).toBe(422);
    const place = {
      hosts: ["api.example.com"],
      headers: [{ header: "authorization", how: "bearer" }],
      calls: null,
    };
    expect(await put("o" + String(id), "HELD", { place })).toBe(422);
    expect(await put("a" + String(id), "HELD", { place })).toBe(201);
  });

  it("has the secrets it names and no others, and a token for itself alone", async () => {
    const w = await world();
    await keeps(w, { ONE: "first", TWO: "second" });
    w.files = [
      workflow({
        jobs: {
          names: {
            secrets: ["ONE", "MISSING"],
            permissions: { contents: "write" },
          },
          none: {},
          every: { allSecrets: true, instance: "standard-4" },
        },
      }),
    ];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    // Each opens its secrets first, so they start in any order.
    const [names, none, every] = ["names", "none", "every"].map((key) =>
      w.started.find((j) => j.job === key),
    );
    expect(names).toMatchObject({
      repoId: String(w.repoId),
      sha: A,
      branch: "main",
      job: "names",
      secrets: { ONE: "first" },
      allSecrets: false,
    });
    expect(none).toMatchObject({ secrets: {}, allSecrets: false });
    expect(none?.instance).toBeUndefined();
    // The size its runs-on names, as the planner said, for its object to start the Container at.
    expect(every).toMatchObject({
      secrets: { ONE: "first", TWO: "second" },
      allSecrets: true,
      instance: "standard-4",
    });
    const run = await runNow(w);
    expect(names?.github).toMatchObject({
      run_id: String(run.runId),
      run_number: "1",
      run_attempt: "1",
    });
    const keys = await importIssuerKeys(
      TEST_KEYS.principalPublic,
      TEST_KEYS.servicePublic,
    );
    const opened = await openClaims(names?.githubToken ?? "", {
      keys,
      self: "repo",
      now: Date.now(),
    });
    expect(opened.claims).toMatchObject({
      kind: "job",
      repoId: w.repoId,
      run: run.runId,
      job: names?.jobId,
      attempt: 1,
      perms: { contents: "write" },
    });
    // No secret's value is in what the repository keeps of the run, or in its queue.
    await withAccess(w, ({ context }) => {
      for (const table of ["ci_plans", "ci_job_plans", "actor_queue"])
        expect(
          JSON.stringify(context.sql.exec("SELECT * FROM " + table).toArray()),
        ).not.toMatch(/first|second/);
    });
  });

  it("has the saved keys it names as stand-ins, never a key, a secret of the same name winning; and its stop ends them", async () => {
    const w = await world();
    await keeps(w, { SHARED: "secret" });
    const deploy = await savesKey(w, "DEPLOY_TOKEN");
    await savesKey(w, "SHARED");
    await savesKey(w, "UNNAMED");
    // Given to no workflow: no job has it, whatever it names.
    await savesKey(w, "AGENTS_ONLY", false);
    w.files = [
      workflow({
        jobs: {
          names: { secrets: ["DEPLOY_TOKEN", "SHARED", "AGENTS_ONLY"] },
          every: { allSecrets: true },
        },
      }),
    ];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    const [names, every] = ["names", "every"].map((key) =>
      w.started.find((j) => j.job === key),
    );
    expect(names).toMatchObject({
      keys: [
        {
          key: deploy.id,
          name: "DEPLOY_TOKEN",
          hosts: ["api.example.com"],
        },
      ],
      shadowed: ["SHARED"],
      everyKey: false,
    });
    expect(every?.keys.map((k) => k.name).sort()).toEqual([
      "DEPLOY_TOKEN",
      "UNNAMED",
    ]);
    expect(every).toMatchObject({ shadowed: ["SHARED"], everyKey: true });
    // Nothing a job is handed is a key's value.
    expect(JSON.stringify(w.started)).not.toContain("made-up-");
    // Each job's row is in the keys object until its stop ends it.
    const jobRows = () =>
      runInDurableObject(
        env.KeysDomain.getByName("r" + String(w.repoId)),
        (_held, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM keys_jobs")
            .one().n,
      );
    expect(await jobRows()).toBe(2);
    for (const job of [names, every]) await ends(w, job?.jobId ?? 0);
    await drive(w);
    expect(w.stopped.length).toBe(2);
    expect(await jobRows()).toBe(0);
  });

  it("is stopped though its keys can't be ended, which their end time bounds", async () => {
    const w = await world();
    await savesKey(w, "DEPLOY_TOKEN");
    w.files = [workflow({ jobs: { one: { secrets: ["DEPLOY_TOKEN"] } } })];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    const [job] = w.started;
    expect(job?.keys.map((k) => k.name)).toEqual(["DEPLOY_TOKEN"]);
    keysAway.on = true;
    try {
      await ends(w, job?.jobId ?? 0);
      await drive(w);
    } finally {
      keysAway.on = false;
    }
    expect(w.stopped).toEqual([job?.jobId]);
    // Its keys' row outlived the stop, until its end time: the keys object wasn't reached.
    expect(
      await runInDurableObject(
        env.KeysDomain.getByName("r" + String(w.repoId)),
        (_held, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM keys_jobs")
            .one().n,
      ),
    ).toBe(1);
  });

  it("has no secrets, whatever it names, when its pusher couldn't have written its workflow", async () => {
    const w = await world();
    await keeps(w, { ONE: "first" });
    w.files = [
      workflow({
        jobs: {
          names: { secrets: ["ONE"], permissions: { contents: "write" } },
          every: { allSecrets: true },
        },
      }),
    ];
    await pushed(w, "refs/heads/main", ZERO, A, undefined, {
      kind: "token",
      id: "t-1",
      scopes: { contents: "write" },
      refs: [],
      paths: [],
    });
    await drive(w);
    expect(w.started.map((j) => [j.key, j.secrets])).toEqual([
      ["names", {}],
      ["every", {}],
    ]);
  });
});

describe("places", () => {
  it("starts as many as have a place, holds each until its container is stopped, and then starts the next", async () => {
    const w = await world();
    w.places = 2;
    w.files = [
      workflow({ jobs: { t: { matrix: ["a", "b", "c"], failFast: false } } }),
    ];
    await pushed(w, "refs/heads/main", ZERO, A);
    const now = Date.now();
    await drive(w, now);
    expect(startedKeys(w)).toEqual(["t (a)", "t (b)"]);
    expect((await phases(w))["t (c)"]).toBe("place");
    w.stopFails = true;
    await ends(w, await idOf(w, "t (a)"));
    await drive(w);
    // Its container couldn't be stopped: it may still be running, so its place isn't free.
    expect((await phases(w))["t (a)"]).toBe("stopping");
    expect(startedKeys(w)).toEqual(["t (a)", "t (b)"]);
    w.stopFails = false;
    await drive(w, Date.now() + MINUTE);
    expect(startedKeys(w)).toEqual(["t (a)", "t (b)", "t (c)"]);
  });

  it("asks again when the Tenant says a place is free, and by itself when the Tenant was away", async () => {
    const w = await world();
    w.places = 0;
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    expect(w.started).toEqual([]);
    w.places = null;
    await drive(w, Date.now() + 6 * MINUTE);
    const asks = w.asks.length;
    w.places = 1;
    await drive(w, Date.now() + 8 * MINUTE);
    expect(w.asks.length).toBeGreaterThan(asks);
    expect(startedKeys(w)).toEqual(["build"]);
  });

  it("starts a 256-job matrix a few at a time, within a pump's calls, and ends it", async () => {
    const w = await world();
    w.places = 300;
    const values = Array.from({ length: 256 }, (_, i) => String(i));
    w.files = [workflow({ jobs: { t: { matrix: values } } })];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    expect(w.started).toHaveLength(256);
    expect(new Set(startedKeys(w)).size).toBe(256);
    for (const j of w.started) await ends(w, j.jobId);
    await drive(w);
    expect(await runNow(w)).toMatchObject({ conclusion: "success" });
    expect(w.stopped).toHaveLength(256);
  }, 120_000);
});

describe("stopping", () => {
  it("cancels a run: what runs is told and given time, the rest ends at once and never starts", async () => {
    const w = await world();
    w.places = 2;
    w.files = [
      workflow({ jobs: { a: {}, b: {}, c: {}, d: { needs: ["a"] } } }),
    ];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    const a = await idOf(w, "a");
    await says(w, a, { status: "in_progress" });
    const { runId } = await runNow(w);
    await withAccess(w, (x) =>
      x.context.storage.transactionSync(() => {
        CiCancelOps.cancelRun(x, runId, Date.now(), {
          kind: "asked",
          by: null,
        });
      }),
    );
    // b was asked for and never reported: it's over, and its container is stopped.
    expect(await conclusions(w)).toEqual({
      a: null,
      b: "cancelled",
      c: "cancelled",
      d: "cancelled",
    });
    await drive(w);
    expect(w.stopped).toEqual([await idOf(w, "b")]);
    expect(w.cancelled).toEqual([a]);
    const heard = await says(w, a, { status: "in_progress" });
    expect(await heard.json()).toEqual({ cancel: true });
    // It says nothing more: ended for it, and its container stopped.
    await drive(w, Date.now() + CiPumpOps.STUBBORN_MS + MINUTE);
    expect((await conclusions(w))["a"]).toBe("cancelled");
    expect(w.stopped).toContain(a);
    expect(await runNow(w)).toMatchObject({
      status: "completed",
      conclusion: "cancelled",
    });
    expect(startedKeys(w)).toEqual(["a", "b"]);
    // Only what a machine was asked for is charged: a and b, each as long as it lasted, a minute at
    // least. b never reported a start, so it has none, as GitHub shows it, and counts from when its
    // machine was asked for. c and d never ran.
    const minutesOf = async (id: number): Promise<number> => {
      const job = await withAccess(w, (x) =>
        CiRunsSql.selectJob(x.context.sql, w.repoId, id),
      );
      const sent = await withAccess(
        w,
        (x) =>
          x.context.sql
            .exec<{ sentAt: number | null }>(
              "SELECT sent_at AS sentAt FROM ci_job_plans WHERE job_id = ?",
              id,
            )
            .one().sentAt,
      );
      const from = job?.startedAt ?? sent ?? undefined;
      const to = job?.completedAt ?? undefined;
      if (from === undefined || to === undefined)
        throw new Error("a job a machine was asked for has a start and an end");
      return Math.max(1, Math.ceil((to - from) / MINUTE));
    };
    const bId = await idOf(w, "b");
    const b = await withAccess(w, (x) =>
      CiRunsSql.selectJob(x.context.sql, w.repoId, bId),
    );
    expect(b?.startedAt).toBeNull();
    await sendCharges(w);
    expect(w.charges.map((c) => c.seconds)).toEqual([
      ((await minutesOf(a)) + (await minutesOf(await idOf(w, "b")))) * 60,
    ]);
  });

  it("takes nothing more from a job that's over, and nothing from one that isn't started", async () => {
    const w = await running({ jobs: { a: {}, b: { needs: ["a"] } } });
    const [a, b] = [await idOf(w, "a"), await idOf(w, "b")];
    expect((await says(w, b, { status: "in_progress" })).status).toBe(403);
    await ends(w, a);
    expect((await says(w, a, { status: "in_progress" })).status).toBe(403);
    expect((await says(w, a, {}, "/log")).status).toBe(403);
  });

  it("ends a job not heard from in 15 minutes, saying why, and stops its container", async () => {
    const w = await running({ jobs: { a: {} } });
    const a = await idOf(w, "a");
    await says(w, a, { status: "in_progress" });
    const now = Date.now();
    await drive(w, now + 14 * MINUTE);
    expect((await conclusions(w))["a"]).toBeNull();
    await drive(w, now + CiPumpOps.SILENT_MS + 6 * MINUTE);
    expect((await conclusions(w))["a"]).toBe("failure");
    expect(w.stopped).toEqual([a]);
    await withAccess(w, ({ context }) => {
      expect(
        context.sql.exec("SELECT title FROM ci_annotations").one(),
      ).toEqual({ title: "The runner stopped answering" });
    });
  });
});

describe("containers that don't come", () => {
  it("asks again after a failure, and fails the job at once when it's refused for good", async () => {
    const w = await world();
    w.start = () => Promise.resolve({ kind: "retry", error: "no room" });
    await pushed(w, "refs/heads/main", ZERO, A);
    const now = Date.now();
    await drive(w, now);
    expect(w.started).toHaveLength(1);
    w.start = () =>
      Promise.resolve({ kind: "refused", error: "it isn't a job" });
    await drive(w, now + MINUTE);
    expect(w.started).toHaveLength(2);
    expect(w.started[1]).toMatchObject({ jobId: w.started[0]?.jobId });
    expect((await conclusions(w))["build"]).toBe("failure");
    expect(w.stopped).toEqual([w.started[0]?.jobId]);
    await drive(w, now + 60 * MINUTE);
    expect(w.started).toHaveLength(2);
  });

  it("sends a job again while it hasn't reported, and fails one whose runner has it and says nothing", async () => {
    const w = await world();
    w.start = () => Promise.resolve({ kind: "taken", handed: false });
    await pushed(w, "refs/heads/main", ZERO, A);
    const now = Date.now();
    await drive(w, now);
    await drive(w, now + CiPumpOps.RESEND_MS + 1000);
    expect(w.started).toHaveLength(2);
    w.start = () => Promise.resolve({ kind: "taken", handed: true });
    await drive(w, now + CiPumpOps.MUTE_MS + 3 * MINUTE);
    expect((await conclusions(w))["build"]).toBe("failure");
    expect(w.stopped).toEqual([w.started[0]?.jobId]);
  });

  it("never sends a job that ended while its start was on the way, and stops the one that was sent", async () => {
    const w = await world();
    const c = await contextOf(w);
    w.start = (job) => {
      c.storage.transactionSync(() => {
        CiCancelOps.cancelRun(
          { context: c, claims: undefined, iss: undefined },
          Number(job.github["run_id"]),
          Date.now(),
          { kind: "asked", by: null },
        );
      });
      return Promise.resolve({ kind: "taken", handed: true });
    };
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    await drive(w, Date.now() + 60 * MINUTE);
    expect(w.started).toHaveLength(1);
    expect(w.stopped).toEqual([w.started[0]?.jobId]);
  });
});

describe("the planner", () => {
  it("is asked again while it's away, and the run fails when it stays away", async () => {
    const w = await world();
    await pushed(w, "refs/heads/main", ZERO, A);
    w.plannerDown = true;
    const now = Date.now();
    await drive(w, now);
    expect(await rows(w)).toMatchObject([
      { state: "pending", error: "the planner is down" },
    ]);
    w.plannerDown = false;
    await drive(w, now + MINUTE);
    expect(startedKeys(w)).toEqual(["build"]);

    await pushed(w, "refs/heads/main", A, B);
    w.plannerDown = false;
    await step(w);
    w.plannerDown = true;
    for (let t = Date.now(); t < Date.now() + 7 * 3600_000; t += 5 * MINUTE) {
      await drive(w, t);
      if ((await runNow(w)).status === "completed") break;
    }
    expect(await runNow(w)).toMatchObject({ conclusion: "failure" });
    expect(w.planned.length).toBeGreaterThan(CiStepOps.MAX_TRIES);
  }, 60_000);

  it("says why a workflow can't run on a run of its own, beside those that can", async () => {
    const w = await running({ error: "jobs.x: no steps" }, { name: "Good" });
    expect(await runNow(w, 1)).toMatchObject({
      status: "completed",
      conclusion: "failure",
    });
    await withAccess(w, ({ context }) => {
      expect(
        context.sql.exec("SELECT message FROM ci_annotations").one(),
      ).toEqual({ message: "jobs.x: no steps" });
    });
    expect(await runNow(w, 2)).toMatchObject({
      workflowName: "Good",
      status: "queued",
    });
  });
});

describe("concurrency", () => {
  const group = (cancelInProgress = false) => ({
    group: "Deploy",
    cancelInProgress,
  });
  /** What run `runId`'s jobs say on their check runs: when they started, their summary, their note. */
  const said = (w: World, runId: number) =>
    withAccess(w, ({ context }) =>
      context.sql
        .exec<{
          startedAt: number | null;
          summary: string | null;
          note: string | null;
        }>(
          "SELECT started_at AS startedAt, output_summary AS summary, " +
            "(SELECT message FROM ci_annotations a WHERE a.check_id = c.check_id LIMIT 1) AS note " +
            "FROM ci_checks c WHERE run_id = ?",
          runId,
        )
        .toArray(),
    );
  const SUPERSEDED =
    "Canceling since a higher priority waiting request for 'Deploy' exists";

  it("holds a run until the one before it is over, and drops the one that waited for a newer", async () => {
    const w = await world();
    w.files = [workflow({ concurrency: group() })];
    for (const [ref, oid] of [
      ["refs/heads/a", A],
      ["refs/heads/b", B],
      ["refs/heads/c", A],
    ] as const) {
      await pushed(w, ref, ZERO, oid);
      await drive(w);
    }
    expect(w.started).toHaveLength(1);
    expect(await runNow(w, 2)).toMatchObject({ conclusion: "cancelled" });
    // It says why, as GitHub does, and never started.
    expect(await said(w, (await runNow(w, 2)).runId)).toEqual([
      { startedAt: null, summary: SUPERSEDED, note: SUPERSEDED },
    ]);
    expect(await runNow(w, 3)).toMatchObject({ status: "queued" });
    await ends(w, w.started[0]?.jobId ?? 0);
    await drive(w);
    expect(w.started).toHaveLength(2);
    expect(w.started[1]?.github["run_id"]).toBe(
      String((await runNow(w, 3)).runId),
    );
  });

  it("holds no run for another when its group is its own, named by the run's id", async () => {
    const w = await world();
    // As the planner leaves `${{ github.head_ref || github.run_id }}` before there's a run.
    w.files = [
      workflow({
        concurrency: {
          group: "ci-\u{e000}run_id\u{e000}",
          cancelInProgress: true,
        },
      }),
    ];
    await pushed(w, "refs/heads/a", ZERO, A);
    await pushed(w, "refs/heads/b", ZERO, B);
    await drive(w);
    expect(w.started).toHaveLength(2);
    expect(w.cancelled).toEqual([]);
    expect(
      w.started.map((j) => [j.github["run_id"], j.github["run_number"]]),
    ).toEqual(
      expect.arrayContaining([
        [String((await runNow(w, 1)).runId), "1"],
        [String((await runNow(w, 2)).runId), "2"],
      ]),
    );
    expect(w.started[0]?.github).toMatchObject({
      run_attempt: "1",
      server_url: env.PUBLIC_ORIGIN,
    });
  });

  it("stops the one that holds the group with cancel-in-progress, at once when nothing of it runs", async () => {
    const w = await world();
    w.files = [workflow({ concurrency: group(true) })];
    await pushed(w, "refs/heads/a", ZERO, A);
    await drive(w);
    await says(w, w.started[0]?.jobId ?? 0, { status: "in_progress" });
    await pushed(w, "refs/heads/b", ZERO, B);
    await drive(w);
    // Told, and the newer waits for it to be over. Why is on its check run at once.
    expect(w.cancelled).toEqual([w.started[0]?.jobId]);
    expect(
      (await said(w, (await runNow(w, 1)).runId)).map((j) => j.note),
    ).toEqual([SUPERSEDED]);
    expect(w.started).toHaveLength(1);
    await says(w, w.started[0]?.jobId ?? 0, {
      status: "completed",
      conclusion: "cancelled",
    });
    await drive(w);
    expect(w.started).toHaveLength(2);
    // This one hasn't reported, so it's over as it's replaced.
    await pushed(w, "refs/heads/c", ZERO, A);
    await drive(w);
    expect(await runNow(w, 2)).toMatchObject({ conclusion: "cancelled" });
    expect(w.started).toHaveLength(3);
    // Each says the newer run of its group took its place.
    const third = await runNow(w, 3);
    expect(await runNow(w, 1)).toMatchObject({
      canceled: { kind: "replaced", run: (await runNow(w, 2)).runId },
    });
    expect(await runNow(w, 2)).toMatchObject({
      canceled: { kind: "replaced", run: third.runId },
    });
  });

  it("holds a job for its group, across runs, and ends one its own run's group would hold for ever", async () => {
    const w = await world();
    w.files = [
      workflow({ jobs: { test: {}, deploy: { concurrency: group() } } }),
    ];
    await pushed(w, "refs/heads/a", ZERO, A);
    await drive(w);
    await pushed(w, "refs/heads/b", ZERO, B);
    await drive(w);
    expect(startedKeys(w)).toEqual(["test", "deploy", "test"]);
    expect((await phases(w))["deploy"]).toBe("group");
    await ends(w, w.started[1]?.jobId ?? 0);
    await drive(w);
    expect(startedKeys(w).at(-1)).toBe("deploy");

    const own = await running({
      concurrency: group(),
      jobs: { deploy: { concurrency: group() } },
    });
    expect(await conclusions(own)).toEqual({ deploy: "cancelled" });
    expect(own.started).toEqual([]);
  });
});
