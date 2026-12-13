// CI for the demo seed (scripts/ui-shots.ts): workflow runs in atlas in every state, played
// through the runner's side of the contract (/internal/ci/*, program repo projects/ci/PLAN.md)
// with tests/api/fake-runner.ts standing in at RUNNER_URL, using the gateway's INTERNAL_SECRET
// that the fake runner made and ui-shots passed to serve.
//
//   CI #1 on main: success; lint, build, then test (needs build), then package (needs lint, test)
//   CI #2 on agents/builder-7/reverse: test fails, package skipped; re-run failed, attempt 2 fails again
//   CI on perf/labels: its gate job succeeds (the pull request into stable it makes ready)
//   Docs #1 on main: canceled
//   CI #3 on main: running now, test's log still live (the job page tails it)
//   plus a check run an agent posted itself (license-scan) and two commit statuses on main.
//   And in orbit, the program's repository: Links on project/geocoding, failing on builder-7's note
//   with a broken link, then passing on the push that fixes it (the pushes dispatched both).
//
// Returns ids for the shot list: { runs: {ok, failed, cancelled, live}, jobs: {failed, live, ok} }.
// Each part is a step: one that can't succeed warns on stderr and the rest go on (its ids are
// left out, and ui-shots skips the shots that need them): a seed step never aborts the shoot.

/** A principal as the seed holds it: its name and its token. */
export interface Who {
  name: string;
  token: string;
}
/** One dispatch the (fake) runner received. */
export interface Dispatch {
  dispatchId: string;
  repo: string;
  workflow: string;
  sha: string;
  ref: string;
  event: string;
  actor: string;
  rerun?: { runId: number } | undefined;
}
/** The runner's side as the seed uses it: the gateway's INTERNAL_SECRET and what it has been sent. */
export interface Runner {
  secret?: string;
  dispatches: Dispatch[];
}
export interface SeedCiArgs {
  base: string;
  admin: string;
  human: Who;
  runner: Runner;
  /**
   * Leave the host's clock at SEED_NOW when done, not back on the real clock, so what finishes
   * after the seed (a run's last notifications) is dated in its story: the docs' shots, read at
   * SEED_NOW, would otherwise say "in 12 d" for it.
   */
  holdClock?: boolean | undefined;
}
/** What a run registration answers: the run and its jobs' ids by key. */
interface Run {
  runId: number;
  jobIds: Record<string, number>;
}
interface Ref {
  name: string;
  oid: string;
}
interface JobSpec {
  key: string;
  name: string;
  needs: string[];
}
/** A step of a job's story: what it runs, the lines it logs, how long it takes and how it ends. */
interface Step {
  name: string;
  run: string;
  lines?: string[] | undefined;
  secs?: number | undefined;
  conclusion?: string | undefined;
  running?: boolean | undefined;
}
interface ShapedStep {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt?: string;
  completedAt?: string | null;
}
interface Story {
  text: string;
  steps: ShapedStep[];
  end: number;
  start: number;
}
/** The ids seedCi returns (an id is undefined where its step could not run). */
export interface SeedCiIds {
  runs: {
    ok: number | undefined;
    failed: number | undefined;
    cancelled: number | undefined;
    live: number | undefined;
  };
  gate: number | undefined;
  jobs: {
    ok: number | undefined;
    failed: number | undefined;
    live: number | undefined;
    cancelled: number | undefined;
  };
  /** CI on atlas's radius-search pull request (orbit's week). */
  radius: number | undefined;
  /** orbit's Links runs: the failing one and its job, and the one that passes. */
  links: {
    failed: number | undefined;
    job: number | undefined;
    fixed: number | undefined;
    /** The broken note's commit: its failing run, and the "links" status builder-7 posted itself. */
    sha: string | undefined;
  };
  main: string;
}

const iso = (ms: number) => new Date(ms).toISOString();

export async function seedCi({
  base,
  admin,
  human,
  runner,
  holdClock = false,
}: SeedCiArgs): Promise<SeedCiIds> {
  const seedNow = process.env.SEED_NOW ?? ""; // "" reads as unset
  const T0 = seedNow !== "" ? Date.parse(seedNow) : Date.now();
  const at = (m: number) => T0 - m * 60_000;
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  async function req<T = Run>(
    method: string,
    path: string,
    {
      headers = {},
      body,
      raw,
    }: {
      headers?: Record<string, string>;
      body?: unknown;
      raw?: string | undefined;
    } = {},
  ): Promise<T> {
    const r = await fetch(base + path, {
      method,
      headers: {
        ...headers,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: raw ?? (body === undefined ? null : JSON.stringify(body)),
    });
    const t = await r.text();
    if (!r.ok)
      throw new Error(`seed-ci: ${method} ${path} -> ${r.status} ${t}`);
    try {
      return (t !== "" ? JSON.parse(t) : null) as T;
    } catch {
      return t as T;
    }
  }
  const clock = (m: number | null) =>
    fetch(base + "/api/dev/clock", {
      method: "PUT",
      headers: { ...bearer(admin), "content-type": "application/json" },
      body: JSON.stringify({ at: m === null ? null : iso(at(m)) }),
    });
  const V3 = "/api/v3/repos/acceptance/atlas";
  const internal = (
    method: string,
    path: string,
    body?: unknown,
    raw?: string,
  ) =>
    req(method, path, {
      headers: { "x-githost-secret": runner.secret ?? "" },
      body,
      raw,
    });
  const J = (id: number, repo = "atlas") =>
    `/internal/ci/jobs/acceptance/${repo}/${id}`;
  const L = (id: number, seq?: number, repo = "atlas") =>
    `/internal/ci/logs/acceptance/${repo}/${id}${seq === undefined ? "" : `/${seq}`}`;

  const refs = await req<Ref[]>("GET", "/api/repos/atlas/refs", {
    headers: bearer(admin),
  });
  const sha = (ref: string) => refs.find((r) => r.name === ref)!.oid;
  const main = sha("refs/heads/main");
  const branch = sha("refs/heads/agents/builder-7/reverse");

  /** A seed step: on failure, warn and return null so the rest of the seed goes on. */
  async function step<T>(
    what: string,
    fn: () => Promise<T>,
  ): Promise<T | null> {
    try {
      return await fn();
    } catch (e) {
      console.warn(
        `seed-ci: warning: ${what} skipped: ${(e as Error).message}`,
      );
      return null;
    }
  }
  /** The first dispatch after index `from` the runner has received that `match`es (waits up to 10 s). */
  async function dispatched(
    from: number,
    match: (d: Dispatch) => boolean,
    what: string,
  ): Promise<Dispatch> {
    for (
      const t = Date.now();
      Date.now() - t < 10_000;
      await new Promise((r) => setTimeout(r, 50))
    ) {
      const d = runner.dispatches.slice(from).find(match);
      if (d !== undefined) return d;
    }
    throw new Error(`no dispatch for ${what} within 10 s`);
  }

  /** Dispatch `workflow` as the human (the fake runner records it), then register the run. */
  async function run(
    workflow: string,
    name: string,
    ref: string,
    jobs: JobSpec[],
    m: number,
    event = "workflow_dispatch",
  ): Promise<Run> {
    await clock(m);
    const from = runner.dispatches.length;
    await req("POST", `${V3}/actions/workflows/${workflow}/dispatches`, {
      headers: bearer(human.token),
      body: { ref },
    });
    // Pushes dispatch too (through the events queue, at any moment): pick this one by kind.
    const d = await dispatched(
      from,
      (x) =>
        x.event === "workflow_dispatch" &&
        x.workflow === `.github/workflows/${workflow}` &&
        x.rerun === undefined,
      workflow,
    );
    // The wait above is wall-clock time (the host's clock runs on from `m`): back to `m`, so the
    // run starts (run_started_at) at a fixed offset from SEED_NOW and its "Took" repeats every seed.
    await clock(m);
    return internal("POST", "/internal/ci/runs", {
      dispatchId: d.dispatchId,
      repo: d.repo,
      workflowPath: `.github/workflows/${workflow}`,
      workflowName: name,
      sha: d.sha,
      ref: d.ref,
      event,
      actor: d.actor,
      jobs,
    });
  }

  /** The id of the job `key` in a registered run (the registration answers one for each job sent). */
  function jobId(r: Run, key: string): number {
    const id = r.jobIds[key];
    if (id === undefined) throw new Error(`run ${r.runId} has no job ${key}`);
    return id;
  }

  // A job's life: steps with times, a log with GitHub's markers, the whole log stored, then done.
  function story(job: string, steps: Step[], startM: number): Story {
    let t = at(startM);
    const lines: string[] = [];
    const out = (s: string) => lines.push(`${iso(t)} ${s}`);
    out(`##[group]Runner githost-local`);
    out(`Job: ${job}`);
    out(`Image: githost runner (native)`);
    out(`##[endgroup]`);
    const shaped: ShapedStep[] = [];
    for (const [i, s] of steps.entries()) {
      const started = t;
      if (s.conclusion === "skipped") {
        shaped.push({
          number: i + 1,
          name: s.name,
          status: "completed",
          conclusion: "skipped",
        });
        continue;
      }
      out(`##[group]Run ${s.run}`);
      out(s.run);
      out(`shell: /bin/bash -e {0}`);
      out(`##[endgroup]`);
      for (const l of s.lines ?? []) {
        t += 700;
        out(l);
      }
      t += (s.secs ?? 3) * 1000;
      if (s.conclusion === "failure")
        out(`##[error]Process completed with exit code 1.`);
      const c = s.running === true ? null : (s.conclusion ?? "success");
      shaped.push({
        number: i + 1,
        name: s.name,
        status: c !== null ? "completed" : "in_progress",
        conclusion: c,
        startedAt: iso(started),
        completedAt: c !== null ? iso(t) : null,
      });
    }
    return {
      text: lines.map((l) => `${l}\n`).join(""),
      steps: shaped,
      end: t,
      start: at(startM),
    };
  }
  // A run's "Took" is its last update less its start, both as the API gives them: whole seconds,
  // truncated. Runs start on whole minutes (run() sets the clock just before registering), and the
  // host's clock runs on in real time from what's set, so a run's last write is set 50 ms past
  // the whole second of its job's end: any write under 0.95 s reads the same second every seed.
  // (At the job's own end, 21.4 s, a slow write crossed into 22 s; at 20.8 s a fast one read 20 s.)
  const settled = (ms: number) => Math.floor(ms / 1000) * 1000 + 50;
  async function finish(
    jobId: number,
    st: Story,
    conclusion: string,
    repo = "atlas",
  ) {
    await internal("POST", J(jobId, repo), {
      status: "in_progress",
      startedAt: iso(st.start),
      steps: st.steps.map((s) => ({
        ...s,
        status: "in_progress",
        conclusion: null,
        completedAt: null,
      })),
    });
    await internal("POST", L(jobId, 0, repo), undefined, st.text);
    await internal("PUT", L(jobId, undefined, repo), undefined, st.text);
    await clock((T0 - settled(st.end)) / 60_000);
    await internal("POST", J(jobId, repo), {
      status: "completed",
      conclusion,
      completedAt: iso(st.end),
      steps: st.steps,
    });
  }
  const checkout = {
    name: "Check out",
    run: "git fetch --depth 1 origin $GITHUB_SHA && git checkout FETCH_HEAD",
    lines: [
      "From http://127.0.0.1/atlas",
      " * branch            HEAD       -> FETCH_HEAD",
      "HEAD is now at the pushed commit.",
    ],
    secs: 1,
  };
  const install = {
    name: "Install",
    run: "pnpm install --frozen-lockfile",
    lines: [
      "Lockfile is up to date, resolution step is skipped",
      "Packages: +212",
      "Progress: resolved 212, reused 212, downloaded 0, added 212, done",
      "Done in 2.4s",
    ],
    secs: 3,
  };
  // Vitest's output under FORCE_COLOR, as real logs carry it (the job page maps SGR to theme colors).
  const C = (code: string | number, t: string) => `\x1b[${code}m${t}\x1b[0m`;
  const testsOk = [
    "",
    ` ${C(32, "✓")} src/geocode.test.ts ${C(2, "(6 tests)")} ${C(33, "41ms")}`,
    ` ${C(32, "✓")} src/cache.test.ts ${C(2, "(3 tests)")} ${C(33, "12ms")}`,
    ` ${C(32, "✓")} src/tiles.test.ts ${C(2, "(9 tests)")} ${C(33, "88ms")}`,
    "",
    ` ${C(2, "Test Files")}  ${C("1;32", "3 passed")} ${C(2, "(3)")}`,
    `      ${C(2, "Tests")}  ${C("1;32", "18 passed")} ${C(2, "(18)")}`,
    `   ${C(2, "Duration")}  1.32s`,
  ];
  const testsBad = [
    "",
    ` ${C(32, "✓")} src/geocode.test.ts ${C(2, "(6 tests)")} ${C(33, "41ms")}`,
    ` ${C(33, "❯")} src/reverse.test.ts ${C(2, "(4 tests | ")}${C(31, "1 failed")}${C(2, ")")} ${C(33, "23ms")}`,
    `   ${C(31, "×")} reverse > returns the nearest named place within 2 km`,
    `     ${C(31, "→ expected '51.501,-0.142' to be 'Westminster'")}`,
    "",
    `${C("1;31", " FAIL ")} src/reverse.test.ts ${C(2, ">")} reverse ${C(2, ">")} returns the nearest named place within 2 km`,
    `${C("1;31", "AssertionError")}: expected ${C(32, "'51.501,-0.142'")} to be ${C(31, "'Westminster'")}`,
    ` ${C(36, "❯ src/reverse.test.ts:14:32")}`,
    `     ${C(2, "12|")}   it("returns the nearest named place within 2 km", () => {`,
    `     ${C(2, "13|")}     const got = reverse(51.5014, -0.1419);`,
    `     ${C(2, "14|")}     expect(got).toBe("Westminster");`,
    `       ${C(2, "|")}                                ${C(31, "^")}`,
    "",
    ` ${C(2, "Test Files")}  ${C("1;31", "1 failed")} ${C(2, "|")} ${C("1;32", "1 passed")} ${C(2, "(2)")}`,
    `      ${C(2, "Tests")}  ${C("1;31", "1 failed")} ${C(2, "|")} ${C("1;32", "9 passed")} ${C(2, "(10)")}`,
  ];
  const CI_JOBS: JobSpec[] = [
    { key: "lint", name: "lint", needs: [] },
    { key: "build", name: "build", needs: [] },
    { key: "test", name: "test", needs: ["build"] },
    { key: "package", name: "package", needs: ["lint", "test"] },
  ];

  // CI #1 on main: success.
  const ok = await step("CI #1 (success)", async () => {
    const r = await run("ci.yml", "CI", "main", CI_JOBS, 26 * 60);
    await finish(
      jobId(r, "lint"),
      story(
        "lint",
        [
          checkout,
          install,
          {
            name: "Lint",
            run: "pnpm lint",
            lines: ["Checked 41 files in 380ms. No fixes applied."],
            secs: 2,
          },
        ],
        26 * 60 - 1,
      ),
      "success",
    );
    await finish(
      jobId(r, "build"),
      story(
        "build",
        [
          checkout,
          install,
          {
            name: "Build",
            run: "pnpm build",
            lines: [
              "▲ [wrangler] Total Upload: 48.21 KiB / gzip: 11.02 KiB",
              "Build complete.",
            ],
            secs: 6,
          },
        ],
        26 * 60 - 1,
      ),
      "success",
    );
    await finish(
      jobId(r, "test"),
      story(
        "test",
        [
          checkout,
          install,
          { name: "Test", run: "pnpm test", lines: testsOk, secs: 9 },
        ],
        26 * 60 - 2,
      ),
      "success",
    );
    await finish(
      jobId(r, "package"),
      story(
        "package",
        [
          checkout,
          {
            name: "Package",
            run: "pnpm pack --pack-destination dist",
            lines: ["atlas-0.1.0.tgz"],
            secs: 2,
          },
        ],
        26 * 60 - 3,
      ),
      "success",
    );
    return r;
  });

  // CI #2 on the reverse-geocoding branch: test fails, package is skipped; re-run failed, fails again.
  const failRun = async (reg: Run, m: number) => {
    await finish(
      jobId(reg, "lint"),
      story(
        "lint",
        [
          checkout,
          install,
          {
            name: "Lint",
            run: "pnpm lint",
            lines: ["Checked 42 files in 401ms. No fixes applied."],
            secs: 2,
          },
        ],
        m,
      ),
      "success",
    );
    await finish(
      jobId(reg, "build"),
      story(
        "build",
        [
          checkout,
          install,
          {
            name: "Build",
            run: "pnpm build",
            lines: ["Build complete."],
            secs: 5,
          },
        ],
        m,
      ),
      "success",
    );
    await finish(
      jobId(reg, "test"),
      story(
        "test",
        [
          checkout,
          install,
          {
            name: "Test",
            run: "pnpm test",
            lines: testsBad,
            secs: 7,
            conclusion: "failure",
          },
          {
            name: "Upload coverage",
            run: "pnpm coverage:upload",
            conclusion: "skipped",
          },
        ],
        m - 1,
      ),
      "failure",
    );
    await internal("POST", J(jobId(reg, "package")), {
      status: "completed",
      conclusion: "skipped",
      completedAt: iso(at(m - 2)),
      steps: [],
    });
  };
  const bad = await step("CI #2 (failure)", async () => {
    const r = await run(
      "ci.yml",
      "CI",
      "agents/builder-7/reverse",
      CI_JOBS,
      3 * 60,
      "push",
    );
    await failRun(r, 3 * 60 - 1);
    return r;
  });
  const bad2 =
    bad === null
      ? null
      : await step("CI #2's re-run of failed jobs", async () => {
          // Only a run that has finished failing can re-run its failed jobs: wait for its conclusion.
          let c: string | null = null;
          for (
            const t = Date.now();
            Date.now() - t < 10_000 && c !== "failure";
            await new Promise((r) => setTimeout(r, 100))
          )
            c = (
              await req<{ conclusion: string }>(
                "GET",
                `${V3}/actions/runs/${bad.runId}`,
                { headers: bearer(human.token) },
              )
            ).conclusion;
          if (c !== "failure")
            throw new Error(`run ${bad.runId} concluded ${c}, not failure`);
          await clock(2 * 60);
          const from = runner.dispatches.length;
          await req(
            "POST",
            `${V3}/actions/runs/${bad.runId}/rerun-failed-jobs`,
            {
              headers: bearer(human.token),
            },
          );
          const rd = await dispatched(
            from,
            (x) => x.rerun?.runId === bad.runId,
            "the re-run",
          );
          await clock(2 * 60); // as run(): the re-run starts at a fixed offset, not after the wait
          const r = await internal("POST", "/internal/ci/runs", {
            dispatchId: rd.dispatchId,
            repo: rd.repo,
            workflowPath: ".github/workflows/ci.yml",
            workflowName: "CI",
            sha: rd.sha,
            ref: rd.ref,
            event: rd.event,
            actor: rd.actor,
            runId: bad.runId,
            jobs: CI_JOBS,
          });
          await finish(
            jobId(r, "test"),
            story(
              "test",
              [
                checkout,
                install,
                {
                  name: "Test",
                  run: "pnpm test",
                  lines: testsBad,
                  secs: 7,
                  conclusion: "failure",
                },
                {
                  name: "Upload coverage",
                  run: "pnpm coverage:upload",
                  conclusion: "skipped",
                },
              ],
              2 * 60 - 1,
            ),
            "failure",
          );
          await internal("POST", J(jobId(r, "package")), {
            status: "completed",
            conclusion: "skipped",
            completedAt: iso(at(2 * 60 - 2)),
            steps: [],
          });
          return r;
        });

  // The gate on perf/labels, a pull request into stable whose rule asks githost to run it (app_id
  // 15368): the job's check run satisfies it, so the pull request is ready to merge.
  const gate = await step("gate on perf/labels (success)", async () => {
    const r = await run(
      "ci.yml",
      "CI",
      "perf/labels",
      [{ key: "gate", name: "gate", needs: [] }],
      87,
      "pull_request",
    );
    await finish(
      jobId(r, "gate"),
      story(
        "gate",
        [
          checkout,
          install,
          { name: "Gate", run: "pnpm gate", lines: testsOk, secs: 12 },
        ],
        87,
      ),
      "success",
    );
    return r;
  });

  // CI on atlas's radius search (orbit's week, event 3): the pull request ines commented on runs
  // green on builder-7's follow-up push, so its page reads "checks pass" beside her question.
  const radius = await step("CI on feat/radius (success)", async () => {
    const m = 2 * 24 * 60 + 50;
    const r = await run(
      "ci.yml",
      "CI",
      "feat/radius",
      [{ key: "gate", name: "gate", needs: [] }],
      m,
      "pull_request",
    );
    await finish(
      jobId(r, "gate"),
      story(
        "gate",
        [
          checkout,
          install,
          { name: "Gate", run: "pnpm gate", lines: testsOk, secs: 14 },
        ],
        m,
      ),
      "success",
    );
    return r;
  });

  // Docs #1 on main: canceled while building the site.
  const docs = await step("Docs #1 (cancelled)", async () => {
    const r = await run(
      "docs.yml",
      "Docs",
      "main",
      [{ key: "site", name: "Build the docs site", needs: [] }],
      70,
    );
    await internal("POST", J(jobId(r, "site")), {
      status: "in_progress",
      startedAt: iso(at(70)),
      steps: [
        {
          number: 1,
          name: "Build",
          status: "in_progress",
          startedAt: iso(at(70)),
        },
      ],
    });
    const site = story(
      "Build the docs site",
      [
        {
          name: "Build",
          run: "pnpm docs:build",
          lines: [
            "Rendering 14 pages…",
            "##[warning]docs/api.md: heading levels skip from h1 to h3",
          ],
          secs: 20,
          conclusion: "cancelled",
        },
      ],
      70,
    );
    // Canceled by the seed's clock (settled(), above), not however long the calls above took; set
    // again before each write, since each moves the run's updated_at: "Took" reads 21 s every seed.
    const stop = (T0 - settled(site.end)) / 60_000;
    await clock(stop);
    await req("POST", `${V3}/actions/runs/${r.runId}/cancel`, {
      headers: bearer(human.token),
    });
    await clock(stop);
    await internal(
      "PUT",
      L(jobId(r, "site")),
      undefined,
      `${site.text}${iso(site.end)} ##[error]The run was canceled.\n`,
    );
    await clock(stop);
    await internal("POST", J(jobId(r, "site")), {
      status: "completed",
      conclusion: "cancelled",
      completedAt: iso(site.end),
      steps: site.steps,
    });
    return r;
  });

  // An agent's own check run, and statuses, on main's head.
  await step("the license-scanner's check run and statuses", async () => {
    const scanner = await req<Who>("POST", "/api/principals", {
      headers: bearer(admin),
      body: { name: "license-scanner", kind: "agent" },
    });
    await req("PUT", "/api/repos/atlas/grants/license-scanner", {
      headers: bearer(admin),
      body: { role: "writer" },
    });
    await clock(40);
    await req("POST", `${V3}/check-runs`, {
      headers: bearer(scanner.token),
      body: {
        name: "license-scan",
        head_sha: main,
        status: "completed",
        conclusion: "neutral",
        output: {
          title: "2 packages without a declared license",
          summary: "left-pad-ish@0.0.1, tiny-geo@2.1.0",
        },
      },
    });
    await req("POST", `${V3}/statuses/${main}`, {
      headers: bearer(scanner.token),
      body: {
        state: "success",
        context: "deploy/preview",
        description: "Preview deployed",
        target_url: `${base}/acceptance/atlas`,
      },
    });
    await req("POST", `${V3}/statuses/${branch}`, {
      headers: bearer(scanner.token),
      body: {
        state: "pending",
        context: "review/agents",
        description: "Waiting for a second agent's review",
      },
    });
  });

  // CI #3 on main: running now; test is mid-way, its log only in live parts.
  const live = await step("CI #3 (in progress)", async () => {
    const r = await run("ci.yml", "CI", "main", CI_JOBS, 4);
    await finish(
      jobId(r, "lint"),
      story(
        "lint",
        [
          checkout,
          install,
          {
            name: "Lint",
            run: "pnpm lint",
            lines: ["Checked 44 files in 392ms. No fixes applied."],
            secs: 2,
          },
        ],
        4,
      ),
      "success",
    );
    await finish(
      jobId(r, "build"),
      story(
        "build",
        [
          checkout,
          install,
          {
            name: "Build",
            run: "pnpm build",
            lines: ["Build complete."],
            secs: 5,
          },
        ],
        4,
      ),
      "success",
    );
    const t = story(
      "test",
      [
        checkout,
        install,
        {
          name: "Test",
          run: "pnpm test",
          lines: testsOk.slice(0, 3),
          running: true,
        },
      ],
      2,
    );
    await internal("POST", J(jobId(r, "test")), {
      status: "in_progress",
      startedAt: iso(t.start),
      steps: t.steps,
    });
    const half = t.text.split("\n");
    await internal(
      "POST",
      L(jobId(r, "test"), 0),
      undefined,
      `${half.slice(0, 9).join("\n")}\n`,
    );
    await internal(
      "POST",
      L(jobId(r, "test"), 1),
      undefined,
      `${half.slice(9, -1).join("\n")}\n`,
    );
    return r;
  });
  // orbit's Links check (program repo projects/product/notebooks/demo-seed-2026-12-13.md, event 5):
  // .github/workflows/links.yml runs on pushes to project/**, so builder-7's pushes dispatched it.
  // The run for its note with a broken link fails; the run for the push that fixes the link passes.
  const links = await step("orbit's Links runs", async () => {
    const commits = await req<{ sha: string; commit: { message: string } }[]>(
      "GET",
      "/api/v3/repos/acceptance/orbit/commits?sha=project/geocoding&per_page=100",
      { headers: bearer(admin) },
    );
    const shaOf = (subject: string): string => {
      const c = commits.find((x) => x.commit.message.startsWith(subject));
      if (c === undefined) throw new Error(`no orbit commit "${subject}"`);
      return c.sha;
    };
    const linksJob: JobSpec[] = [{ key: "links", name: "links", needs: [] }];
    const register = async (sha: string, m: number): Promise<Run> => {
      // The push dispatched it, but a dispatch the alarm hasn't sent before the seed's clock moved
      // on by more than the dispatch horizon fails unsent (the week is dated days back). The seed
      // is the runner here, so it registers the run for the push itself when none arrived.
      const d: Dispatch = runner.dispatches.find(
        (x) =>
          x.repo === "acceptance/orbit" && x.event === "push" && x.sha === sha,
      ) ?? {
        dispatchId: crypto.randomUUID(),
        repo: "acceptance/orbit",
        workflow: ".github/workflows/links.yml",
        sha,
        ref: "refs/heads/project/geocoding",
        event: "push",
        actor: "builder-7",
      };
      await clock(m);
      return internal("POST", "/internal/ci/runs", {
        dispatchId: d.dispatchId,
        repo: d.repo,
        workflowPath: ".github/workflows/links.yml",
        workflowName: "Links",
        sha: d.sha,
        ref: d.ref,
        event: "push",
        actor: d.actor,
        jobs: linksJob,
      });
    };
    const orbitCheckout = {
      ...checkout,
      lines: [
        "From http://127.0.0.1/orbit",
        " * branch            HEAD       -> FETCH_HEAD",
        "HEAD is now at the pushed commit.",
      ],
    };
    const D = 24 * 60;
    const badSha = shaOf("geocoding: notes on radius search");
    const bad = await register(badSha, D + 12 * 60);
    await finish(
      jobId(bad, "links"),
      story(
        "links",
        [
          orbitCheckout,
          {
            name: "Check links",
            run: "node scripts/check-links.ts",
            lines: [
              `${C(31, "projects/geocoding/notebooks/radius.md")}: latency-old.md doesn't resolve`,
              "Checked 41 links in 23 notes: 1 broken.",
            ],
            secs: 2,
            conclusion: "failure",
          },
        ],
        D + 12 * 60,
      ),
      "failure",
      "orbit",
    );
    const good = await register(
      shaOf("geocoding: link the latency notebook that exists"),
      D + 10 * 60,
    );
    await finish(
      jobId(good, "links"),
      story(
        "links",
        [
          orbitCheckout,
          {
            name: "Check links",
            run: "node scripts/check-links.ts",
            lines: ["Checked 41 links in 23 notes: all resolve."],
            secs: 2,
          },
        ],
        D + 10 * 60,
      ),
      "success",
      "orbit",
    );
    return { bad, good, badSha };
  });
  await clock(holdClock ? 0 : null);
  return {
    runs: {
      ok: ok?.runId,
      failed: bad?.runId,
      cancelled: docs?.runId,
      live: live?.runId,
    },
    gate: gate?.runId,
    jobs: {
      ok: ok?.jobIds.test,
      failed: bad2?.jobIds.test,
      live: live?.jobIds.test,
      cancelled: docs?.jobIds.site,
    },
    radius: radius?.runId,
    links: {
      failed: links?.bad.runId,
      job: links?.bad.jobIds.links,
      fixed: links?.good.runId,
      sha: links?.badSha,
    },
    main,
  };
}
