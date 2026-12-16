// Runners, agents' sessions and budgets for the demo (scripts/seed-system.ts calls it last), played
// through the runner protocol (docs/api/runners.md) as a computer running githostd would:
//
//   ines registers "studio" (capacity 4), which reports, and "build box" (capacity 8), which never has.
//   builder-7: a session ines stopped; one started in the role "builder" and renewed; the renewed one
//     running now, with its transcript, a commit it pushed (its Agent-Session trailer names the
//     session's page) and a comment on its goal issue. It has spent some of a $40 budget.
//   scout: a session that failed to start; then one asleep, with its $0.50 budget spent.
//   planner: starting (its start job not yet taken).
//
// The host records its own times, so these sessions all began just now; only a transcript's lines
// carry times of their own, over the hour and a half before. A step that fails fails the seed.

/** One of the story's agents: its login (`ines/builder-7`) and its token. */
interface Agent {
  readonly name: string;
  readonly token: string;
}

export interface SeedRunnersArgs {
  readonly base: string;
  /** ines: the person the agents work for, and the instance's site administrator. */
  readonly personName: string;
  readonly person: string;
  readonly builder: Agent;
  readonly scout: Agent;
  readonly planner: Agent;
  /** The code repository, `owner/name`, and its issue builder-7 works on. */
  readonly code: string;
  readonly issue: number;
  /** The program's repository, `owner/name`, with roles/builder.md, and the issue file scout works on. */
  readonly program: string;
  readonly tiles: string;
  /** The story's now. */
  readonly now: number;
  /** Commits `files` on a new branch of the code repository as builder-7, and pushes it. */
  readonly push: (
    branch: string,
    message: string,
    files: Record<string, string>,
  ) => void;
}

export interface SeedRunnersIds {
  runner: string;
  offline: string;
  /** builder-7's running session, its stopped one, and scout's asleep one. */
  sessions: { live: string; ended: string; asleep: string };
}

type J = Record<string, unknown>;

const MODEL = "claude-opus-5-5";

/** A session's transcript as Claude Code writes it, a line at a time. */
function transcript(nativeId: string, workdir: string) {
  const lines: string[] = [];
  let uuid = 0;
  let tool = 0;
  const add = (type: "user" | "assistant", at: string, content: unknown) => {
    uuid += 1;
    lines.push(
      JSON.stringify({
        type,
        uuid: `00000000-0000-4000-8000-${String(uuid).padStart(12, "0")}`,
        sessionId: nativeId,
        cwd: workdir,
        timestamp: at,
        message:
          type === "user"
            ? { role: "user", content }
            : { role: "assistant", model: MODEL, content },
      }),
    );
  };
  return {
    heard: (at: string, text: string) => {
      add("user", at, text);
    },
    said: (at: string, text: string) => {
      add("assistant", at, [{ type: "text", text }]);
    },
    ran: (at: string, name: string, input: J, result: string) => {
      tool += 1;
      const id = `toolu_${String(tool).padStart(4, "0")}`;
      add("assistant", at, [{ type: "tool_use", id, name, input }]);
      add("user", at, [
        { type: "tool_result", tool_use_id: id, content: result },
      ]);
    },
    /** What's been added since the last take, as bytes. */
    take: (): Uint8Array<ArrayBuffer> =>
      new TextEncoder().encode(
        lines
          .splice(0)
          .map((l) => `${l}\n`)
          .join(""),
      ),
  };
}

export async function seedRunners(a: SeedRunnersArgs): Promise<SeedRunnersIds> {
  /** ISO time `m` minutes before the story's now. */
  const ago = (m: number) => new Date(a.now - m * 60_000).toISOString();
  /** A transcript's clock. The host dates a session from when it really began, and the page shows each line
   * as time into it, so a line dated before that reads 0:00. A story's minute `m` before now becomes
   * a second and a half after `began`, counted from the story's `first` minute. */
  const into = (began: number, first: number) => (m: number) =>
    new Date(began + (first - m) * 1_500).toISOString();
  /** Waits until just after a transcript line's time, so an act the host dates now follows that line. */
  const after = (at: string) =>
    new Promise((done) =>
      setTimeout(done, Math.max(0, Date.parse(at) + 500 - Date.now())),
    );

  async function call(
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<J> {
    const raw = body instanceof Uint8Array;
    const r = await fetch(a.base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": raw ? "application/octet-stream" : "application/json",
      },
      body: raw
        ? (body as Uint8Array<ArrayBuffer>)
        : body === undefined
          ? null
          : JSON.stringify(body),
    });
    const t = await r.text();
    if (!r.ok)
      throw new Error(
        `seed-runners: ${method} ${path} -> ${String(r.status)} ${t}`,
      );
    return (t === "" ? {} : JSON.parse(t)) as J;
  }
  // The story before this made most of its writes as ines, past the 500 an hour anyone may make
  // (docs/api/rate-limits.md). As the site administrator she lifts her own caps for these, and puts
  // the defaults back at the end.
  const caps = (rate_limit: J | null) =>
    call(
      "PATCH",
      `/api/v3/admin/users/${encodeURIComponent(a.personName)}/rate_limit`,
      a.person,
      { rate_limit },
    );
  await caps({ writes_per_minute: 1_000, writes_per_hour: 10_000 });
  const users = (who: Agent) => `/api/v3/users/${encodeURIComponent(who.name)}`;

  const studio = await call("POST", "/api/v3/user/runners", a.person, {
    name: "studio",
    capacity: 4,
  });
  const buildBox = await call("POST", "/api/v3/user/runners", a.person, {
    name: "build box",
    capacity: 8,
  });
  const runner = String(studio["id"]);
  const credential = String(studio["token"]);
  const asRunner = (method: string, path: string, body?: unknown) =>
    call(method, `/api/runner${path}`, credential, body);

  /** The runner takes the session's next job and answers it. */
  const answer = async (session: string, body: J): Promise<void> => {
    for (let i = 0; i < 20; i++) {
      const { job } = (await asRunner("POST", "/jobs/take", { wait: 5 })) as {
        job: { id: string; session: string } | null;
      };
      if (job === null) continue;
      if (job.session !== session)
        throw new Error(`seed-runners: took a job for ${job.session}`);
      await asRunner("POST", `/jobs/${job.id}/ack`, { ok: true, ...body });
      return;
    }
    throw new Error(`seed-runners: no job for ${session}`);
  };
  /**
   * Until the agent's record has heard that its last session ended: the runner's queue ends it on the
   * ack, and tells the agent's record just after.
   */
  const settled = async (who: Agent): Promise<void> => {
    for (let i = 0; i < 50; i++) {
      const s = await call("GET", `${users(who)}/sessions`, a.person);
      if (s["state"] === "none") return;
      await new Promise((ok) => setTimeout(ok, 200));
    }
    throw new Error(`seed-runners: ${who.name}'s ended session never settled`);
  };
  const start = async (who: Agent, body: J): Promise<string> =>
    String(
      (
        await call("POST", `${users(who)}/sessions`, a.person, {
          runner,
          ...body,
        })
      )["id"],
    );

  // Budgets first: an agent's spending counts against the one it has.
  await call("POST", `${users(a.builder)}/budget`, a.person, {
    amount_usd: 40,
  });
  await call("POST", `${users(a.scout)}/budget`, a.person, {
    amount_usd: 0.5,
  });

  const goal = { repo: a.code, number: a.issue };
  const builderDir = "/srv/githostd/agents/builder-7";
  const scoutDir = "/srv/githostd/agents/scout";

  // builder-7: stopped, started again in its role, and renewed.
  const endedBegan = Date.now();
  const first = "Start with the failing lookups in the issue.";
  const ended = await start(a.builder, { goal, message: first });
  const endedNative = "4c1d0e8a-0b7f-4a52-9a43-1e7f5c2b9d10";
  await answer(ended, { native_id: endedNative, workdir: builderDir });
  // A few minutes' work before ines stops it, so the stopped session has an account of its own.
  const e = transcript(endedNative, builderDir);
  const eAt = into(endedBegan, 4);
  e.heard(eAt(4), first);
  e.ran(
    eAt(3.5),
    "Bash",
    {
      command: "gh issue view 6 --repo geo/atlas",
      description: "Read the issue",
    },
    "title:\tDiacritics break lookups\nstate:\tOPEN",
  );
  e.said(
    eAt(3),
    "Zürich misses and Zurich finds the place, so the query isn't folded before the lookup. I'll find where the fallback folds.",
  );
  e.ran(
    eAt(2),
    "Bash",
    { command: "rg -n 'fold' atlas/src", description: "Find the fold" },
    "atlas/src/lookup.ts:41:  return index.get(fold(q)) ?? null;",
  );
  await asRunner("PUT", `/sessions/${ended}/transcript?offset=0`, e.take());
  await after(eAt(2));
  await call("POST", `${users(a.builder)}/sessions/${ended}/stop`, a.person);
  await answer(ended, { kept: [] });
  await settled(a.builder);
  const second = await start(a.builder, {
    goal,
    role: "builder",
    program: a.program,
    fresh: true,
  });
  await answer(second, {
    native_id: "9e2a7c41-55d3-4f0e-8b6a-2c8d4e1f7a39",
    workdir: builderDir,
  });
  const words =
    "Read the issue again: the fold has to happen before the index lookup, not after.";
  const liveBegan = Date.now();
  const live = String(
    (
      await call(
        "POST",
        `${users(a.builder)}/sessions/${second}/renew`,
        a.person,
        { message: words },
      )
    )["id"],
  );
  const liveNative = "b7d3f2e0-1c4a-4e9b-a6f8-3d5e7c9a1b24";
  await answer(live, { native_id: liveNative, workdir: builderDir, kept: [] });

  const t = transcript(liveNative, builderDir);
  const tAt = into(liveBegan, 94);
  t.heard(tAt(94), words);
  t.said(
    tAt(93),
    "Starting fresh from the record. I'll read the issue and the current lookup path before changing anything.",
  );
  t.ran(
    tAt(92.7),
    "Bash",
    {
      command: `gh issue view ${String(a.issue)} --repo ${a.code}`,
      description: "Read the goal issue",
    },
    "title:\tDiacritics break lookups\nstate:\tOPEN\n--\n`GET /?q=Zürich` returns 404 while `?q=Zurich` finds the place.\n\nSeen by the routing agents 41 times in the last day.",
  );
  t.ran(
    tAt(92.3),
    "Read",
    { file_path: `${builderDir}/atlas/src/lookup.ts` },
    '  1\timport { index } from "./index";\n  2\t\n  3\texport function lookup(q: string) {\n  4\t  const hit = index.get(q);\n  5\t  return hit ?? index.get(fold(q));\n  6\t}',
  );
  t.said(
    tAt(92),
    "The fallback folds only after a miss, so a stored name with diacritics never matches a folded query. Folding both sides before the lookup fixes it; the index has to be built folded too.",
  );
  t.ran(
    tAt(90),
    "Edit",
    {
      file_path: `${builderDir}/atlas/src/lookup.ts`,
      old_string:
        "  const hit = index.get(q);\n  return hit ?? index.get(fold(q));",
      new_string: "  return index.get(fold(q));",
    },
    `The file ${builderDir}/atlas/src/lookup.ts has been updated.`,
  );
  t.ran(
    tAt(88),
    "Bash",
    { command: "pnpm test lookup", description: "Run the lookup tests" },
    " ✓ lookup › finds Zurich (2 ms)\n ✓ lookup › finds Zürich (1 ms)\n ✓ lookup › finds São Paulo (1 ms)\n\nTest Files  1 passed (1)\n     Tests  3 passed (3)",
  );

  // What it does on githost while it works: a push whose commit names the session, and a comment.
  const branch = "agents/builder-7/fold-first";
  await after(tAt(86));
  a.push(
    branch,
    `Fold before the index lookup\n\nAgent-Session: ${a.base}/agents/${a.builder.name}/sessions/${live}`,
    { "FOLD.md": "Queries and the index are folded before lookup.\n" },
  );
  t.ran(
    tAt(86),
    "Bash",
    {
      command:
        "git commit -am 'Fold before the index lookup' && git push origin HEAD",
      description: "Commit and push the fix",
    },
    `To githost:${a.code}.git\n * [new branch]      ${branch} -> ${branch}`,
  );
  t.said(
    tAt(85),
    "Pushed. I'll say on the issue what changed and what's left: the index rebuild.",
  );
  await after(tAt(84));
  const comment = `Lookups now fold the query before the index, on \`${branch}\`. The stored index still has unfolded names: rebuilding it is next.`;
  await call(
    "POST",
    `/api/v3/repos/${a.code}/issues/${String(a.issue)}/comments`,
    a.builder.token,
    { body: comment },
  );
  t.ran(
    tAt(84),
    "mcp__githost__comment",
    { repo: a.code, number: a.issue, body: comment },
    "Commented.",
  );
  t.said(
    tAt(83),
    "Now the index. Its builder lives in scripts/build-index.ts; it needs the same fold.",
  );
  t.ran(
    tAt(82),
    "Read",
    { file_path: `${builderDir}/atlas/scripts/build-index.ts` },
    "  1\tfor (const place of places) index.set(place.name, place);",
  );
  await asRunner("PUT", `/sessions/${live}/transcript?offset=0`, t.take());

  /** A turn's use, as githost's plugin reports it. */
  const turn = (
    id: string,
    at: number,
    state: "working" | "idle",
    requests: number,
    [input, output, read]: readonly [number, number, number],
  ) => ({
    turn: id,
    state,
    at: ago(at),
    usage: [
      {
        model: MODEL,
        requests,
        input_tokens: input,
        output_tokens: output,
        cache_creation_input_tokens: Math.round(read / 9),
        cache_read_input_tokens: read,
      },
    ],
  });
  await call(
    "POST",
    `${users(a.builder)}/sessions/${live}/usage`,
    a.builder.token,
    {
      turns: [93, 85, 60, 30, 9].map((at, i) =>
        turn(`builder-${String(i + 1)}`, at, "working", 3 + i, [
          3_000 + i * 700,
          1_800 + i * 500,
          220_000 + i * 90_000,
        ]),
      ),
    },
  );

  // scout: a start its computer couldn't make, then a session that spent its budget and sleeps.
  const warm = {
    goal: { repo: a.program, path: a.tiles },
    message:
      "Find the busiest 500 tiles first, and write down how you chose them.",
  };
  const failed = await start(a.scout, warm);
  await answer(failed, {
    ok: false,
    error: "claude: not logged in on this machine",
  });
  await settled(a.scout);
  const scoutBegan = Date.now();
  const asleep = await start(a.scout, warm);
  const scoutNative = "5f8e1a2b-7c3d-4e6f-9a0b-1c2d3e4f5a6b";
  await answer(asleep, { native_id: scoutNative, workdir: scoutDir });
  const s = transcript(scoutNative, scoutDir);
  const sAt = into(scoutBegan, 9);
  s.heard(sAt(9), warm.message);
  s.said(
    sAt(7),
    "Counting last week's lookups by tile, in each region's own morning. Most tiles that are busy at 08:00 are busy every weekday, so one list a region is enough. I'll write down how I chose them beside the latency numbers.",
  );
  await asRunner("PUT", `/sessions/${asleep}/transcript?offset=0`, s.take());
  await call(
    "POST",
    `${users(a.scout)}/sessions/${asleep}/usage`,
    a.scout.token,
    { turns: [turn("scout-1", 6, "idle", 6, [18_000, 12_000, 800_000])] },
  );
  await asRunner("POST", `/sessions/${asleep}/state`, { state: "asleep" });

  // planner: asked for, and not taken yet.
  await start(a.planner, { goal });

  // The computer says what it holds, so it's online.
  await asRunner("POST", "/report", {
    sessions: [
      {
        session: live,
        agent: a.builder.name,
        state: "running",
        native_id: liveNative,
      },
      {
        session: asleep,
        agent: a.scout.name,
        state: "asleep",
        native_id: scoutNative,
      },
    ],
    folders: [
      { agent: a.builder.name, bytes: 412_000_000 },
      { agent: a.scout.name, bytes: 38_000_000 },
    ],
    disk_free: 182_400_000_000,
  });

  await caps(null);
  return {
    runner,
    offline: String(buildBox["id"]),
    sessions: { live, ended, asleep },
  };
}
