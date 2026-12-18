// What people do with runs: start one by hand, re-run, cancel, and approve one that waits.
import * as ActsSql from "../src/acts/acts-sql.ts";
import type * as Acts from "../src/acts/acts.ts";
import { actBy, actOf } from "./fixtures/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it, vi } from "vitest";
import * as CiControlOps from "../src/ci/ci-control-ops.ts";
import * as CiDispatchOps from "../src/ci/ci-dispatch-ops.ts";
import * as CiDispatchSql from "../src/ci/ci-dispatch-sql.ts";
import * as CiLogsOps from "../src/ci/ci-logs-ops.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSecretsOps from "../src/ci/ci-secrets-ops.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as DecisionsSql from "../src/decisions/decisions-sql.ts";
import * as RecordEvent from "../src/events/record.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import * as GitPropose from "../src/git/git-propose.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type { Answer as CanAnswer } from "../src/repo/can.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Refs from "../src/refs/refs.ts";
import { pathGate } from "../src/repo/path-gate.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  A,
  B,
  OWNER,
  type World,
  ZERO,
  drive,
  ends,
  eventTypes,
  jobsNow,
  person,
  personSeal,
  pushed,
  rows,
  runNow,
  says,
  step,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";
import { workflow } from "./fixtures/planner-fake.ts";
import { recorded } from "../src/repo/acting.ts";

/** can()'s answer for the owner writing: what run control is asked with. */
const ownerAnswer: CanAnswer = {
  role: "admin",
  inside: true,
  subject: {
    accountId: OWNER,
    ownerId: null,
    login: null,
    kind: "user",
    chain: [],
    app: null,
    via: null,
    viaApp: null,
  },
  pushes: true,
  withheld: [],
  bypass: null,
  skipped: [],
  act: actOf(OWNER, null, { role: "admin" }),
  teams: [],
  on: () => null,
  refs: [],
  paths: pathGate([]),
};

/** The status an op's HttpError carries, or "ok". */
const statusOf = (fn: () => unknown): number | "ok" => {
  try {
    fn();
    return "ok";
  } catch (e) {
    if (e instanceof HttpError) return e.status;
    throw e;
  }
};

/** The latest run's jobs, by key: how each stands. */
const jobsOf = async (w: World) =>
  Object.fromEntries(
    Object.entries(await jobsNow(w)).map(([key, j]) => [
      key,
      [j.status, j.conclusion],
    ]),
  );

/** Ask for a re-run of run `runId`: what it answers, or its error's status. */
const rerun = (
  w: World,
  runId: number,
  ask: CiControlOps.RerunAsk,
  now = Date.now(),
) =>
  withAccess(w, (a) => {
    try {
      return CiControlOps.rerun(a, ownerAnswer, runId, ask, now);
    } catch (e) {
      if (e instanceof HttpError) return e.status;
      throw e;
    }
  });

const THREE = workflow({
  jobs: { build: {}, test: { needs: ["build"] }, lint: {} },
});

describe("run control", () => {
  it("takes a workflow_dispatch at a branch or a tag, never a sha, and plans it like any", async () => {
    const w = await world();
    const T = "c".repeat(40);
    await withAccess(w, (a) => {
      a.context.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL), ('refs/tags/v1', ?, ?)",
        A,
        "d".repeat(40),
        T,
      );
    });
    const ask = (
      workflow: string,
      ref: string,
      inputs: { readonly [key: string]: string | number | boolean } = {},
    ) =>
      withAccess(w, (a) =>
        statusOf(() =>
          CiControlOps.workflowDispatch(
            a,
            ownerAnswer,
            { workflow, ref, inputs },
            Date.now(),
          ),
        ),
      );
    // A sha, a ref that names nothing, a ref outside branches and tags: 422. No such workflow: 404.
    expect(await ask("ci.yml", A)).toBe(422);
    expect(await ask("ci.yml", "nope")).toBe(422);
    expect(await ask("ci.yml", "refs/pull/1/head")).toBe(422);
    expect(await ask("ci.txt", "main")).toBe(404);
    expect(await ask("12345", "main")).toBe(404);
    const many = Object.fromEntries(
      Array.from({ length: 26 }, (_, i) => ["i" + String(i), "x"]),
    );
    expect(await ask("ci.yml", "main", many)).toBe(422);
    expect(await ask("ci.yml", "main", { big: "x".repeat(65_536) })).toBe(422);
    const taken = await withAccess(w, (a) =>
      CiControlOps.workflowDispatch(
        a,
        ownerAnswer,
        { workflow: "ci.yml", ref: "main", inputs: { who: "ann", loud: true } },
        Date.now(),
      ),
    );
    expect(taken).toMatchObject({
      workflow: ".github/workflows/ci.yml",
      ref: "refs/heads/main",
      sha: A,
    });
    // A tag by its short name: its peeled commit.
    const tag = await withAccess(w, (a) =>
      CiControlOps.workflowDispatch(
        a,
        ownerAnswer,
        { workflow: ".github/workflows/release.yaml", ref: "v1", inputs: {} },
        Date.now(),
      ),
    );
    expect(tag).toMatchObject({ ref: "refs/tags/v1", sha: T });
    // Its one workflow is planned, of all the commit's files, and waits.
    w.files = [
      workflow({}),
      workflow({ name: "Lint" }, ".github/workflows/lint.yml"),
    ];
    await step(w);
    const asked = w.planned.find((p) => "event" in p && p.event.sha === A);
    expect(asked).toMatchObject({
      files: [{ path: ".github/workflows/ci.yml" }],
      event: {
        event: "workflow_dispatch",
        sha: A,
        ref: "refs/heads/main",
        inputs: { who: "ann", loud: true },
      },
    });
  });

  it("re-runs a finished run's failed jobs as its next attempt, and what needs them, the rest carried over", async () => {
    const w = await world();
    w.files = [THREE];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    const { runId } = await runNow(w);
    const first = await jobsNow(w);
    const idOf = (key: string) => first[key]?.id ?? 0;
    // Still going: no re-run.
    expect(await rerun(w, runId, { kind: "all" })).toBe(409);
    await ends(w, idOf("build"), "failure");
    await ends(w, idOf("lint"));
    await drive(w);
    expect(await jobsOf(w)).toEqual({
      build: ["completed", "failure"],
      test: ["completed", "skipped"],
      lint: ["completed", "success"],
    });
    expect((await runNow(w)).conclusion).toBe("failure");
    // lint's log is stored, as its runner would.
    await withAccess(w, (a) =>
      CiRunsSql.setJobLog(a.context.sql, idOf("lint"), 1234, Date.now()),
    );

    const before = (await eventTypes(w)).length;
    expect(await rerun(w, runId, { kind: "failed" })).toMatchObject({
      runId,
      attempt: 2,
    });
    expect((await runNow(w)).dispatch?.state).toBe("pending");
    // One waits at a time.
    expect(await rerun(w, runId, { kind: "all" })).toBe(409);
    await step(w);
    expect(w.planned.at(-1)).toMatchObject({
      only: [".github/workflows/ci.yml"],
      event: { sha: A, actor: "acme" },
    });
    // The attempt is asked for, and its two jobs queued: lint, carried over, isn't.
    expect((await eventTypes(w)).slice(before)).toEqual([
      "runs.requested",
      "jobs.queued",
      "checks.created",
      "jobs.queued",
      "checks.created",
    ]);
    expect(await runNow(w)).toMatchObject({
      runId,
      attempt: 2,
      status: "queued",
      conclusion: null,
      dispatch: null,
    });
    expect(await jobsOf(w)).toEqual({
      build: ["queued", null],
      test: ["queued", null],
      lint: ["completed", "success"],
    });
    // lint, carried over, reads the log it stored the first time: the same key, nothing copied.
    const carried = (await jobsNow(w))["lint"]?.id ?? 0;
    expect(carried).not.toBe(idOf("lint"));
    expect(
      await withAccess(w, async (a) => {
        const plan = await CiLogsOps.downloadPlan(a, carried, Date.now());
        return [plan.key, plan.size];
      }),
    ).toEqual([CiLogsOps.logKey(w.repoId, idOf("lint")), 1234]);
    // The first attempt's jobs are over: nothing more is heard of them.
    expect(
      (await says(w, idOf("build"), { status: "in_progress" })).status,
    ).toBe(403);
    expect((await says(w, idOf("lint"), {}, "/log")).status).toBe(403);

    const started = w.started.length;
    await drive(w);
    expect(w.started.slice(started).map((j) => j.key)).toEqual(["build"]);
    const again = (await jobsNow(w))["build"]?.id ?? 0;
    expect(again).not.toBe(idOf("build"));
    await ends(w, again);
    await drive(w);
    await ends(w, (await jobsNow(w))["test"]?.id ?? 0);
    await drive(w);
    expect(await runNow(w)).toMatchObject({ conclusion: "success" });
    // Done, so it can be run again.
    expect(await rerun(w, runId, { kind: "all" })).toMatchObject({
      attempt: 3,
    });
  });

  it("re-runs nothing 30 days after the run was made, or while its workflow is off, as GitHub", async () => {
    const w = await world();
    w.files = [THREE];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    const { runId } = await runNow(w);
    for (const key of ["build", "lint", "test"]) {
      await ends(w, (await jobsNow(w))[key]?.id ?? 0);
      await drive(w);
    }
    const jobs = await jobsNow(w);
    const later = Date.now() + 31 * 24 * 60 * 60 * 1000;
    expect(await rerun(w, runId, { kind: "all" }, later)).toBe(403);
    const turn = (state: string) =>
      withAccess(w, (a) =>
        a.context.sql.exec(
          "UPDATE ci_workflows SET state = ? WHERE workflow_id = (SELECT workflow_id FROM ci_runs WHERE run_id = ?)",
          state,
          runId,
        ),
      );
    await turn("disabled_manually");
    expect(
      await rerun(w, runId, { kind: "job", jobId: jobs["test"]?.id ?? 0 }),
    ).toBe(422);
    await turn("active");
    expect(await rerun(w, runId, { kind: "all" })).toMatchObject({
      attempt: 2,
    });
  });

  it("re-runs one named job with every job that needs it, transitively, and carries the rest over", async () => {
    const w = await world();
    w.files = [
      workflow({
        jobs: {
          build: {},
          test: { needs: ["build"] },
          deploy: { needs: ["test"] },
          lint: {},
        },
      }),
    ];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    const { runId } = await runNow(w);
    for (const key of ["build", "lint", "test", "deploy"]) {
      await ends(w, (await jobsNow(w))[key]?.id ?? 0);
      await drive(w);
    }
    const jobs = await jobsNow(w);
    const started = w.started.length;
    expect(
      await rerun(w, runId, { kind: "job", jobId: jobs["build"]?.id ?? 0 }),
    ).toMatchObject({ attempt: 2 });
    await drive(w);
    // build runs first; test and deploy, which need it, wait for it; lint keeps its result.
    expect(await jobsOf(w)).toEqual({
      build: ["queued", null],
      test: ["queued", null],
      deploy: ["queued", null],
      lint: ["completed", "success"],
    });
    expect(w.started.slice(started).map((j) => j.key)).toEqual(["build"]);
  });

  it("re-runs one job and what needs it, and drops a re-run cancelled before it started", async () => {
    const w = await world();
    w.files = [THREE];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    const { runId } = await runNow(w);
    for (const key of ["build", "lint", "test"]) {
      await ends(w, (await jobsNow(w))[key]?.id ?? 0);
      await drive(w);
    }
    const jobs = await jobsNow(w);
    const cancel = () =>
      withAccess(w, (a) => CiControlOps.cancel(a, runId, Date.now(), null));
    expect(
      await withAccess(w, (a) =>
        statusOf(() => CiControlOps.cancel(a, runId, Date.now(), null)),
      ),
    ).toBe(409);
    expect(
      await rerun(w, runId, { kind: "job", jobId: jobs["build"]?.id ?? 0 }),
    ).toMatchObject({ attempt: 2 });
    expect(await cancel()).toMatchObject({ attempt: 1, dispatch: null });
    expect((await rows(w)).map((r) => r.state)).toEqual(["sent", "cancelled"]);
    // A job of no run here, and a run with nothing failed.
    expect(await rerun(w, runId, { kind: "job", jobId: 999_999 })).toBe(404);
    expect(await rerun(w, runId, { kind: "failed" })).toBe(422);
    // Asked again: only test runs, its need carried over.
    await rerun(w, runId, { kind: "job", jobId: jobs["test"]?.id ?? 0 });
    const started = w.started.length;
    await drive(w);
    expect(await jobsOf(w)).toEqual({
      build: ["completed", "success"],
      test: ["queued", null],
      lint: ["completed", "success"],
    });
    expect(w.started.slice(started).map((j) => j.key)).toEqual(["test"]);
    expect(w.started.at(-1)?.needs).toMatchObject({
      build: { result: "success" },
    });
  });

  it("re-runs the whole workflow after one that couldn't start", async () => {
    const w = await world();
    w.files = [workflow({ error: "jobs.x: no steps" })];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    const { runId } = await runNow(w);
    expect(await jobsOf(w)).toEqual({
      "(workflow)": ["completed", "failure"],
    });
    // It plans now, as when githost has learned what it couldn't read.
    w.files = [THREE];
    await rerun(w, runId, { kind: "failed" });
    await drive(w);
    expect(w.started.map((j) => j.key).toSorted()).toEqual(["build", "lint"]);
    expect(await jobsOf(w)).toEqual({
      build: ["queued", null],
      test: ["queued", null],
      lint: ["queued", null],
    });
  });
});

describe("runs of code that isn't the repository's own", () => {
  const STRANGER: Repo.Actor = { accountId: 77, ownerId: null };
  const WRITER: Repo.Actor = { accountId: 78, ownerId: null };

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

  const acting = (actor: Repo.Actor): Issues.Acting =>
    recorded({
      actor,
      role: "write",
      relation: "collaborator",
      act: actBy(actor),
    });

  const WRITES = workflow({
    jobs: {
      build: { permissions: { contents: "write" }, secrets: ["TOKEN"] },
    },
  });

  const withSecret = (w: World) =>
    withAccess(w, async ({ context }) =>
      CiSecretsOps.putSecret(
        context,
        "token",
        await CiSecretsOps.sealedFor(context, "s3cr3t"),
        1,
      ),
    );

  /** The decisions that ask for run `runId`'s approval. */
  const asksOf = (w: World, runId: number) =>
    withAccess(w, (a) =>
      DecisionsSql.selectOpen(a.context.sql, runId, {
        kinds: ["run_approval"],
      }),
    );
  const approve = (w: World, runId: number, actor: Repo.Actor) =>
    withAccess(w, (a) =>
      CiControlOps.approve(a, acting(actor), runId, Date.now()),
    );
  /** What the one job started last may do, and the secrets it has. */
  const handed = (w: World) =>
    withAccess(w, (a) => {
      const job = w.started.at(-1);
      if (job === undefined) throw new Error("nothing started");
      return {
        perms: CiRunsSql.selectJobPerms(a.context.sql, job.jobId),
        secrets: job.secrets,
      };
    });
  const READ_ONLY = { perms: { contents: "read" }, secrets: {} };

  it("holds a non-writer's run for approval, which the author can't give and a writer's starts read-only", async () => {
    const w = await world();
    w.files = [WRITES];
    await withSecret(w);
    w.roles.set(STRANGER.accountId, null);
    await forkPull(w, STRANGER);
    // Registered, and held: nothing to start.
    const { runId } = await runNow(w);
    expect(await runNow(w)).toMatchObject({
      status: "completed",
      conclusion: "action_required",
    });
    expect(w.started).toEqual([]);
    expect(await jobsOf(w)).toEqual({
      [CiDispatchOps.APPROVAL_JOB]: ["completed", "action_required"],
    });
    // The owner is asked.
    expect((await asksOf(w, runId)).map((d) => d.holder)).toEqual([OWNER]);
    // A re-run isn't the way in, and the author can't approve their own run.
    expect(await rerun(w, runId, { kind: "all" })).toBe(409);
    await expect(approve(w, runId, STRANGER)).rejects.toMatchObject({
      status: 403,
    });

    // The owner approves: recorded, the decision settled, and the next attempt asked for.
    expect(await approve(w, runId, person)).toMatchObject({
      runId,
      attempt: 2,
    });
    expect(await eventTypes(w)).toEqual(["runs.requested", "runs.approved"]);
    expect(await runNow(w)).toMatchObject({ approved: { by: person } });
    expect(await asksOf(w, runId)).toEqual([]);
    await expect(approve(w, runId, person)).rejects.toMatchObject({
      status: 409,
    });
    await drive(w);
    expect(await runNow(w)).toMatchObject({ runId, attempt: 2 });
    expect(await handed(w)).toEqual(READ_ONLY);
    // The stand-in no longer stands for the commit: its newest checks are the run's jobs.
    const newest = await withAccess(w, (a) =>
      a.context.sql
        .exec<{ name: string; attempt: number }>(
          "SELECT c.name, c.attempt FROM ci_check_latest l JOIN ci_checks c ON c.check_id = l.check_id " +
            "WHERE c.run_id = ? ORDER BY c.name",
          runId,
        )
        .toArray(),
    );
    expect(newest.length).toBeGreaterThan(0);
    expect(newest.every((c) => c.attempt === 2)).toBe(true);
    expect(newest.map((c) => c.name)).not.toContain("Approval required");
  });

  it("lets only someone who can write the whole repository approve a held run", async () => {
    const w = await world();
    w.roles.set(STRANGER.accountId, null);
    w.roles.set(WRITER.accountId, "write");
    w.limited.add(WRITER.accountId);
    await forkPull(w, STRANGER);
    const { runId } = await runNow(w);
    const ask = async (accountId: number): Promise<Response> =>
      w.stub.fetch("https://repo/ci/runs/" + String(runId) + "/approve", {
        method: "POST",
        headers: { authorization: "Bearer " + (await personSeal(accountId)) },
      });
    const limited = await ask(WRITER.accountId);
    expect(limited.status).toBe(403);
    expect(await limited.text()).toContain("can write the whole repository");
    const approved = await ask(OWNER);
    expect(approved.status, await approved.clone().text()).toBe(201);
  });

  /** A token that may push, but not change workflows. */
  const PUSHES: Acts.Credential = {
    kind: "token",
    id: "t-1",
    scopes: { contents: "write" },
    refs: [],
    paths: [],
  };
  const OLD = workflow({ jobs: { build: { secrets: ["TOKEN"] } } });
  const WHOLE = {
    perms: { contents: "write" },
    secrets: { TOKEN: "s3cr3t" },
  };
  const NOT_MAINS =
    "Its workflow file isn't the default branch's, and whoever pushed the commit may not change workflows";
  /** Main at A, with WRITES as its workflow file, put there by the owner. */
  const main = async (w: World): Promise<void> => {
    w.files = [WRITES];
    await withSecret(w);
    await withAccess(w, (a) => {
      a.context.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        A,
      );
    });
  };

  it("gives a push its secrets when its workflow file is the default branch's, or its pusher could change it; else runs it without them and says so", async () => {
    const w = await world();
    await main(w);
    // The same file as main's, by a token that may not change workflows.
    await pushed(w, "refs/heads/same", ZERO, B, WRITER, PUSHES);
    await drive(w);
    expect(await handed(w)).toEqual(WHOLE);
    expect((await runNow(w)).noSecrets).toBeNull();

    // Another file, by the same token: nothing is refused and nothing waits.
    const C = "c".repeat(40);
    w.filesAt.set(C, [OLD]);
    await pushed(w, "refs/heads/old", ZERO, C, WRITER, PUSHES);
    await drive(w);
    expect(w.started).toHaveLength(2);
    expect(await handed(w)).toEqual(READ_ONLY);
    expect((await runNow(w)).noSecrets).toBe(NOT_MAINS);
    expect(await asksOf(w, (await runNow(w)).runId)).toEqual([]);

    // The same commit, pushed by someone who could have written that file.
    await pushed(w, "refs/heads/theirs", ZERO, C, WRITER);
    await drive(w);
    expect(await handed(w)).toMatchObject({ secrets: { TOKEN: "s3cr3t" } });
    expect((await runNow(w)).noSecrets).toBeNull();
  });

  it("isn't fooled by two commits: one that changes the workflow, then a branch pushed from it", async () => {
    const w = await world();
    await main(w);
    // The owner's push to main held two commits: the first changed the workflow, the second put it
    // back. Nobody ran the first, and a token that may not change workflows starts a branch at it.
    const MIDDLE = "d".repeat(40);
    w.filesAt.set(MIDDLE, [OLD]);
    await pushed(w, "refs/heads/branch", ZERO, MIDDLE, WRITER, PUSHES);
    await drive(w);
    expect(await handed(w)).toEqual(READ_ONLY);
    expect((await runNow(w)).noSecrets).toBe(NOT_MAINS);
    // Its next commit leaves that workflow as it found it, and has no secrets either.
    const ON_TOP = "e".repeat(40);
    w.filesAt.set(ON_TOP, [OLD]);
    await pushed(w, "refs/heads/branch", MIDDLE, ON_TOP, WRITER, PUSHES);
    await drive(w);
    expect(await handed(w)).toEqual(READ_ONLY);
  });

  it("asks who pushed the commit, not who starts the run: by hand, or again", async () => {
    const w = await world();
    await main(w);
    w.filesAt.set(B, [OLD]);
    await withAccess(w, (a) => {
      a.context.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/topic', ?, NULL)",
        B,
      );
    });
    await pushed(w, "refs/heads/topic", ZERO, B, WRITER, PUSHES);
    await drive(w);
    const { runId } = await runNow(w);
    await ends(w, w.started[0]?.jobId ?? 0);
    expect(await rerun(w, runId, { kind: "all" })).toMatchObject({
      attempt: 2,
    });
    await drive(w);
    expect(await handed(w)).toEqual(READ_ONLY);
    await withAccess(w, (a) =>
      CiControlOps.workflowDispatch(
        a,
        ownerAnswer,
        { workflow: "ci.yml", ref: "topic", inputs: {} },
        Date.now(),
      ),
    );
    await drive(w);
    expect(w.started).toHaveLength(3);
    expect(await handed(w)).toEqual(READ_ONLY);
    // The file is main's since: run again, it has them.
    w.files = [OLD];
    await ends(w, w.started[1]?.jobId ?? 0);
    await rerun(w, runId, { kind: "all" });
    await drive(w);
    expect(await handed(w)).toMatchObject({ secrets: { TOKEN: "s3cr3t" } });
  });

  it("gives a proposal no secrets when it changes something its author may not", async () => {
    const inDocs: Partial<Acts.Def> = {
      credential: {
        ...PUSHES,
        paths: [{ source: "a grant", paths: ["docs/"] }],
      },
    };
    const proposed = async (
      changed: readonly string[] | null,
      over: Partial<Acts.Def>,
    ) => {
      const w = await world();
      await main(w);
      w.changed = changed;
      await forkPull(w, WRITER, over, true);
      const run = await runNow(w);
      return [run.noSecrets, (await handed(w)).secrets];
    };
    const OUTSIDE = "This proposal changes files whoever pushed it may not";
    // Jobs run the repository's code as much as its workflow files.
    expect(await proposed(["docs/a.md", "package.json"], inDocs)).toEqual([
      OUTSIDE,
      {},
    ]);
    expect(await proposed(null, inDocs)).toEqual([OUTSIDE, {}]);
    const SECRETS = [null, { TOKEN: "s3cr3t" }];
    expect(await proposed(["docs/a.md"], inDocs)).toEqual(SECRETS);
    // A workflow file that came to be main's is no change of theirs.
    expect(
      await proposed(["docs/a.md", ".github/workflows/ci.yml"], inDocs),
    ).toEqual(SECRETS);
    expect(await proposed(["package.json"], {})).toEqual(SECRETS);
  });

  const CI_FILE = ".github/workflows/ci.yml";
  const ON_TOP_OF = "c".repeat(40);
  const after = async (
    over: Partial<Acts.Def>,
    files: NonNullable<World["files"]>,
    changed: readonly string[],
    addsToHead: boolean,
  ) => {
    const w = await world();
    await main(w);
    w.changed = changed;
    w.filesAt.set(B, files);
    w.filesAt.set(ON_TOP_OF, files);
    await forkPull(w, WRITER, over, true);
    await withAccess(w, (a) => {
      const { number } = a.context.sql
        .exec<{ number: number }>("SELECT number FROM pulls")
        .one();
      GitPropose.moveProposal(
        a,
        recorded({
          actor: person,
          role: "admin",
          relation: "owner",
          act: actOf(OWNER, null, { role: "admin" }),
        }),
        { number, head: ON_TOP_OF, pastPaths: false, addsToHead },
        Date.now(),
      );
    });
    await drive(w);
    expect(w.started).toHaveLength(2);
    const run = await runNow(w);
    return [run.noSecrets, (await handed(w)).secrets];
  };

  // What a proposal holds, who opened it, whether githost made its new head for an administrator (or
  // they pushed it), and whether that head's run has the secrets.
  const held: Partial<Acts.Def> = { credential: PUSHES };
  const inDocs: Partial<Acts.Def> = {
    credential: { ...PUSHES, paths: [{ source: "a grant", paths: ["docs/"] }] },
  };
  const byJob: Partial<Acts.Def> = {
    credential: {
      ...PUSHES,
      kind: "job",
      scopes: { contents: "write", workflows: "write" },
    },
  };
  const PAST = "This proposal changes files whoever pushed it may not";
  const HAS = [null, { TOKEN: "s3cr3t" }];
  it.each([
    [
      "a workflow its author may not change",
      held,
      OLD,
      CI_FILE,
      true,
      [NOT_MAINS, {}],
    ],
    ["a workflow a job changed", byJob, OLD, CI_FILE, true, [NOT_MAINS, {}]],
    [
      "a script outside its author's folders",
      inDocs,
      WRITES,
      "build.sh",
      true,
      [PAST, {}],
    ],
    ["only what its author may change", inDocs, WRITES, "docs/a.md", true, HAS],
    ["a workflow its author may change", {}, OLD, CI_FILE, true, HAS],
    ["a head an administrator pushed whole", held, OLD, CI_FILE, false, HAS],
  ])(
    "judges a commit githost makes on a proposal by its head too: %s",
    async (_, over, file, changed, addsToHead, expected) => {
      expect(await after(over, [file], [changed], addsToHead)).toEqual(
        expected,
      );
    },
  );

  it("gives a commit githost makes on a branch no secrets its head's run wouldn't have, however many it makes", async () => {
    const C = "c".repeat(40);
    const D = "d".repeat(40);
    const E = "e".repeat(40);
    const w = await world();
    await main(w);
    for (const oid of [B, C, D, E]) w.filesAt.set(oid, [OLD]);
    const makes = async (
      ref: string,
      old: string,
      oid: string,
      write: Pick<Refs.Write, "addsToHead">,
    ) => {
      await withAccess(w, (a) =>
        a.context.storage.transactionSync(() =>
          RefsOps.apply(
            a,
            [{ name: ref, old, new: oid }],
            {
              act: actOf(OWNER, null, { role: "admin" }),
              reason: "push",
              session: null,
              ...write,
            },
            Date.now(),
            true,
          ),
        ),
      );
      const by = await withAccess(w, (a) =>
        RefsSql.selectPushAct(a.context.sql, ref, oid),
      );
      return [by?.accountId, by?.credential.scopes?.["workflows"] ?? null];
    };
    const topic = "refs/heads/topic";
    await withAccess(w, (a) =>
      a.context.storage.transactionSync(() =>
        RefsOps.apply(
          a,
          [{ name: topic, old: ZERO, new: B }],
          {
            act: actBy(WRITER, { credential: PUSHES }),
            reason: "push",
            session: null,
          },
          Date.now(),
          true,
        ),
      ),
    );
    const secretsAt = async (sha: string) => {
      await withAccess(w, (a) => {
        CiDispatchSql.insert(
          a.context.sql,
          {
            dispatchId: crypto.randomUUID(),
            eventId: null,
            body: {
              event: "workflow_dispatch",
              sha,
              ref: topic,
              inputs: {},
              workflow: ".github/workflows/ci.yml",
            },
            actorId: OWNER,
            actorOwnerId: null,
            act: ActsSql.put(a.context.sql, ownerAnswer.act),
          },
          Date.now(),
          Date.now(),
        );
        CiDispatchOps.arm(a.context.sql, Date.now());
      });
      await drive(w);
      return [(await runNow(w)).noSecrets, (await handed(w)).secrets];
    };
    // The owner's act, held to what the writer's token left out; and so the next on top of it.
    expect(await makes(topic, B, C, { addsToHead: true })).toEqual([
      OWNER,
      null,
    ]);
    expect(await secretsAt(C)).toEqual([NOT_MAINS, {}]);
    expect(await makes(topic, C, D, { addsToHead: true })).toEqual([
      OWNER,
      null,
    ]);
    expect(await secretsAt(D)).toEqual([NOT_MAINS, {}]);
    // A push is the owner's to vouch for, and so is what githost adds to it.
    await makes(topic, D, E, {});
    expect(await secretsAt(E)).toEqual([null, { TOKEN: "s3cr3t" }]);
    await makes(topic, E, C, { addsToHead: true });
    expect(await secretsAt(C)).toEqual([null, { TOKEN: "s3cr3t" }]);
    // The default branch's head is the repository's own: nothing is held there.
    expect(
      await withAccess(w, (a) => {
        const act = ownerAnswer.act;
        a.context.storage.transactionSync(() =>
          RefsOps.apply(
            a,
            [{ name: "refs/heads/main", old: A, new: D }],
            { act, reason: "push", session: null, addsToHead: true },
            Date.now(),
            true,
          ),
        );
        return RefsSql.selectPushAct(a.context.sql, "refs/heads/main", D)
          ?.credential.scopes;
      }),
    ).toEqual(ownerAnswer.act.credential.scopes);
  });

  it("runs a writer's fork at once, still read-only, and asks no one", async () => {
    const w = await world();
    w.files = [WRITES];
    await withSecret(w);
    w.roles.set(WRITER.accountId, "write");
    await forkPull(w, WRITER);
    expect(await handed(w)).toEqual(READ_ONLY);
    expect(await asksOf(w, (await runNow(w)).runId)).toEqual([]);
  });

  it("holds a writing agent's fork run when a link of its chain can't write here", async () => {
    const w = await world();
    const agent: Repo.Actor = { accountId: 79, ownerId: WRITER.accountId };
    w.roles.set(agent.accountId, "write");
    w.roles.set(STRANGER.accountId, null);
    await forkPull(w, agent, {
      chain: [agent.accountId, STRANGER.accountId],
    });
    // Held, as a stranger's would be: the agent writes here, its chain doesn't.
    expect((await runNow(w)).conclusion).toBe("action_required");
    expect(w.started).toEqual([]);
  });

  it("holds an agent's fork run when its grant, then or now, leaves writing here out", async () => {
    const w = await world();
    const agent: Repo.Actor = { accountId: 80, ownerId: WRITER.accountId };
    w.roles.set(agent.accountId, "write");
    const held = async (over: Partial<Acts.Def> = {}): Promise<boolean> => {
      await forkPull(w, agent, { chain: [agent.accountId], ...over });
      return (await runNow(w)).conclusion === "action_required";
    };
    expect(await held()).toBe(false);
    expect(
      await held({
        credential: { ...PUSHES, scopes: { contents: "read" } },
      }),
    ).toBe(true);
    w.roles.set(agent.accountId, "read");
    expect(await held()).toBe(true);
  });

  it("gives the planner the variables as they stand and no secret", async () => {
    const w = await world();
    w.files = [WRITES];
    await withSecret(w);
    await withAccess(w, ({ context }) => {
      CiSecretsOps.putVariable(
        context,
        undefined,
        { name: "region", value: "eu" },
        1,
      );
    });
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    expect(w.planned[0]).toMatchObject({ event: { vars: { REGION: "eu" } } });
    expect(JSON.stringify(w.planned)).not.toContain("s3cr3t");
    expect(w.started[0]).toMatchObject({
      vars: { REGION: "eu" },
      secrets: { TOKEN: "s3cr3t" },
    });
    // Nor is one in any message the Repo queued for itself.
    await withAccess(w, ({ context }) => {
      for (const r of context.sql
        .exec<{ payload: string }>("SELECT payload FROM actor_queue")
        .toArray())
        expect(r.payload).not.toContain("s3cr3t");
    });
  });
});

describe("a job and the agent that set its run going", () => {
  const AGENT = 2 ** 40 + 7;
  const agent = { accountId: AGENT, ownerId: person.accountId };
  const why = (w: World) =>
    withAccess(w, ({ context }) =>
      Promise.resolve(
        context.sql
          .exec<{ title: string; message: string }>(
            "SELECT title, message FROM ci_annotations",
          )
          .toArray(),
      ),
    );
  /** Each job's check run as GitHub's readers see it: when it started, and what it says. */
  const shown = (w: World) =>
    withAccess(w, ({ context }) =>
      Promise.resolve(
        context.sql
          .exec<{
            key: string;
            startedAt: number | null;
            completedAt: number | null;
            title: string | null;
            summary: string | null;
          }>(
            "SELECT job_key AS key, started_at AS startedAt, completed_at AS completedAt, " +
              "output_title AS title, output_summary AS summary FROM ci_checks ORDER BY check_id",
          )
          .toArray(),
      ),
    );
  /** An agent's push, whose second job waits for the first, with both reading a secret. */
  async function agentPushed(): Promise<World> {
    const w = await world();
    w.files = [
      workflow({
        jobs: {
          build: { secrets: ["ONE"] },
          deploy: { needs: ["build"], secrets: ["ONE"] },
        },
      }),
    ];
    await withAccess(w, async ({ context }) => {
      await CiSecretsOps.putSecret(
        context,
        "ONE",
        await CiSecretsOps.sealedFor(context, "first"),
        1,
      );
    });
    await pushed(w, "refs/heads/main", ZERO, A, agent);
    return w;
  }

  it("is cancelled before it has a secret, saying who stopped the agent, and runs when a person re-runs it", async () => {
    const w = await agentPushed();
    w.homes.set(AGENT, { stopped: { at: Date.now(), by: "octo" } });
    await drive(w);
    expect(w.started).toEqual([]);
    expect(w.stopped).toEqual([]);
    const run = await runNow(w);
    expect(run).toMatchObject({
      status: "completed",
      conclusion: "cancelled",
    });
    expect(await why(w)).toEqual([
      {
        title: "Not started",
        message: expect.stringMatching(
          /^octo stopped the agent that started this run at .*, so this job was cancelled before it was given any secrets\. Someone who may write here can re-run it\.$/,
        ) as string,
      },
    ]);
    // Its check run says so too, and never started: GitHub leaves started_at null for such a job.
    const [ended] = await shown(w);
    expect(ended).toMatchObject({ startedAt: null, title: "Not started" });
    expect(ended?.completedAt).not.toBeNull();
    expect(ended?.summary).toEqual(
      expect.stringMatching(
        /^octo stopped the agent .*before it was given any secrets\./,
      ) as string,
    );
    // A re-run is whoever's asked for it: the agent isn't asked about.
    const reads = w.homeReads.length;
    expect(await rerun(w, run.runId, { kind: "all" })).toMatchObject({
      runId: run.runId,
    });
    await drive(w);
    expect(w.started.map((j) => [j.key, j.secrets])).toEqual([
      ["build", { ONE: "first" }],
    ]);
    expect(w.homeReads).toHaveLength(reads);
  });

  it("ends a job its run's cancel stopped before it started with no start time, saying so", async () => {
    const w = await world();
    w.files = [THREE];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    const { runId } = await runNow(w);
    // test waits for build; cancelling the run ends it where it stands.
    expect((await jobsNow(w))["test"]?.status).toBe("queued");
    await withAccess(w, (a) => CiControlOps.cancel(a, runId, Date.now(), null));
    const test = (await shown(w)).find((j) => j.key === "test");
    expect(test).toMatchObject({
      startedAt: null,
      title: "Not started",
      summary: "This job was cancelled before it started, so none of it ran.",
    });
    expect(test?.completedAt).not.toBeNull();
    // The commit's roll-up still fails, as GitHub's, and says every failing check was canceled.
    const [state] = await withAccess(w, (a) =>
      CiSql.commitStates(a.context.sql, [A]),
    );
    expect(state).toMatchObject({ state: "failure" });
    expect(state?.failing).toBeGreaterThan(0);
    expect(state?.canceled).toBe(state?.failing);
    // And the run keeps who asked: here, no one's account.
    expect(await runNow(w)).toMatchObject({
      canceled: { kind: "asked", by: null },
    });
  });

  it("is cancelled when the agent is stopped between the run's jobs, and still when it has begun again since", async () => {
    for (const home of [
      { stopped: { at: Date.now(), by: "octo" } },
      { resumedAt: Date.now() + 60_000 },
    ]) {
      const w = await agentPushed();
      await drive(w);
      const build = w.started[0]?.jobId ?? 0;
      await says(w, build, { status: "in_progress" });
      w.homes.set(AGENT, home);
      // The build was done by then: its last report is that, and stands.
      const last = { status: "completed", conclusion: "success" };
      expect((await says(w, build, last)).status).toBe(200);
      expect((await jobsNow(w))["build"]?.conclusion).toBe("success");
      await drive(w);
      expect(w.started.map((j) => j.key)).toEqual(["build"]);
      expect((await jobsNow(w))["deploy"]).toMatchObject({
        status: "completed",
        conclusion: "cancelled",
        phase: "over",
      });
    }
  });

  it("ends, already running, at its next report after the stop, and its container is stopped without being given longer", async () => {
    const w = await agentPushed();
    await drive(w);
    const build = w.started[0]?.jobId ?? 0;
    const reported = async (): Promise<unknown> =>
      (await says(w, build, { status: "in_progress" })).json();
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: t0 });
    try {
      // A runner reports every 30 seconds (crates/runner, Config.heartbeat); the stop lands just after one.
      expect(await reported()).toEqual({ cancel: false });
      const stoppedAt = t0 + 1000;
      w.homes.set(AGENT, { stopped: { at: stoppedAt, by: "octo" } });
      vi.setSystemTime(t0 + 30_000);
      expect(await reported()).toEqual({ cancel: true });
      const [ended, next] = await shown(w);
      expect((ended?.completedAt ?? 0) - stoppedAt).toBeLessThanOrEqual(30_000);
      expect((await jobsNow(w))["build"]).toMatchObject({
        status: "completed",
        conclusion: "cancelled",
        phase: "stopping",
      });
      // At that same moment the pump is due: the container's stopped, and never asked to wind down.
      await drive(w);
      expect([w.stopped, w.cancelled]).toEqual([[build], []]);
      expect(await runNow(w)).toMatchObject({
        status: "completed",
        conclusion: "cancelled",
      });
      expect(next?.startedAt).toBeNull();
      expect(w.started.map((j) => j.key)).toEqual(["build"]);
      expect((await why(w))[0]).toEqual({
        title: "Stopped",
        message: expect.stringMatching(
          /^octo stopped the agent that started this run at .*, so this job was cancelled\. Someone who may write here can re-run it\.$/,
        ) as string,
      });
      // It's over: its runner's next report is refused, as any job's that isn't running.
      const late = await says(w, build, { status: "in_progress" });
      expect(late.status).toBe(403);
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes on for 5 minutes while the agent's home doesn't answer, then ends saying that", async () => {
    const w = await agentPushed();
    await drive(w);
    const build = w.started[0]?.jobId ?? 0;
    const reported = async (): Promise<unknown> =>
      (await says(w, build, { status: "in_progress" })).json();
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: t0 });
    try {
      w.homes.set(AGENT, null);
      expect(await reported()).toEqual({ cancel: false });
      vi.setSystemTime(t0 + 4 * 60_000);
      expect(await reported()).toEqual({ cancel: false });
      // An answer in between starts the five minutes again.
      w.homes.delete(AGENT);
      expect(await reported()).toEqual({ cancel: false });
      w.homes.set(AGENT, null);
      vi.setSystemTime(t0 + 6 * 60_000);
      expect(await reported()).toEqual({ cancel: false });
      vi.setSystemTime(t0 + 11 * 60_000);
      expect(await reported()).toEqual({ cancel: true });
      expect((await why(w))[0]?.message).toMatch(
        /^For 5 minutes githost couldn't learn whether the agent that started this run was stopped, so this job was cancelled\./,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the end it reports itself, and a person's job is asked about nobody", async () => {
    const w = await agentPushed();
    await drive(w);
    const build = w.started[0]?.jobId ?? 0;
    w.homes.set(AGENT, { stopped: { at: Date.now(), by: "octo" } });
    const last = { status: "completed", conclusion: "success" };
    expect((await says(w, build, last)).status).toBe(200);
    expect((await jobsNow(w))["build"]?.conclusion).toBe("success");
    const mine = await world();
    mine.files = [workflow({ jobs: { build: {} } })];
    await pushed(mine, "refs/heads/main", ZERO, A);
    await drive(mine);
    const id = mine.started[0]?.jobId ?? 0;
    const said = await says(mine, id, { status: "in_progress" });
    expect(await said.json()).toEqual({ cancel: false });
    expect(mine.homeReads).toEqual([]);
  });

  it("goes on when the agent retired after it set the run going", async () => {
    const w = await agentPushed();
    w.homes.set(AGENT, {
      grant: {
        scopes: {},
        repos: [],
        refs: null,
        paths: null,
        expiresAt: null,
        makesRepos: false,
      },
      retiredAt: Date.now() + 60_000,
    });
    await drive(w);
    expect(w.started.map((j) => j.key)).toEqual(["build"]);
    const build = w.started[0]?.jobId ?? 0;
    const said = await says(w, build, { status: "in_progress" });
    expect(await said.json()).toEqual({ cancel: false });
  });

  it("waits while the agent's home doesn't answer, and fails after 6 hours with that as the reason", async () => {
    const w = await agentPushed();
    w.homes.set(AGENT, null);
    const t0 = Date.now();
    await drive(w, t0);
    expect(w.started).toEqual([]);
    expect((await jobsNow(w))["build"]).toMatchObject({
      status: "queued",
      phase: "starting",
    });
    await drive(w, t0 + 7 * 3600_000);
    expect(w.started).toEqual([]);
    expect((await why(w))[0]?.message).toMatch(
      /^githost couldn't get this job ready to start in 6 hours \(last: whether the agent that started this run may go on: /,
    );
    // One that answers in time starts as it would have.
    const late = await agentPushed();
    late.homes.set(AGENT, null);
    await drive(late, t0);
    late.homes.delete(AGENT);
    await drive(late, t0 + 60 * 60_000);
    expect(late.started.map((j) => j.key)).toEqual(["build"]);
  });
});
