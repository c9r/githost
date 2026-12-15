// CI state in the Repo DO (src/ci/store.ts): the watchdog and the required-checks helper.
// The API end to end is in tests/api/ci.ts.
import { constructed } from "./construct";
import type {
  DurableObjectState,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { assert, describe, expect, it, vi } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import { verifyJobToken } from "../src/auth/jobtoken";
import {
  bumpCiVersion,
  CI_ALARM_RETRY_MS,
  ciAlarm,
  ciOp,
  CiStore,
  DISPATCH_HORIZON_MS,
  requiredChecksState,
  STALL_MS,
} from "../src/ci/store";
import {
  artifactKey,
  openUpload,
  sealUpload,
  summaryKey,
} from "../src/ci/artifacts";
import { liveKey, logKey } from "../src/ci/names";
import type { Role } from "../src/auth/actions";
import type { Dispatch } from "../src/ci/store";
import { ACCESS_SCHEMA, setCollaborator } from "../src/repo/access";
import { conditionalTag } from "../src/api/etag";
import { stringMatching } from "./matchers";

const SHA = "a".repeat(40);
let n = 0;
const fresh = () => constructed(repoStub(env, `ci-unit-${++n}-${Date.now()}`));

async function register(
  stub: Awaited<ReturnType<typeof fresh>>,
  jobs = [{ key: "build", name: "build", needs: [] as string[] }],
  extra: Record<string, unknown> = {},
) {
  return (await stub.ci("register", {
    repo: "acceptance/x",
    dispatchId: crypto.randomUUID(),
    workflowPath: ".github/workflows/ci.yml",
    workflowName: "CI",
    sha: SHA,
    ref: "refs/heads/main",
    event: "push",
    actor: "alice",
    jobs,
    ...extra,
  })) as { runId: number; jobIds: Record<string, number> };
}

describe("a freshly created repository's alarm", () => {
  it("runs CI's step under the repository's own name: nothing logged, nothing thrown", async () => {
    const name = `ci-fresh-${Date.now()}`;
    const made = await SELF.fetch("http://h/api/repos", {
      method: "POST",
      headers: {
        authorization: "Bearer test-admin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name, writers: [] }),
    });
    expect(made.status).toBeLessThan(300);
    const stub = await constructed(repoStub(env, `acceptance/${name}`));
    const errors = vi.spyOn(console, "error");
    try {
      // The turn the creation armed, and one more with CI's tables in place.
      await runDurableObjectAlarm(stub);
      await runInDurableObject(stub, (_: Repo, state) => {
        new CiStore(state.storage, env, `acceptance/${name}`);
        return state.storage.setAlarm(Date.now());
      });
      await runDurableObjectAlarm(stub);
      const said = errors.mock.calls.map((c) => c.map(String).join(" "));
      expect(said.filter((l) => l.includes("ci watchdog"))).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("an alarm turn whose CI step throws", () => {
  it("re-arms a minute out, so CI's work isn't left until another pass's alarm, and throws on", async () => {
    const stub = await fresh();
    await register(stub);
    const watchdog = vi
      .spyOn(CiStore.prototype, "watchdog")
      .mockRejectedValue(new Error("sweep failed"));
    try {
      const at = await runInDurableObject(stub, async (_: Repo, state) => {
        await state.storage.deleteAlarm();
        const before = Date.now();
        await expect(
          ciAlarm(state.storage, env, "acceptance/x"),
        ).rejects.toThrow("sweep failed");
        return { before, at: await state.storage.getAlarm() };
      });
      expect(at.at).not.toBeNull();
      expect(at.at!).toBeGreaterThanOrEqual(at.before + CI_ALARM_RETRY_MS);
      expect(at.at!).toBeLessThanOrEqual(Date.now() + CI_ALARM_RETRY_MS);
      // An alarm already due sooner is left as it is.
      const kept = await runInDurableObject(stub, async (_: Repo, state) => {
        const soon = Date.now() + 5000;
        await state.storage.setAlarm(soon);
        await ciAlarm(state.storage, env, "acceptance/x").catch(() => {});
        return { soon, at: await state.storage.getAlarm() };
      });
      expect(kept.at).toBe(kept.soon);
    } finally {
      watchdog.mockRestore();
    }
  });
});

describe("alarm turns and CI's version (the ETags' change counter)", () => {
  const version = (stub: Awaited<ReturnType<typeof fresh>>) =>
    runInDurableObject(
      stub,
      (_: Repo, state) =>
        state.storage.sql
          .exec<{ v: string }>("SELECT v FROM ci_meta WHERE k = 'version'")
          .toArray()[0]?.v ?? "0",
    );

  it("a turn with nothing to do keeps it, so no ETag moves; a turn that changes a run moves it", async () => {
    const stub = await fresh();
    const reg = await register(stub);
    await stub.ci("jobUpdate", {
      repo: "acceptance/x",
      id: reg.jobIds.build,
      update: { status: "in_progress", steps: [] },
    });
    // The first turn has work: it sweeps this registration, which has no dispatch (registered directly).
    const v = await version(stub);
    await runInDurableObject(stub, (_: Repo, state) =>
      ciAlarm(state.storage, env, "acceptance/x"),
    );
    const v0 = await version(stub);
    expect(Number(v0)).toBeGreaterThan(Number(v));
    // Any alarm turn runs ciAlarm (a record pass's, retention's): with nothing due, nothing moves.
    await runInDurableObject(stub, (_: Repo, state) =>
      ciAlarm(state.storage, env, "acceptance/x"),
    );
    await runInDurableObject(stub, (_: Repo, state) =>
      ciAlarm(state.storage, env, "acceptance/x"),
    );
    expect(await version(stub)).toBe(v0);
    // A run whose runner went quiet: the turn fails it, and the version moves.
    await runInDurableObject(stub, (_: Repo, state) =>
      state.storage.sql.exec(
        "UPDATE ci_runs SET last_seen = ?",
        Date.now() - STALL_MS - 1000,
      ),
    );
    await runInDurableObject(stub, (_: Repo, state) =>
      ciAlarm(state.storage, env, "acceptance/x"),
    );
    expect(Number(await version(stub))).toBeGreaterThan(Number(v0));
    const run = (await stub.ci("getRun", {
      repo: "acceptance/x",
      id: reg.runId,
    })) as { conclusion: string };
    expect(run.conclusion).toBe("failure");
  });

  it("never reuses a number: an ETag read during an idle turn doesn't match what a later change writes", async () => {
    const stub = await fresh();
    const reg = await register(stub);
    await stub.ci("jobUpdate", {
      repo: "acceptance/x",
      id: reg.jobIds.build,
      update: { status: "in_progress", steps: [] },
    });
    await runInDurableObject(stub, (_: Repo, state) =>
      ciAlarm(state.storage, env, "acceptance/x"),
    ); // settles the registration
    const url = `/repos/acceptance/x/actions/runs/${reg.runId}`;
    const read = (inm: string | null) =>
      runInDurableObject(stub, (_: Repo, state) =>
        ciOp(state.storage, env, "getRun", {
          repo: "acceptance/x",
          id: reg.runId,
          $cond: { who: "alice", url, inm },
        }),
      ) as Promise<{ $version: string; $notModified?: boolean }>;
    const v0 = (await read(null)).$version;
    // An idle turn; a read while it runs sees the number it bumped to, and caches that ETag.
    const during = await runInDurableObject(stub, async (_: Repo, state) => {
      const turn = ciAlarm(state.storage, env, "acceptance/x");
      const seen = state.storage.sql
        .exec<{ v: string }>("SELECT v FROM ci_meta WHERE k = 'version'")
        .one().v;
      await turn;
      return seen;
    });
    expect(during).not.toBe(v0);
    expect((await read(null)).$version).toBe(v0); // the idle turn put it back
    const stale = await conditionalTag("alice", url, during);
    // The rule itself: the next bump, by any writer, goes past every number shown. (A write op bumps
    // twice today, which would skip this one by luck; the counter doesn't rely on that.)
    const once = await runInDurableObject(stub, (_: Repo, state) => {
      bumpCiVersion(state.storage.sql);
      return state.storage.sql
        .exec<{ v: string }>("SELECT v FROM ci_meta WHERE k = 'version'")
        .one().v;
    });
    expect(Number(once)).toBeGreaterThan(Number(during));
    // A real change: the run completes. The ETag cached during the idle turn must not match it.
    await stub.ci("jobUpdate", {
      repo: "acceptance/x",
      id: reg.jobIds.build,
      update: { status: "completed", conclusion: "success", steps: [] },
    });
    const after = await read(stale);
    expect(after.$notModified).toBeUndefined();
    expect(after.$version).not.toBe(during);
    expect(after.$version).not.toBe(v0);
    // And an unchanged run still answers 304 to its own current ETag.
    expect(
      (await read(await conditionalTag("alice", url, after.$version)))
        .$notModified,
    ).toBe(true);
  });
});

describe("watchdog", () => {
  it("arms an alarm when a run registers, and fails the run once the runner goes quiet", async () => {
    const stub = await fresh();
    const reg = await register(stub);
    await stub.ci("jobUpdate", {
      repo: "acceptance/x",
      id: reg.jobIds.build,
      update: { status: "in_progress", steps: [] },
    });
    const at = await runInDurableObject(stub, (_: Repo, state) =>
      state.storage.getAlarm(),
    );
    expect(at).not.toBeNull();
    expect(at! - Date.now()).toBeGreaterThan(STALL_MS - 60_000);
    // Not stale yet: the alarm leaves it running.
    await runInDurableObject(stub, async (_: Repo, state) => {
      const failed = await new CiStore(state.storage, env, "").watchdog(
        Date.now(),
      );
      expect(failed).toBe(0);
    });
    // Later than the stall: failed, with a reason.
    await runInDurableObject(stub, async (_: Repo, state) => {
      const failed = await new CiStore(state.storage, env, "").watchdog(
        Date.now() + STALL_MS + 1000,
      );
      expect(failed).toBe(1);
    });
    const run = (await stub.ci("getRun", {
      repo: "acceptance/x",
      id: reg.runId,
    })) as { status: string; conclusion: string };
    expect([run.status, run.conclusion]).toEqual(["completed", "failure"]);
    const job = (await stub.ci("getCheck", {
      repo: "acceptance/x",
      id: reg.jobIds.build,
    })) as { conclusion: string; output: { title: string } };
    expect(job.conclusion).toBe("failure");
    expect(job.output.title).toMatch(/stopped reporting/);
  });

  it("closes the job's open step: the running one fails with the job, unstarted ones are skipped", async () => {
    const stub = await fresh();
    const reg = await register(stub);
    const at = new Date().toISOString();
    await stub.ci("jobUpdate", {
      repo: "acceptance/x",
      id: reg.jobIds.build,
      update: {
        status: "in_progress",
        steps: [
          {
            name: "Set up job",
            status: "completed",
            conclusion: "success",
            number: 1,
            startedAt: at,
            completedAt: at,
          },
          { name: "build", status: "in_progress", number: 2, startedAt: at },
          { name: "test", status: "queued", number: 3 },
        ],
      },
    });
    await runInDurableObject(stub, (_: Repo, state) =>
      new CiStore(state.storage, env, "").watchdog(
        Date.now() + STALL_MS + 1000,
      ),
    );
    const job = (await stub.ci("getJob", {
      repo: "acceptance/x",
      id: reg.jobIds.build,
    })) as {
      status: string;
      steps: {
        name: string;
        status: string;
        conclusion: string | null;
        completed_at: string | null;
      }[];
    };
    expect(job.status).toBe("completed");
    expect(job.steps.map((x) => [x.name, x.status, x.conclusion])).toEqual([
      ["Set up job", "completed", "success"],
      ["build", "completed", "failure"],
      ["test", "completed", "skipped"],
    ]);
    const [, build] = job.steps;
    if (build === undefined) throw new Error("no build step");
    expect(build.completed_at).not.toBeNull();
  });

  it("ends a run whose cancel the runner never acted on as cancelled", async () => {
    const stub = await fresh();
    const reg = await register(stub);
    await stub.ci("cancel", { repo: "acceptance/x", id: reg.runId });
    await runInDurableObject(stub, (_: Repo, state) =>
      new CiStore(state.storage, env, "").watchdog(
        Date.now() + STALL_MS + 1000,
      ),
    );
    const run = (await stub.ci("getRun", {
      repo: "acceptance/x",
      id: reg.runId,
    })) as { conclusion: string };
    expect(run.conclusion).toBe("cancelled");
  });

  it("the Repo DO's alarm runs it (and a repository without CI is untouched)", async () => {
    const stub = await fresh();
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    await register(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
  });
});

describe("display_title", () => {
  it("is the head commit's subject for a push, and the workflow's name without one", async () => {
    const stub = await fresh();
    const titled = await register(stub, undefined, { title: "Fix the parser" });
    const plain = await register(stub);
    const get = async (id: number) =>
      (
        (await stub.ci("getRun", { repo: "acceptance/x", id })) as {
          display_title: string;
        }
      ).display_title;
    expect(await get(titled.runId)).toBe("Fix the parser");
    expect(await get(plain.runId)).toBe("CI");
  });

  it("is the workflow's name for workflow_dispatch, whatever the commit", async () => {
    const stub = await fresh();
    const reg = await register(stub, undefined, {
      title: "Fix the parser",
      event: "workflow_dispatch",
    });
    expect(
      (
        (await stub.ci("getRun", {
          repo: "acceptance/x",
          id: reg.runId,
        })) as {
          display_title: string;
        }
      ).display_title,
    ).toBe("CI");
  });
});

describe("requiredChecksState", () => {
  it("passes on a successful check run or status, waits on missing or running, fails on failures", async () => {
    const stub = await fresh();
    const reg = await register(stub, [
      { key: "build", name: "build", needs: [] },
      { key: "test", name: "test", needs: [] },
    ]);
    const r = "acceptance/x";
    const who = { login: "bot", type: "Bot" };
    await stub.ci("jobUpdate", {
      repo: r,
      id: reg.jobIds.build,
      update: { status: "completed", conclusion: "success", steps: [] },
    });
    await stub.ci("jobUpdate", {
      repo: r,
      id: reg.jobIds.test,
      update: { status: "in_progress", steps: [] },
    });
    await stub.ci("createStatus", {
      repo: r,
      sha: SHA,
      status: {
        state: "success",
        context: "lint",
        target_url: null,
        description: null,
      },
      actor: who,
    });
    await stub.ci("createStatus", {
      repo: r,
      sha: SHA,
      status: {
        state: "failure",
        context: "e2e",
        target_url: null,
        description: null,
      },
      actor: who,
    });
    const state = (contexts: string[], runner: string[] = []) =>
      runInDurableObject(stub, (_: Repo, s) => {
        const { state, missing, failing } = requiredChecksState(
          s.storage.sql,
          SHA,
          contexts,
          new Set(runner),
        );
        return { state, missing, failing };
      });
    const full = (contexts: string[], runner: string[] = []) =>
      runInDurableObject(stub, (_: Repo, s) =>
        requiredChecksState(s.storage.sql, SHA, contexts, new Set(runner)),
      );
    expect(await state(["build", "lint"])).toEqual({
      state: "success",
      missing: [],
      failing: [],
    });
    expect(await state(["build", "test"])).toEqual({
      state: "pending",
      missing: [],
      failing: [],
    });
    expect(await state(["build", "deploy"])).toEqual({
      state: "pending",
      missing: ["deploy"],
      failing: [],
    });
    expect(await state(["build", "e2e", "deploy"])).toEqual({
      state: "failure",
      missing: ["deploy"],
      failing: ["e2e"],
    });
    // An agent's own check run counts by name, newest first.
    const c = (await stub.ci("createCheck", {
      repo: r,
      check: {
        name: "e2e",
        head_sha: SHA,
        status: "completed",
        conclusion: "success",
        started_at: null,
        completed_at: null,
        details_url: null,
        external_id: null,
        output: null,
      },
      actor: who,
    })) as { id: number };
    expect(c.id).toBeGreaterThan(0);
    expect(await state(["build", "e2e"])).toEqual({
      state: "success",
      missing: [],
      failing: [],
    });

    // app_id 15368 (githost's runner): only a job's check run counts. build's job passes; lint's
    // status and e2e's check run are reports, which don't count; test's job is still running.
    const w = await full(
      ["build", "lint", "e2e", "test"],
      ["build", "lint", "e2e", "test"],
    );
    expect([w.state, w.missing, w.failing, w.pending, w.reported]).toEqual([
      "pending",
      [],
      [],
      ["test"],
      ["lint", "e2e"],
    ]);
    const [build, lint, e2e] = w.checks;
    if (build === undefined || lint === undefined || e2e === undefined)
      throw new Error(`fewer than 3 checks: ${JSON.stringify(w.checks)}`);
    expect([
      build.state,
      build.app_id,
      build.satisfied_by?.type,
      build.satisfied_by?.app_id,
      build.satisfied_by?.login,
    ]).toEqual(["success", 15368, "check_run", 15368, "github-actions"]);
    expect([
      lint.state,
      lint.satisfied_by,
      lint.reported_by?.type,
      lint.reported_by?.login,
    ]).toEqual(["reported", null, "status", "bot"]);
    expect([
      e2e.state,
      e2e.reported_by?.type,
      e2e.reported_by?.id,
      e2e.reported_by?.app_id,
    ]).toEqual(["reported", "check_run", c.id, null]);
    // The same contexts from any source: the reports count, as before.
    const any = await full(["lint", "e2e"]);
    expect([
      any.state,
      any.checks.map((x) => [x.app_id, x.satisfied_by?.login]),
    ]).toEqual([
      "success",
      [
        [null, "bot"],
        [null, "bot"],
      ],
    ]);
  });
});

describe("sealed boxes and log archives", () => {
  it("opens what crypto_box_seal sealed to the key, and nothing else", async () => {
    const { newKeyPair, seal, sealOpen } = await import("../src/ci/sealed");
    const kp = newKeyPair();
    const m = new TextEncoder().encode("hunter2");
    expect(
      new TextDecoder().decode(
        sealOpen(seal(m, kp.publicKey), kp.publicKey, kp.secretKey),
      ),
    ).toBe("hunter2");
    const other = newKeyPair();
    expect(
      sealOpen(seal(m, other.publicKey), kp.publicKey, kp.secretKey),
    ).toBeUndefined();
    expect(
      sealOpen(new Uint8Array(10), kp.publicKey, kp.secretKey),
    ).toBeUndefined();
  });

  it("writes a ZIP whose central directory matches its entries", async () => {
    const { zipStream } = await import("../src/ci/zip");
    const enc = new TextEncoder();
    const body = (s: string) => new Response(enc.encode(s)).body!;
    const bytes = new Uint8Array(
      await new Response(
        zipStream([
          { name: "1_build.txt", size: 6, body: body("hello\n") },
          { name: "2_test (a, b).txt", size: 0, body: null },
        ]),
      ).arrayBuffer(),
    );
    const v = new DataView(bytes.buffer);
    const end = bytes.length - 22;
    expect(v.getUint32(end, true)).toBe(0x06054b50);
    expect(v.getUint16(end + 10, true)).toBe(2);
    const cd = v.getUint32(end + 16, true);
    expect(v.getUint32(cd, true)).toBe(0x02014b50);
    expect(v.getUint32(cd + 16, true)).toBe(0x363a3020); // CRC-32 of "hello\n"
    expect(v.getUint32(cd + 24, true)).toBe(6);
  });
});

describe("pending dispatches (no runner yet)", () => {
  const R = "acceptance/x";
  const pending = (state: DurableObjectState) =>
    state.storage.sql
      .exec<{ state: string; tries: number; next_at: number | null }>(
        "SELECT state, tries, next_at FROM ci_dispatches ORDER BY at DESC LIMIT 1",
      )
      .one();

  it("a re-run the runner refused waits, is retried by the alarm with backoff, and is sent once the runner takes it", async () => {
    const stub = await fresh();
    const reg = await register(stub);
    await stub.ci("jobUpdate", {
      repo: R,
      id: reg.jobIds.build,
      update: { status: "completed", conclusion: "failure", steps: [] },
    });
    const { dispatch } = (await stub.ci("rerun", {
      repo: R,
      id: reg.runId,
      failedOnly: true,
      actor: { login: "alice", type: "Bot" },
    })) as { dispatch: { dispatchId: string } };
    await stub.ci("dispatchFailed", {
      repo: R,
      id: dispatch.dispatchId,
      error: "runner unreachable",
    });
    const run = (await stub.ci("getRun", { repo: R, id: reg.runId })) as {
      status: string;
      waiting_for_runner: { tries: number; last_error: string } | null;
    };
    expect(run.status).toBe("queued");
    expect(run.waiting_for_runner).toMatchObject({
      tries: 1,
      last_error: "runner unreachable",
    });
    const alarm = await runInDurableObject(stub, (_: Repo, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm! - Date.now()).toBeLessThan(20_000);
    await runInDurableObject(stub, async (_: Repo, state) => {
      const s = new CiStore(state.storage, env, "");
      // Refused again: two tries, the next one later.
      expect(
        await s.retryDispatches(async () => "still down", Date.now() + 20_000),
      ).toBe(1);
      const p = pending(state);
      expect([p.state, p.tries]).toEqual(["pending", 2]);
      expect(p.next_at! - Date.now()).toBeGreaterThan(25_000);
      // The watchdog leaves a run whose dispatch is pending alone, however long it waits.
      expect(await s.watchdog(Date.now() + STALL_MS * 3)).toBe(0);
      // Taken.
      const sent: string[] = [];
      expect(
        await s.retryDispatches(
          async (d) => (sent.push(d.dispatchId), undefined),
          Date.now() + 60_000,
        ),
      ).toBe(1);
      expect(sent).toEqual([dispatch.dispatchId]);
      expect(pending(state).state).toBe("sent");
    });
    const after = (await stub.ci("getRun", {
      repo: R,
      id: reg.runId,
    })) as {
      waiting_for_runner: unknown;
    };
    expect(after.waiting_for_runner).toBeNull();
  });

  it("a workflow dispatch no runner ever takes fails its placeholder run with a job saying why; the runner's registration fills a placeholder in", async () => {
    const stub = await fresh();
    await register(stub); // the repo's CI state exists
    const ids = await runInDurableObject(stub, (_: Repo, state) => {
      const s = new CiStore(state.storage, env, R);
      const mk = () => {
        const d = s.newDispatch({
          repo: R,
          event: "workflow_dispatch",
          sha: SHA,
          ref: "refs/heads/main",
          actor: "alice",
          workflow: ".github/workflows/deploy.yml",
        });
        const runId = s["placeholderRun"](d, Date.now());
        s.sql.exec(
          "UPDATE ci_dispatches SET run_id = ? WHERE id = ?",
          runId,
          d.dispatchId,
        );
        return { dispatchId: d.dispatchId, runId };
      };
      return { lost: mk(), found: mk() };
    });
    const queued = (await stub.ci("getRun", {
      repo: R,
      id: ids.lost.runId,
    })) as { status: string; name: string; run_number: number };
    expect([queued.status, queued.name, queued.run_number]).toEqual([
      "queued",
      "deploy",
      1,
    ]);
    // The runner registers the second: same run, now with its jobs and the workflow's name.
    const reg = (await stub.ci("register", {
      repo: R,
      dispatchId: ids.found.dispatchId,
      workflowPath: ".github/workflows/deploy.yml",
      workflowName: "Deploy",
      sha: SHA,
      ref: "refs/heads/main",
      event: "workflow_dispatch",
      actor: "alice",
      jobs: [{ key: "ship", name: "ship", needs: [] }],
    })) as { runId: number };
    expect(reg.runId).toBe(ids.found.runId);
    expect(
      (
        (await stub.ci("getRun", { repo: R, id: reg.runId })) as {
          name: string;
        }
      ).name,
    ).toBe("Deploy");
    // The first: past the horizon, failed with a reason.
    await runInDurableObject(stub, async (_: Repo, state) => {
      const s = new CiStore(state.storage, env, "");
      await s.retryDispatches(async () => "down", Date.now() + 120_000);
      await s.retryDispatches(
        async () => "up, too late",
        Date.now() + DISPATCH_HORIZON_MS + 120_000,
      );
    });
    const lost = (await stub.ci("getRun", {
      repo: R,
      id: ids.lost.runId,
    })) as {
      status: string;
      conclusion: string;
    };
    expect([lost.status, lost.conclusion]).toEqual(["completed", "failure"]);
    const jobs = (await stub.ci("runJobs", {
      repo: R,
      id: ids.lost.runId,
      all: false,
      attempt: null,
      limit: 10,
      offset: 0,
    })) as { jobs: { id: number; name: string }[] };
    expect(jobs.jobs.map((j) => j.name)).toEqual(["(runner)"]);
    const [runnerJob] = jobs.jobs;
    if (runnerJob === undefined) throw new Error("no (runner) job");
    const why = (await stub.ci("getCheck", {
      repo: R,
      id: runnerJob.id,
    })) as {
      output: { title: string; summary: string };
    };
    expect(why.output.title).toBe("No runner took this run");
    expect(why.output.summary).toMatch(
      /1 try\) and none took it; the last answer: down/,
    );
  });

  it("a dispatch the runner refuses for good is not retried: it fails visibly, as a check on the commit", async () => {
    const stub = await fresh();
    await register(stub);
    const group = "c".repeat(40);
    await runInDurableObject(stub, async (_: Repo, state) => {
      const s = new CiStore(state.storage, env, R);
      s.newDispatch({
        repo: R,
        event: "merge_group",
        sha: group,
        ref: "refs/heads/gh-readonly-queue/main/pr-1-x",
        actor: "alice",
        mergeGroup: { baseRef: "refs/heads/main", baseSha: SHA },
      });
      const tries: string[] = [];
      // A 400 from the runner (what an event it doesn't handle got): final, so one try only.
      const refuse = async () => (
        tries.push("x"),
        {
          refused:
            "The runner refused this merge_group run: the runner answered 400",
          title: "Not started: the runner refused it",
          context: "githost/ci",
        }
      );
      expect(await s.retryDispatches(refuse, Date.now() + 60_000)).toBe(1);
      expect(await s.retryDispatches(refuse, Date.now() + 600_000)).toBe(0);
      expect(tries).toHaveLength(1);
      const d = state.storage.sql
        .exec<{ state: string }>(
          "SELECT state FROM ci_dispatches WHERE json_extract(body, '$.sha') = ?",
          group,
        )
        .one();
      expect(d.state).toBe("failed");
      const c = state.storage.sql
        .exec<{ name: string; conclusion: string; output: string }>(
          "SELECT name, conclusion, output FROM ci_checks WHERE head_sha = ?",
          group,
        )
        .one();
      expect([c.name, c.conclusion]).toEqual(["githost/ci", "failure"]);
      expect(JSON.parse(c.output)).toMatchObject({
        title: "Not started: the runner refused it",
        summary: stringMatching(/answered 400/),
      });
    });
  });

  it("cancelling a run no runner took ends it at once", async () => {
    const stub = await fresh();
    await register(stub);
    const runId = await runInDurableObject(stub, (_: Repo, state) => {
      const s = new CiStore(state.storage, env, R);
      return s["placeholderRun"](
        s.newDispatch({
          repo: R,
          event: "workflow_dispatch",
          sha: SHA,
          ref: "refs/heads/main",
          actor: "alice",
          workflow: ".github/workflows/ci.yml",
        }),
        Date.now(),
      );
    });
    const r = (await stub.ci("cancel", { repo: R, id: runId })) as {
      pending: boolean;
    };
    expect(r.pending).toBe(true);
    const run = (await stub.ci("getRun", { repo: R, id: runId })) as {
      status: string;
      conclusion: string;
    };
    expect([run.status, run.conclusion]).toEqual(["completed", "cancelled"]);
  });
});

describe("fork pull requests and failure notifications", () => {
  async function dispatchAndRegister(
    stub: Awaited<ReturnType<typeof fresh>>,
    d: Record<string, unknown>,
    ref: string,
    event: string,
  ) {
    await stub.ci("putSecret", {
      repo: "acceptance/x",
      name: "TOKEN",
      value: "s3cret",
    });
    const dispatchId = await runInDurableObject(
      stub,
      (_: Repo, state) =>
        new CiStore(state.storage, env, "acceptance/x").newDispatch({
          repo: "acceptance/x",
          sha: SHA,
          ref,
          actor: "bob",
          event,
          ...d,
        }).dispatchId,
    );
    return (await stub.ci("register", {
      repo: "acceptance/x",
      dispatchId,
      workflowPath: ".github/workflows/ci.yml",
      workflowName: "CI",
      sha: SHA,
      ref,
      event,
      actor: "bob",
      jobs: [{ key: "build", name: "build", needs: [] }],
    })) as {
      runId: number;
      jobIds: Record<string, number>;
      secrets: Record<string, string>;
    };
  }

  it("a pull request from a fork gets no secrets; one from the same repository does", async () => {
    const pr = {
      number: 3,
      baseRef: "main",
      baseSha: SHA,
      headRef: "feature",
      action: "opened",
    };
    // No access tables here, so the author can't write and the run waits: secrets stay empty either way.
    const forked = await dispatchAndRegister(
      await fresh(),
      { pr: { ...pr, fork: true } },
      "refs/pull/3/head",
      "pull_request",
    );
    expect(forked.secrets).toEqual({});
    const same = await dispatchAndRegister(
      await fresh(),
      { pr },
      "refs/pull/3/head",
      "pull_request",
    );
    expect(same.secrets).toEqual({ TOKEN: "s3cret" });
  });

  it("a pull request from a fork gets a read-only GITHUB_TOKEN, whatever the workflow asks", async () => {
    const pr = {
      number: 4,
      baseRef: "main",
      baseSha: SHA,
      headRef: "feature",
      action: "opened",
    };
    const claimsOf = async (fork: boolean) => {
      const stub = await fresh();
      // The token names the repository by key: the Repo DO's meta (set when a repository is created).
      await runInDurableObject(stub, (_: Repo, state) => {
        state.storage.sql.exec(
          "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)",
        );
        state.storage.sql.exec(
          "INSERT OR REPLACE INTO meta VALUES ('key', 'r42')",
        );
        // bob writes here, so his fork's run doesn't wait for approval (that has its own tests).
        state.storage.sql.exec(ACCESS_SCHEMA);
        state.storage.sql.exec(
          "INSERT INTO access_meta (id, owner, owner_type, name, created_at) VALUES (42, 'acceptance', 'Organization', 'x', 0)",
        );
        setCollaborator(state.storage.sql, {
          login: "bob",
          type: "User",
          role: "write",
          refs: null,
          paths: null,
        });
      });
      await stub.ci("putSecret", {
        repo: "acceptance/x",
        name: "TOKEN",
        value: "s3cret",
      });
      const dispatchId = await runInDurableObject(
        stub,
        (_: Repo, state) =>
          new CiStore(state.storage, env, "acceptance/x").newDispatch({
            repo: "acceptance/x",
            sha: SHA,
            ref: "refs/pull/4/head",
            actor: "bob",
            event: "pull_request",
            pr: fork ? { ...pr, fork, author: "bob" } : pr,
          }).dispatchId,
      );
      const reg = (await stub.ci("register", {
        repo: "acceptance/x",
        dispatchId,
        workflowPath: ".github/workflows/ci.yml",
        workflowName: "CI",
        sha: SHA,
        ref: "refs/pull/4/head",
        event: "pull_request",
        actor: "bob",
        jobs: [
          {
            key: "build",
            name: "build",
            needs: [],
            permissions: {
              contents: "write",
              issues: "write",
              metadata: "read",
            },
          },
        ],
      })) as { jobIds: Record<string, number> };
      const { token } = (await stub.ci("jobUpdate", {
        repo: "acceptance/x",
        id: reg.jobIds.build,
        update: { status: "in_progress", steps: [] },
      })) as { token: string };
      return (await verifyJobToken(env, token))!;
    };
    expect((await claimsOf(true)).perms).toEqual({
      contents: "read",
      issues: "read",
      metadata: "read",
    });
    expect((await claimsOf(false)).perms).toEqual({
      contents: "write",
      issues: "write",
      metadata: "read",
    });
  });

  it("a failed run notifies whoever triggered it, even as the actor; a successful one notifies nobody", async () => {
    /** A workflow_run event's action and the notification it carries. */
    interface Notified {
      action: string;
      subject: { type: string; title: string; url: string };
      participants: { login: string; reason: string; self: boolean }[];
    }
    const notes = async (stub: Awaited<ReturnType<typeof fresh>>) =>
      runInDurableObject(stub, (_: Repo, state) =>
        state.storage.sql
          .exec<{ action: string; notify: string | null }>(
            "SELECT action, notify FROM repo_events WHERE type = 'workflow_run' ORDER BY seq",
          )
          .toArray()
          .filter((e) => e.notify !== null)
          .map((e): Notified => ({
            action: e.action,
            ...(JSON.parse(e.notify!) as Omit<Notified, "action">),
          })),
      );
    const done = async (
      stub: Awaited<ReturnType<typeof fresh>>,
      reg: { jobIds: Record<string, number> },
      conclusion: string,
    ) => {
      const id = reg.jobIds.build;
      if (id === undefined) throw new Error("no build job registered");
      await stub.ci("jobUpdate", {
        repo: "acceptance/x",
        id,
        update: { status: "in_progress", steps: [] },
      });
      await stub.ci("jobUpdate", {
        repo: "acceptance/x",
        id,
        update: { status: "completed", conclusion, steps: [] },
      });
    };
    const ok = await fresh();
    const r1 = await register(ok);
    await done(ok, r1, "success");
    expect(await notes(ok)).toEqual([]);

    const bad = await fresh();
    const r2 = await register(bad);
    await done(bad, r2, "failure");
    const [n] = await notes(bad);
    assert(n !== undefined, "no notification");
    expect(n.action).toBe("completed");
    expect(n.subject).toMatchObject({
      type: "CheckSuite",
      title: "CI #1 failed on main",
    });
    expect(n.subject.url).toMatch(new RegExp(`/actions/runs/${r2.runId}$`));
    expect(n.participants).toEqual([
      { login: "alice", reason: "ci_activity", self: true },
    ]);
  });
});

describe("approval for runs from forks", () => {
  const PR = {
    number: 7,
    baseRef: "main",
    baseSha: SHA,
    headRef: "feature",
    action: "opened",
    fork: true,
    author: "mallory",
  };
  type Reg = {
    runId: number;
    attempt: number;
    jobIds: Record<string, number>;
    cancelled: boolean;
    approval?: string;
    secrets: Record<string, string>;
  };
  async function forkRun(
    stub: Awaited<ReturnType<typeof fresh>>,
    // `association` is extra: the pull's author_association, which must not decide.
    pr: NonNullable<Dispatch["pr"]> & { association?: string },
    grants: [string, Role][] = [],
    authorChain?: unknown[],
  ) {
    const dispatchId = await runInDurableObject(stub, (_: Repo, state) => {
      state.storage.sql.exec(ACCESS_SCHEMA);
      if (authorChain !== undefined) {
        // The pull's row as openPull leaves it, as far as this needs: its author's chain (the rest filled in blank).
        const cols = state.storage.sql
          .exec<{
            name: string;
            type: string;
            notnull: number;
            dflt_value: SqlStorageValue;
            pk: number;
          }>("PRAGMA table_info(reviews)")
          .toArray()
          .filter((c) => c.notnull > 0 && c.dflt_value === null && c.pk === 0);
        state.storage.sql.exec(
          `INSERT INTO reviews (id, author_chain${cols.map((c) => `, ${c.name}`).join("")}) VALUES (?, ?${cols.map(() => ", ?").join("")})`,
          pr.number,
          JSON.stringify(authorChain),
          ...cols.map((c) => (/INT/i.test(c.type) ? 0 : "")),
        );
      }
      state.storage.sql.exec(
        "INSERT INTO access_meta (id, owner, owner_type, name, created_at) VALUES (1, 'acceptance', 'Organization', 'x', 0)",
      );
      for (const [login, role] of grants)
        setCollaborator(state.storage.sql, {
          login,
          type: "User",
          role: role,
          refs: null,
          paths: null,
        });
      return new CiStore(state.storage, env, "acceptance/x").newDispatch({
        repo: "acceptance/x",
        sha: SHA,
        ref: "refs/pull/7/head",
        actor: "mallory",
        event: "pull_request",
        pr,
      }).dispatchId;
    });
    const req = {
      repo: "acceptance/x",
      dispatchId,
      workflowPath: ".github/workflows/ci.yml",
      workflowName: "CI",
      sha: SHA,
      ref: "refs/pull/7/head",
      event: "pull_request",
      actor: "mallory",
      jobs: [{ key: "build", name: "build", needs: [] }],
    };
    return {
      reg: (await stub.ci("register", req)) as Reg,
      again: async () => (await stub.ci("register", req)) as Reg,
    };
  }
  const held = (r: Reg) =>
    r.cancelled &&
    r.approval === "required" &&
    Object.keys(r.jobIds).length === 0;

  // One case each (each a fresh Repo DO and a run, about 300 ms): together they took 3 s of one
  // case's 5 s, and timed out under the gate's parallel load (projects/platform/issues/
  // ci-test-times-out-under-load.md).
  const { fork: _fork, ...SAME_REPO } = PR;
  it.each<
    [
      string,
      NonNullable<Dispatch["pr"]> & { association?: string },
      [string, Role][],
      boolean,
    ]
  >([
    ["an outsider waits", PR, [], true],
    ["a reader waits", PR, [["mallory", "read"]], true],
    ["triage waits", PR, [["mallory", "triage"]], true],
    ["a direct writer doesn't", PR, [["mallory", "write"]], false],
    [
      "maintain doesn't, whatever the login's case",
      PR,
      [["Mallory", "maintain"]],
      false,
    ],
    ["an admin doesn't", PR, [["mallory", "admin"]], false],
    ["the owner doesn't", { ...PR, author: "acceptance" }, [], false],
    // author_association (collab: as of the PR's opening, display-only) doesn't decide.
    [
      "COLLABORATOR association alone still waits",
      { ...PR, association: "COLLABORATOR" },
      [],
      true,
    ],
    [
      "a writer with association NONE doesn't",
      { ...PR, association: "NONE" },
      [["mallory", "write"]],
      false,
    ],
    // A pull request from the same repository never waits.
    [
      "a pull request from the same repository never waits",
      SAME_REPO,
      [],
      false,
    ],
  ])(
    "who waits, decided live from this repository's grants: %s",
    async (_what, pr, grants, waits) => {
      expect(held((await forkRun(await fresh(), pr, grants)).reg)).toBe(waits);
    },
  );

  it("an agent author is capped by its chain (V2): a narrowed agent's fork pull request is held", async () => {
    const chain = [{ id: 5, login: "mal-person", type: "User" }];
    // The agent writes, its person only reads: held, as can() would refuse it a write.
    expect(
      held(
        (
          await forkRun(
            await fresh(),
            PR,
            [
              ["mallory", "write"],
              ["mal-person", "read"],
            ],
            chain,
          )
        ).reg,
      ),
    ).toBe(true);
    // Its person has no role here at all: held.
    expect(
      held(
        (await forkRun(await fresh(), PR, [["mallory", "admin"]], chain)).reg,
      ),
    ).toBe(true);
    // Both write: it runs.
    expect(
      held(
        (
          await forkRun(
            await fresh(),
            PR,
            [
              ["mallory", "write"],
              ["mal-person", "write"],
            ],
            chain,
          )
        ).reg,
      ),
    ).toBe(false);
  });

  it("a held run starts nothing until a writer approves it; then it runs in the same attempt, approval on record", async () => {
    const stub = await fresh();
    const { reg, again } = await forkRun(stub, PR);
    expect(held(reg)).toBe(true);
    expect(reg.secrets).toEqual({});
    expect(held(await again())).toBe(true);
    const R7 = "acceptance/x";
    const run = (await stub.ci("getRun", { repo: R7, id: reg.runId })) as {
      status: string;
      conclusion: string;
      approved_by: unknown;
    };
    expect([run.status, run.conclusion, run.approved_by]).toEqual([
      "completed",
      "action_required",
      null,
    ]);
    const jobs = (await stub.ci("runJobs", {
      repo: R7,
      id: reg.runId,
      all: false,
      attempt: null,
      limit: 10,
      offset: 0,
    })) as { jobs: { id: number; name: string; conclusion: string }[] };
    expect(jobs.jobs.map((j) => [j.name, j.conclusion])).toEqual([
      ["Approval required", "action_required"],
    ]);
    const [approvalJob] = jobs.jobs;
    if (approvalJob === undefined) throw new Error("no approval job");
    const why = (await stub.ci("getCheck", {
      repo: R7,
      id: approvalJob.id,
    })) as { output: { summary: string } };
    expect(why.output.summary).toMatch(
      /@mallory can't write to this repository/,
    );
    // A re-run doesn't get around it.
    expect(
      await stub.ci("rerun", {
        repo: R7,
        id: reg.runId,
        failedOnly: false,
        actor: { login: "alice", type: "User" },
      }),
    ).toMatchObject({ $error: 403 });

    const ok = (await stub.ci("approve", {
      repo: R7,
      id: reg.runId,
      actor: { login: "alice", type: "User" },
    })) as {
      dispatch: {
        rerun: { runId: number };
        workflow: string;
        dispatchId: string;
      };
    };
    expect(ok.dispatch.rerun.runId).toBe(reg.runId);
    expect(ok.dispatch.workflow).toBe(".github/workflows/ci.yml");
    expect(
      await stub.ci("approve", {
        repo: R7,
        id: reg.runId,
        actor: { login: "alice", type: "User" },
      }),
    ).toMatchObject({ $error: 403 });
    const queued = (await stub.ci("getRun", {
      repo: R7,
      id: reg.runId,
    })) as {
      status: string;
      approved_by: { login: string };
      approved_at: string;
    };
    expect([queued.status, queued.approved_by.login]).toEqual([
      "queued",
      "alice",
    ]);
    expect(queued.approved_at).toMatch(/Z$/);

    const ran = (await stub.ci("register", {
      repo: R7,
      dispatchId: ok.dispatch.dispatchId,
      runId: reg.runId,
      workflowPath: ".github/workflows/ci.yml",
      workflowName: "CI",
      sha: SHA,
      ref: "refs/pull/7/head",
      event: "pull_request",
      actor: "mallory",
      jobs: [{ key: "build", name: "build", needs: [] }],
    })) as Reg;
    expect([ran.cancelled, ran.attempt, Object.keys(ran.jobIds)]).toEqual([
      false,
      1,
      ["build"],
    ]);
    expect(ran.secrets).toEqual({});
    const after = (await stub.ci("runJobs", {
      repo: R7,
      id: reg.runId,
      all: true,
      attempt: null,
      limit: 10,
      offset: 0,
    })) as { jobs: { name: string }[] };
    expect(after.jobs.map((j) => j.name)).toEqual(["build"]);
    const approvals = await runInDurableObject(stub, (_: Repo, state) =>
      state.storage.sql
        .exec<{ actor: string }>(
          "SELECT actor FROM repo_events WHERE type = 'workflow_run' AND action = 'approved'",
        )
        .toArray(),
    );
    expect(approvals.length).toBe(1);
    const [approval] = approvals;
    if (approval === undefined) throw new Error("no approved event");
    expect(approval.actor).toMatch(/alice/);
  });
});

describe("R2 keys under the repository's storage key", () => {
  it("CiStore reads r<id> from the Repo DO's meta, and log ops hand it to the runner's routes", async () => {
    const stub = await fresh();
    await runInDurableObject(stub, (_: Repo, state) => {
      state.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
      );
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO meta VALUES ('key', 'r42')",
      );
    });
    const reg = await register(stub);
    const allowed = (await stub.ci("logAllowed", {
      repo: "acceptance/x",
      id: reg.jobIds.build,
    })) as { key: string };
    const stored = (await stub.ci("logStored", {
      repo: "acceptance/x",
      id: reg.jobIds.build,
      seq: 0,
    })) as { key: string };
    expect([allowed.key, stored.key]).toEqual(["r42", "r42"]);
    expect([
      liveKey("r42", 7, 0),
      logKey("r42", 7),
      artifactKey("r42", 3),
      summaryKey("r42", 7),
    ]).toEqual([
      "ci/live/r42/7/0",
      "ci/r42/logs/7",
      "ci/r42/artifacts/3.zip",
      "ci/r42/summaries/7",
    ]);
  });

  it("an artifact upload id carries its key, bound to the repository, artifact and job", async () => {
    const e = { ...env, INTERNAL_SECRET: "s3cret" };
    const tok = await sealUpload(
      e,
      "ci/r42/artifacts/3.zip",
      "r2-upload-xyz",
      "Acme/Widgets",
      3,
      9,
    );
    expect(await openUpload(e, tok, "acme/widgets", 3, 9)).toEqual({
      key: "ci/r42/artifacts/3.zip",
      uploadId: "r2-upload-xyz",
    });
    // Another repository, artifact or job, another secret, or any edit: refused.
    expect(await openUpload(e, tok, "acme/other", 3, 9)).toBeUndefined();
    expect(await openUpload(e, tok, "acme/widgets", 4, 9)).toBeUndefined();
    expect(await openUpload(e, tok, "acme/widgets", 3, 8)).toBeUndefined();
    expect(
      await openUpload(
        { ...e, INTERNAL_SECRET: "other" },
        tok,
        "acme/widgets",
        3,
        9,
      ),
    ).toBeUndefined();
    const [k, u, mac] = tok.split(".");
    const forged = `${btoa("ci/r7/artifacts/3.zip").replace(/=+$/, "")}.${u}.${mac}`;
    expect(await openUpload(e, forged, "acme/widgets", 3, 9)).toBeUndefined();
    expect(
      await openUpload(e, `${k}.${u}`, "acme/widgets", 3, 9),
    ).toBeUndefined();
    expect(
      await openUpload(e, `${k}.${u}.${mac}x`, "acme/widgets", 3, 9),
    ).toBeUndefined();
    expect(
      await openUpload(e, "garbage", "acme/widgets", 3, 9),
    ).toBeUndefined();
  });
});

describe("conditional reads (CI's change counter)", () => {
  it("answers not-modified to its own tag, and a write or another caller's tag gets the body", async () => {
    const { conditionalTag } = await import("../src/api/etag");
    const stub = await fresh();
    const reg = await register(stub);
    const read = (inm: string | null, who = "rita") =>
      stub
        .ci("listRuns", {
          repo: "acceptance/x",
          filter: {},
          limit: 30,
          offset: 0,
          $cond: { who, url: "/api/v3/repos/acceptance/x/actions/runs", inm },
        })
        .then(
          (v) =>
            v as {
              $version: string;
              $notModified?: boolean;
              total_count?: number;
              $body?: { total_count: number };
            },
        );
    const a = await read(null);
    expect(a.$body?.total_count).toBe(1);
    const tag = await conditionalTag(
      "rita",
      "/api/v3/repos/acceptance/x/actions/runs",
      a.$version,
    );
    expect(await read(tag)).toEqual({
      $version: a.$version,
      $notModified: true,
      total_count: 1,
    });
    expect((await read(tag, "olga")).$body).toBeDefined();
    // A read moves nothing; a write does.
    expect((await read(null)).$version).toBe(a.$version);
    await stub.ci("jobUpdate", {
      repo: "acceptance/x",
      id: reg.jobIds.build,
      update: { status: "in_progress", steps: [] },
    });
    const b = await read(tag);
    expect(b.$version).not.toBe(a.$version);
    expect(b.$body?.total_count).toBe(1);
  });
});

describe("check-run annotations", () => {
  const ann = (line: number, extra: Record<string, unknown> = {}) => ({
    path: "src/a.ts",
    start_line: line,
    end_line: line,
    annotation_level: "failure",
    message: `m${line}`,
    ...extra,
  });
  it("a job's annotations append, beyond the cap are counted not stored, and malformed ones count as dropped", async () => {
    const { MAX_PER_CHECK } = await import("../src/ci/annotations");
    const stub = await fresh();
    const reg = await register(stub);
    const r = "acceptance/x";
    const id = reg.jobIds.build;
    await stub.ci("jobUpdate", {
      repo: r,
      id,
      update: {
        status: "in_progress",
        steps: [],
        annotations: [
          ann(3, { start_column: 5, end_column: 2, title: "t" }),
          { path: "", start_line: 1 },
        ],
      },
    });
    // Up to the cap, 200 a report (the runner sends ≤ 50).
    for (let i = 0; i < Math.ceil(MAX_PER_CHECK / 200); i++)
      await stub.ci("jobUpdate", {
        repo: r,
        id,
        update: {
          status: "in_progress",
          steps: [],
          annotations: Array.from({ length: 200 }, (_, k) => ann(10 + k)),
        },
      });
    await stub.ci("jobUpdate", {
      repo: r,
      id,
      update: {
        status: "completed",
        conclusion: "failure",
        steps: [],
        annotationsDropped: 7,
      },
    });
    const sent = 1 + 200 * Math.ceil(MAX_PER_CHECK / 200);
    const check = (await stub.ci("getCheck", { repo: r, id })) as {
      output: { annotations_count: number; annotations_dropped: number };
    };
    expect(check.output.annotations_count).toBe(sent + 1 + 7);
    expect(check.output.annotations_dropped).toBe(sent + 1 + 7 - MAX_PER_CHECK);
    const page = (await stub.ci("listAnnotations", {
      repo: r,
      id,
      limit: 2,
      offset: 0,
    })) as { total_count: number; annotations: Record<string, unknown>[] };
    expect(page.total_count).toBe(MAX_PER_CHECK);
    const [first] = page.annotations;
    if (first === undefined) throw new Error("no annotation on the first page");
    expect(first).toMatchObject({
      path: "src/a.ts",
      start_line: 3,
      start_column: 2,
      end_column: 5,
      annotation_level: "failure",
      title: "t",
      message: "m3",
    });
    expect(first.blob_href).toMatch(new RegExp(`/blob/${SHA}/src/a\\.ts$`));
    // A finished job takes no more.
    await stub.ci("jobUpdate", {
      repo: r,
      id,
      update: { status: "in_progress", steps: [], annotations: [ann(1)] },
    });
    expect(
      (
        (await stub.ci("getCheck", { repo: r, id })) as {
          output: { annotations_count: number };
        }
      ).output.annotations_count,
    ).toBe(sent + 1 + 7);
  });
  it("an agent's check run appends across updates; a commit's newest check run per name answers for the Files tab", async () => {
    const stub = await fresh();
    const r = "acceptance/x";
    const who = { login: "bot", type: "Bot" };
    const check = {
      name: "lint",
      head_sha: SHA,
      status: "in_progress",
      conclusion: null,
      started_at: null,
      completed_at: null,
      details_url: null,
      external_id: null,
      output: null,
    };
    const a = (await stub.ci("createCheck", {
      repo: r,
      check,
      actor: who,
      annotations: [ann(2)],
    })) as { id: number };
    await stub.ci("updateCheck", {
      repo: r,
      id: a.id,
      patch: {},
      actor: who,
      annotations: [ann(1, { path: "b.md", annotation_level: "notice" })],
    });
    expect(
      (
        (await stub.ci("getCheck", { repo: r, id: a.id })) as {
          output: { annotations_count: number };
        }
      ).output.annotations_count,
    ).toBe(2);
    const forSha = async (path: string | null) =>
      (await stub.ci("annotationsForSha", {
        repo: r,
        ref: SHA,
        path,
        limit: 30,
        offset: 0,
      })) as {
        total_count: number;
        annotations: {
          path: string;
          start_line: number;
          check_run: { name: string };
        }[];
      };
    const all = await forSha(null);
    expect(all.annotations.map((x) => [x.path, x.start_line])).toEqual([
      ["b.md", 1],
      ["src/a.ts", 2],
    ]);
    expect((await forSha("b.md")).total_count).toBe(1);
    // A newer check run of the same name replaces the older one's annotations.
    await stub.ci("createCheck", {
      repo: r,
      check,
      actor: who,
      annotations: [ann(9)],
    });
    expect((await forSha(null)).annotations.map((x) => x.start_line)).toEqual([
      9,
    ]);
  });
});

describe("CI secrets at rest", () => {
  const raw = (stub: Awaited<ReturnType<typeof fresh>>) =>
    runInDurableObject(stub, (_: Repo, state) => ({
      rows: state.storage.sql
        .exec<{ name: string; value: string }>(
          "SELECT name, value FROM ci_secrets ORDER BY name",
        )
        .toArray(),
      sk: state.storage.sql
        .exec<{ v: string }>("SELECT v FROM ci_meta WHERE k = 'secrets_sk'")
        .toArray()[0]?.v,
    }));

  it("keeps no secret, and no private key, readable in storage", async () => {
    const { seal } = await import("../src/ci/sealed");
    const stub = await fresh();
    await stub.ci("putSecret", {
      repo: "acceptance/x",
      name: "PLAIN",
      value: "hunter2",
    });
    // GitHub's way: sealed to the repository's public key.
    const pk = (await stub.ci("publicKey", { repo: "acceptance/x" })) as {
      key_id: string;
      key: string;
    };
    const sealed = seal(
      new TextEncoder().encode("swordfish"),
      Uint8Array.from(atob(pk.key), (c) => c.charCodeAt(0)),
    );
    const put = await stub.ci("putSecret", {
      repo: "acceptance/x",
      name: "SEALED",
      encrypted: btoa(String.fromCharCode(...sealed)),
      keyId: pk.key_id,
    });
    expect(put).toEqual({ created: true });
    const { rows, sk } = await raw(stub);
    expect(rows.map((r) => r.name)).toEqual(["PLAIN", "SEALED"]);
    for (const r of rows) {
      expect(r.value).toMatch(/^v1\.t1\./);
      expect(r.value).not.toContain("hunter2");
      expect(r.value).not.toContain("swordfish");
    }
    expect(sk).toMatch(/^v1\.t1\./);
  });

  it("opens a value only for its repository and name; plain and older keys open stale", async () => {
    const { atRest } = await import("../src/ci/at-rest");
    const key = (kid: string, c: string) => ({ kid, key: btoa(c.repeat(32)) });
    const k1 = { CI_SECRETS_KEYS: JSON.stringify([key("k1", "a")]) };
    const at = (await atRest(k1, "r1"))!;
    const stored = await at.seal("TOKEN", "s3cret");
    expect(await at.open("TOKEN", stored)).toEqual({
      text: "s3cret",
      stale: false,
    });
    // Copied to another name, or another repository: it doesn't open.
    expect(await at.open("OTHER", stored)).toBeUndefined();
    expect(
      await (await atRest(k1, "r2"))!.open("TOKEN", stored),
    ).toBeUndefined();
    // Stored before encryption: opens as is, to be sealed again.
    expect(await at.open("TOKEN", "plain")).toEqual({
      text: "plain",
      stale: true,
    });
    // Rotated: a new key first, the old one kept, opens it, to be sealed again under the new.
    const k2 = {
      CI_SECRETS_KEYS: JSON.stringify([key("k2", "b"), key("k1", "a")]),
    };
    const rotated = (await atRest(k2, "r1"))!;
    expect(await rotated.open("TOKEN", stored)).toEqual({
      text: "s3cret",
      stale: true,
    });
    expect(await rotated.seal("TOKEN", "s3cret")).toMatch(/^v1\.k2\./);
    // The old key dropped: it no longer opens.
    const only2 = { CI_SECRETS_KEYS: JSON.stringify([key("k2", "b")]) };
    expect(
      await (await atRest(only2, "r1"))!.open("TOKEN", stored),
    ).toBeUndefined();
    // No keys at all: nothing can be sealed.
    expect(await atRest({ CI_SECRETS_KEYS: "" }, "r1")).toBeUndefined();
  });

  it("replaces a key pair whose private key doesn't open here (a restore's, from another repository)", async () => {
    const { seal } = await import("../src/ci/sealed");
    const stub = await fresh();
    const pk = async () =>
      (await stub.ci("publicKey", { repo: "acceptance/x" })) as {
        key_id: string;
        key: string;
      };
    const first = await pk();
    expect((await pk()).key_id).toBe(first.key_id);
    // What a restore brings: another repository's pair, its private key bound to that one.
    await runInDurableObject(stub, (_: Repo, state) => {
      state.storage.sql.exec(
        "UPDATE ci_meta SET v = ? WHERE k = 'secrets_sk'",
        "v1.t1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      );
    });
    const second = await pk();
    expect(second.key_id).not.toBe(first.key_id);
    const sealed = seal(
      new TextEncoder().encode("swordfish"),
      Uint8Array.from(atob(second.key), (c) => c.charCodeAt(0)),
    );
    expect(
      await stub.ci("putSecret", {
        repo: "acceptance/x",
        name: "SEALED",
        encrypted: btoa(String.fromCharCode(...sealed)),
        keyId: second.key_id,
      }),
    ).toEqual({ created: true });
  });

  it("refuses to keep a secret without CI_SECRETS_KEYS", async () => {
    const stub = await fresh();
    const out = await runInDurableObject(stub, (_: Repo, state) =>
      ciOp(state.storage, { ...env, CI_SECRETS_KEYS: "" }, "putSecret", {
        repo: "acceptance/x",
        name: "TOKEN",
        value: "s3cret",
      }),
    );
    expect(JSON.stringify(out)).toContain("CI_SECRETS_KEYS");
    expect((await raw(stub)).rows).toEqual([]);
  });
});
