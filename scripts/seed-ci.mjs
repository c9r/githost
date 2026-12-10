// CI for the demo seed (scripts/ui-shots.mjs): workflow runs in atlas in every state, played
// through the runner's side of the contract (/internal/ci/*, program repo projects/ci/PLAN.md)
// with tests/api/fake-runner.mjs standing in at RUNNER_URL. It learns the internal secret from
// the first dispatch, as the real runner is given it.
//
//   CI #1 on main: success; lint, build, then test (needs build), then package (needs lint, test)
//   CI #2 on agents/builder-7/reverse: test fails, package skipped; re-run failed, attempt 2 fails again
//   Docs #1 on main: cancelled
//   CI #3 on main: running now, test's log still live (the job page tails it)
//   plus a check run an agent posted itself (license-scan) and two commit statuses on main.
//
// Returns ids for the shot list: { runs: {ok, failed, cancelled, live}, jobs: {failed, live, ok} }.

const iso = (ms) => new Date(ms).toISOString();

export async function seedCi({ base, admin, human, runner }) {
  const T0 = Date.now();
  const at = (m) => T0 - m * 60_000;
  const bearer = (t) => ({ authorization: `Bearer ${t}` });
  const basic = (who) => ({ authorization: `Basic ${Buffer.from(`${who.name}:${who.token}`).toString("base64")}` });
  async function req(method, path, { headers = {}, body, raw } = {}) {
    const r = await fetch(base + path, {
      method,
      headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const t = await r.text();
    if (!r.ok) throw new Error(`seed-ci: ${method} ${path} -> ${r.status} ${t}`);
    try {
      return t ? JSON.parse(t) : null;
    } catch {
      return t;
    }
  }
  const clock = (m) => fetch(base + "/api/dev/clock", { method: "PUT", headers: { ...bearer(admin), "content-type": "application/json" }, body: JSON.stringify({ at: m === null ? null : iso(at(m)) }) });
  const V3 = "/api/v3/repos/acceptance/atlas";
  const internal = (method, path, body, raw) => req(method, path, { headers: { "x-githost-secret": runner.secret ?? "" }, body, raw });
  const J = (id) => `/internal/ci/jobs/acceptance/atlas/${id}`;
  const L = (id, seq) => `/internal/ci/logs/acceptance/atlas/${id}${seq === undefined ? "" : `/${seq}`}`;

  const refs = await req("GET", "/api/repos/atlas/refs", { headers: bearer(admin) });
  const sha = (ref) => refs.find((r) => r.name === ref).oid;
  const main = sha("refs/heads/main");
  const branch = sha("refs/heads/agents/builder-7/reverse");

  /** Dispatch `workflow` as the human (the fake runner records it), then register the run. */
  async function run(workflow, name, ref, jobs, m, event = "workflow_dispatch") {
    await clock(m);
    await req("POST", `${V3}/actions/workflows/${workflow}/dispatches`, { headers: bearer(human.token), body: { ref } });
    // Pushes dispatch too (through the events queue, at any moment): pick this one by kind.
    const d = runner.dispatches.findLast((x) => x.event === "workflow_dispatch" && x.workflow === `.github/workflows/${workflow}` && !x.rerun);
    return internal("POST", "/internal/ci/runs", {
      dispatchId: d.dispatchId, repo: d.repo, workflowPath: `.github/workflows/${workflow}`, workflowName: name, sha: d.sha, ref: d.ref, event, actor: d.actor, jobs,
    });
  }

  // A job's life: steps with times, a log with GitHub's markers, the whole log stored, then done.
  function story(job, steps, startM) {
    let t = at(startM);
    const lines = [];
    const out = (s) => lines.push(`${iso(t)} ${s}`);
    out(`##[group]Runner githost-local`);
    out(`Job: ${job}`);
    out(`Image: githost runner (native)`);
    out(`##[endgroup]`);
    const shaped = [];
    for (const [i, s] of steps.entries()) {
      const started = t;
      if (s.conclusion === "skipped") {
        shaped.push({ number: i + 1, name: s.name, status: "completed", conclusion: "skipped" });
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
      if (s.conclusion === "failure") out(`##[error]Process completed with exit code 1.`);
      const c = s.running ? null : (s.conclusion ?? "success");
      shaped.push({ number: i + 1, name: s.name, status: c ? "completed" : "in_progress", conclusion: c, startedAt: iso(started), completedAt: c ? iso(t) : null });
    }
    return { text: lines.map((l) => `${l}\n`).join(""), steps: shaped, end: t, start: at(startM) };
  }
  async function finish(jobId, st, conclusion) {
    await internal("POST", J(jobId), { status: "in_progress", startedAt: iso(st.start), steps: st.steps.map((s) => ({ ...s, status: "in_progress", conclusion: null, completedAt: null })) });
    await internal("POST", L(jobId, 0), undefined, st.text);
    await internal("PUT", L(jobId), undefined, st.text);
    await clock((T0 - st.end) / 60_000);
    await internal("POST", J(jobId), { status: "completed", conclusion, completedAt: iso(st.end), steps: st.steps });
  }
  const checkout = { name: "Check out", run: "git fetch --depth 1 origin $GITHUB_SHA && git checkout FETCH_HEAD", lines: ["From http://127.0.0.1/atlas", " * branch            HEAD       -> FETCH_HEAD", "HEAD is now at the pushed commit."], secs: 1 };
  const install = { name: "Install", run: "pnpm install --frozen-lockfile", lines: ["Lockfile is up to date, resolution step is skipped", "Packages: +212", "Progress: resolved 212, reused 212, downloaded 0, added 212, done", "Done in 2.4s"], secs: 3 };
  const testsOk = ["", " ✓ src/geocode.test.ts (6 tests) 41ms", " ✓ src/cache.test.ts (3 tests) 12ms", " ✓ src/tiles.test.ts (9 tests) 88ms", "", " Test Files  3 passed (3)", "      Tests  18 passed (18)", "   Duration  1.32s"];
  const testsBad = [
    "",
    " ✓ src/geocode.test.ts (6 tests) 41ms",
    " ❯ src/reverse.test.ts (4 tests | 1 failed) 23ms",
    "   × reverse > returns the nearest named place within 2 km",
    "     → expected '51.501,-0.142' to be 'Westminster'",
    "",
    " FAIL  src/reverse.test.ts > reverse > returns the nearest named place within 2 km",
    "AssertionError: expected '51.501,-0.142' to be 'Westminster'",
    " ❯ src/reverse.test.ts:14:32",
    "     12|   it(\"returns the nearest named place within 2 km\", () => {",
    "     13|     const got = reverse(51.5014, -0.1419);",
    "     14|     expect(got).toBe(\"Westminster\");",
    "       |                                ^",
    "",
    " Test Files  1 failed | 1 passed (2)",
    "      Tests  1 failed | 9 passed (10)",
  ];
  const CI_JOBS = [
    { key: "lint", name: "lint", needs: [] },
    { key: "build", name: "build", needs: [] },
    { key: "test", name: "test", needs: ["build"] },
    { key: "package", name: "package", needs: ["lint", "test"] },
  ];

  // CI #1 on main: success.
  const ok = await run("ci.yml", "CI", "main", CI_JOBS, 26 * 60);
  await finish(ok.jobIds.lint, story("lint", [checkout, install, { name: "Lint", run: "pnpm lint", lines: ["Checked 41 files in 380ms. No fixes applied."], secs: 2 }], 26 * 60 - 1), "success");
  await finish(ok.jobIds.build, story("build", [checkout, install, { name: "Build", run: "pnpm build", lines: ["▲ [wrangler] Total Upload: 48.21 KiB / gzip: 11.02 KiB", "Build complete."], secs: 6 }], 26 * 60 - 1), "success");
  await finish(ok.jobIds.test, story("test", [checkout, install, { name: "Test", run: "pnpm test", lines: testsOk, secs: 9 }], 26 * 60 - 2), "success");
  await finish(ok.jobIds.package, story("package", [checkout, { name: "Package", run: "pnpm pack --pack-destination dist", lines: ["atlas-0.1.0.tgz"], secs: 2 }], 26 * 60 - 3), "success");

  // CI #2 on the reverse-geocoding branch: test fails, package is skipped; re-run failed, fails again.
  const bad = await run("ci.yml", "CI", "agents/builder-7/reverse", CI_JOBS, 3 * 60, "push");
  const failRun = async (reg, m) => {
    await finish(reg.jobIds.lint, story("lint", [checkout, install, { name: "Lint", run: "pnpm lint", lines: ["Checked 42 files in 401ms. No fixes applied."], secs: 2 }], m), "success");
    await finish(reg.jobIds.build, story("build", [checkout, install, { name: "Build", run: "pnpm build", lines: ["Build complete."], secs: 5 }], m), "success");
    await finish(reg.jobIds.test, story("test", [checkout, install, { name: "Test", run: "pnpm test", lines: testsBad, secs: 7, conclusion: "failure" }, { name: "Upload coverage", run: "pnpm coverage:upload", conclusion: "skipped" }], m - 1), "failure");
    await internal("POST", J(reg.jobIds.package), { status: "completed", conclusion: "skipped", completedAt: iso(at(m - 2)), steps: [] });
  };
  await failRun(bad, 3 * 60 - 1);
  await clock(2 * 60);
  await req("POST", `${V3}/actions/runs/${bad.runId}/rerun-failed-jobs`, { headers: bearer(human.token) });
  const rd = runner.dispatches.findLast((x) => x.rerun?.runId === bad.runId);
  const bad2 = await internal("POST", "/internal/ci/runs", {
    dispatchId: rd.dispatchId, repo: rd.repo, workflowPath: ".github/workflows/ci.yml", workflowName: "CI", sha: rd.sha, ref: rd.ref, event: rd.event, actor: rd.actor, runId: bad.runId, jobs: CI_JOBS,
  });
  await finish(bad2.jobIds.test, story("test", [checkout, install, { name: "Test", run: "pnpm test", lines: testsBad, secs: 7, conclusion: "failure" }, { name: "Upload coverage", run: "pnpm coverage:upload", conclusion: "skipped" }], 2 * 60 - 1), "failure");
  await internal("POST", J(bad2.jobIds.package), { status: "completed", conclusion: "skipped", completedAt: iso(at(2 * 60 - 2)), steps: [] });

  // Docs #1 on main: cancelled while building the site.
  const docs = await run("docs.yml", "Docs", "main", [{ key: "site", name: "Build the docs site", needs: [] }], 70);
  await internal("POST", J(docs.jobIds.site), { status: "in_progress", startedAt: iso(at(70)), steps: [{ number: 1, name: "Build", status: "in_progress", startedAt: iso(at(70)) }] });
  await req("POST", `${V3}/actions/runs/${docs.runId}/cancel`, { headers: bearer(human.token) });
  const site = story("Build the docs site", [{ name: "Build", run: "pnpm docs:build", lines: ["Rendering 14 pages…", "##[warning]docs/api.md: heading levels skip from h1 to h3"], secs: 20, conclusion: "cancelled" }], 70);
  await internal("PUT", L(docs.jobIds.site), undefined, `${site.text}${iso(site.end)} ##[error]The run was cancelled.\n`);
  await internal("POST", J(docs.jobIds.site), { status: "completed", conclusion: "cancelled", completedAt: iso(site.end), steps: site.steps });

  // An agent's own check run, and statuses, on main's head.
  const scanner = await req("POST", "/api/principals", { headers: bearer(admin), body: { name: "license-scanner", kind: "agent" } });
  await req("PUT", "/api/repos/atlas/grants/license-scanner", { headers: bearer(admin), body: { role: "writer" } });
  await clock(40);
  await req("POST", `${V3}/check-runs`, { headers: bearer(scanner.token), body: { name: "license-scan", head_sha: main, status: "completed", conclusion: "neutral", output: { title: "2 packages without a declared license", summary: "left-pad-ish@0.0.1, tiny-geo@2.1.0" } } });
  await req("POST", `${V3}/statuses/${main}`, { headers: bearer(scanner.token), body: { state: "success", context: "deploy/preview", description: "Preview deployed", target_url: `${base}/r/atlas` } });
  await req("POST", `${V3}/statuses/${branch}`, { headers: bearer(scanner.token), body: { state: "pending", context: "review/agents", description: "Waiting for a second agent's review" } });

  // CI #3 on main: running now; test is mid-way, its log only in live parts.
  const live = await run("ci.yml", "CI", "main", CI_JOBS, 4);
  await finish(live.jobIds.lint, story("lint", [checkout, install, { name: "Lint", run: "pnpm lint", lines: ["Checked 44 files in 392ms. No fixes applied."], secs: 2 }], 4), "success");
  await finish(live.jobIds.build, story("build", [checkout, install, { name: "Build", run: "pnpm build", lines: ["Build complete."], secs: 5 }], 4), "success");
  const t = story("test", [checkout, install, { name: "Test", run: "pnpm test", lines: testsOk.slice(0, 3), running: true }], 2);
  await internal("POST", J(live.jobIds.test), { status: "in_progress", startedAt: iso(t.start), steps: t.steps });
  const half = t.text.split("\n");
  await internal("POST", L(live.jobIds.test, 0), undefined, `${half.slice(0, 9).join("\n")}\n`);
  await internal("POST", L(live.jobIds.test, 1), undefined, `${half.slice(9, -1).join("\n")}\n`);
  await clock(null);
  return {
    runs: { ok: ok.runId, failed: bad.runId, cancelled: docs.runId, live: live.runId },
    jobs: { ok: ok.jobIds.test, failed: bad2.jobIds.test, live: live.jobIds.test, cancelled: docs.jobIds.site },
    main,
  };
}
