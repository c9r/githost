// A supervisor's MCP tools (src/mcp/supervise.ts): a lead agent makes and starts a report, sees
// how it stands, sets its goal, reads its transcript, stops and retires it, each tool the REST
// routes it names, called as the lead, within its ceiling: the same numbers as tests/api/budget.ts.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
type H = Record<string, string>;
type J = Record<string, unknown>;
const as = (token: string): H => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});

async function ok(method: string, path: string, body: unknown, headers: H) {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  expect(r.status, `${method} ${path}: ${text}`).toBeLessThan(300);
  return (text !== "" ? JSON.parse(text) : null) as J;
}

/** Any id: the ids are the registry's, whatever they are (typed, so lint sees no `any`). */
const anyId: unknown = expect.any(Number);

let seq = 0;
/** One tools/call, as `who`: its result's structured content, whether it erred, and its cost. */
async function tool(who: H, name: string, args: J) {
  const r = await SELF.fetch("http://h/mcp", {
    method: "POST",
    headers: {
      authorization: who.authorization!,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++seq,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = await r.json<{
    result?: {
      structuredContent: J;
      isError?: boolean;
      content: { text: string }[];
    };
    error?: unknown;
  }>();
  expect(body.result, JSON.stringify(body)).toBeDefined();
  return {
    out: body.result!.structuredContent,
    text: body.result!.content[0]!.text,
    error: body.result!.isError === true,
    cost: Number(r.headers.get("x-githost-subrequests")),
  };
}

describe("a supervisor's tools", () => {
  it("make and start a report, see it, set its goal, read its transcript, stop and retire it", async () => {
    const person = as(
      String(
        (await ok("POST", "/api/users", { login: "sv-ada" }, ADMIN)).token,
      ),
    );
    await ok(
      "POST",
      "/api/v3/user/agents",
      { login: "sv-ada/sv-lead" },
      person,
    );
    const lead = as(
      String(
        (
          await ok(
            "POST",
            "/api/principals/sv-ada%2Fsv-lead/token",
            undefined,
            ADMIN,
          )
        ).token,
      ),
    );
    const reg = await ok(
      "POST",
      "/api/v3/user/runners",
      { name: "box", capacity: 2 },
      person,
    );
    const runner = as(String(reg.token));

    // Listed among an agent's tools.
    const list = await SELF.fetch("http://h/mcp", {
      method: "POST",
      headers: {
        authorization: lead.authorization!,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list" }),
    });
    const names = (
      await list.json<{ result: { tools: { name: string }[] } }>()
    ).result.tools.map((t) => t.name);
    for (const n of [
      "start_agent",
      "agents",
      "agent",
      "set_goal",
      "stop_agent",
      "renew_agent",
      "retire_agent",
      "transcript",
    ])
      expect(names).toContain(n);

    // Made and started in one act; the runner hasn't called in, so it waits there.
    const started = await tool(lead, "start_agent", {
      agent: "sv-ada/sv-sub",
      grant: { permissions: { issues: "write" }, repositories: [] },
      message: "Read the plan first.",
    });
    expect(started.error, started.text).toBe(false);
    expect(started.out).toMatchObject({
      made: true,
      session: {
        state: "starting",
        started_by: "sv-ada/sv-lead",
        message: "Read the plan first.",
      },
      runner: { name: "box", online: false },
    });
    expect(started.text).toMatch(/^Queued on box, which hasn't called in yet/);
    expect(started.cost).toBeLessThanOrEqual(11);
    const id = String((started.out.session as J).id);
    // Starting it again: it's live already.
    const again = await tool(lead, "start_agent", { agent: "sv-ada/sv-sub" });
    expect(again.error).toBe(true);
    expect(again.out.status).toBe(409);

    // The runner takes it and it runs.
    const job = (await ok("POST", "/api/runner/jobs/take", { wait: 0 }, runner))
      .job as J;
    expect(job).toMatchObject({ kind: "start", by: "sv-ada/sv-lead" });
    await ok(
      "POST",
      `/api/runner/jobs/${String(job.id)}/ack`,
      { ok: true, native_id: "cc-1", workdir: "/w/sv-sub" },
      runner,
    );

    const mine = await tool(lead, "agents", {});
    expect(mine.out.agents).toEqual([
      expect.objectContaining({
        login: "sv-ada/sv-sub",
        creator: "sv-ada/sv-lead",
        state: "running",
      }),
    ]);
    expect(mine.cost).toBeLessThanOrEqual(3);

    const goal = await tool(lead, "set_goal", {
      agent: "sv-ada/sv-sub",
      goal: { repo: "sv-ada/notes", number: 3 },
      message: "This one next.",
    });
    expect(goal.error, goal.text).toBe(false);
    expect(goal.text).toMatch(/^Goal set; it hears it now/);
    expect(goal.cost).toBeLessThanOrEqual(6);

    const one = await tool(lead, "agent", { agent: "sv-ada/sv-sub" });
    expect(one.cost).toBeLessThanOrEqual(2);
    expect(one.out).toMatchObject({
      state: "running",
      session: id,
      sessions: [
        {
          id,
          goal: { repo: "sv-ada/notes", number: 3 },
          goal_set_by: "sv-ada/sv-lead",
          message: "This one next.",
        },
      ],
    });

    // Its transcript, in whole lines: the part line waits for the next read.
    const put = await SELF.fetch(
      `http://h/api/runner/sessions/${id}/transcript?offset=0`,
      {
        method: "PUT",
        headers: {
          authorization: runner.authorization!,
          "content-type": "application/x-ndjson",
        },
        body: '{"a":1}\n{"b":2}\n{"c":',
      },
    );
    expect(put.status).toBe(200);
    const t = await tool(lead, "transcript", { agent: "sv-ada/sv-sub" });
    expect(t.out).toMatchObject({
      session: id,
      offset: 0,
      text: '{"a":1}\n{"b":2}\n',
      next: 16,
      more: true,
      bytes: 21,
      complete: false,
    });
    expect(t.cost).toBeLessThanOrEqual(12);
    const t2 = await tool(lead, "transcript", {
      agent: "sv-ada/sv-sub",
      session: id,
      offset: 16,
    });
    expect(t2.out).toMatchObject({ text: '{"c":', next: 21, more: false });

    // Renewed: a fresh session on its runner, its goal carried over.
    const fresh = await tool(lead, "renew_agent", {
      agent: "sv-ada/sv-sub",
      message: "Start clean.",
    });
    expect(fresh.error, fresh.text).toBe(false);
    expect(fresh.out.session).toMatchObject({
      state: "starting",
      goal: { repo: "sv-ada/notes", number: 3 },
      message: "Start clean.",
    });
    expect((fresh.out.session as J).id).not.toBe(id);
    expect(fresh.cost).toBeLessThanOrEqual(8);

    const stop = await tool(lead, "stop_agent", { agent: "sv-ada/sv-sub" });
    expect(stop.error, stop.text).toBe(false);
    expect(stop.out.session).toMatchObject({ state: "stopping" });
    expect(stop.cost).toBeLessThanOrEqual(6);

    // Someone else's lead: as for no such agent.
    const other = as(
      String((await ok("POST", "/api/users", { login: "sv-bo" }, ADMIN)).token),
    );
    const nosy = await tool(other, "retire_agent", { agent: "sv-ada/sv-sub" });
    expect(nosy.error).toBe(true);

    const gone = await tool(lead, "retire_agent", { agent: "sv-ada/sv-sub" });
    expect(gone.error, gone.text).toBe(false);
    expect(gone.text).toMatch(/^Retired sv-ada\/sv-sub/);
    expect(gone.cost).toBeLessThanOrEqual(6);
    expect(
      (await tool(lead, "stop_agent", { agent: "nobody-here" })).error,
    ).toBe(true);
  });

  it("whoami: who an agent is, who made it, and what its session is for, read from the record", async () => {
    const person = as(
      String(
        (await ok("POST", "/api/users", { login: "wh-ada" }, ADMIN)).token,
      ),
    );
    await ok(
      "POST",
      "/api/v3/user/agents",
      { login: "wh-ada/wh-lead" },
      person,
    );
    const lead = as(
      String(
        (
          await ok(
            "POST",
            "/api/principals/wh-ada%2Fwh-lead/token",
            undefined,
            ADMIN,
          )
        ).token,
      ),
    );
    await ok(
      "POST",
      "/api/repos",
      { owner: "wh-ada", name: "plan", visibility: "public" },
      person,
    );
    const issue = await ok(
      "POST",
      "/api/v3/repos/wh-ada/plan/issues",
      { title: "Write the index" },
      person,
    );
    await ok(
      "POST",
      "/api/v3/user/runners",
      { name: "box", capacity: 1 },
      person,
    );
    const made = await tool(lead, "start_agent", {
      agent: "wh-ada/wh-sub",
      grant: {
        permissions: { issues: "read" },
        repositories: ["wh-ada/plan"],
      },
      goal: { repo: "wh-ada/plan", number: issue.number },
      message: "Index what's there; ask before you delete.",
    });
    expect(made.error, made.text).toBe(false);
    const sub = as(
      String(
        (
          await ok(
            "POST",
            "/api/principals/wh-ada%2Fwh-sub/token",
            undefined,
            ADMIN,
          )
        ).token,
      ),
    );
    const me = await tool(sub, "whoami", {});
    expect(me.error, me.text).toBe(false);
    expect(me.out).toMatchObject({
      login: "wh-ada/wh-sub",
      type: "Bot",
      owner: { login: "wh-ada", id: anyId, type: "User" },
      creator: { login: "wh-ada/wh-lead", id: anyId },
      chain: [
        { login: "wh-ada/wh-lead", id: anyId, type: "Bot" },
        { login: "wh-ada", id: anyId, type: "User" },
      ],
      session: {
        id: (made.out.session as J).id,
        state: "starting",
        started_by: "wh-ada/wh-lead",
        brief: "Index what's there; ask before you delete.",
        goal: {
          repo: "wh-ada/plan",
          number: issue.number,
          title: "Write the index",
          state: "open",
        },
      },
    });
    expect(me.cost).toBeLessThanOrEqual(13);
    // A person: who they are, and no session.
    const ada = await tool(person, "whoami", {});
    expect(ada.out).toMatchObject({ login: "wh-ada", type: "User" });
    expect(ada.out.session).toBeUndefined();
  });

  it("usage: the plugin reports turns as the agent; each counts once; the supervisor sees it, as reported", async () => {
    const person = as(
      String(
        (await ok("POST", "/api/users", { login: "us-ada" }, ADMIN)).token,
      ),
    );
    await ok(
      "POST",
      "/api/v3/user/agents",
      { login: "us-ada/us-lead" },
      person,
    );
    const lead = as(
      String(
        (
          await ok(
            "POST",
            "/api/principals/us-ada%2Fus-lead/token",
            undefined,
            ADMIN,
          )
        ).token,
      ),
    );
    const reg = await ok(
      "POST",
      "/api/v3/user/runners",
      { name: "box", capacity: 1 },
      person,
    );
    const runner = as(String(reg.token));
    const started = await tool(lead, "start_agent", {
      agent: "us-ada/us-sub",
      grant: { permissions: { issues: "read" }, repositories: [] },
    });
    const id = String((started.out.session as J).id);
    const job = (await ok("POST", "/api/runner/jobs/take", { wait: 0 }, runner))
      .job as J;
    await ok(
      "POST",
      `/api/runner/jobs/${String(job.id)}/ack`,
      { ok: true },
      runner,
    );
    const sub = as(
      String(
        (
          await ok(
            "POST",
            `/api/runner/sessions/${id}/token`,
            undefined,
            runner,
          )
        ).token,
      ),
    );
    const turn = (n: number, state: string, at: string, out = 100) => ({
      turn: `t-${n}`,
      state,
      at,
      usage: [
        {
          model: "claude-opus-5-5",
          requests: 2,
          input_tokens: 1000,
          output_tokens: out,
          cache_read_input_tokens: 5000,
          cache_creation_input_tokens: 300,
        },
        ...(n === 2
          ? [
              {
                model: "claude-haiku-5-5",
                requests: 1,
                input_tokens: 10,
                output_tokens: 5,
              },
            ]
          : []),
      ],
    });
    const first = await tool(sub, "report_usage", {
      session: id,
      turns: [
        turn(1, "working", "2026-12-14T10:00:00Z"),
        turn(2, "idle", "2026-12-14T10:01:00Z", 50),
      ],
    });
    expect(first.error, first.text).toBe(false);
    expect(first.out).toEqual({ recorded: 2, repeats: 0 });
    expect(first.cost).toBeLessThanOrEqual(3);
    // A retry, and an older turn sent late: counted once, and the newer state stands.
    const again = await tool(sub, "report_usage", {
      session: id,
      turns: [
        turn(2, "idle", "2026-12-14T10:01:00Z", 50),
        turn(0, "working", "2026-12-14T09:59:00Z"),
      ],
    });
    expect(again.out).toEqual({ recorded: 1, repeats: 1 });

    const one = await tool(lead, "agent", { agent: "us-ada/us-sub" });
    expect(one.out.reported_usage).toEqual([
      {
        model: "claude-haiku-5-5",
        requests: 1,
        input_tokens: 10,
        output_tokens: 5,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      {
        model: "claude-opus-5-5",
        requests: 6,
        input_tokens: 3000,
        output_tokens: 250,
        cache_creation_input_tokens: 900,
        cache_read_input_tokens: 15000,
      },
    ]);
    expect((one.out.sessions as J[])[0]!.reported_usage).toMatchObject({
      turns: 3,
      activity: "idle",
    });
    const mine = await tool(lead, "agents", {});
    expect((mine.out.agents as J[])[0]).toMatchObject({
      login: "us-ada/us-sub",
      reported_usage: {
        requests: 7,
        input_tokens: 3010,
        output_tokens: 255,
        activity: "idle",
      },
    });
    // Only the agent reports its own: its supervisor can't.
    const forged = await SELF.fetch(
      `http://h/api/v3/users/us-ada%2Fus-sub/sessions/${id}/usage`,
      {
        method: "POST",
        headers: lead,
        body: JSON.stringify({
          turns: [turn(9, "idle", "2026-12-14T11:00:00Z")],
        }),
      },
    );
    expect(forged.status).toBe(403);
    const bad = await tool(sub, "report_usage", {
      session: id,
      turns: [{ turn: "x", state: "busy", at: "2026-12-14T11:00:00Z" }],
    });
    expect(bad.error).toBe(true);
  });
});
