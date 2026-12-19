// Runners and agents' sessions for the demo seed (scripts/seed-system.ts, at its end), played through
// the runner protocol (docs/api/runners.md) as a local runner would:
//
//   ines registers "studio" (capacity 4), which reports, and "build box" (capacity 8), which never has.
//   builder-7: a session stopped by ines three days ago; one renewed yesterday; the renewed one running
//     now, its transcript live, with a commit it pushed (its Agent-Session trailer names the session's
//     page) and a comment it made on its goal issue.
//   scout: asleep after a turn; an older session that failed to start.
//   planner: starting (its start job not yet taken).
//   builder-7's plugin reports what each turn of its live session used (docs/api/runners.md "Usage").
//
// The system has no dev clock, so what the host records reads "just now"; the transcripts' own
// timestamps tell the story's hours. Each part is a step: one that fails warns on stderr and the
// rest go on; a seed step never aborts the shoot.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface SeedRunnersArgs {
  base: string;
  /** ines: the agents' owner, who registers the runners and starts their sessions. */
  human: { name: string; token: string };
  /** The organization atlas is in (seed-system's `geo`). */
  org: string;
  /** atlas's issue the running session works on (seed-system's diacritics issue). */
  issue: number;
}

export interface SeedRunnersIds {
  runner: string | undefined;
  /** The runner's credential (a local seed's; lets a test go on appending to the live transcript). */
  runnerToken: string | undefined;
  offline: string | undefined;
  /** builder-7's running session, its stopped one, and scout's asleep one. */
  sessions: {
    live: string | undefined;
    ended: string | undefined;
    asleep: string | undefined;
  };
}

type J = Record<string, unknown>;

export async function seedRunners(a: SeedRunnersArgs): Promise<SeedRunnersIds> {
  const ids: SeedRunnersIds = {
    runner: undefined,
    runnerToken: undefined,
    offline: undefined,
    sessions: { live: undefined, ended: undefined, asleep: undefined },
  };
  const seedNow = process.env.SEED_NOW ?? "";
  const T0 = seedNow !== "" ? Date.parse(seedNow) : Date.now();
  const M = 60_000;
  /** ISO time `m` minutes before the story's now. */
  const ago = (m: number) => new Date(T0 - m * M).toISOString();

  async function call(
    method: string,
    path: string,
    body: unknown,
    token: string,
    raw?: Uint8Array<ArrayBuffer>,
  ): Promise<J> {
    const send = () =>
      fetch(a.base + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type":
            raw !== undefined ? "application/octet-stream" : "application/json",
        },
        body:
          raw !== undefined
            ? raw
            : body !== undefined
              ? JSON.stringify(body)
              : null,
      });
    let r = await send();
    // ines has made most of seed-system's calls by now: a secondary limit says when to try again.
    for (let tries = 0; r.status === 429 && tries < 3; tries++) {
      await r.body?.cancel();
      const wait = Math.min(Number(r.headers.get("retry-after") ?? "10"), 120);
      await new Promise((done) => setTimeout(done, wait * 1000));
      r = await send();
    }
    const t = await r.text();
    if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${t}`);
    return (t !== "" ? JSON.parse(t) : {}) as J;
  }
  const step = async (what: string, f: () => Promise<void>) => {
    try {
      await f();
    } catch (e) {
      console.error(
        `seed-runners: ${what}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  };
  const ines = a.human.token;
  // The story's agents, ines's own (seed-system's agent()).
  const B = `${a.human.name}/builder-7`,
    S = `${a.human.name}/scout`,
    P = `${a.human.name}/planner`;
  /** A session token for `session`, as its runner mints one (docs/api/runners.md "Session tokens"). */
  const tokenFor = async (session: string) =>
    String((await R("POST", `/sessions/${session}/token`)).token);

  let runner = "";
  let runnerToken = "";
  await step("register the runners", async () => {
    const r = await call(
      "POST",
      "/api/v3/user/runners",
      { name: "studio", capacity: 4 },
      ines,
    );
    runner = String(r.id);
    runnerToken = String(r.token);
    ids.runner = runner;
    ids.runnerToken = runnerToken;
    const off = await call(
      "POST",
      "/api/v3/user/runners",
      { name: "build box", capacity: 8 },
      ines,
    );
    ids.offline = String(off.id);
  });
  if (runner === "") return ids;
  const R = (
    method: string,
    path: string,
    body?: unknown,
    raw?: Uint8Array<ArrayBuffer>,
  ) => call(method, `/api/runner${path}`, body, runnerToken, raw);
  /** Take the next job and answer it. */
  const answer = async (body: J): Promise<J> => {
    const { job } = (await R("POST", "/jobs/take", { wait: 0 })) as {
      job: J | null;
    };
    if (job === null) throw new Error("no job to take");
    await R("POST", `/jobs/${String(job.id)}/ack`, { ok: true, ...body });
    return job;
  };
  const start = async (agent: string, goal: J | null, message: string | null) =>
    String(
      (
        await call(
          "POST",
          `/api/v3/users/${agent}/sessions`,
          {
            runner,
            ...(goal !== null ? { goal } : {}),
            ...(message !== null && message !== "" ? { message } : {}),
          },
          ines,
        )
      ).id,
    );
  // `budgets: true`: the seeded computers have githost's plugin, as githostd says when its config names
  // it. Not said is no (runner-queue-parse.ts), and every budgeted or agent-made start is refused.
  const report = (sessions: J[], folders: J[]) =>
    R("POST", "/report", {
      sessions,
      folders,
      disk_free: 182_400_000_000,
      budgets: true,
    });
  const goal = { repo: `${a.org}/atlas`, number: a.issue };

  // builder-7: stopped three days ago, renewed yesterday, running now.
  let first = "";
  let second = "";
  await step("builder-7's earlier sessions", async () => {
    first = await start(
      B,
      goal,
      "Start with the failing lookups in the issue.",
    );
    await answer({
      native_id: "4c1d0e8a-0b7f-4a52-9a43-1e7f5c2b9d10",
      workdir: "/srv/githostd/agents/builder-7",
    });
    await call(
      "POST",
      `/api/v3/users/${B}/sessions/${first}/cancel`,
      undefined,
      ines,
    );
    await answer({ kept: [] });
    ids.sessions.ended = first;
    second = await start(B, goal, null);
    await answer({
      native_id: "9e2a7c41-55d3-4f0e-8b6a-2c8d4e1f7a39",
      workdir: "/srv/githostd/agents/builder-7",
    });
  });

  // scout: a start that failed, then a session that ran a turn and went to sleep.
  await step("scout's sessions", async () => {
    await start(
      S,
      null,
      "Survey the open issues and say which are duplicates.",
    );
    const { job } = (await R("POST", "/jobs/take", { wait: 0 })) as { job: J };
    await R("POST", `/jobs/${String(job.id)}/ack`, {
      ok: false,
      error: "claude: not logged in on this machine",
    });
    const s = await start(
      S,
      {
        repo: `${a.org}/orbit`,
        path: "projects/geocoding/issues/diacritics.md",
      },
      "Survey the open issues and say which are duplicates.",
    );
    await answer({
      native_id: "5f8e1a2b-7c3d-4e6f-9a0b-1c2d3e4f5a6b",
      workdir: "/srv/githostd/agents/scout",
    });
    await R("POST", `/sessions/${s}/state`, { state: "asleep" });
    ids.sessions.asleep = s;
  });

  // The renewed session, with a transcript that the acts land in.
  await step("builder-7's running session", async () => {
    const live = String(
      (
        await call(
          "POST",
          `/api/v3/users/${B}/sessions/${second}/renew`,
          {
            message:
              "Read the issue again: the fold has to happen before the index lookup, not after.",
          },
          ines,
        )
      ).id,
    );
    await answer({
      native_id: "b7d3f2e0-1c4a-4e9b-a6f8-3d5e7c9a1b24",
      workdir: "/srv/githostd/agents/builder-7",
      kept: [],
    });
    ids.sessions.live = live;
    const page = `${a.base}/agents/${B}/sessions/${live}`;
    let offset = 0;
    const lines: string[] = [];
    let uuid = 0;
    const at = (m: number, s = 0) =>
      new Date(T0 - m * M + s * 1000).toISOString();
    const base = (t: string) => ({
      uuid: `00000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
      sessionId: "b7d3f2e0-1c4a-4e9b-a6f8-3d5e7c9a1b24",
      cwd: "/srv/githostd/agents/builder-7",
      timestamp: t,
    });
    const user = (t: string, text: string) =>
      lines.push(
        JSON.stringify({
          type: "user",
          ...base(t),
          message: { role: "user", content: text },
        }),
      );
    const said = (t: string, text: string) =>
      lines.push(
        JSON.stringify({
          type: "assistant",
          ...base(t),
          message: {
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text }],
          },
        }),
      );
    let tool = 0;
    const run = (
      t: string,
      name: string,
      input: J,
      result: string,
      t2?: string,
    ) => {
      const id = `toolu_${String(++tool).padStart(4, "0")}`;
      lines.push(
        JSON.stringify({
          type: "assistant",
          ...base(t),
          message: {
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "tool_use", id, name, input }],
          },
        }),
      );
      lines.push(
        JSON.stringify({
          type: "user",
          ...base(t2 ?? t),
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: id, content: result },
            ],
          },
        }),
      );
    };
    const flush = async () => {
      const bytes = new TextEncoder().encode(
        lines.map((l) => `${l}\n`).join(""),
      );
      lines.length = 0;
      const out = await R(
        "PUT",
        `/sessions/${live}/transcript?offset=${offset}`,
        undefined,
        bytes,
      );
      offset = Number(out.bytes);
    };

    user(
      at(94),
      "Read the issue again: the fold has to happen before the index lookup, not after.",
    );
    said(
      at(93, 0),
      "Starting fresh from the record. I'll read the issue and the current lookup path before changing anything.",
    );
    run(
      at(93, 20),
      "Bash",
      {
        command: `gh issue view ${a.issue} --repo ${a.org}/atlas`,
        description: "Read the goal issue",
      },
      "title:\tDiacritics break lookups\nstate:\tOPEN\n--\n`GET /?q=Zürich` returns 404 while `?q=Zurich` finds the place.\n\nSeen by the routing agents 41 times in the last day.",
      at(93, 25),
    );
    run(
      at(93, 40),
      "Read",
      { file_path: "/srv/githostd/agents/builder-7/atlas/src/lookup.ts" },
      '  1\timport { index } from "./index";\n  2\t\n  3\texport function lookup(q: string) {\n  4\t  const hit = index.get(q);\n  5\t  return hit ?? index.get(fold(q));\n  6\t}',
    );
    said(
      at(92),
      "The fallback folds only after a miss, so a stored name with diacritics never matches a folded query. Folding both sides before the lookup fixes it; the index has to be built folded too.",
    );
    run(
      at(90),
      "Edit",
      {
        file_path: "/srv/githostd/agents/builder-7/atlas/src/lookup.ts",
        old_string:
          "  const hit = index.get(q);\n  return hit ?? index.get(fold(q));",
        new_string: "  return index.get(fold(q));",
      },
      "The file /srv/githostd/agents/builder-7/atlas/src/lookup.ts has been updated.",
    );
    run(
      at(88),
      "Bash",
      { command: "pnpm test lookup", description: "Run the lookup tests" },
      " ✓ lookup › finds Zurich (2 ms)\n ✓ lookup › finds Zürich (1 ms)\n ✓ lookup › finds São Paulo (1 ms)\n\nTest Files  1 passed (1)\n     Tests  3 passed (3)",
      at(87, 30),
    );
    await flush();

    // The act: a commit pushed with the session's page as its Agent-Session.
    await step("builder-7's push", async () => {
      const tok = await tokenFor(live);
      const dir = mkdtempSync(join(tmpdir(), "seed-runners-"));
      const env = {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: dir,
      };
      const real = join(
        execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(),
        "git",
      );
      const GIT = existsSync(real) ? real : "git";
      const git = (...args: string[]) =>
        execFileSync(GIT, args, {
          cwd: join(dir, "atlas"),
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
      execFileSync(
        GIT,
        [
          "clone",
          "-q",
          a.base.replace("://", `://${encodeURIComponent(B)}:${tok}@`) +
            `/${a.org}/atlas.git`,
          "atlas",
        ],
        { cwd: dir, env, stdio: "ignore" },
      );
      git("checkout", "-q", "-b", "agents/builder-7/fold-first");
      writeFileSync(
        join(dir, "atlas", "FOLD.md"),
        "Queries and the index are folded before lookup.\n",
      );
      git("add", "-A");
      const when = ago(86);
      execFileSync(
        GIT,
        [
          "commit",
          "-qm",
          `Fold before the index lookup\n\nAgent-Session: ${page}`,
        ],
        {
          cwd: join(dir, "atlas"),
          env: {
            ...env,
            GIT_AUTHOR_NAME: B,
            GIT_AUTHOR_EMAIL: `${B}@agents.invalid`,
            GIT_COMMITTER_NAME: B,
            GIT_COMMITTER_EMAIL: `${B}@agents.invalid`,
            GIT_AUTHOR_DATE: when,
            GIT_COMMITTER_DATE: when,
          },
        },
      );
      git("push", "-q", "origin", "HEAD");
      run(
        at(86, -5),
        "Bash",
        {
          command:
            "git commit -am 'Fold before the index lookup' && git push origin HEAD",
          description: "Commit and push the fix",
        },
        `To githost:${a.org}/atlas.git\n * [new branch]      agents/builder-7/fold-first -> agents/builder-7/fold-first`,
        at(86, 2),
      );
      said(
        at(85),
        "Pushed. I'll say on the issue what changed and what's left: the index rebuild.",
      );
      await flush();
      await call(
        "POST",
        `/api/v3/repos/${a.org}/atlas/issues/${a.issue}/comments`,
        {
          body: "Lookups now fold the query before the index, on `agents/builder-7/fold-first`. The stored index still has unfolded names: rebuilding it is next.",
        },
        tok,
      );
      run(
        at(84, -3),
        "mcp__githost__comment",
        {
          repo: `${a.org}/atlas`,
          number: a.issue,
          body: "Lookups now fold the query before the index…",
        },
        "Commented.",
        at(84, 1),
      );
    });
    said(
      at(83),
      "Now the index. Its builder lives in scripts/build-index.ts; it needs the same fold.",
    );
    run(
      at(82),
      "Read",
      {
        file_path:
          "/srv/githostd/agents/builder-7/atlas/scripts/build-index.ts",
      },
      "  1\tfor (const place of places) index.set(place.name, place);",
    );
    await flush();
    await report(
      [
        {
          session: live,
          agent: B,
          state: "running",
          native_id: "b7d3f2e0-1c4a-4e9b-a6f8-3d5e7c9a1b24",
        },
      ],
      [
        { agent: B, bytes: 412_000_000 },
        { agent: S, bytes: 38_000_000 },
      ],
    );
  });

  // What builder-7's plugin reported, turn by turn: the renewed-from session's day, then the live one's.
  await step("builder-7's reported use", async () => {
    const live = ids.sessions.live;
    if (live === undefined) return;
    // A session token reports only its own session's use, so only the live session's is told.
    const tok = await tokenFor(live);
    let n = 0;
    const turn = (
      at: number,
      state: "working" | "idle",
      input: number,
      output: number,
      read: number,
    ) => ({
      turn: `t${String(++n).padStart(4, "0")}-${at}`,
      state,
      at: ago(at),
      usage: [
        {
          model: "claude-opus-5-5",
          input_tokens: input,
          output_tokens: output,
          cache_creation_input_tokens: Math.round(read / 9),
          cache_read_input_tokens: read,
        },
      ],
    });
    const send = (session: string, turns: J[]) =>
      call(
        "POST",
        `/api/v3/users/${B}/sessions/${session}/usage`,
        { turns },
        tok,
      );
    await send(
      live,
      [93, 85, 60, 30, 9].map((m, i) =>
        turn(
          m,
          "working",
          3_000 + i * 700,
          1_800 + i * 500,
          220_000 + i * 90_000,
        ),
      ),
    );
  });

  // Budgets (docs/api/runners.md "Budgets"): ines gives builder-7 $40, with room left; scout $0.50,
  // which one more reported turn spends, so scout is out of budget and waits to be funded.
  await step("budgets", async () => {
    // Set, not added: added to what it had already spent, the budget would read $41.8791.
    await call(
      "PUT",
      `/api/v3/users/${B}/budget`,
      { budget_usd: 40, was_usd: null },
      ines,
    );
    await call("POST", `/api/v3/users/${S}/budget`, { amount_usd: 0.5 }, ines);
    const asleep = ids.sessions.asleep;
    if (asleep === undefined) return;
    const tok = await tokenFor(asleep);
    // The turn's transcript, as the runner sends it at the turn's end: a turn reported with no
    // transcript would be a runner fault, not what a seeded page should show.
    const line = (t: string, type: "user" | "assistant", content: unknown) =>
      JSON.stringify({
        type,
        uuid: `00000000-0000-4000-9000-${type === "user" ? "000000000001" : "000000000002"}`,
        sessionId: "5f8e1a2b-7c3d-4e6f-9a0b-1c2d3e4f5a6b",
        cwd: "/srv/githostd/agents/scout",
        timestamp: t,
        message:
          type === "user"
            ? { role: "user", content }
            : { role: "assistant", model: "claude-opus-5-5", content },
      });
    await R(
      "PUT",
      `/sessions/${asleep}/transcript?offset=0`,
      undefined,
      new TextEncoder().encode(
        [
          line(
            ago(9),
            "user",
            "Survey the open issues and say which are duplicates.",
          ),
          line(ago(7), "assistant", [
            {
              type: "text",
              text: "Reading every open issue in atlas, then grouping them by the lookup path they touch. Three look like the same diacritics bug; I'll check each against the fold before I say so.",
            },
          ]),
        ]
          .map((l) => `${l}\n`)
          .join(""),
      ),
    );
    await call(
      "POST",
      `/api/v3/users/${S}/sessions/${asleep}/usage`,
      {
        turns: [
          {
            turn: "scout-survey-1",
            state: "idle",
            // After the $0.50 above, which the ledger orders by time: a turn dated before the money
            // that let it run would leave scout out of budget since it was made, not since this turn.
            at: new Date().toISOString(),
            usage: [
              {
                model: "claude-opus-5-5",
                input_tokens: 18_000,
                output_tokens: 12_000,
                cache_creation_input_tokens: 80_000,
                cache_read_input_tokens: 800_000,
              },
            ],
          },
        ],
      },
      tok,
    );
  });

  // planner: starting, its job waiting for the runner.
  await step("planner's start", async () => {
    await start(P, goal, null);
  });

  // The runner's latest report, a minute ago: it's online.
  await step("the runner's report", async () => {
    await report(
      [
        {
          session: ids.sessions.live ?? "",
          agent: B,
          state: "running",
          native_id: "b7d3f2e0-1c4a-4e9b-a6f8-3d5e7c9a1b24",
        },
        {
          session: ids.sessions.asleep ?? "",
          agent: S,
          state: "asleep",
          native_id: "5f8e1a2b-7c3d-4e6f-9a0b-1c2d3e4f5a6b",
        },
      ].filter((x) => x.session !== ""),
      [
        { agent: B, bytes: 412_000_000 },
        { agent: S, bytes: 38_000_000 },
      ],
    );
  });

  return ids;
}

// Run on its own against a served host seeded by seed-system: BASE, and its seed file.
if (import.meta.url === `file://${process.argv[1]}`) {
  const { readFileSync } = await import("node:fs");
  const seedFile = process.argv[2];
  if (seedFile === undefined)
    throw new Error("usage: node scripts/seed-runners.ts <seed.json>");
  const seed = JSON.parse(readFileSync(seedFile, "utf8")) as {
    human: string;
    token: string;
    issues: { diacritics: number };
    runners?: SeedRunnersIds;
  };
  seed.runners = await seedRunners({
    base: process.env.BASE ?? "http://127.0.0.1:8787",
    human: { name: seed.human, token: seed.token },
    org: "geo",
    issue: seed.issues.diacritics,
  });
  writeFileSync(seedFile, JSON.stringify(seed, null, 2));
  console.log("SEEDED runners", JSON.stringify(seed.runners));
}
