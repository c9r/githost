// Witnessed versus reported required checks (docs/api/repositories.md "Branch protection", required checks'
// app_id): a required check with app_id 15368 counts only a check run githost's runner made for
// a workflow job. An agent with write access posts its own green "gate" check run: under 15368
// the gate and the merge queue refuse it (blocker required_check_source), under null (any
// source, the default) it passes, as before. The test plays the runner's side through
// /internal/ci/* (fake-runner.ts), so it runs in the "ci" part while the fake runner is up.
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { must, type Helpers, type Resp } from "./types.ts";

interface Dispatch extends Record<string, unknown> {
  dispatchId: string;
  repo: string;
  ref: string;
  event: string;
  actor: string;
  sha: string;
}
interface Blocker {
  rule: string;
  hint: string;
}
interface Pull {
  number: number;
  head: { sha: string };
  merged: boolean;
  mergeable_state: string;
  merge_blockers?: Blocker[] | undefined;
}
interface RequiredCheck {
  context: string;
  app_id: number | null;
  state: string;
  satisfied_by: { type: string; app_id: number | null; login: string } | null;
  reported_by?: { login: string; type: string };
}
interface PullView {
  required_checks: RequiredCheck[];
}
interface Protection {
  required_status_checks: {
    contexts: string[];
    checks: { context: string; app_id: number | null }[];
  };
  message?: string;
}
interface Rule {
  type: string;
  parameters: { required_status_checks: unknown };
}
interface QueueEntry {
  pull_number: number;
  state: string;
  /** null until its group is built. */
  merge_group: { head_sha: string } | null;
  checks?: {
    contexts?: {
      name: string;
      app_id: number | null;
      reported_by: string;
      state: string;
    }[];
  };
}
interface MergeQueue {
  entries: QueueEntry[];
}
interface CheckRun {
  app?: { slug: string; id: number };
}

export async function witnessedChecks(t: Helpers) {
  const {
    BASE,
    call,
    ok,
    check,
    eq,
    git,
    remote,
    bearer,
    tmp,
    mk,
    runner,
    R: stamp,
  } = t;
  const expect: Helpers["expect"] = t.expect; // an assertion function must be called through an annotated name
  const R = `wit${stamp}`;
  const alice = await mk("witalice");
  const spoof = await mk("witspoof");
  await ok("POST", "/api/repos", {
    body: { name: R, writers: [alice.name, spoof.name], readers: [] },
  });
  const api = (p: string) => `/api/repos/${R}${p}`;
  const v3 = (p: string) => `/api/v3/repos/acceptance/${R}${p}`;
  const work = join(tmp, "witnessed");
  await git(tmp, "init", "-q", "-b", "main", work);
  mkdirSync(join(work, ".github/workflows"), { recursive: true });
  writeFileSync(
    join(work, ".github/workflows/gate.yml"),
    "name: Gate\non: [push, merge_group]\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
  );
  writeFileSync(join(work, "README.md"), "witnessed\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  await git(work, "push", "-q", remote(R, alice), "main");

  const wait = async <V>(
    f: () => Promise<V> | V,
    okf: (v: V) => boolean,
    what: string,
    ms = 60_000,
  ): Promise<V> => {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (okf(v)) return v;
      if (Date.now() - t0 > ms)
        throw new Error(
          `${what}: not after ${ms / 1000} s: ${JSON.stringify(v).slice(0, 400)}`,
        );
      await new Promise((r) => setTimeout(r, 150));
    }
  };
  const subrequests = (r: Resp) =>
    Number(r.headers.get("x-githost-subrequests"));
  const internal = async <T = unknown>(
    path: string,
    body: unknown,
    status = 200,
  ): Promise<T> => {
    const res = await fetch(BASE + path, {
      method: "POST",
      headers: {
        "x-githost-secret": runner.secret,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    expect(
      res.status === status,
      `POST ${path} → ${res.status} ${text}, want ${status}`,
    );
    return (text !== "" ? JSON.parse(text) : null) as T;
  };
  /** Play githost's runner: the dispatch for `sha` registers a run with one job, `gate`, which passes. */
  const runGate = async (sha: string) => {
    const d = (await wait(
      () =>
        runner.dispatches.find(
          (x) => x.repo === `acceptance/${R}` && x.sha === sha,
        ),
      (x) => x !== undefined,
      `dispatch for ${sha.slice(0, 7)}`,
    ))! as Dispatch;
    const reg = await internal<{ jobIds: Record<string, string> }>(
      "/internal/ci/runs",
      {
        dispatchId: d.dispatchId,
        repo: d.repo,
        workflowPath: ".github/workflows/gate.yml",
        workflowName: "Gate",
        sha,
        ref: d.ref,
        event: d.event,
        actor: d.actor,
        jobs: [{ key: "gate", name: "gate", needs: [] }],
      },
      201,
    );
    const J = `/internal/ci/jobs/acceptance/${R}/${reg.jobIds.gate}`;
    await internal(J, { status: "in_progress", steps: [] });
    await internal(J, {
      status: "completed",
      conclusion: "success",
      steps: [],
    });
    return reg;
  };
  /** The spoof: a writer posts its own green "gate" check run through the API. */
  const report = (sha: string) =>
    ok("POST", v3("/check-runs"), {
      auth: bearer(spoof),
      body: {
        name: "gate",
        head_sha: sha,
        status: "completed",
        conclusion: "success",
      },
    });
  const protect = (app_id: number | null, queue = false) =>
    call<Protection>("PUT", api("/branches/main/protection"), {
      body: {
        required_status_checks: {
          strict: false,
          checks: [{ context: "gate", app_id }],
        },
        required_pull_request_reviews: null,
        enforce_admins: true,
        restrictions: null,
        ...(queue
          ? {
              merge_queue: {
                check_response_timeout_minutes: 30,
                grouping_strategy: "ALLGREEN",
                max_entries_to_build: 5,
                max_entries_to_merge: 5,
                min_entries_to_merge: 1,
                min_entries_to_merge_wait_minutes: 0,
                merge_method: "MERGE",
              },
            }
          : {}),
      },
    });
  const branchPr = async (name: string) => {
    await git(work, "fetch", "-q", remote(R, alice), "main");
    await git(work, "checkout", "-q", "-B", name, "FETCH_HEAD");
    writeFileSync(join(work, `${name}.txt`), `${name}\n`);
    await git(work, "add", ".");
    await git(work, "commit", "-qm", `add ${name}`);
    await git(work, "push", "-q", remote(R, alice), name);
    return ok<Pull>("POST", api("/pulls"), {
      auth: bearer(alice),
      body: { title: `Add ${name}`, head: name, base: "main" },
    });
  };
  const pull = (n: number) =>
    call<Pull>("GET", v3(`/pulls/${n}`), { auth: bearer(alice) });
  const view = (n: number) =>
    call<PullView>("GET", v3(`/pulls/${n}/view`), { auth: bearer(alice) });

  await check(
    "witnessed: app_id 15368 round-trips in protection and as integration_id in the branch's rules; other app ids are refused",
    async () => {
      const r = await protect(15368);
      eq(r.status, 200, `PUT protection ${r.text}`);
      eq(
        [
          r.json.required_status_checks.contexts,
          r.json.required_status_checks.checks,
        ],
        [["gate"], [{ context: "gate", app_id: 15368 }]],
        "PUT's answer",
      );
      const g = await ok<Protection>("GET", v3("/branches/main/protection"));
      eq(
        g.required_status_checks.checks,
        [{ context: "gate", app_id: 15368 }],
        "GET protection",
      );
      const rules = await ok<Rule[]>("GET", v3("/rules/branches/main"), {
        auth: bearer(spoof),
      });
      eq(
        rules.find((x) => x.type === "required_status_checks")?.parameters
          .required_status_checks,
        [{ context: "gate", integration_id: 15368 }],
        "ruleset rule",
      );
      const bad = await protect(42);
      eq(bad.status, 422, `app_id 42: ${bad.text}`);
      expect(
        /15368/.test(bad.json.message!),
        `says what's accepted: ${bad.json.message}`,
      );
      // Null, -1 and the legacy contexts list all mean any source.
      eq(
        (
          await ok<Protection>("PUT", api("/branches/main/protection"), {
            body: {
              required_status_checks: {
                strict: false,
                contexts: ["a"],
                checks: [{ context: "b", app_id: -1 }],
              },
              required_pull_request_reviews: null,
              enforce_admins: true,
              restrictions: null,
            },
          })
        ).required_status_checks.checks,
        [
          { context: "a", app_id: null },
          { context: "b", app_id: null },
        ],
        "any source",
      );
    },
  );

  let ceiling = { pull: 0, view: 0 };
  await check(
    "witnessed: under 15368 a reported gate blocks (required_check_source) and the runner's job satisfies it; under null the report passes",
    async () => {
      eq((await protect(15368)).status, 200, "protect");
      const p = await branchPr("spoofed");
      await report(p.head.sha);
      const blocked = await wait(
        () => pull(p.number),
        (r) =>
          r.json.merge_blockers?.some(
            (b) => b.rule === "required_check_source",
          ) === true,
        "required_check_source",
      );
      const b = blocked.json.merge_blockers!.find(
        (x) => x.rule === "required_check_source",
      );
      expect(
        b!.hint.includes("gate") && b!.hint.includes(spoof.name),
        `blocker names the check and its reporter: ${b!.hint}`,
      );
      eq(blocked.json.mergeable_state, "blocked", "blocked");
      const v = await view(p.number);
      eq(v.status, 200, `view ${v.text}`);
      const rc = must(v.json.required_checks[0], "the view's required check");
      eq(
        [
          rc.context,
          rc.app_id,
          rc.state,
          rc.satisfied_by,
          rc.reported_by?.login,
          rc.reported_by?.type,
        ],
        ["gate", 15368, "reported", null, spoof.name, "check_run"],
        "view: reported, not satisfied",
      );
      const m = await call("PUT", v3(`/pulls/${p.number}/merge`), {
        auth: bearer(alice),
        body: {},
      });
      expect(m.status >= 400, `merge refused: ${m.status} ${m.text}`);
      ceiling = { pull: subrequests(blocked), view: subrequests(v) };

      // githost's runner runs the workflow's gate job at the head: that counts.
      await runGate(p.head.sha);
      const clean = await wait(
        () => pull(p.number),
        (r) => r.json.mergeable_state === "clean",
        "clean after the job",
      );
      const v2 = await view(p.number);
      const s = must(v2.json.required_checks[0], "the view's required check");
      eq(
        [
          s.state,
          s.satisfied_by?.type,
          s.satisfied_by?.app_id,
          s.satisfied_by?.login,
        ],
        ["success", "check_run", 15368, "github-actions"],
        "view: satisfied by the runner",
      );
      const run = (
        await ok<{ check_runs: CheckRun[] }>(
          "GET",
          v3(`/commits/${p.head.sha}/check-runs`),
          { auth: bearer(alice) },
        )
      ).check_runs.find((c) => c.app?.slug === "github-actions");
      eq(run?.app?.id, 15368, "a job's check run carries the runner's app id");
      expect(
        subrequests(clean) <= ceiling.pull && subrequests(v2) <= ceiling.view,
        "same calls either way",
      );

      // Any source (null): the same report satisfies, as it always has.
      eq((await protect(null)).status, 200, "protect, any source");
      const q = await branchPr("reported-ok");
      await report(q.head.sha);
      const ok2 = await wait(
        () => pull(q.number),
        (r) => r.json.mergeable_state === "clean",
        "a report passes under null",
      );
      const v3r = must(
        (await view(q.number)).json.required_checks[0],
        "the view's required check",
      );
      eq(
        [
          v3r.app_id,
          v3r.state,
          v3r.satisfied_by?.login,
          v3r.satisfied_by?.app_id,
        ],
        [null, "success", spoof.name, null],
        "view: satisfied by the report",
      );
      expect(
        subrequests(ok2) <= 10,
        `GET pull: ${subrequests(ok2)} subrequests (≤ 10)`,
      );
    },
  );

  await check(
    "witnessed: the merge queue holds a group a report alone satisfies under 15368, lands it on the runner's job, and lands a reported group under null",
    async () => {
      const queue = () =>
        ok<MergeQueue>("GET", v3("/merge-queue?branch=main"), {
          auth: bearer(alice),
        });
      /** #n's merge group, once it is built and awaiting checks. */
      const groupOf = async (n: number) => {
        const q = await wait(
          queue,
          (x) =>
            x.entries.some(
              (e) =>
                e.pull_number === n &&
                e.state === "AWAITING_CHECKS" &&
                e.merge_group !== null,
            ),
          `group for #${n}`,
        );
        const group = must(
          q.entries.find((e) => e.pull_number === n),
          `#${n}'s entry`,
        ).merge_group;
        if (group === null) throw new Error(`#${n}: no merge group`);
        return group;
      };
      const merged = async (n: number) => (await pull(n)).json.merged;

      eq((await protect(15368, true)).status, 200, "protect with a queue");
      const p = await branchPr("queued-spoof");
      await runGate(p.head.sha);
      eq(
        (
          await call("PUT", v3(`/pulls/${p.number}/queue`), {
            auth: bearer(alice),
            body: {},
          })
        ).status < 300,
        true,
        "enqueued",
      );
      const g = await groupOf(p.number);
      await report(g.head_sha);
      const held = await wait(
        queue,
        (x) =>
          x.entries.find((y) => y.pull_number === p.number)?.checks
            ?.contexts?.[0]?.state === "reported",
        "group check reported",
      );
      const he = must(
        held.entries.find((y) => y.pull_number === p.number),
        `#${p.number}'s entry`,
      );
      const gc = he.checks!.contexts![0]!;
      eq(
        [gc.name, gc.app_id, gc.reported_by],
        ["gate", 15368, spoof.name],
        "the group's check: reported, wanted from the runner",
      );
      // The queue settles a group in the transaction that records its check (queueChecksChanged),
      // so the read that shows the report also shows the queue's answer to it: still awaiting.
      eq(he.state, "AWAITING_CHECKS", "a report alone leaves the group held");
      eq(
        await merged(p.number),
        false,
        "a report alone doesn't land the group",
      );
      await runGate(g.head_sha);
      await wait(
        () => merged(p.number),
        (m) => m,
        "landed on the runner's job",
      );

      eq((await protect(null, true)).status, 200, "queue, any source");
      const q = await branchPr("queued-report");
      await report(q.head.sha);
      eq(
        (
          await call("PUT", v3(`/pulls/${q.number}/queue`), {
            auth: bearer(alice),
            body: {},
          })
        ).status < 300,
        true,
        "enqueued",
      );
      const f = await groupOf(q.number);
      await report(f.head_sha);
      await wait(
        () => merged(q.number),
        (m) => m,
        "a reported group lands under null",
      );
      // Leave main as other parts expect nothing of it: this repository is the test's own.
      eq(
        (await call("DELETE", api("/branches/main/protection"))).status,
        204,
        "unprotect",
      );
    },
  );
}
