// Witnessed versus reported required checks (docs/api/repositories.md "Branch protection", required checks'
// app_id): a required check with app_id 15368 counts only a check run githost's runner made for
// a workflow job. An agent with write access posts its own green "gate" check run: under 15368
// the gate and the merge queue refuse it (blocker required_check_source), under null (any
// source, the default) it passes, as before. The test plays the runner's side: the fake runner
// (fake-runner.ts) takes each job JobDomain sends, and the test reports it on the job's own claims
// at /api/runner/ci/jobs/…, so it runs in the "ci" part while the fake runner is up.
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { reportCall } from "./fake-runner.ts";
import { must, type Helpers } from "./types.ts";

/** A job the fake runner took (apps/repo jobs-port.ts), the fields read here. */
interface Job extends Record<string, unknown> {
  repoId: string;
  jobId: number;
  repo: string;
  sha: string;
  /** Its id in the workflow file. */
  job: string;
  reportToken: string;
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
      state: string;
    }[];
  };
}
interface MergeQueue {
  entries: QueueEntry[];
}
interface CheckRun {
  name: string;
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
  // alice is its admin, for protection (the site administrator has no role on acceptance's repositories).
  await t.mkRepo(R, { admins: [alice.name], writers: [spoof.name] });
  const v3 = (p: string) => `/api/v3/repos/acceptance/${R}${p}`;
  const work = join(tmp, "witnessed");
  await git(tmp, "init", "-q", "-b", "main", work);
  mkdirSync(join(work, ".github/workflows"), { recursive: true });
  writeFileSync(
    join(work, ".github/workflows/gate.yml"),
    "name: Gate\non: [workflow_dispatch, merge_group]\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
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
          `${what}: not after ${ms / 1000} s: ${JSON.stringify(v).slice(0, 2500)}${typeof v === "object" && v !== null && "json" in v ? ` blockers ${JSON.stringify((v as { json: Pull }).json.merge_blockers)} state ${(v as { json: Pull }).json.mergeable_state}` : ""}`,
        );
      await new Promise((r) => setTimeout(r, 150));
    }
  };
  // gate.yml runs when dispatched or for a merge group, never on a push: on the system a push would
  // run it at once, and a report alone is what the first checks need on a pull request's head.
  /**
   * Play githost's runner: the gate job JobDomain sent for `sha` runs and passes, reported on its
   * claims. `branch`: dispatch gate.yml there first (a pull request's head); a merge group's runs by itself.
   */
  const runGate = async (sha: string, branch?: string) => {
    if (branch !== undefined)
      eq(
        (
          await call("POST", v3("/actions/workflows/gate.yml/dispatches"), {
            auth: bearer(alice),
            body: { ref: branch },
          })
        ).status,
        204,
        `dispatch gate.yml on ${branch}`,
      );
    const job = must(
      await wait(
        () =>
          (runner.dispatches as Job[]).find(
            (x) =>
              x.repo === `acceptance/${R}` && x.sha === sha && x.job === "gate",
          ),
        (x) => x !== undefined,
        `the gate job for ${sha.slice(0, 7)}`,
      ),
      "the gate job",
    );
    for (const body of [
      { status: "in_progress", steps: [] },
      { status: "completed", conclusion: "success", steps: [] },
    ]) {
      const r = await reportCall(BASE, job, "POST", "", body);
      expect(
        r.status === 200,
        `report ${JSON.stringify(body)} → ${r.status} ${r.text}`,
      );
    }
    return job;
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
    call<Protection>("PUT", v3("/branches/main/protection"), {
      auth: bearer(alice),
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
  /** A pull request of a branch off main; `reportOnly`: its merge group runs no gate job of githost's. */
  const branchPr = async (name: string, reportOnly = false) => {
    await git(work, "fetch", "-q", remote(R, alice), "main");
    await git(work, "checkout", "-q", "-B", name, "FETCH_HEAD");
    writeFileSync(join(work, `${name}.txt`), `${name}\n`);
    if (reportOnly)
      writeFileSync(
        join(work, ".github/workflows/gate.yml"),
        "name: Gate\non: [workflow_dispatch]\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
      );
    await git(work, "add", ".");
    await git(work, "commit", "-qm", `add ${name}`);
    await git(work, "push", "-q", remote(R, alice), name);
    return ok<Pull>("POST", v3("/pulls"), {
      auth: bearer(alice),
      body: { title: `Add ${name}`, head: name, base: "main" },
    });
  };
  const pull = (n: number) =>
    call<Pull>("GET", v3(`/pulls/${n}`), { auth: bearer(alice) });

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
      const g = await ok<Protection>("GET", v3("/branches/main/protection"), {
        auth: bearer(alice),
      });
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
          await ok<Protection>("PUT", v3("/branches/main/protection"), {
            auth: bearer(alice),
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

  // The gateway's JSON view of a pull request's required checks (/pulls/:n/view, with satisfied_by and
  // reported_by) has no route on the system: the web Worker's merge box draws it. The gate's
  // blockers and the check runs say the same here; how many calls each read made is no longer
  // visible over HTTP (the gateway's x-githost-subrequests), so those bounds are gone with it.
  await check(
    "witnessed: under 15368 a reported gate blocks (required_check_source) and the runner's job satisfies it; under null the report passes",
    async () => {
      eq((await protect(15368)).status, 200, "protect");
      const p = await branchPr("spoofed");
      await report(p.head.sha);
      const blocked = await wait(
        () => pull(p.number),
        // Mergeability is worked out after the read that asks ("unknown" until then), as on GitHub.
        (r) =>
          r.json.mergeable_state !== "unknown" &&
          r.json.merge_blockers?.some(
            (b) => b.rule === "required_check_source",
          ) === true,
        "required_check_source",
      );
      const b = must(
        blocked.json.merge_blockers?.find(
          (x) => x.rule === "required_check_source",
        ),
        "the required_check_source blocker",
      );
      eq(blocked.json.mergeable_state, "blocked", "blocked");
      const m = await call("PUT", v3(`/pulls/${p.number}/merge`), {
        auth: bearer(alice),
        body: {},
      });
      expect(m.status >= 400, `merge refused: ${m.status} ${m.text}`);

      // githost's runner runs the workflow's gate job at the head: that counts.
      await runGate(p.head.sha, "spoofed");
      await wait(
        () => pull(p.number),
        (r) => r.json.mergeable_state === "clean",
        "clean after the job",
      );
      const run = (
        await ok<{ check_runs: CheckRun[] }>(
          "GET",
          v3(`/commits/${p.head.sha}/check-runs`),
          { auth: bearer(alice) },
        )
      ).check_runs.find((c) => c.app?.slug === "github-actions");
      eq(
        [run?.name, run?.app?.id],
        ["gate", 15368],
        "a job's check run carries the runner's app id",
      );

      // Any source (null): the same report satisfies, as it always has.
      eq((await protect(null)).status, 200, "protect, any source");
      const q = await branchPr("reported-ok");
      await report(q.head.sha);
      await wait(
        () => pull(q.number),
        (r) => r.json.mergeable_state === "clean",
        "a report passes under null",
      );
      // Last, so the gate's own behavior above is checked first: the blocker names who reported.
      expect(
        b.hint.includes("gate") && b.hint.includes(spoof.name),
        `blocker names the check and its reporter: ${b.hint}`,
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
      await runGate(p.head.sha, "queued-spoof");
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
      // githost's own gate job for the group (gate.yml runs on merge_group) is made and sent first,
      // so what the context shows below is decided by it, not by when it's made.
      await wait(
        () =>
          (runner.dispatches as Job[]).some(
            (x) =>
              x.repo === `acceptance/${R}` &&
              x.sha === g.head_sha &&
              x.job === "gate",
          ),
        (x) => x,
        "the group's gate job is sent",
      );
      await report(g.head_sha);
      // The report is on the group's head, as the spoof's own check run...
      await wait(
        async () =>
          (
            await ok<{ check_runs: CheckRun[] }>(
              "GET",
              v3(`/commits/${g.head_sha}/check-runs`),
              { auth: bearer(alice) },
            )
          ).check_runs.filter(
            (c) => c.name === "gate" && c.app?.slug !== "github-actions",
          ).length,
        (n) => n >= 1,
        "the spoof's gate check run on the group's head",
      );
      // ...and the group's context stays pending: gate.yml runs on merge_group, so githost's own
      // gate job for the group is queued, and under 15368 the job's state is the context's whatever
      // was posted under its name (apps/repo/src/ci/ci-sql.ts runnerState). A context is "reported"
      // only when a report is all there is (the old gateway showed "reported" here; the pull
      // request's check above covers that case, with its required_check_source blocker).
      const held = await queue();
      const he = must(
        held.entries.find((y) => y.pull_number === p.number),
        `#${p.number}'s entry`,
      );
      const gc = must(he.checks?.contexts?.[0], "the group's check");
      // A context is {name, state} (docs/api/pulls.md, the merge queue): which source the rule wants and
      // who reported are the gate's blockers' to say, not the queue's.
      eq(
        [gc.name, gc.state],
        ["gate", "pending"],
        "the group's check: the runner's job, not the report",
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
      const q = await branchPr("queued-report", true);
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
        (
          await call("DELETE", v3("/branches/main/protection"), {
            auth: bearer(alice),
          })
        ).status,
        204,
        "unprotect",
      );
    },
  );
}
