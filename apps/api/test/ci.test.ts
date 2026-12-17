// REST v3's CI writes and branch protection through api: the routing, the caller's seal on the
// Repo call, and what only api adds (401 before any Domain, 201, 204, 405). What each answers is
// @githost/rest's, tested there.
import { describe, expect, it } from "vitest";
import { fakeWorld, jobSeal, reportSeal } from "./fakes.ts";
import { handleApiRequest } from "../src/service.ts";
import { ORIGIN, call, noLateCharge } from "./http.ts";

const PIN = "/api/v3/repos/acceptance/pin";
const SHA = "e".repeat(40);

describe("REST v3 CI and branch protection", () => {
  it("reports a check run and a status, and writes, reads and deletes a rule, on the caller's seal", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const check = await call(w, "POST", PIN + "/check-runs", {
      auth,
      body: {
        name: "gate",
        head_sha: SHA,
        status: "completed",
        conclusion: "success",
      },
    });
    expect(check.status).toBe(201);
    expect(check.headers.get("location")).toMatch(/\/check-runs\/3$/);
    const st = await call(w, "POST", PIN + "/statuses/" + SHA, {
      auth,
      body: { state: "success", context: "ci" },
    });
    expect(st.status).toBe(201);
    const rule = await call(
      w,
      "PUT",
      PIN + "/branches/project%2F*/protection",
      {
        auth,
        body: { enforce_admins: true, restrictions: null },
      },
    );
    expect(rule.status).toBe(200);
    expect(rule.body).toMatchObject({
      enforce_admins: { enabled: true },
      pattern: "refs/heads/project/*",
    });
    expect(
      (await call(w, "GET", PIN + "/branches/main/protection", { auth }))
        .status,
    ).toBe(200);
    expect(
      (await call(w, "DELETE", PIN + "/branches/main/protection", { auth }))
        .status,
    ).toBe(204);
    const repo = w.sent.filter((s) => s.to === "repo");
    expect(repo.map((s) => s.method + " " + s.path)).toEqual([
      "POST /ci/checks",
      "POST /ci/statuses/" + SHA,
      "PUT /protection/project%2F*",
      "GET /protection/main",
      "DELETE /protection/main",
    ]);
    expect(repo.every((s) => s.authorization !== null)).toBe(true);
  });

  it("passes a check run's annotations on to the Repo in its words", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "POST", PIN + "/check-runs", {
      auth,
      body: {
        name: "lint",
        head_sha: SHA,
        output: {
          title: "Lint",
          summary: "One warning",
          annotations: [
            {
              path: "src/a.ts",
              start_line: 4,
              end_line: 4,
              start_column: 2,
              end_column: 7,
              annotation_level: "warning",
              title: "Unused",
              message: "x is never read",
              raw_details: "no-unused-vars",
            },
          ],
        },
      },
    });
    expect(r.status).toBe(201);
    const sent = w.sent.filter((s) => s.to === "repo");
    expect(sent.map((s) => s.method + " " + s.path)).toEqual([
      "POST /ci/checks",
    ]);
    expect(sent[0]?.body).toMatchObject({
      output: {
        title: "Lint",
        summary: "One warning",
        annotations: [
          {
            path: "src/a.ts",
            startLine: 4,
            endLine: 4,
            startColumn: 2,
            endColumn: 7,
            level: "warning",
            title: "Unused",
            message: "x is never read",
            rawDetails: "no-unused-vars",
          },
        ],
      },
    });
  });

  it("refuses 51 annotations, or one GitHub's API would, 422 before the Repo", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const one = {
      path: "a.ts",
      start_line: 1,
      end_line: 1,
      annotation_level: "notice",
      message: "m",
    };
    const bodies = [
      Array.from({ length: 51 }, () => one),
      [{ ...one, annotation_level: "error" }],
      [{ ...one, start_line: 3, end_line: 2 }],
      [{ ...one, message: undefined }],
      [{ ...one, start_line: "1" }],
    ];
    for (const annotations of bodies) {
      const r = await call(w, "POST", PIN + "/check-runs", {
        auth,
        body: {
          name: "lint",
          head_sha: SHA,
          output: { title: "t", summary: "s", annotations },
        },
      });
      expect(r.status, JSON.stringify(annotations[0])).toBe(422);
    }
    const r = await call(w, "POST", PIN + "/check-runs", {
      auth,
      body: {
        name: "lint",
        head_sha: SHA,
        output: {
          title: "t",
          summary: "s",
          annotations: [{ ...one, end_line: undefined }],
        },
      },
    });
    expect(r.body).toMatchObject({
      message: "output.annotations[0].end_line is required",
    });
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
  });

  it("lists a check run's annotations in GitHub's shape, Link-paged", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", PIN + "/check-runs/3/annotations", {
      auth,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual([
      {
        path: "src/a b.ts",
        blob_href: ORIGIN + "/acceptance/pin/blob/" + SHA + "/src/a%20b.ts",
        start_line: 4,
        start_column: 2,
        end_line: 4,
        end_column: 7,
        annotation_level: "warning",
        title: "Unused",
        message: "x is never read",
        raw_details: null,
      },
    ]);
    expect(r.headers.get("link")).toBeNull();
    const paged = await call(
      w,
      "GET",
      PIN + "/check-runs/3/annotations?per_page=1",
      { auth },
    );
    const link = paged.headers.get("link") ?? "";
    expect(link).toMatch(/rel="next"$/);
    const next = new URL(/^<([^>]+)>/.exec(link)?.[1] ?? "");
    const rest = await call(w, "GET", next.pathname + next.search, { auth });
    expect(rest.body).toEqual([]);
    expect(
      w.sent.filter((s) => s.to === "repo").map((s) => s.method + " " + s.path),
    ).toEqual([
      "GET /ci/checks/3/annotations?limit=30",
      "GET /ci/checks/3/annotations?limit=1",
      "GET /ci/checks/3/annotations?cursor=9&limit=1",
    ]);
    expect(
      (await call(w, "GET", PIN + "/check-runs/4/annotations", { auth }))
        .status,
    ).toBe(404);
    expect(
      (await call(w, "GET", PIN + "/check-runs/x/annotations", { auth }))
        .status,
    ).toBe(404);
    expect(
      (await call(w, "POST", PIN + "/check-runs/3/annotations", { auth }))
        .status,
    ).toBe(405);
  });

  it("refuses a stranger's write 401 before any Domain, and other methods 405", async () => {
    const w = fakeWorld();
    expect(
      (
        await call(w, "POST", PIN + "/check-runs", {
          body: { name: "x", head_sha: SHA },
        })
      ).status,
    ).toBe(401);
    expect(
      (await call(w, "DELETE", PIN + "/branches/main/protection")).status,
    ).toBe(401);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
    const auth = "Bearer " + w.accounts.person.token;
    expect((await call(w, "GET", PIN + "/check-runs", { auth })).status).toBe(
      405,
    );
    expect(
      (
        await call(w, "POST", PIN + "/branches/main/protection", {
          auth,
          body: {},
        })
      ).status,
    ).toBe(405);
  });
});

describe("check suites", () => {
  it("reads a suite and a commit's suites in GitHub's shape; a branch name is refused", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const R = "/api/v3/repos/acceptance/pin";
    const one = await call(w, "GET", R + "/check-suites/5", { auth });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body).toMatchObject({
      id: 5,
      head_sha: "a".repeat(40),
      head_branch: "main",
      status: "completed",
      conclusion: "failure",
      latest_check_runs_count: 2,
      url: ORIGIN + R + "/check-suites/5",
    });
    const list = await call(
      w,
      "GET",
      R + "/commits/" + "a".repeat(40) + "/check-suites",
      { auth },
    );
    expect(list.body).toMatchObject({
      total_count: 1,
      check_suites: [{ id: 5 }],
    });
    expect(
      (await call(w, "GET", R + "/commits/main/check-suites", { auth })).status,
    ).toBe(422);
    expect((await call(w, "GET", R + "/check-suites/x", { auth })).status).toBe(
      404,
    );
  });
});

describe("a repository's workflow runs", () => {
  it("filters by an agent's owner/name login as well as a person's, and finds none for a stranger without asking the Repo", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.method === "GET" && s.path.startsWith("/ci/runs?")
          ? { status: 200, body: { items: [], total: 0, cursor: null } }
          : undefined,
    });
    const auth = "Bearer " + w.accounts.person.token;
    const P = "/api/v3/repos/acceptance/pin/actions/runs?actor=";
    for (const login of ["mona/scout", "Mona", "mona/nobody"]) {
      const r = await call(w, "GET", P + encodeURIComponent(login), { auth });
      expect([r.status, r.body]).toEqual([
        200,
        { total_count: 0, workflow_runs: [] },
      ]);
    }
    const actors = w.sent
      .filter((s) => s.to === "repo" && s.path.startsWith("/ci/runs?"))
      .map((s) => new URLSearchParams(s.path.split("?")[1]).get("actor"));
    expect(actors).toEqual([String(2 ** 40 + 1025), "101"]);
  });
});

describe("a workflow job and its live log", () => {
  it("reads a job in GitHub's shape with ours, and its live log a page at a time", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const P = "/api/v3/repos/acceptance/pin/actions/jobs/7";
    const job = await call(w, "GET", P, { auth });
    expect(job.status, JSON.stringify(job.body)).toBe(200);
    expect(job.body).toMatchObject({
      id: 7,
      run_id: 8,
      status: "in_progress",
      log: { complete: false, parts: 3, live_url: ORIGIN + P + "/logs/live" },
    });
    // A check run that isn't a workflow job has no job here.
    expect((await call(w, "GET", P.replace("/7", "/3"), { auth })).status).toBe(
      404,
    );
    const live = await call(w, "GET", P + "/logs/live?after=1", { auth });
    expect([live.status, live.body]).toEqual([
      200,
      {
        job_id: 7,
        status: "in_progress",
        complete: false,
        parts: 3,
        next: 3,
        text: "two\nthree\n",
      },
    ]);
    expect(
      (await call(w, "GET", P + "/logs/live?after=-1", { auth })).status,
    ).toBe(422);
    expect(
      w.sent.filter((s) => s.to === "repo").map((s) => s.method + " " + s.path),
    ).toEqual([
      "GET /ci/jobs/7",
      "GET /ci/jobs/3",
      "GET /ci/jobs/7/log/live?after=1",
    ]);
  });
});

describe("the CI log retention", () => {
  const PATH = PIN + "/actions/permissions/artifact-and-log-retention";

  it("reads GitHub's {days, maximum_allowed_days} from the Repo", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", PATH, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ days: 30, maximum_allowed_days: 90 });
    expect(
      w.sent
        .filter((s) => s.to === "repo")
        .map((s) => [s.method, s.path, s.name]),
    ).toEqual([["GET", "/ci/retention", "r501"]]);
  });

  it("sets {days} on the Repo and answers 204; refuses a stranger and a body that isn't one", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "PUT", PATH, { auth, body: { days: 7 } });
    expect(r.status).toBe(204);
    const sent = w.sent.filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
      ["PUT", "/ci/retention", { days: 7 }],
    ]);
    expect((await call(w, "PUT", PATH, { body: { days: 7 } })).status).toBe(
      401,
    );
    for (const body of [{ days: "7" }, { days: 1.5 }, {}])
      expect((await call(w, "PUT", PATH, { auth, body })).status).toBe(422);
    expect((await call(w, "POST", PATH, { auth, body: {} })).status).toBe(405);
    expect(w.sent.filter((s) => s.to === "repo")).toHaveLength(1);
  });
});

describe("a workflow_dispatch", () => {
  const PATH = PIN + "/actions/workflows/ci.yml/dispatches";

  it("passes the workflow, ref and inputs to the Repo and answers 204; refuses before it what GitHub's would", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "POST", PATH, {
      auth,
      body: { ref: "main", inputs: { who: "ann", loud: true } },
    });
    expect(r.status).toBe(204);
    expect(
      w.sent
        .filter((s) => s.to === "repo")
        .map((s) => [s.method, s.path, s.body]),
    ).toEqual([
      [
        "POST",
        "/ci/workflows/dispatches",
        {
          workflow: "ci.yml",
          ref: "main",
          inputs: { who: "ann", loud: true },
        },
      ],
    ]);
    expect(
      (await call(w, "POST", PATH, { body: { ref: "main" } })).status,
    ).toBe(401);
    const many = Object.fromEntries(
      Array.from({ length: 26 }, (_, i) => ["i" + String(i), "x"]),
    );
    for (const body of [
      {},
      { ref: "" },
      { ref: "main", inputs: [] },
      { ref: "main", inputs: { a: { b: 1 } } },
      { ref: "main", inputs: many },
      { ref: "main", inputs: { big: "x".repeat(65_536) } },
    ])
      expect((await call(w, "POST", PATH, { auth, body })).status).toBe(422);
    expect((await call(w, "GET", PATH, { auth })).status).toBe(405);
    expect(w.sent.filter((s) => s.to === "repo")).toHaveLength(1);
  });
});

describe("a workflow turned on or off", () => {
  it("tells the Repo which, and answers 204", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const at = PIN + "/actions/workflows/";
    for (const path of ["ci.yml/disable", "7/enable"])
      expect((await call(w, "PUT", at + path, { auth })).status).toBe(204);
    expect(
      w.sent
        .filter((s) => s.to === "repo")
        .map((s) => [s.method, s.path, s.body]),
    ).toEqual([
      ["PUT", "/ci/workflows/enabled", { workflow: "ci.yml", enabled: false }],
      ["PUT", "/ci/workflows/enabled", { workflow: "7", enabled: true }],
    ]);
    expect((await call(w, "PUT", at + "7/enable", {})).status).toBe(401);
    expect((await call(w, "POST", at + "7/enable", { auth })).status).toBe(405);
  });
});

describe("a running job's calls about itself", () => {
  const path = "/api/runner/ci/jobs/501/7";

  it("pass its report on to the Repo, and its log to repo's service, on its own claims", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + (await reportSeal(501, 7));
    const body = { status: "in_progress" };
    const report = await call(w, "POST", path, { auth, body });
    expect(report.status).toBe(200);
    expect(report.body).toEqual({ asked: "POST /ci/running/7" });
    const log = await call(w, "POST", path + "/log", {
      auth,
      headers: { "content-length": "4" },
      raw: "log\n",
    });
    expect(log.status).toBe(200);
    expect(log.body).toMatchObject({ checkId: 7, kind: "job", log: "stored" });
    expect(
      w.sent.map((s) => [s.to, s.method, s.path, s.authorization]),
    ).toEqual([
      ["repo", "POST", "/ci/running/7", auth],
      ["repo-service", "POST", "/ci/501/running/7/log", auth],
    ]);
    expect([w.sent[0]?.name, w.sent[0]?.body]).toEqual(["r501", body]);
  });

  it("are refused at api, before any call: no claims, another job's, another repository's, a person's, a job's token", async () => {
    const w = fakeWorld();
    const auths: readonly (readonly [string | undefined, number])[] = [
      [undefined, 401],
      ["Bearer " + (await reportSeal(501, 8)), 403],
      ["Bearer " + (await reportSeal(502, 7)), 403],
      ["Bearer " + w.accounts.person.token, 401],
      ["Bearer " + (await jobSeal()), 403],
    ];
    for (const [auth, status] of auths)
      for (const [method, rest] of [
        ["POST", ""],
        ["POST", "/log"],
        ["PUT", "/summary"],
        ["POST", "/caches/lookup"],
        ["POST", "/artifacts"],
        ["GET", "/runs/8/artifacts"],
      ] as const)
        expect(
          (
            await call(w, method, path + rest, {
              ...(auth === undefined ? {} : { auth }),
              ...(method === "GET"
                ? {}
                : { headers: { "content-length": "2" }, raw: "{}" }),
            })
          ).status,
          method + " " + rest,
        ).toBe(status);
    expect(w.sent).toEqual([]);
  });

  it("have no route to what decides which jobs run, nor to a whole dispatch", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + (await reportSeal(501, 7));
    for (const at of [
      path + "/concurrency",
      path + "/workflows",
      path + "/runs",
      "/api/runner/ci/dispatches/d-1/runs",
      "/api/runner/ci/dispatches/d-1/jobs/7",
    ])
      expect((await call(w, "POST", at, { auth, body: {} })).status, at).toBe(
        404,
      );
    expect((await call(w, "GET", path, { auth })).status).toBe(405);
    expect((await call(w, "GET", path + "/log", { auth })).status).toBe(405);
    expect((await call(w, "POST", path + "/log", { auth })).status).toBe(411);
    expect(w.sent).toEqual([]);
  });
});

describe("a job's log download", () => {
  it("pipes RepoService's bytes with their length, on the caller's seal", async () => {
    const w = fakeWorld();
    const r = await handleApiRequest(
      new Request(ORIGIN + "/api/v3/repos/acceptance/pin/actions/jobs/7/logs", {
        headers: {
          authorization: "Bearer " + w.accounts.person.token,
          "cf-connecting-ip": "203.0.113.7",
        },
      }),
      w.bindings,
      noLateCharge,
    );
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(r.headers.get("content-length")).toBe("6");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("cache-control")).toBe("private, no-store");
    expect(r.headers.get("x-githost-log-complete")).toBe("true");
    expect(await r.text()).toBe("job 7\n");
    const read = w.sent.filter((s) => s.to === "repo-service");
    expect(read.map((s) => [s.method, s.path])).toEqual([
      ["GET", "/ci/" + "501" + "/jobs/7/log"],
    ]);
    expect(read[0]?.authorization).toMatch(/^Bearer /);
  });

  it("answers a running job with what it has written so far, marked incomplete, linked on", async () => {
    const w = fakeWorld();
    const r = await call(
      w,
      "GET",
      "/api/v3/repos/acceptance/pin/actions/jobs/9/logs",
      {
        auth: "Bearer " + w.accounts.person.token,
      },
    );
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(r.headers.get("x-githost-log-complete")).toBe("false");
    expect(r.headers.get("link")).toBe(
      "<" +
        ORIGIN +
        '/api/v3/repos/acceptance/pin/actions/jobs/9/logs/live?after=3>; rel="next"',
    );
    expect(r.body).toBe("one\ntwo\nthree\n");
  });

  it("is 404 for a job id that isn't one, or a repository that isn't, before RepoService", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    for (const path of [
      "/api/v3/repos/acceptance/pin/actions/jobs/x/logs",
      "/api/v3/repos/acceptance/nothing/actions/jobs/7/logs",
    ])
      expect((await call(w, "GET", path, { auth })).status).toBe(404);
    expect(w.sent.filter((s) => s.to === "repo-service")).toEqual([]);
  });
});

describe("a run's logs download", () => {
  const get = (w: ReturnType<typeof fakeWorld>, path: string) =>
    handleApiRequest(
      new Request(ORIGIN + PIN + path, {
        headers: {
          authorization: "Bearer " + w.accounts.person.token,
          "cf-connecting-ip": "203.0.113.7",
        },
      }),
      w.bindings,
      noLateCharge,
    );

  it("passes RepoService's presigned URL on as GitHub's 302, and asks for the attempt named", async () => {
    const w = fakeWorld();
    const r = await get(w, "/actions/runs/8/logs");
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(
      "https://r2.example/packs/ci/r501/logs-zip/8/1",
    );
    expect((await get(w, "/actions/runs/8/attempts/2/logs")).status).toBe(302);
    const read = w.sent.filter((s) => s.to === "repo-service");
    expect(read.map((s) => [s.method, s.path])).toEqual([
      ["GET", "/ci/501/runs/8/logs"],
      ["GET", "/ci/501/runs/8/attempts/2/logs"],
    ]);
    expect(
      read.every((s) => s.authorization?.startsWith("Bearer ") === true),
    ).toBe(true);
  });

  it("pipes the ZIP with its length and file name where there's no URL, and says 202 while it's built", async () => {
    const w = fakeWorld();
    const r = await get(w, "/actions/runs/9/logs");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/zip");
    expect(r.headers.get("content-disposition")).toBe(
      "attachment; filename=logs_9.zip",
    );
    expect(r.headers.get("content-length")).toBe("15");
    expect(new TextDecoder().decode(await r.arrayBuffer())).toBe(
      "PK zip of run 9",
    );
    const building = await get(w, "/actions/runs/10/logs");
    expect(building.status).toBe(202);
    expect(building.headers.get("retry-after")).toBe("5");
  });

  it("is 404 for a run id or attempt that isn't one, before RepoService", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    for (const path of [
      PIN + "/actions/runs/x/logs",
      PIN + "/actions/runs/9/attempts/0/logs",
      PIN + "/actions/runs/9/tries/1/logs",
      "/api/v3/repos/acceptance/nothing/actions/runs/9/logs",
    ])
      expect((await call(w, "GET", path, { auth })).status, path).toBe(404);
    expect(w.sent.filter((s) => s.to === "repo-service")).toEqual([]);
  });
});

describe("a REST body's size", () => {
  it("refuses a body past 1 MiB 413 before any Domain, declared or streamed, and takes one under it", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const big = JSON.stringify({
      name: "gate",
      head_sha: SHA,
      output: { title: "t", summary: "x".repeat(2 * 1024 * 1024) },
    });
    const declared = await call(w, "POST", PIN + "/check-runs", {
      auth,
      raw: big,
    });
    expect(declared.status).toBe(413);
    // Chunked, with no Content-Length: cut off as it streams.
    const bytes = new TextEncoder().encode(big);
    const streamed = await handleApiRequest(
      new Request(ORIGIN + PIN + "/check-runs", {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: new ReadableStream<Uint8Array>({
          start(c) {
            for (let i = 0; i < bytes.length; i += 64 * 1024)
              c.enqueue(bytes.subarray(i, i + 64 * 1024));
            c.close();
          },
        }),
      }),
      w.bindings,
      noLateCharge,
    );
    expect(streamed.status).toBe(413);
    await streamed.body?.cancel();
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
    const fits = await call(w, "POST", PIN + "/check-runs", {
      auth,
      body: {
        name: "gate",
        head_sha: SHA,
        output: { summary: "x".repeat(65535) },
      },
    });
    expect(fits.status).toBe(201);
  });
});

describe("Actions secrets and variables", () => {
  it("answers GitHub's shapes, never a secret's value, and passes the body on as sent", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const list = await call(w, "GET", PIN + "/actions/secrets", { auth });
    expect(list.status).toBe(200);
    expect(list.body).toEqual({
      total_count: 1,
      secrets: [
        {
          name: "TOKEN",
          created_at: "1970-01-01T00:00:00Z",
          updated_at: "1970-01-01T00:00:01Z",
        },
      ],
    });
    expect(
      (await call(w, "GET", PIN + "/actions/secrets/public-key", { auth }))
        .body,
    ).toEqual({ key_id: "1234", key: "a2V5" });
    const sealed = { encrypted_value: "AAAA", key_id: "1234" };
    expect(
      (
        await call(w, "PUT", PIN + "/actions/secrets/NEW", {
          auth,
          body: sealed,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call(w, "PUT", PIN + "/actions/secrets/TOKEN", {
          auth,
          body: sealed,
        })
      ).status,
    ).toBe(204);
    const put = w.sent.find((s) => s.to === "repo" && s.method === "PUT");
    expect(put?.body).toEqual(sealed);
    expect(
      (await call(w, "DELETE", PIN + "/actions/secrets/TOKEN", { auth }))
        .status,
    ).toBe(204);
    // Secrets are a signed-in writer's, variables a collaborator's; a stranger is refused before the Repo is asked.
    const before = w.sent.length;
    for (const path of ["secrets", "variables", "variables/REGION"])
      expect((await call(w, "GET", PIN + "/actions/" + path)).status).toBe(401);
    expect(w.sent.length).toBe(before);

    const vars = await call(w, "GET", PIN + "/actions/variables?per_page=1", {
      auth,
    });
    expect(vars.body).toEqual({
      total_count: 1,
      variables: [
        {
          name: "REGION",
          value: "eu",
          created_at: "1970-01-01T00:00:00Z",
          updated_at: "1970-01-01T00:00:00Z",
        },
      ],
    });
    expect(
      (
        await call(w, "POST", PIN + "/actions/variables", {
          auth,
          body: { name: "ZONE", value: "a" },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call(w, "PATCH", PIN + "/actions/variables/REGION", {
          auth,
          body: { value: "us" },
        })
      ).status,
    ).toBe(204);
    expect(
      (await call(w, "GET", PIN + "/actions/variables?page=0", { auth }))
        .status,
    ).toBe(422);
    expect(
      (await call(w, "POST", PIN + "/actions/secrets", { auth })).status,
    ).toBe(405);
  });
});
