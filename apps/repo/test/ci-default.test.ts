// The default branch's events: schedules, `issues` and `issue_comment` start the workflows of the
// default branch's last commit (ci-default-ops.ts), each as one dispatch naming the workflows it
// starts, which ci/dispatch plans with only those and the event's body; and a workflow can be
// disabled. Its files are real YAML, which ci-triggers.ts reads and the fake planner reads too.
import * as ActsSql from "../src/acts/acts-sql.ts";
import { actBy, actOf, byOf } from "./fixtures/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { AGENT_IDS, JOB_ID } from "@githost/directory/read";
import type * as Plan from "@githost/engine/plan";
import { describe, expect, it } from "vitest";
import * as CiControlOps from "../src/ci/ci-control-ops.ts";
import * as CiDefaultOps from "../src/ci/ci-default-ops.ts";
import type * as Dispatch from "../src/ci/ci-dispatch.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSecretsOps from "../src/ci/ci-secrets-ops.ts";
import * as CiTargetOps from "../src/ci/ci-target-ops.ts";
import type * as Events from "../src/events/events.ts";
import * as RecordEvent from "../src/events/record.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RecordSql from "../src/record/record-sql.ts";
import type { Answer as CanAnswer } from "../src/repo/can.ts";
import { pathGate } from "../src/repo/path-gate.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  A,
  B,
  OWNER,
  type World,
  drive,
  person,
  pushed,
  rows,
  step,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";
import { workflow } from "./fixtures/planner-fake.ts";
import { recorded } from "../src/repo/acting.ts";

const NIGHTLY = ".github/workflows/nightly.yml";
const TRIAGE = ".github/workflows/triage.yml";
const C = "c".repeat(40);

const nightly = (cron: string) =>
  "name: Nightly\non:\n  schedule:\n    - cron: '" + cron + "'\n";
const at = (iso: string): number => Date.parse(iso);
const byText = (x: string, y: string): number => x.localeCompare(y);
const who = (accountId: number): Repo.Actor => ({ accountId, ownerId: null });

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

/** A world whose default branch is at `A`, with `files`. */
async function withFiles(
  files: readonly { path: string; content: string }[],
): Promise<World> {
  const w = await world();
  w.files = files;
  await moveMain(w, A);
  return w;
}

/** `ref` at `oid` by `by`, and its line in the log, with no event. */
const setRef = (w: World, ref: string, oid: string, by: Repo.Actor | null) =>
  withAccess(w, (a) => {
    writeRef(a.context, ref, oid, by);
  });

function writeRef(
  { sql }: Repo.Context,
  ref: string,
  oid: string,
  by: Repo.Actor | null,
): void {
  sql.exec(
    "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid",
    ref,
    oid,
  );
  sql.exec(
    "INSERT INTO ref_log (ref, old, new, agent_id, agent_owner_id, act, at) VALUES (?, ?, ?, ?, ?, ?, 1)",
    ref,
    A,
    oid,
    by?.accountId ?? null,
    by?.ownerId ?? null,
    ActsSql.put(sql, actBy(by)),
  );
}

/** The default branch moved to `oid` by `by`, as a push does. */
async function moveMain(
  w: World,
  oid: string,
  by: Repo.Actor | null = person,
): Promise<void> {
  await setRef(w, "refs/heads/main", oid, by);
  await pushed(w, "refs/heads/main", A, oid, by);
}

/** Run the queued ci/learn, ci/trigger and ci/schedule due by `now`, as the alarm would; how many. */
async function drain(w: World, now: number): Promise<number> {
  return runInDurableObject(w.stub, async (instance: RepoDomain) => {
    const context = instance.context;
    if (context === undefined) throw new Error("not constructed");
    let n = 0;
    for (; n < 100; n++) {
      const row = context.sql
        .exec<{ payload: string }>(
          "DELETE FROM actor_queue WHERE messageId = (SELECT messageId FROM actor_queue " +
            "WHERE type IN ('ci/learn', 'ci/trigger', 'ci/schedule') AND scheduled <= ? ORDER BY scheduled, messageId LIMIT 1) RETURNING payload",
          now,
        )
        .toArray()[0];
      if (row === undefined) return n;
      const m = JSON.parse(row.payload) as CiDefaultOps.Message;
      if (m.type === "ci/learn")
        await CiDefaultOps.receiveLearn(context, m, now);
      else if (m.type === "ci/trigger")
        await CiDefaultOps.receiveTrigger(context, m, now);
      else CiDefaultOps.fireDue(context, m, now);
    }
    throw new Error("the queue never ran dry");
  });
}

interface Made {
  readonly event: string;
  readonly sha: string;
  readonly ref: string;
  readonly actor: number | null;
  readonly workflows: readonly string[];
  readonly title: string | undefined;
  readonly payload: { readonly [key: string]: unknown };
}

/** The dispatches these events made. */
const made = (w: World): Promise<Made[]> =>
  withAccess(w, (a) =>
    a.context.sql
      .exec<{ body: string; actor: number | null }>(
        "SELECT body, actor_id AS actor FROM ci_dispatches ORDER BY created_at, rowid",
      )
      .toArray()
      .flatMap((r) => {
        const b = JSON.parse(r.body) as Dispatch.Body;
        return b.payload === undefined
          ? []
          : [
              {
                event: b.event,
                sha: b.sha,
                ref: b.ref,
                actor: r.actor,
                workflows: b.workflows ?? [],
                title: b.headTitle,
                payload: b.payload,
              },
            ];
      }),
  );

/** What the planner was asked to start, in order. */
const starts = (w: World): Plan.Start[] =>
  w.planned.filter((p): p is Plan.Start => "files" in p);

/** Every run, and whether the kept count of all runs agrees. */
const allRuns = (w: World) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) => {
    const sql = state.storage.sql;
    const ids = sql
      .exec<{ runId: number }>(
        "SELECT run_id AS runId FROM ci_runs ORDER BY run_id",
      )
      .toArray();
    const counted =
      sql
        .exec<{ n: number }>(
          "SELECT n FROM ci_run_counts WHERE dim = '' AND value = ''",
        )
        .toArray()[0]?.n ?? 0;
    expect(counted).toBe(ids.length);
    return ids.map((r) => CiRunsSql.selectRun(sql, w.repoId, r.runId));
  });

/** What a run's annotations say. */
const why = (w: World, runId: number) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.sql
      .exec<{ message: string }>(
        "SELECT a.message FROM ci_annotations a JOIN ci_checks c ON c.check_id = a.check_id WHERE c.run_id = ?",
        runId,
      )
      .toArray()
      .map((r) => r.message),
  );

const nextRuns = (w: World) =>
  withAccess(w, (a) =>
    a.context.sql
      .exec<{ path: string; actor: number | null; next: number | null }>(
        "SELECT path, actor_id AS actor, next_at AS next FROM ci_schedules ORDER BY path, cron",
      )
      .toArray()
      .map((r) => ({
        ...r,
        next: r.next === null ? null : new Date(r.next).toISOString(),
      })),
  );

const stateOf = (w: World, path: string) =>
  withAccess(
    w,
    (a) => CiRunsSql.workflowAt(a.context.sql, w.repoId, path)?.state,
  );

const set = (w: World, path: string, enabled: boolean, now: number) =>
  withAccess(w, (a) =>
    CiControlOps.enableWorkflow(a, { workflow: path, enabled }, now),
  );

const acting = (accountId: number): Issues.Acting =>
  recorded({
    actor: { accountId, ownerId: null },
    relation: "none",
    role: "read",
    act: actOf(accountId, null, { role: "read" }),
  });

const open = (w: World, title: string, by = 77) =>
  withAccess(
    w,
    (a) =>
      IssuesOps.openIssue(
        a,
        acting(by),
        { create: { title }, mentions: [] },
        Date.now(),
      ).number,
  );

describe("the default branch's events", () => {
  it("starts them for an issue kept as a file, with the file as GitHub's issue", async () => {
    const w = await withFiles([
      {
        path: TRIAGE,
        content: "name: Triage\non:\n  issues:\n    types: [closed]",
      },
    ]);
    await drain(w, Date.now());
    const path = "issues/wrap.md";
    const number = await withAccess(w, (a) => {
      const { sql } = a.context;
      RecordSql.putFile(sql, "record_files", {
        path,
        project: "",
        kind: "issue",
        issue: null,
        title: "Wrap the header",
        front: JSON.stringify({ state: "done" }),
        state: "done",
        body: "# Wrap the header\n\nIt overflows.",
        body_truncated: 0,
        branch: null,
        diverged: 0,
        oid: null,
        added_sha: null,
        added_at: null,
        added_by: null,
        changed_sha: null,
        changed_at: null,
        changed_by: null,
        built_from: A,
        parent: null,
        parent_written: null,
        parent_rel: null,
        parent_top: null,
        changed_keys: null,
      });
      const n = IssuesSql.allocateNumber(sql, "file", path, Date.now());
      // As the record pass raises a push's close of it (record-events.ts), as its pusher's.
      RecordEvent.event(
        a.context,
        {
          type: "issues.closed",
          actor: { accountId: 77, ownerId: null },
          subject: { kind: "issue", id: String(n) },
          payload: {},
        },
        Date.now(),
        byOf(a.context.sql),
      );
      return n;
    });
    await drain(w, Date.now());
    expect(await made(w)).toMatchObject([
      {
        event: "issues",
        actor: 77,
        workflows: [TRIAGE],
        title: "Wrap the header",
        payload: {
          action: "closed",
          issue: { number, title: "Wrap the header", state: "closed" },
          sender: { login: "u77" },
        },
      },
    ]);
  });

  it("says which workflows nothing starts, as the default branch's files stand", async () => {
    const follow = ".github/workflows/follow.yml";
    const w = await withFiles([{ path: follow, content: "on: workflow_run" }]);
    const of = () =>
      withAccess(w, (a) =>
        CiRunsSql.workflowAt(a.context.sql, a.context.entity.repoId, follow),
      );
    await drain(w, Date.now());
    expect(await of()).toMatchObject({
      canStart: false,
      unsupportedEvents: ["workflow_run"],
    });
    w.files = [{ path: follow, content: "on: [push, workflow_run]" }];
    await moveMain(w, B);
    await drain(w, Date.now());
    expect(await of()).toMatchObject({
      canStart: true,
      unsupportedEvents: ["workflow_run"],
    });
    // Gone from the branch, there's nothing to say of it.
    w.files = [];
    await moveMain(w, A);
    await drain(w, Date.now());
    expect(await of()).toMatchObject({ canStart: true, unsupportedEvents: [] });
    // Where issues are kept as files, a change to one's file starts them too (record-events.ts).
    w.files = [{ path: follow, content: "on: [issues, push]" }];
    await moveMain(w, B);
    await drain(w, Date.now());
    expect(await of()).toMatchObject({ canStart: true, unsupportedEvents: [] });
    await withAccess(w, (a) =>
      RecordSql.putSummary(a.context.sql, true, null, 1, Date.now()),
    );
    expect(await of()).toMatchObject({ canStart: true, unsupportedEvents: [] });
  });

  it("runs a schedule at the default branch's last commit, as who last changed it, with one call a push and none to fire", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("30 2 * * *") },
    ]);
    const t0 = at("2031-03-01T00:00:00Z");
    await drain(w, t0);
    expect(w.engineCalls.map(([a]) => a)).toEqual(["workflows"]);
    expect(await nextRuns(w)).toEqual([
      { path: NIGHTLY, actor: OWNER, next: "2031-03-01T02:30:00.000Z" },
    ]);
    // Someone else's push that leaves the schedule alone leaves it theirs.
    await moveMain(w, B, { accountId: 78, ownerId: null });
    await drain(w, t0);
    expect((await nextRuns(w))[0]?.actor).toBe(OWNER);
    expect(await made(w)).toEqual([]);
    const calls = w.engineCalls.length;
    const fired = at("2031-03-01T02:30:10Z");
    await drain(w, fired);
    expect(await made(w)).toEqual([
      {
        event: "schedule",
        sha: B,
        ref: "refs/heads/main",
        actor: OWNER,
        workflows: [NIGHTLY],
        title: "Nightly",
        payload: { schedule: "30 2 * * *" },
      },
    ]);
    expect(w.engineCalls).toHaveLength(calls);
    // Planned with only that workflow and its part of `github.event`, its run the owner's, named for it.
    await drive(w, fired);
    expect(starts(w)).toMatchObject([
      {
        only: [NIGHTLY],
        event: {
          event: "schedule",
          sha: B,
          actor: "acme",
          payload: { schedule: "30 2 * * *" },
        },
      },
    ]);
    expect(
      (await allRuns(w)).map((r) => [
        r?.workflowPath,
        r?.event,
        r?.title,
        r?.actor.accountId,
        r?.headOid,
      ]),
    ).toEqual([[NIGHTLY, "schedule", "Nightly", OWNER, B]]);
    expect(w.started.map((j) => j.github["event"])).toEqual([
      { schedule: "30 2 * * *" },
    ]);
    // Asleep for a week: one late run, then the next on time.
    await drain(w, at("2031-03-08T12:00:00Z"));
    expect(await made(w)).toHaveLength(2);
    expect((await nextRuns(w))[0]?.next).toBe("2031-03-09T02:30:00.000Z");
    // One clock, however often it was set.
    expect(
      await withAccess(w, (a) =>
        a.context.sql
          .exec("SELECT 1 FROM actor_queue WHERE type = 'ci/schedule'")
          .toArray(),
      ),
    ).toHaveLength(1);
    // Changed, it's the changer's; gone from the file, it's gone.
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    await moveMain(w, A, { accountId: 78, ownerId: null });
    await drain(w, at("2031-03-08T12:00:00Z"));
    expect(await nextRuns(w)).toEqual([
      { path: NIGHTLY, actor: 78, next: "2031-03-09T04:00:00.000Z" },
    ]);
    w.files = [];
    await moveMain(w, B);
    await drain(w, at("2031-03-10T12:00:00Z"));
    expect(await nextRuns(w)).toEqual([]);
    expect(await made(w)).toHaveLength(2);
  });

  it("goes on running a retired agent's schedule, and stops a revoked one's", async () => {
    const agent = { accountId: AGENT_IDS + 9, ownerId: OWNER };
    const none = {
      scopes: {},
      repos: [],
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    };
    const t0 = at("2031-03-01T00:00:00Z");
    const fired = at("2031-03-01T02:30:10Z");
    for (const [home, runs] of [
      [{ grant: none, retiredAt: t0 + 1 }, 1],
      [{ grant: none }, 0],
    ] as const) {
      const w = await withFiles([]);
      await drain(w, t0);
      w.files = [{ path: NIGHTLY, content: nightly("30 2 * * *") }];
      await moveMain(w, B, agent);
      await drain(w, t0);
      w.homes.set(agent.accountId, home);
      await drain(w, fired);
      await drive(w, fired);
      expect((await allRuns(w)).map((r) => r?.event)).toEqual(["schedule"]);
      expect(w.started).toHaveLength(runs);
    }
  });

  it("gives each schedule to whoever pushed it, however many pushes wait to be read", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    // 77's schedule, then, before anything is read, 78's unrelated push, or a job's.
    for (const later of [who(78), null, who(JOB_ID)]) {
      const w = await withFiles([]);
      await drain(w, t0);
      w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
      await moveMain(w, B, who(77));
      await moveMain(w, C, later);
      await drain(w, t0);
      expect(await nextRuns(w)).toEqual([
        { path: NIGHTLY, actor: 77, next: "2031-03-01T04:00:00.000Z" },
      ]);
      expect(await allRuns(w)).toEqual([]);
    }
  });

  it("gives a schedule to its own pusher when another push lands while it's being read", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([]);
    await drain(w, t0);
    w.filesAt.set(B, [{ path: NIGHTLY, content: nightly("0 4 * * *") }]);
    w.filesAt.set(C, [
      { path: NIGHTLY, content: nightly("0 4 * * *") },
      { path: TRIAGE, content: nightly("0 5 * * *") },
    ]);
    await moveMain(w, B, who(77));
    w.onCode = (context) => writeRef(context, "refs/heads/main", C, who(78));
    await drain(w, t0);
    expect((await nextRuns(w)).map((s) => [s.path, s.actor])).toEqual([
      [NIGHTLY, 77],
      [TRIAGE, 78],
    ]);
  });

  it("reads one author's pushes in a row once, at the last", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([]);
    await drain(w, t0);
    const calls = w.engineCalls.length;
    for (const oid of [B, C, A, B]) await moveMain(w, oid, who(77));
    await moveMain(w, C, who(78));
    await drain(w, t0);
    expect(
      w.engineCalls
        .slice(calls)
        .map(([, p]) => (p as { readonly commit: string }).commit),
    ).toEqual([B, C]);
  });

  it("never runs a schedule a job pushed, says so once, and runs it when a person changes it", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    for (const job of [null, who(JOB_ID)]) {
      const w = await withFiles([]);
      await drain(w, t0);
      w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
      await moveMain(w, B, job);
      await drain(w, t0);
      const none = [{ path: NIGHTLY, actor: null, next: null }];
      expect(await nextRuns(w)).toEqual(none);
      const [run] = await allRuns(w);
      expect((await why(w, run?.runId ?? 0))[0]).toMatch(/a job pushed it/);
      // Not the next pusher's either, and turning it off and on doesn't start it.
      await moveMain(w, C, who(78));
      await drain(w, t0);
      await set(w, "nightly.yml", false, t0);
      await set(w, "nightly.yml", true, t0);
      await drain(w, at("2031-03-03T00:00:00Z"));
      expect(await nextRuns(w)).toEqual(none);
      expect(await made(w)).toEqual([]);
      expect(await allRuns(w)).toHaveLength(1);
      w.files = [{ path: NIGHTLY, content: nightly("0 5 * * *") }];
      await moveMain(w, A, who(78));
      await drain(w, at("2031-03-03T00:00:00Z"));
      expect(await nextRuns(w)).toEqual([
        { path: NIGHTLY, actor: 78, next: "2031-03-03T05:00:00.000Z" },
      ]);
    }
  });

  it("gives another default branch's schedules to who chose it, and later ones to their pushers", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
    ]);
    await drain(w, t0);
    w.filesAt.set(B, [{ path: TRIAGE, content: nightly("0 5 * * *") }]);
    await setRef(w, "refs/heads/dev", B, who(77));
    await runInDurableObject(w.stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      context.entity = { ...context.entity, defaultBranch: "dev" };
      context.storage.transactionSync(() =>
        RecordEvent.event(
          context,
          {
            type: "repo.edited",
            actor: who(78),
            subject: { kind: "repo", id: String(w.repoId) },
            payload: { defaultBranchFrom: "main" },
          },
          t0,
          byOf(context.sql, "writer", who(78)),
        ),
      );
    });
    // Pushed after the switch, before the read: still its pusher's.
    w.filesAt.set(C, [
      { path: TRIAGE, content: nightly("0 5 * * *") },
      { path: NIGHTLY, content: nightly("0 6 * * *") },
    ]);
    await setRef(w, "refs/heads/dev", C, who(79));
    await pushed(w, "refs/heads/dev", B, C, who(79));
    await drain(w, t0);
    expect((await nextRuns(w)).map((s) => [s.path, s.actor])).toEqual([
      [NIGHTLY, 79],
      [TRIAGE, 78],
    ]);
  });

  it("reads a long history it never read only as it stands, as the owner's", async () => {
    const w = await world();
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    for (let i = 0; i < 51; i++)
      await setRef(w, "refs/heads/main", A, who(77 + (i % 2)));
    const calls = w.engineCalls.length;
    await open(w, "It breaks");
    await drain(w, Date.now());
    expect(w.engineCalls).toHaveLength(calls + 1);
    expect((await nextRuns(w))[0]?.actor).toBe(OWNER);
  });

  it("goes on past a push it can't read for 6 hours, its schedules nobody's", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([]);
    await drain(w, t0);
    w.files = null;
    await moveMain(w, B, who(77));
    await moveMain(w, C, who(78));
    for (let m = 0; m <= 366; m += 5) await drain(w, t0 + m * 60_000);
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    await drain(w, t0 + 7 * 3600_000);
    expect(await nextRuns(w)).toEqual([
      { path: NIGHTLY, actor: null, next: null },
    ]);
  });

  it("fails a run whose account is gone after a few tries, saying so, and plans nothing", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
    ]);
    w.gone.add(OWNER + 1);
    await withAccess(w, (a) => a.context.sql.exec("DELETE FROM ci_dispatches"));
    await pushed(w, "refs/heads/x", A, B, who(OWNER + 1));
    const t0 = Date.now();
    for (let i = 0; i < 4; i++) await step(w, t0 + i * 10 * 60_000);
    expect(await rows(w)).toMatchObject([
      { state: "failed", error: "The account it would run as doesn't exist" },
    ]);
    expect(starts(w)).toEqual([]);
    expect(await allRuns(w)).toEqual([]);
  });

  it("keeps sooner and later schedules on one clock, each with its own cron", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
      { path: TRIAGE, content: nightly("*/30 * * * *") },
    ]);
    await drain(w, at("2031-03-01T03:00:30Z"));
    for (let m = 1; m <= 180; m++)
      await drain(w, at("2031-03-01T03:00:30Z") + m * 60_000);
    const ran = (await made(w)).map((d) => d.workflows[0]);
    expect(ran.filter((p) => p === TRIAGE)).toHaveLength(6);
    expect(ran.filter((p) => p === NIGHTLY)).toHaveLength(1);
    expect((await made(w)).map((d) => d.payload["schedule"])).toEqual(
      ran.map((p) => (p === TRIAGE ? "*/30 * * * *" : "0 4 * * *")),
    );
  });

  it("shows a schedule it can't read as a failed run that says why, once a commit", async () => {
    const w = await withFiles([{ path: NIGHTLY, content: nightly("@daily") }]);
    await drain(w, Date.now());
    await drain(w, Date.now());
    const [run, ...rest] = await allRuns(w);
    expect(rest).toEqual([]);
    expect(run).toMatchObject({ conclusion: "failure", headOid: A });
    expect((await why(w, run?.runId ?? 0))[0]).toMatch(
      /nightly\.yml: on\.schedule: .*@daily/s,
    );
  });

  it("tries the read again when the engine fails, and then has the schedule", async () => {
    const w = await withFiles([]);
    w.files = null;
    const t0 = at("2031-03-01T00:00:00Z");
    await withAccess(w, (a) =>
      a.context.sql.exec("UPDATE actor_queue SET scheduled = ?", t0),
    );
    await drain(w, t0);
    expect(await nextRuns(w)).toEqual([]);
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    expect(await drain(w, t0 + 14_000)).toBe(0);
    await drain(w, t0 + 15_000);
    expect(await nextRuns(w)).toHaveLength(1);
  });

  it("starts the workflows that listen for an issue's or a comment's event, with GitHub's body", async () => {
    const ALL = ".github/workflows/all.yml";
    const TALK = ".github/workflows/talk.yml";
    const w = await withFiles([
      {
        path: TRIAGE,
        content: "name: Triage\non:\n  issues:\n    types: [opened]",
      },
      { path: ALL, content: "on: [issues]" },
      { path: TALK, content: "on: issue_comment" },
      { path: ".github/workflows/ci.yml", content: "on: push" },
    ]);
    await drain(w, Date.now());
    const calls = w.engineCalls.length;
    const number = await open(w, "It breaks");
    await drain(w, Date.now());
    const [opened] = await made(w);
    expect(opened).toMatchObject({
      event: "issues",
      sha: A,
      ref: "refs/heads/main",
      actor: 77,
      workflows: [ALL, TRIAGE],
      title: "It breaks",
      payload: {
        action: "opened",
        issue: { number, title: "It breaks", user: { login: "u77" } },
        sender: { login: "u77" },
      },
    });
    await withAccess(w, (a) =>
      IssuesOps.commentOn(
        a,
        acting(78),
        { number, body: "Here too", mentions: [] },
        Date.now(),
      ),
    );
    await drain(w, Date.now());
    expect((await made(w))[1]).toMatchObject({
      event: "issue_comment",
      actor: 78,
      workflows: [TALK],
      payload: { action: "created", comment: { body: "Here too" } },
    });
    // Nothing read again: what they listen for is known.
    expect(w.engineCalls).toHaveLength(calls);
    // Opened by a job: nothing, as on GitHub.
    await open(w, "From a job", JOB_ID);
    await drain(w, Date.now());
    expect(await made(w)).toHaveLength(2);

    // Planned with only those, and the body, which their jobs have as `github.event`.
    await drive(w);
    const asked = starts(w).filter((s) => s.event.event !== "push");
    expect(asked).toMatchObject([
      {
        only: [ALL, TRIAGE],
        event: { event: "issues", actor: "u77", payload: { action: "opened" } },
      },
      {
        only: [TALK],
        event: {
          event: "issue_comment",
          actor: "u78",
          payload: { action: "created" },
        },
      },
    ]);
    expect(asked.map((s) => s.files.map((f) => f.path).sort(byText))).toEqual([
      [ALL, TRIAGE],
      [TALK],
    ]);
    const runs = (await allRuns(w)).filter((r) => r?.event !== "push");
    expect(
      runs
        .map((r) => [r?.workflowPath, r?.event, r?.title, r?.actor.accountId])
        .sort((x, y) => byText(String(x[0]), String(y[0]))),
    ).toEqual([
      [ALL, "issues", "It breaks", 77],
      [TALK, "issue_comment", "It breaks", 78],
      [TRIAGE, "issues", "It breaks", 77],
    ]);
    const events = w.started.map(
      (j) => (j.github["event"] as { action?: string } | undefined)?.action,
    );
    expect(events.filter((a) => a === "opened")).toHaveLength(2);
    expect(events.filter((a) => a === "created")).toHaveLength(1);
    expect(
      w.started.find((j) => j.workflow.path === TALK)?.github["event"],
    ).toMatchObject({
      action: "created",
      comment: { body: "Here too" },
      issue: { number, title: "It breaks" },
    });
  });

  it("plans only the workflows judged here, and shows them queued by name", async () => {
    const w = await withFiles([
      { path: TRIAGE, content: "name: Triage\non: issues" },
      { path: ".github/workflows/ci.yml", content: "on: push" },
    ]);
    await drain(w, Date.now());
    await step(w); // the push
    w.planned.length = 0;
    await open(w, "It breaks");
    await drain(w, Date.now());
    const calls = w.engineCalls.length;
    await step(w);
    expect(starts(w)).toMatchObject([
      {
        only: [TRIAGE],
        event: { event: "issues", actor: "u77", payload: { action: "opened" } },
      },
    ]);
    expect(starts(w)[0]?.files.map((f) => f.path)).toEqual([TRIAGE]);
    // The one read is the plan's own, of the files at the default branch's tip.
    expect(w.engineCalls.slice(calls)).toMatchObject([
      ["workflows", { commit: A }],
    ]);
    const run = (await allRuns(w)).find((r) => r?.event === "issues");
    expect(run).toMatchObject({
      status: "queued",
      title: "It breaks",
      workflowName: "Triage",
      actor: { accountId: 77 },
    });
  });

  it("starts a pull's workflows for any of its types, with GitHub's pull_request body", async () => {
    const LABELS = ".github/workflows/labels.yml";
    const w = await withFiles([
      { path: LABELS, content: "on:\n  pull_request:\n    types: [labeled]" },
      { path: ".github/workflows/ci.yml", content: "on: pull_request" },
    ]);
    await drain(w, Date.now());
    await step(w); // the push
    w.planned.length = 0;
    const number = await withAccess(w, (a) => {
      const { sql } = a.context;
      const n = IssuesSql.allocateNumber(sql, "pull", null, 1);
      IssuesSql.insert(sql, {
        repoId: w.repoId,
        number: n,
        title: "Fix the parser",
        body: "",
        author: { accountId: 77, ownerId: null },
        isPull: true,
        authorRelation: "owner",
        milestone: null,
        createdAt: 1,
      });
      PullsSql.insert(sql, {
        number: n,
        head: { ref: "refs/heads/fix", oid: A, repoId: w.repoId },
        base: { ref: "refs/heads/main", oid: A, repoId: w.repoId },
        draft: false,
        maintainerCanModify: true,
        waitingOn: { kind: "reviewers", accounts: [] },
        topic: null,
        act: actOf(77),
      });
      a.context.storage.transactionSync(() =>
        RecordEvent.event(
          a.context,
          {
            type: "pulls.labeled",
            actor: { accountId: 78, ownerId: null },
            subject: { kind: "pull", id: String(n) },
            payload: { label: { name: "ready" } },
          },
          Date.now(),
          byOf(a.context.sql, "writer"),
        ),
      );
      return n;
    });
    await drain(w, Date.now());
    await step(w);
    // The planner is given GitHub's body as `github.event`, and judges the types against `pr.action`.
    expect(starts(w)).toMatchObject([
      {
        event: {
          event: "pull_request",
          actor: "u78",
          pr: { number, action: "labeled" },
          payload: {
            action: "labeled",
            number,
            label: { name: "ready" },
            pull_request: { number, title: "Fix the parser", merged: false },
            sender: { login: "u78" },
          },
        },
      },
    ]);
    expect(starts(w)[0]).not.toHaveProperty("only");
    // A run only of the workflow whose types name it: `on: pull_request` is opened, synchronize, reopened.
    expect(
      (await allRuns(w))
        .filter((r) => r?.event === "pull_request")
        .map((r) => r?.workflowPath),
    ).toEqual([LABELS]);
  });

  it("runs pull_request_target at the default branch's tip as the repository's own for a fork's pull, held in a public repository until an admin allows it", async () => {
    const TARGET = ".github/workflows/target.yml";
    const w = await withFiles([
      workflow(
        {
          on: { pull_request_target: {} },
          jobs: { build: { secrets: ["TOKEN"] } },
        },
        TARGET,
      ),
    ]);
    await runInDurableObject(w.stub, async (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      await CiSecretsOps.putSecret(
        context,
        "token",
        await CiSecretsOps.sealedFor(context, "s3cr3t"),
        1,
      );
    });
    await drain(w, Date.now());
    await step(w); // the push
    w.planned.length = 0;
    // A stranger's pull from a fork, its head at B.
    const pullEvent = (n: number | null, type: Events.Type) =>
      withAccess(w, (a) => {
        const { sql } = a.context;
        let number = n;
        if (number === null) {
          number = IssuesSql.allocateNumber(sql, "pull", null, 1);
          IssuesSql.insert(sql, {
            repoId: w.repoId,
            number,
            title: "Fix the parser",
            body: "",
            author: { accountId: 78, ownerId: null },
            isPull: true,
            authorRelation: "none",
            milestone: null,
            createdAt: 1,
          });
          PullsSql.insert(sql, {
            number,
            head: { ref: "refs/heads/fix", oid: B, repoId: w.repoId + 1000 },
            base: { ref: "refs/heads/main", oid: A, repoId: w.repoId },
            draft: false,
            maintainerCanModify: true,
            waitingOn: { kind: "reviewers", accounts: [] },
            topic: null,
            act: actOf(78),
          });
        }
        const at = number;
        a.context.storage.transactionSync(() =>
          RecordEvent.event(
            a.context,
            {
              type,
              actor: { accountId: 78, ownerId: null },
              subject: { kind: "pull", id: String(at) },
              payload: {},
            },
            Date.now(),
            byOf(a.context.sql),
          ),
        );
        return at;
      });
    const number = await pullEvent(null, "pulls.opened");
    await drain(w, Date.now());
    await drive(w);
    // The default branch's workflow at its tip, the pull's head named beside it, GitHub's body.
    expect(
      starts(w).filter((s) => s.event.event === "pull_request_target"),
    ).toMatchObject([
      {
        event: {
          sha: A,
          ref: "refs/heads/main",
          pr: { number, fork: true, headSha: B, action: "opened" },
          payload: { action: "opened", pull_request: { number } },
        },
      },
    ]);
    const target = (await allRuns(w)).filter(
      (r) => r?.event === "pull_request_target",
    );
    expect(target).toMatchObject([
      { headOid: A, headBranch: "main", workflowPath: TARGET },
    ]);
    // The repository's own run: not held for the fork's author, with its secrets.
    expect(target[0]?.conclusion).not.toBe("action_required");
    expect(w.started.map((j) => j.secrets)).toEqual([{ TOKEN: "s3cr3t" }]);

    // Public, it's held, and the run says how to allow it.
    await runInDurableObject(w.stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      context.entity = { ...context.entity, visibility: "public" };
      expect(CiTargetOps.pullTarget(context)).toEqual({
        allowed: false,
        held: true,
        workflows: [TARGET],
      });
    });
    await pullEvent(number, "pulls.synchronized");
    await drain(w, Date.now());
    await drive(w);
    const held = (await allRuns(w)).filter(
      (r) => r?.event === "pull_request_target",
    )[1];
    expect(held).toMatchObject({ status: "completed", conclusion: "failure" });
    expect((await why(w, held?.runId ?? 0)).join(" ")).toContain(
      "An admin can allow it under Settings, Actions",
    );
    expect(w.started).toHaveLength(1);

    // Allowed, the next pull event runs it.
    await runInDurableObject(w.stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      expect(CiTargetOps.setPullTarget(context, { allowed: true })).toEqual({
        allowed: true,
        held: false,
        workflows: [TARGET],
      });
    });
    await pullEvent(number, "pulls.reopened");
    await drain(w, Date.now());
    await drive(w);
    expect(w.started).toHaveLength(2);
  });

  it("records no pull_request_target dispatch where no default-branch workflow asks for it with that action", async () => {
    const w = await withFiles([
      { path: ".github/workflows/ci.yml", content: "on: pull_request" },
      {
        path: ".github/workflows/target.yml",
        content: "on:\n  pull_request_target:\n    types: [labeled]",
      },
    ]);
    await drain(w, Date.now());
    await step(w);
    await withAccess(w, (a) => {
      const { sql } = a.context;
      const n = IssuesSql.allocateNumber(sql, "pull", null, 1);
      IssuesSql.insert(sql, {
        repoId: w.repoId,
        number: n,
        title: "t",
        body: "",
        author: { accountId: 77, ownerId: null },
        isPull: true,
        authorRelation: "owner",
        milestone: null,
        createdAt: 1,
      });
      PullsSql.insert(sql, {
        number: n,
        head: { ref: "refs/heads/fix", oid: B, repoId: w.repoId },
        base: { ref: "refs/heads/main", oid: A, repoId: w.repoId },
        draft: false,
        maintainerCanModify: true,
        waitingOn: { kind: "reviewers", accounts: [] },
        topic: null,
        act: actOf(77),
      });
      a.context.storage.transactionSync(() =>
        RecordEvent.event(
          a.context,
          {
            type: "pulls.opened",
            actor: { accountId: 77, ownerId: null },
            subject: { kind: "pull", id: String(n) },
            payload: {},
          },
          Date.now(),
          byOf(a.context.sql, "writer"),
        ),
      );
    });
    const events = await withAccess(w, (a) =>
      a.context.sql
        .exec<{ body: string }>("SELECT body FROM ci_dispatches")
        .toArray()
        .map((r) => (JSON.parse(r.body) as Dispatch.Body).event),
    );
    expect(events.filter((e) => e !== "push")).toEqual(["pull_request"]);
  });

  it("gives an issue's run the secrets: it runs the default branch's own workflow, whoever opened it", async () => {
    // JSON, which is YAML: ci-triggers reads its `on:`, the fake planner its job's secrets.
    const file = workflow(
      { on: ["issues"], jobs: { build: { secrets: ["TOKEN"] } } },
      TRIAGE,
    );
    const w = await withFiles([file]);
    await withAccess(w, async ({ context }) =>
      CiSecretsOps.putSecret(
        context,
        "token",
        await CiSecretsOps.sealedFor(context, "s3cr3t"),
        1,
      ),
    );
    await drain(w, Date.now());
    await open(w, "It breaks");
    await drain(w, Date.now());
    await drive(w);
    const run = (await allRuns(w)).find((r) => r?.event === "issues");
    expect(run).toMatchObject({ noSecrets: null });
    expect(w.started.map((j) => j.secrets)).toEqual([{ TOKEN: "s3cr3t" }]);
  });

  it("starts nothing of a disabled workflow: no schedule, event, push, hand or re-run", async () => {
    const ci = ".github/workflows/ci.yml";
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
      { path: TRIAGE, content: "on: issues" },
      { path: ci, content: "on: push" },
    ]);
    const t0 = at("2031-03-01T00:00:00Z");
    await drain(w, t0);
    for (const p of ["nightly.yml", TRIAGE, "ci.yml"])
      await set(w, p, false, t0);
    expect(await stateOf(w, ci)).toBe("disabled_manually");
    await drain(w, at("2031-03-02T00:00:00Z"));
    await open(w, "It breaks");
    await drain(w, at("2031-03-02T00:00:00Z"));
    expect(await made(w)).toEqual([]);
    await step(w);
    expect(await allRuns(w)).toEqual([]);
    // Nor is the planner asked to find that out.
    expect(starts(w)).toEqual([]);
    await expect(
      withAccess(w, (a) =>
        CiControlOps.workflowDispatch(
          a,
          ownerAnswer,
          { workflow: "ci.yml", ref: "main", inputs: {} },
          t0,
        ),
      ),
    ).rejects.toThrow(/disabled/);
    // A push doesn't turn it back on; a person does, and its schedule goes on from now.
    await moveMain(w, B);
    await drain(w, at("2031-03-02T00:00:00Z"));
    expect(await stateOf(w, NIGHTLY)).toBe("disabled_manually");
    await set(w, "nightly.yml", true, at("2031-03-05T12:00:00Z"));
    expect((await nextRuns(w))[0]?.next).toBe("2031-03-06T04:00:00.000Z");
    await drain(w, at("2031-03-06T04:00:00Z"));
    expect(await made(w)).toHaveLength(1);
  });

  it("starts nothing of a workflow disabled after its dispatch was made, before it's planned", async () => {
    const ci = ".github/workflows/ci.yml";
    const w = await withFiles([{ path: ci, content: "on: push" }]);
    const now = Date.now();
    await drain(w, now);
    expect(await rows(w)).toMatchObject([{ state: "pending" }]);
    await set(w, "ci.yml", false, now);
    await step(w);
    expect(starts(w)).toEqual([]);
    expect(await allRuns(w)).toEqual([]);
    expect(w.started).toEqual([]);
    expect(await rows(w)).toMatchObject([{ state: "cancelled" }]);
  });

  it("disables a public repository's schedules after 60 days without activity, until someone changes or enables them", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
    ]);
    await runInDurableObject(w.stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      context.entity = { ...context.entity, visibility: "public" };
    });
    const start = Date.now();
    const DAY = 24 * 3600_000;
    await drain(w, start);
    await drain(w, start + 59 * DAY);
    expect(await stateOf(w, NIGHTLY)).toBe("active");
    const ran = (await made(w)).length;
    await drain(w, start + 62 * DAY);
    expect(await stateOf(w, NIGHTLY)).toBe("disabled_inactivity");
    expect(await nextRuns(w)).toMatchObject([{ next: null }]);
    expect(await made(w)).toHaveLength(ran);
    w.files = [{ path: NIGHTLY, content: nightly("0 5 * * *") }];
    await moveMain(w, B);
    await drain(w, start + 62 * DAY);
    expect(await stateOf(w, NIGHTLY)).toBe("active");
    expect((await nextRuns(w))[0]?.next).not.toBeNull();
  });

  it("leaves a fork's schedules disabled, and one added since on", async () => {
    const w = await world();
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    await withAccess(w, (a) => {
      CiDefaultOps.forked(a.context.sql, Date.now());
    });
    await setRef(w, "refs/heads/main", A, person);
    await drain(w, Date.now());
    expect(await stateOf(w, NIGHTLY)).toBe("disabled_fork");
    expect(await nextRuns(w)).toMatchObject([{ next: null }]);
    w.files = [
      { path: NIGHTLY, content: nightly("0 4 * * *") },
      { path: TRIAGE, content: nightly("0 6 * * *") },
    ];
    await moveMain(w, B);
    await drain(w, Date.now());
    expect(await stateOf(w, NIGHTLY)).toBe("disabled_fork");
    expect(await stateOf(w, TRIAGE)).toBe("active");
  });

  it("stops the clock while the repository is deleted, and goes on from when it's back", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
    ]);
    await drain(w, at("2031-03-01T00:00:00Z"));
    const live = (state: "live" | "deleted") =>
      runInDurableObject(w.stub, (instance: RepoDomain) => {
        const context = instance.context;
        if (context === undefined) throw new Error("not constructed");
        context.entity = { ...context.entity, state };
      });
    await live("deleted");
    await drain(w, at("2031-03-03T00:00:00Z"));
    expect(await made(w)).toEqual([]);
    await live("live");
    await withAccess(w, (a) =>
      a.context.storage.transactionSync(() =>
        RecordEvent.event(
          a.context,
          {
            type: "repo.restored",
            actor: person,
            subject: { kind: "repo", id: String(w.repoId) },
            payload: {},
          },
          at("2031-03-05T12:00:00Z"),
          byOf(a.context.sql),
        ),
      ),
    );
    await drain(w, at("2031-03-06T03:59:00Z"));
    expect(await made(w)).toEqual([]);
    await drain(w, at("2031-03-06T04:00:00Z"));
    expect(await made(w)).toHaveLength(1);
  });
});
