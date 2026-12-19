// A repository for CI's tests: its ports faked, each keeping what it was asked, and its queued work
// run by hand (`drive`), so a test says when it is and what answers.
import * as ActsSql from "../../src/acts/acts-sql.ts";
import type * as Acts from "../../src/acts/acts.ts";
import { actBy } from "./acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import type * as Plan from "@githost/engine/plan";
import { HttpError } from "@githost/lib/http-error";
import { expect } from "vitest";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as CiActor from "../../src/ci/ci-actor.ts";
import * as CiChargeOps from "../../src/ci/ci-charge-ops.ts";
import * as CiDispatchOps from "../../src/ci/ci-dispatch-ops.ts";
import type * as Dispatch from "../../src/ci/ci-dispatch.ts";
import * as CiPumpOps from "../../src/ci/ci-pump-ops.ts";
import * as CiRunsSql from "../../src/ci/ci-runs-sql.ts";
import * as CiStepOps from "../../src/ci/ci-step-ops.ts";
import * as RecordEvent from "../../src/events/record.ts";
import * as ForksSql from "../../src/forks/forks-sql.ts";
import * as IssuesSql from "../../src/issues/issues-sql.ts";
import * as PullsSql from "../../src/pulls/pulls-sql.ts";
import type * as Jobs from "../../src/repo/jobs-port.ts";
import type { RepoDomain } from "../../src/repo/repo-domain.ts";
import type * as Repo from "../../src/repo/repo.ts";
import type * as Tenant from "../../src/repo/tenant-port.ts";
import type * as Places from "../../src/tenant/places/places.ts";
import type * as Reach from "../../src/tenant/reach/reach.ts";
import type * as Usage from "../../src/tenant/usage/usage.ts";
import { TEST_KEYS } from "../keys.ts";
import { testSeal } from "../seal.ts";
import { NO_BEACON } from "./beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./cross-refs-fake.ts";
import { noEngine } from "./engine-fake.ts";
import { unusedForks } from "./forks-port.ts";
import { fakePlanner, workflow } from "./planner-fake.ts";
import { NO_WEBHOOKS } from "./webhooks-fake.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const ZERO = "0".repeat(40);
const OWNER = 11;
const person: Repo.Actor = { accountId: OWNER, ownerId: null };

interface World {
  readonly stub: DurableObjectStub<RepoDomain>;
  /** What the planner was asked, and whether it fails. */
  readonly planned: (Plan.Start | Plan.Step)[];
  plannerDown: boolean;
  /** The payer's places: what was asked, and how many may be taken; null fails the ask. */
  readonly asks: Places.Ask[];
  places: number | null;
  /** The jobs handed over, those told to stop, and those whose container was stopped. */
  readonly started: Jobs.Job[];
  readonly cancelled: number[];
  readonly stopped: number[];
  /** What a start answers: taken unless set. */
  start: (job: Jobs.Job) => Promise<Jobs.Started>;
  stopFails: boolean;
  readonly admits: number[];
  /** Each names read a body made (webhooks' port): a pull dispatch's GitHub body. */
  readonly names: number[];
  /** The CI charges the payer's Tenant took. */
  readonly charges: Usage.CiChargeBody[];
  readonly engineCalls: [string, unknown][];
  /** The engine's stored CI logs, by key, which its logRange reads as EngineService would. */
  readonly logs: Map<string, Uint8Array>;
  /** The roles the payer's Tenant answers, by account; anyone else's read is a mistake here. */
  readonly roles: Map<number, Reach.RoleAnswer["role"]>;
  /** Accounts whose writes are limited to docs/. */
  readonly limited: Set<number>;
  /** An agent's grant version at its home, by account; none: unversioned. */
  readonly versions: Map<number, number>;
  /** What an agent's home answers when it isn't simply going: stopped, retired, or no answer (null). */
  readonly homes: Map<number, Partial<Reach.GrantAnswer> | null>;
  /** The homes' reads, by account. */
  readonly homeReads: number[];
  readonly repoId: number;
  admit: Tenant.Admitted;
  /** The plan's reservations asked (cache entries), and what the Tenant answers next. */
  readonly reserves: Usage.ReserveBody[];
  reserve: Tenant.Reserved;
  /** The workflow files the engine answers at any commit; null: the engine fails. */
  files: Dispatch.Workflows["files"] | null;
  /** What the engine answers at these commits instead. */
  readonly filesAt: Map<string, Dispatch.Workflows["files"]>;
  /** What the engine says a commit changed. */
  changed: readonly string[] | null;
  /** Runs once in the Repo while the engine reads, before it answers. */
  onCode: ((context: Repo.Context) => void) | null;
  /** Files were left out of the engine's answer. */
  truncated: boolean;
  /** Accounts the directory doesn't know. */
  readonly gone: Set<number>;
}

/** A directory whose only use here is logins: anything else is a mistake in the test. */
const unused = (): Promise<never> =>
  Promise.reject(new Error("no directory call but logins here"));
const unusedDirectory: Repo.Ports["directory"] = {
  claimWiki: unused,
  settle: unused,
  liveRepos: async (ids: readonly number[]) => new Set(ids),
  wikiOf: async () => null,
  markDeleted: unused,
  restore: unused,
  release: unused,
  move: unused,
  rename: unused,
  placeholders: () => Promise.resolve(new Map()),
  codeOwners: unused,
  logins: unused,
  ended: unused,
  siteAdmins: unused,
  askHearers: unused,
  takenNames: unused,
  ids: unused,
};

let next = 1;

async function world(): Promise<World> {
  const repoId = 900 + next++;
  const name = "ci-" + String(repoId);
  const stub = env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
  const w: World = {
    stub,
    planned: [],
    plannerDown: false,
    asks: [],
    places: 20,
    started: [],
    cancelled: [],
    stopped: [],
    start: () => Promise.resolve({ kind: "taken", handed: true }),
    stopFails: false,
    truncated: false,
    admits: [],
    names: [],
    charges: [],
    engineCalls: [],
    logs: new Map(),
    roles: new Map(),
    limited: new Set(),
    versions: new Map(),
    homes: new Map(),
    homeReads: [],
    repoId,
    admit: { ok: true },
    reserves: [],
    reserve: { ok: true, reservationId: "res-1" },
    files: [workflow({})],
    filesAt: new Map(),
    changed: null,
    onCode: null,
    gone: new Set(),
  };
  await runInDurableObject(stub, (instance: RepoDomain) => {
    instance.ports = {
      beacon: NO_BEACON,
      crossRefs: NO_CROSS_REFS,
      projectFacts: NO_PROJECTS,
      webhooks: {
        ...NO_WEBHOOKS,
        // The names in an event's body, as `github.event` carries them.
        names: (ids) => {
          w.names.push(ids.length);
          return Promise.resolve({
            people: new Map(
              ids.map((id) => [
                id,
                { id, login: "u" + String(id), type: "User" as const },
              ]),
            ),
            forks: new Map(),
          });
        },
      },
      // A fork pull's head lends its packs for its workflow files' read: none, in this world.
      forks: { ...unusedForks, lend: () => Promise.resolve({ keys: [] }) },
      tenant: {
        roles: () => Promise.reject(new Error("no roles batch here")),
        // The lowest role over the principal and every link of its chain, as the Tenant answers.
        role: (_t, q) =>
          w.roles.has(q.accountId)
            ? Promise.resolve({
                role: q.chain.some((id) => w.roles.get(id) === null)
                  ? null
                  : (w.roles.get(q.accountId) ?? null),
                inside:
                  w.roles.get(q.accountId) != null &&
                  q.chain.every((id) => w.roles.get(id) !== null),
                epoch: 1,
                refs: [],
                paths: w.limited.has(q.accountId)
                  ? [
                      {
                        accountId: q.accountId,
                        login: "limited",
                        patterns: ["docs/"],
                      },
                    ]
                  : [],
                hooks: false,
                countsAs: null,
                cappedBy: null,
                grantVersion: w.versions.get(q.accountId) ?? null,
                grant: null,
                stopped: null,
                teams: [],
              })
            : Promise.reject(new Error("no role reads here")),
        grant: (_home, accountId) => {
          w.homeReads.push(accountId);
          const home = w.homes.get(accountId);
          return home === null
            ? Promise.reject(new Error("the home didn't answer"))
            : Promise.resolve({
                accountId,
                version: 1,
                grant: null,
                stopped: null,
                stoppedBy: null,
                resumedAt: null,
                retiredAt: null,
                ...home,
              });
        },
        reserve: (_t, body) => {
          w.reserves.push(body);
          return Promise.resolve(w.reserve);
        },
        chargeCi: (_t, body) => {
          w.charges.push(body);
          return Promise.resolve();
        },
        // The Tenant's own rule is tests/places.test.ts's: here the first asked are the first in.
        places: (_t, body) => {
          w.asks.push(body);
          if (w.places === null)
            return Promise.reject(new Error("the Tenant is away"));
          const granted = body.wants.slice(
            0,
            Math.max(0, w.places - body.holds.length),
          );
          return Promise.resolve({
            granted,
            places: w.places,
            taken: body.holds.length + granted.length,
            until: 0,
          });
        },
        admitCi: (_t, body) => {
          w.admits.push(body.repoId);
          return Promise.resolve(w.admit);
        },
        settle: () => Promise.resolve(),
        deliver: (_t, b) =>
          Promise.resolve({ acked: b.events.at(-1)?.seq ?? 0, refused: [] }),
        unlist: () => Promise.resolve(),
        usage: () =>
          Promise.resolve({
            limits: { unlimited: true as const, plan: "none" },
            usage: {
              storageBytes: 0,
              reservedBytes: 0,
              repoCount: 0,
              ciSeconds: 0,
              period: "",
              engineSeconds: 0,
            },
            warnings: [],
          }),
        teamIds: () => Promise.resolve([]),
        expandTeams: () => Promise.resolve({ members: [], next: null }),
        // The repository's one administrator is its owner.
        approvers: (_t, _repo, except) =>
          Promise.resolve([OWNER].filter((id) => id !== except)),
        owns: () => Promise.resolve(false),
        issueTypes: () => Promise.resolve([]),
        audit: () => Promise.resolve(),
        removeStatus: () => Promise.resolve(),
      },
      directory: {
        ...unusedDirectory,
        logins: (ids: readonly number[]) =>
          Promise.resolve(
            new Map(
              ids
                .filter((id) => !w.gone.has(id))
                .map((id): [number, string] => [
                  id,
                  id === OWNER ? "acme" : "u" + String(id),
                ]),
            ),
          ),
      },
      inbox: {} as Repo.Ports["inbox"],
      engine: {
        ...noEngine,
        logRange: (granted, key, from, length) => {
          w.engineCalls.push(["logRange", { granted, key, from, length }]);
          const log = w.logs.get(key);
          if (log === undefined)
            return Promise.reject(new HttpError({ status: 404, message: key }));
          return Promise.resolve({
            bytes: log.slice(from, from + length),
            size: log.byteLength,
          });
        },
        logParts: (granted, keys) => {
          w.engineCalls.push(["logParts", { granted, keys }]);
          return Promise.resolve(
            keys.map((k) => {
              const log = w.logs.get(k);
              return log === undefined ? "" : new TextDecoder().decode(log);
            }),
          );
        },
        deleteLogs: (granted, keys) => {
          w.engineCalls.push(["deleteLogs", { granted, keys }]);
          for (const k of keys) w.logs.delete(k);
          return Promise.resolve(keys.length);
        },
        code: <T>(_g: unknown, action: string, params: unknown) => {
          w.engineCalls.push([action, params]);
          if (w.files === null)
            return Promise.reject(new Error("the engine is down"));
          const { commit } = params as { readonly commit?: string };
          const files = w.filesAt.get(commit ?? "") ?? w.files;
          const during = w.onCode;
          w.onCode = null;
          if (during !== null && instance.context !== undefined)
            during(instance.context);
          return Promise.resolve({
            ok: true as const,
            value: {
              files,
              truncated: w.truncated,
              head: { message: "a subject" },
              changed: w.changed,
            } as T,
          });
        },
      },
      planner: fakePlanner({ asked: w.planned, down: () => w.plannerDown }),
      jobs: {
        start: (job) => {
          w.started.push(job);
          return w.start(job);
        },
        cancel: (_r, jobId) => {
          w.cancelled.push(jobId);
          return Promise.resolve();
        },
        stop: (_r, jobId) => {
          if (w.stopFails) return Promise.reject(new Error("no stop"));
          w.stopped.push(jobId);
          return Promise.resolve();
        },
      },
    };
  });
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: { authorization: "Bearer " + seal },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name,
      visibility: "private",
    }),
  });
  expect(made.status).toBe(201);
  return w;
}

/** `ref` moved from `old` to `now` by `act`, in the ref's log and where it is. */
function logged(
  sql: Repo.Context["sql"],
  ref: string,
  old: string,
  now: string,
  act: Acts.Def,
): Acts.Id {
  const id = ActsSql.put(sql, act);
  sql.exec(
    "INSERT INTO ref_log (ref, old, new, agent_id, agent_owner_id, act, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ref,
    old,
    now,
    act.accountId,
    act.ownerId,
    id,
    Date.now(),
  );
  return id;
}

/** Record a ref move as a push does, in one transaction. */
async function pushed(
  w: World,
  ref: string,
  old: string,
  now: string,
  actor: Repo.Actor | null = person,
  /** What their credential let them do, when not everything. */
  credential?: Acts.Credential,
): Promise<void> {
  await runInDurableObject(
    w.stub,
    (instance: RepoDomain, state: DurableObjectState) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      state.storage.transactionSync(() => {
        const by = actBy(actor);
        const act = logged(
          context.sql,
          ref,
          old,
          now,
          credential === undefined ? by : { ...by, credential },
        );
        return RecordEvent.event(
          context,
          {
            type: "refs.pushed",
            actor,
            subject: { kind: "ref", id: ref },
            payload: { ref, old, new: now, forced: false, session: null },
          },
          Date.now(),
          { act },
        );
      });
    },
  );
}

/**
 * A pull from another repository's `fix`, by `author`, as `over` says they stood then, opened, and
 * planned; or, `proposal`, one proposed here by a push to refs/for/main.
 */
async function forkPull(
  w: World,
  author: Repo.Actor,
  over: Partial<Acts.Def> = {},
  proposal = false,
): Promise<void> {
  const act = actBy(author, over);
  await runInDurableObject(
    w.stub,
    (instance: RepoDomain, state: DurableObjectState) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      const sql = state.storage.sql;
      // A fork's head is in this repository's network, whose packs its pull's run reads.
      ForksSql.setNetwork(sql, w.repoId);
      state.storage.transactionSync(() => {
        const number = IssuesSql.allocateNumber(sql, "pull", null, 1);
        IssuesSql.insert(sql, {
          repoId: w.repoId,
          number,
          title: "Fix from a fork",
          body: "",
          author,
          isPull: true,
          authorRelation: "none",
          milestone: null,
          createdAt: 1,
        });
        PullsSql.insert(sql, {
          number,
          head: proposal
            ? { ref: "", oid: B, repoId: w.repoId }
            : { ref: "refs/heads/fix", oid: B, repoId: w.repoId + 1000 },
          base: { ref: "refs/heads/main", oid: A, repoId: w.repoId },
          draft: false,
          maintainerCanModify: false,
          waitingOn: { kind: "reviewers", accounts: [] },
          act,
          topic: proposal ? "" : null,
        });
        PullsSql.insertRevision(sql, number, 1, B, A, act, 1);
        RecordEvent.event(
          context,
          {
            type: "pulls.opened",
            actor: author,
            subject: { kind: "pull", id: String(number) },
            payload: {},
          },
          Date.now(),
          { act: ActsSql.put(sql, act) },
        );
      });
    },
  );
  await drive(w);
}

/** Every dispatch row, oldest first. */
const rows = (w: World) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.sql
      .exec<{
        state: string;
        tries: number;
        error: string | null;
        eventId: string | null;
      }>(
        "SELECT state, tries, error, event_id AS eventId FROM ci_dispatches ORDER BY created_at, rowid",
      )
      .toArray(),
  );

/** The Repo's context, as its routes and steps see it. */
const contextOf = (w: World) =>
  runInDurableObject(w.stub, (instance: RepoDomain) => {
    if (instance.context === undefined) throw new Error("not constructed");
    return instance.context;
  });

/** One ci/dispatch step at `now`, every one due taken with it, or only `taken` of them. */
const step = (w: World, now = Date.now(), taken = -1) =>
  runInDurableObject(w.stub, async (instance: RepoDomain) => {
    const context = instance.context;
    if (context === undefined) throw new Error("not constructed");
    // As the alarm would: the ci/dispatch due by now is claimed and runs.
    context.sql.exec(
      "DELETE FROM actor_queue WHERE messageId IN (SELECT messageId FROM actor_queue WHERE type = 'ci/dispatch' AND scheduled <= ? LIMIT ?)",
      now,
      taken,
    );
    await CiDispatchOps.sendDue(context, now);
  });

/** Every ci/dispatch due by `now`, each claimed and run on its own, as the alarm does. → how many. */
/**
 * Take a queued message out to run it by hand, as the drain's ack would: one asked for again for a
 * time past `now` (its `latest`: lib/queue-sql.ts) waits again for that time.
 */
function takeQueued(
  sql: SqlStorage,
  rows: readonly {
    type: string;
    payload: string;
    priority: number;
    latest: number | null;
  }[],
  now: number,
): void {
  for (const r of rows)
    if (r.latest !== null && r.latest > now)
      QueueSql.enqueue(
        sql,
        JSON.parse(r.payload) as { type: `${string}/${string}` },
        {
          priority: r.priority as 0 | 1 | 2,
          scheduled: r.latest,
        },
      );
}

const runDue = (w: World, now: number) =>
  runInDurableObject(w.stub, async (instance: RepoDomain) => {
    const context = instance.context;
    if (context === undefined) throw new Error("not constructed");
    const due = context.sql
      .exec<{
        type: string;
        payload: string;
        priority: number;
        latest: number | null;
      }>(
        "DELETE FROM actor_queue WHERE type = 'ci/dispatch' AND scheduled <= ? RETURNING type, payload, priority, latest",
        now,
      )
      .toArray();
    takeQueued(context.sql, due, now);
    for (const _ of due) await CiDispatchOps.sendDue(context, now);
    return due.length;
  });

/** Send the queued ci/charge messages, as the alarm would, and answer what they carried. */
const sendCharges = (w: World) =>
  runInDurableObject(w.stub, async (instance: RepoDomain) => {
    const context = instance.context;
    if (context === undefined) throw new Error("not constructed");
    const rows = context.sql
      .exec<{ payload: string }>(
        "DELETE FROM actor_queue WHERE type = 'ci/charge' RETURNING payload",
      )
      .toArray();
    const messages = rows.map(
      (r) => JSON.parse(r.payload) as CiChargeOps.ChargeMessage,
    );
    for (const m of messages) await CiChargeOps.sendCharge(context, m);
    return messages;
  });

/** The queued ci/dispatch messages' due times. */
const queued = (w: World) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.sql
      .exec<{ scheduled: number }>(
        "SELECT scheduled FROM actor_queue WHERE type = 'ci/dispatch'",
      )
      .toArray()
      .map((r) => r.scheduled),
  );

/**
 * The repository's queued CI work due by `now`, each claimed and run in turn as the alarm does, until
 * nothing is due: what was dispatched is planned, its runs take their steps, its jobs start and stop.
 */
const drive = (w: World, from = Date.now()) =>
  runInDurableObject(w.stub, async (instance: RepoDomain) => {
    const context = instance.context;
    if (context === undefined) throw new Error("not constructed");
    // A route's own alarm may hold one: it's run by then.
    for (let quiet = 0, n = 0; quiet < 3;) {
      // What's queued "now" meanwhile is due too.
      const now = Math.max(from, Date.now());
      const row = context.sql
        .exec<{
          type: string;
          payload: string;
          priority: number;
          latest: number | null;
        }>(
          "DELETE FROM actor_queue WHERE messageId = (SELECT messageId FROM actor_queue WHERE type IN " +
            "('ci/dispatch', 'ci/step', 'ci/pump') AND scheduled <= ? " +
            "ORDER BY scheduled, messageId LIMIT 1) RETURNING type, payload, priority, latest",
          now,
        )
        .toArray()[0];
      if (row !== undefined) takeQueued(context.sql, [row], now);
      if (row === undefined) {
        quiet++;
        await scheduler.wait(1);
        continue;
      }
      if (++n > 2000) throw new Error("the queue never goes quiet");
      quiet = 0;
      const message = JSON.parse(row.payload) as CiActor.Message;
      if (message.type === "ci/dispatch")
        await CiDispatchOps.sendDue(context, now);
      else if (message.type === "ci/step")
        await CiStepOps.step(context, message, now);
      else await CiPumpOps.pump(context, now);
    }
  });

/** The claims the engine mints for job `jobId`'s own calls, of this repository or another. */
const reportSeal = (
  w: World,
  jobId: number,
  repoId = w.repoId,
): Promise<string> =>
  testSeal({
    iss: "engine",
    key: TEST_KEYS.enginePrivate,
    sub: { kind: "report", repoId, job: jobId },
  });

/** A person's own claims, signed in: the owner's unless it's someone else's. */
const personSeal = (id = OWNER): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id,
      login: id === OWNER ? "acme" : "u" + String(id),
      owner: null,
      chain: [],
      token: null,
      grantVersion: null,
      credential: { kind: "signed-in" },
      session: null,
    },
  });

/** Job `jobId`'s report of itself, on the claims its container's calls carry. */
const says = async (w: World, jobId: number, body: unknown, path = "") =>
  w.stub.fetch("https://repo/ci/running/" + String(jobId) + path, {
    method: "POST",
    headers: { authorization: "Bearer " + (await reportSeal(w, jobId)) },
    body: JSON.stringify(body),
  });

interface Started {
  readonly runId: number;
  readonly build: number;
  readonly test: number;
  /** The build's own report claims, and where its calls go. */
  readonly seal: string;
  readonly path: string;
}

/** A push's run, its two jobs each sent to a container: `build`, and `test` beside it. */
async function registered(w: World): Promise<Started> {
  w.files = [
    workflow({
      jobs: {
        build: {
          permissions: {
            contents: "write",
            packages: "write",
            issues: "maybe",
          },
        },
        test: {},
      },
    }),
  ];
  await pushed(w, "refs/heads/main", ZERO, A);
  await drive(w);
  const jobs = await jobsNow(w);
  const [build, test] = [jobs["build"]?.id, jobs["test"]?.id];
  if (build === undefined || test === undefined) throw new Error("two jobs");
  return {
    runId: (await runNow(w)).runId,
    build,
    test,
    seal: await reportSeal(w, build),
    path: "/running/" + String(build),
  };
}

/** Every event CI recorded, in order. */
const eventTypes = (w: World) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.sql
      .exec<{ type: string }>(
        "SELECT type FROM repo_events WHERE type LIKE 'runs.%' OR type LIKE 'jobs.%' OR type LIKE 'suites.%' OR type LIKE 'checks.%' ORDER BY seq",
      )
      .toArray()
      .map((r) => r.type),
  );

/** It ends, with `conclusion`, having said it runs. */
async function ends(
  w: World,
  jobId: number,
  conclusion = "success",
  outputs?: { readonly [name: string]: string },
): Promise<void> {
  const going = await says(w, jobId, { status: "in_progress" });
  expect(going.status, await going.text()).toBe(200);
  const done = await says(w, jobId, {
    status: "completed",
    conclusion,
    ...(outputs === undefined ? {} : { outputs }),
  });
  expect(done.status, await done.text()).toBe(200);
}

/** The latest run's jobs at its latest attempt, by key: how each stands. */
const jobsNow = (w: World, runId?: number) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) => {
    const { sql } = state.storage;
    const id =
      runId ??
      sql.exec<{ id: number }>("SELECT MAX(run_id) AS id FROM ci_runs").one()
        .id;
    return Object.fromEntries(
      sql
        .exec<{
          key: string;
          id: number;
          status: string;
          conclusion: string | null;
          phase: string | null;
          needs: string;
        }>(
          "SELECT c.job_key AS key, c.check_id AS id, c.status, c.conclusion, p.phase, c.needs FROM ci_checks c " +
            "JOIN ci_runs r ON r.run_id = c.run_id AND r.attempt = c.attempt " +
            "LEFT JOIN ci_job_plans p ON p.job_id = c.check_id WHERE c.run_id = ? ORDER BY c.check_id",
          id,
        )
        .toArray()
        .map((r) => [r.key, r]),
    );
  });

/** A run, by its number in the order they were made (1-based), or the latest. */
const runNow = (w: World, nth?: number) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) => {
    const ids = state.storage.sql
      .exec<{ id: number }>("SELECT run_id AS id FROM ci_runs ORDER BY run_id")
      .toArray()
      .map((r) => r.id);
    const id = nth === undefined ? ids.at(-1) : ids[nth - 1];
    const run =
      id === undefined
        ? undefined
        : CiRunsSql.selectRun(state.storage.sql, w.repoId, id);
    if (run === undefined) throw new Error("no such run");
    return run;
  });

const withAccess = <T>(w: World, fn: (access: Repo.ContextAccess) => T) =>
  runInDurableObject(w.stub, (instance: RepoDomain) => {
    const context = instance.context;
    if (context === undefined) throw new Error("not constructed");
    return fn({ context, claims: undefined, iss: undefined });
  });

export type { Started, World };
export {
  forkPull,
  A,
  B,
  OWNER,
  ZERO,
  contextOf,
  drive,
  ends,
  eventTypes,
  jobsNow,
  person,
  personSeal,
  pushed,
  queued,
  registered,
  reportSeal,
  rows,
  runDue,
  runNow,
  says,
  sendCharges,
  step,
  withAccess,
  world,
};
