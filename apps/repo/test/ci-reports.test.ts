// What a running job says of itself: its state, its steps and annotations, and how its run stands for it.
import { runInDurableObject } from "cloudflare:test";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { importIssuerKeys, openClaims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import * as CiChargeOps from "../src/ci/ci-charge-ops.ts";
import * as CiJobsOps from "../src/ci/ci-jobs-ops.ts";
import * as CiPlansSql from "../src/ci/ci-plans-sql.ts";
import * as CiPumpOps from "../src/ci/ci-pump-ops.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import { allows } from "../src/repo/can.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import {
  drive,
  eventTypes,
  registered,
  reportSeal,
  runNow,
  says,
  sendCharges,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";
import { TEST_KEYS } from "./keys.ts";

describe("a job's reports", () => {
  it("rolls a run up from its jobs: worst first, skipped when all were, else in progress once any left the queue", () => {
    const done = (conclusion: string | null) => ({
      status: "completed" as const,
      conclusion: conclusion as "success",
    });
    expect(CiJobsOps.rollup([])).toEqual({
      status: "queued",
      conclusion: null,
    });
    expect(
      CiJobsOps.rollup([
        { status: "in_progress", conclusion: null },
        { status: "queued", conclusion: null },
      ]),
    ).toEqual({ status: "in_progress", conclusion: null });
    expect(CiJobsOps.rollup([done("success"), done("skipped")])).toEqual(
      done("success"),
    );
    expect(CiJobsOps.rollup([done("skipped"), done("skipped")])).toEqual(
      done("skipped"),
    );
    expect(CiJobsOps.rollup([done("cancelled"), done("failure")])).toEqual(
      done("failure"),
    );
    expect(CiJobsOps.rollup([done("timed_out"), done("cancelled")])).toEqual(
      done("timed_out"),
    );
    expect(
      CiJobsOps.rollup([done("failure"), done("action_required")]),
    ).toEqual(done("action_required"));
  });

  it("starts a job with its own token, completes it, and settles the run, with its events", async () => {
    const w = await world();
    const r = await registered(w);
    const keys = await importIssuerKeys(
      TEST_KEYS.principalPublic,
      TEST_KEYS.servicePublic,
    );
    const claimsOf = async (jobId: number) =>
      (
        await openClaims(
          w.started.find((j) => j.jobId === jobId)?.githubToken ?? "",
          { keys, self: "api", now: Date.now() },
        )
      ).claims;
    // Its permissions as asked, capped: no `packages`, no `issues: maybe`.
    const token = await claimsOf(r.build);
    expect(token).toEqual({
      kind: "job",
      repoId: w.repoId,
      run: r.runId,
      job: r.build,
      attempt: 1,
      perms: { contents: "write" },
    });
    const started = await says(w, r.build, {
      status: "in_progress",
      steps: [{ number: 1, name: "Set up job", status: "in_progress" }],
    });
    expect(started.status, await started.clone().text()).toBe(200);
    // The token went with the job: no report's answer carries one.
    expect(await started.json()).toEqual({ cancel: false });
    expect(await runNow(w)).toMatchObject({
      status: "in_progress",
      conclusion: null,
    });
    // Its token writes here while the job runs, and nothing once it completes.
    const tokenWrites = (): Promise<true | number> =>
      runInDurableObject(w.stub, async (instance: RepoDomain) => {
        instance.context = undefined;
        const context = instance.initContext();
        if (context === undefined) throw new Error("no repository");
        try {
          await allows(
            { context, claims: token, iss: "repo" },
            "contents:write",
          );
          return true;
        } catch (e) {
          if (e instanceof HttpError) return e.status;
          throw e;
        }
      });
    expect(await tokenWrites()).toBe(true);
    await says(w, r.test, { status: "in_progress" });
    const steps = [
      {
        number: 1,
        name: "Set up job",
        status: "completed",
        conclusion: "success",
      },
    ];
    const done = await says(w, r.build, {
      status: "completed",
      conclusion: "success",
      steps,
    });
    expect(await done.json()).toEqual({ cancel: false });
    expect(await tokenWrites()).toBe(404);
    const job = await withAccess(w, (a) =>
      CiRunsSql.selectJob(a.context.sql, w.repoId, r.build),
    );
    expect(job).toMatchObject({
      status: "completed",
      conclusion: "success",
      steps,
    });
    expect(job?.completedAt).not.toBeNull();
    expect(await runNow(w)).toMatchObject({ status: "in_progress" });
    // Nothing is charged while the attempt runs.
    expect(await sendCharges(w)).toEqual([]);
    // The last job completes without a conclusion: it failed, and so did the run.
    await says(w, r.test, { status: "completed" });
    expect(await runNow(w)).toMatchObject({
      status: "completed",
      conclusion: "failure",
    });
    // The finished attempt charges its payer once: each job that ran, a minute at least.
    expect(await sendCharges(w)).toHaveLength(1);
    expect(w.charges).toEqual([
      {
        chargeKey: CiChargeOps.chargeKey(w.repoId, r.runId, 1),
        period: CiChargeOps.periodOf(Date.now()),
        seconds: 120,
      },
    ]);
    // A finished job stays finished: a late report is refused and changes nothing.
    expect((await says(w, r.test, { status: "in_progress" })).status).toBe(403);
    await drive(w);
    expect(await runNow(w)).toMatchObject({
      status: "completed",
      conclusion: "failure",
    });
    expect(await eventTypes(w)).toEqual([
      "runs.requested",
      "jobs.queued",
      "checks.created",
      "jobs.queued",
      "checks.created",
      "jobs.in_progress",
      "runs.in_progress",
      "jobs.in_progress",
      "jobs.completed",
      "checks.completed",
      "jobs.completed",
      "checks.completed",
      "runs.completed",
      "suites.completed",
    ]);
  });

  it("keeps a report's annotations on the job's check run, and refuses a report with a bad one whole", async () => {
    const w = await world();
    const r = await registered(w);
    const error = {
      path: "src/lib.rs",
      startLine: 3,
      endLine: 3,
      startColumn: 5,
      endColumn: 9,
      level: "failure",
      title: "E,1",
      message: "bad thing",
    };
    const ok = await says(w, r.build, {
      status: "in_progress",
      annotations: [
        {
          path: ".github",
          startLine: 1,
          endLine: 1,
          level: "warning",
          message: "no file",
        },
        error,
      ],
    });
    expect(ok.status, await ok.clone().text()).toBe(200);
    const bad = await says(w, r.build, {
      status: "completed",
      conclusion: "success",
      annotations: [{ ...error, startLine: 0 }],
    });
    expect(bad.status).toBe(422);
    const stored = await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) => ({
        list: CiSql.selectAnnotations(
          state.storage.sql,
          w.repoId,
          r.build,
          0,
          10,
        ),
        job: CiSql.selectCheck(state.storage.sql, w.repoId, r.build),
      }),
    );
    expect(
      stored.list.map((a) => [a.path, a.level, a.startColumn, a.title]),
    ).toEqual([
      [".github", "warning", null, null],
      ["src/lib.rs", "failure", 5, "E,1"],
    ]);
    // The refused report changed nothing: the job still runs.
    expect(stored.job?.status).toBe("in_progress");
  });

  it("takes a running job's calls on its own claims, about itself alone, until its last report", async () => {
    const w = await world();
    const r = await registered(w);
    const ask = (
      path: string,
      seal: string | null,
      body: unknown = {},
      method = "POST",
    ) =>
      w.stub.fetch("https://repo/ci" + path, {
        method,
        headers: seal === null ? {} : { authorization: "Bearer " + seal },
        ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
      });
    const going = { status: "in_progress" };
    // No seal at all is a stranger: this repository is private, so it answers as a missing one would.
    expect((await ask(r.path, null, going)).status).toBe(404);
    expect((await ask(r.path, r.seal, going)).status).toBe(200);
    expect((await ask(r.path + "/log", r.seal)).status).toBe(200);
    const kept = await ask(
      r.path + "/runs/" + String(r.runId) + "/artifacts",
      r.seal,
      undefined,
      "GET",
    );
    expect(await kept.json()).toEqual({ artifacts: [] });

    // Another job, of its own run even, or of another repository: neither way round.
    const test = "/running/" + String(r.test);
    expect((await ask(test, r.seal, going)).status).toBe(403);
    expect((await ask(r.path, await reportSeal(w, r.test), going)).status).toBe(
      403,
    );
    expect(
      (await ask(r.path, await reportSeal(w, r.build, w.repoId + 1), going))
        .status,
    ).toBe(403);
    // Its claims decide nothing about what runs, and are no one's on any other route.
    for (const [path, method] of [
      ["/runs/" + String(r.runId) + "/cancel", "POST"],
      ["/runs/" + String(r.runId) + "/approve", "POST"],
      ["/runs/" + String(r.runId) + "/rerun", "POST"],
      ["/places/free", "POST"],
      ["/secrets", "GET"],
    ] as const)
      expect((await ask(path, r.seal, {}, method)).status, path).toBe(401);
    // Nor does its own GITHUB_TOKEN open its path.
    const token = w.started.find((j) => j.jobId === r.build)?.githubToken ?? "";
    expect((await ask(r.path, token, going)).status).toBe(403);

    // The last report ends them; its run goes on with the other job.
    const ended = await ask(r.path, r.seal, {
      status: "completed",
      conclusion: "success",
    });
    expect(ended.status).toBe(200);
    for (const path of ["", "/log", "/log/stored", "/artifacts"])
      expect((await ask(r.path + path, r.seal, going)).status, path).toBe(403);
    expect((await ask(test, await reportSeal(w, r.test), going)).status).toBe(
      200,
    );
    expect((await runNow(w)).status).toBe("in_progress");

    // And a re-run past its attempt ends the rest's.
    await withAccess(w, (a) =>
      a.context.sql.exec(
        "UPDATE ci_runs SET attempt = 2 WHERE run_id = ?",
        r.runId,
      ),
    );
    expect((await ask(test, await reportSeal(w, r.test), going)).status).toBe(
      403,
    );
  });

  it("refuses a report it can't read, and leaves the job as it was", async () => {
    const w = await world();
    const r = await registered(w);
    for (const bad of [
      { status: "running" },
      { status: "completed", conclusion: "great" },
      {
        status: "in_progress",
        steps: [{ number: 0, name: "x", status: "queued" }],
      },
      { status: "in_progress", startedAt: "yesterday" },
    ])
      expect((await says(w, r.build, bad)).status).toBe(400);
    expect(
      (
        await withAccess(w, (a) =>
          CiRunsSql.selectJob(a.context.sql, w.repoId, r.build),
        )
      )?.status,
    ).toBe("queued");
    expect((await says(w, 999_999, { status: "in_progress" })).status).toBe(
      403,
    );
  });

  it("writes nothing for a report said again, and a step's change when it comes", async () => {
    const w = await world();
    const r = await registered(w);
    const steps = [{ number: 1, name: "Set up job", status: "in_progress" }];
    expect(
      (await says(w, r.build, { status: "in_progress", steps })).status,
    ).toBe(200);
    const version = async () =>
      (
        await withAccess(w, (a) =>
          CiRunsSql.selectJob(a.context.sql, w.repoId, r.build),
        )
      )?.version;
    const first = await version();
    // Said again, as the runner does every 30 s while nothing changes: no row moves.
    for (let i = 0; i < 3; i++)
      expect(
        (await says(w, r.build, { status: "in_progress", steps })).status,
      ).toBe(200);
    expect(await version()).toBe(first);
    // A step ends: written.
    const next = [{ ...steps[0], status: "completed", conclusion: "success" }];
    await says(w, r.build, { status: "in_progress", steps: next });
    expect(await version()).not.toBe(first);
  });

  it("ends a job its runner says is stuck: failed, its cause kept, its words on the check run", async () => {
    const w = await world();
    const r = await registered(w);
    await says(w, r.build, {
      status: "in_progress",
      steps: [{ number: 1, name: "Checkout", status: "in_progress" }],
    });
    const why =
      "The runner's own work made no progress for 20 minutes during step 1 (Checkout), so the job ended failed. Re-run it to try again.";
    const ended = await says(w, r.build, {
      status: "completed",
      conclusion: "failure",
      cause: "machine-stuck",
      steps: [
        {
          number: 1,
          name: "Checkout",
          status: "completed",
          conclusion: "failure",
        },
      ],
      annotations: [
        {
          path: ".github",
          startLine: 1,
          endLine: 1,
          level: "failure",
          title: "The runner got stuck",
          message: why,
        },
      ],
    });
    expect(ended.status, await ended.clone().text()).toBe(200);
    const job = await withAccess(w, (a) =>
      CiSql.selectCheck(a.context.sql, w.repoId, r.build),
    );
    expect(job).toMatchObject({
      status: "completed",
      conclusion: "failure",
      cause: "machine-stuck",
      output: { title: "The runner got stuck", summary: why },
    });
    // A cause is a name from the table, and only with an end.
    expect(
      (
        await says(w, r.test, {
          status: "completed",
          conclusion: "failure",
          cause: "it broke",
        })
      ).status,
    ).toBe(400);
    expect(
      (await says(w, r.test, { status: "in_progress", cause: "machine-stuck" }))
        .status,
    ).toBe(400);
  });

  it("ends a job whose machine went: its cause and words kept, the step that was running ended with it, and the rest skipped", async () => {
    const w = await world();
    const r = await registered(w);
    await says(w, r.build, {
      status: "in_progress",
      steps: [
        {
          number: 1,
          name: "Checkout",
          status: "completed",
          conclusion: "success",
        },
        { number: 2, name: "Build", status: "in_progress" },
        { number: 3, name: "Test", status: "queued" },
      ],
    });
    // As the engine says it when the Container ends (apps/engine/src/job-exit.ts): no word of the steps.
    const why = "The job's machine stopped before the job ended: exit 137.";
    const ended = await says(w, r.build, {
      status: "completed",
      conclusion: "failure",
      cause: "machine-lost",
      annotations: [
        {
          path: ".github",
          startLine: 1,
          endLine: 1,
          level: "failure",
          title: "The job's machine stopped",
          message: why,
        },
      ],
    });
    expect(ended.status, await ended.clone().text()).toBe(200);
    const job = await withAccess(w, (a) =>
      CiRunsSql.selectJob(a.context.sql, w.repoId, r.build),
    );
    expect(job).toMatchObject({
      status: "completed",
      conclusion: "failure",
      cause: "machine-lost",
      output: { title: "The job's machine stopped", summary: why },
      steps: [
        { name: "Checkout", status: "completed", conclusion: "success" },
        { name: "Build", status: "completed", conclusion: "failure" },
        { name: "Test", status: "completed", conclusion: "skipped" },
      ],
    });
  });

  it("closes the steps an end leaves open, the running one as the job ended and the rest never run", async () => {
    const w = await world();
    const r = await registered(w);
    const steps = [
      { number: 1, name: "Build", status: "in_progress" },
      { number: 2, name: "Test", status: "queued" },
    ];
    const closed = async (id: number) =>
      (
        await withAccess(w, (a) =>
          CiRunsSql.selectJob(a.context.sql, w.repoId, id),
        )
      )?.steps.map((s) => [s.status, s.conclusion]);
    // An end that brings its steps, some still to come, as a stuck job's last report does.
    await says(w, r.build, {
      status: "completed",
      conclusion: "cancelled",
      steps,
    });
    expect(await closed(r.build)).toEqual([
      ["completed", "cancelled"],
      ["completed", "cancelled"],
    ]);
    // A success that says nothing of its steps doesn't fail one.
    await says(w, r.test, { status: "in_progress", steps });
    await says(w, r.test, { status: "completed", conclusion: "success" });
    expect(await closed(r.test)).toEqual([
      ["completed", "success"],
      ["completed", "skipped"],
    ]);
  });

  /** The engine's report of a Container that ended under its job (apps/engine/src/job-exit.ts). */
  const gone = {
    status: "completed",
    conclusion: "failure",
    cause: "machine-lost",
    annotations: [
      {
        path: ".github",
        startLine: 1,
        endLine: 1,
        level: "failure",
        title: "The job's machine stopped",
        message: "The job's machine stopped before the job ended.",
      },
    ],
  };

  it("keeps a finished or cancelled job's own end when its machine goes after it, or while it's being stopped", async () => {
    const w = await world();
    const r = await registered(w);
    const job = async (id: number) =>
      withAccess(w, (a) => CiRunsSql.selectJob(a.context.sql, w.repoId, id));
    // Finished, then its machine ends: refused, and not a row of it changes.
    await says(w, r.build, { status: "in_progress" });
    await says(w, r.build, { status: "completed", conclusion: "success" });
    const finished = await job(r.build);
    expect((await says(w, r.build, gone)).status).toBe(403);
    expect(await job(r.build)).toEqual(finished);
    expect(finished).toMatchObject({ conclusion: "success", cause: null });
    // Told to stop, and its machine ends before its runner says so: cancelled, not lost.
    await says(w, r.test, {
      status: "in_progress",
      steps: [{ number: 1, name: "Test", status: "in_progress" }],
    });
    await withAccess(w, (a) =>
      CiPlansSql.setCancel(a.context.sql, r.test, Date.now()),
    );
    expect((await says(w, r.test, gone)).status).toBe(200);
    expect(await job(r.test)).toMatchObject({
      conclusion: "cancelled",
      cause: null,
      output: { title: "Cancelled" },
      steps: [{ name: "Test", status: "completed", conclusion: "cancelled" }],
    });
  });

  it("writes a lost job's end once, whichever of its machine's end and the silence comes first", async () => {
    const w = await world();
    const r = await registered(w);
    const job = async (id: number) =>
      withAccess(w, (a) => CiRunsSql.selectJob(a.context.sql, w.repoId, id));
    const annotated = async (id: number) =>
      withAccess(w, (a) =>
        a.context.sql
          .exec("SELECT title FROM ci_annotations WHERE check_id = ?", id)
          .toArray(),
      );
    await says(w, r.build, { status: "in_progress" });
    await says(w, r.test, { status: "in_progress" });
    // `build`: the machine's end, and then the silence. `test`: the silence, and then the machine's end.
    expect((await says(w, r.build, gone)).status).toBe(200);
    const first = await job(r.build);
    await drive(w, Date.now() + CiPumpOps.SILENT_MS + 6 * 60_000);
    expect(await job(r.build)).toEqual(first);
    expect(await annotated(r.build)).toEqual([
      { title: "The job's machine stopped" },
    ]);
    const silent = await job(r.test);
    expect(silent).toMatchObject({
      cause: "machine-lost",
      output: { title: "The runner stopped answering" },
    });
    expect((await says(w, r.test, gone)).status).toBe(403);
    expect(await job(r.test)).toEqual(silent);
    expect(await annotated(r.test)).toEqual([
      { title: "The runner stopped answering" },
    ]);
  });
});
