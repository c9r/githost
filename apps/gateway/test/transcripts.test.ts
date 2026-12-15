// A session's transcript (program projects/runner/issues/transcripts.md): the runner appends it by
// offset, so a retry repeats nothing, and closes it; whoever may see the agent's sessions reads it
// a page at a time; parts of sessions the record lets go are deleted from R2 by a retention pass.
import { constructed } from "./construct";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStubByLogin, repoStub, runnerQueueStub } from "../src/env";
import * as SessionsSql from "../src/runners/sessions-sql";
import * as TranscriptsSql from "../src/runners/transcripts-sql";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const as = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});
type J = Record<string, unknown>;
type H = Record<string, string>;

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: H = ADMIN,
) {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  return {
    status: r.status,
    json: (text !== "" ? JSON.parse(text) : null) as J,
  };
}
async function ok(method: string, path: string, body: unknown, headers: H) {
  const r = await call(method, path, body, headers);
  expect(r.status, `${method} ${path}: ${JSON.stringify(r.json)}`).toBeLessThan(
    300,
  );
  return r.json;
}
const user = async (login: string) =>
  as(String((await ok("POST", "/api/users", { login }, ADMIN)).token));

/** A person, their agent, their runner, and the agent's session, running. */
async function running(p: string) {
  const person = await user(p);
  // The person's agent: `<person>/<person>-agent` (scoped agents).
  const agent = `${p}/${p}-agent`;
  await ok("POST", "/api/v3/user/agents", { login: agent }, person);
  const r = await ok("POST", "/api/v3/user/runners", { name: "box" }, person);
  const runner = as(String(r.token));
  const s = await ok(
    "POST",
    `/api/v3/users/${agent}/sessions`,
    { runner: r.id },
    person,
  );
  const job = (await ok("POST", "/api/runner/jobs/take", { wait: 0 }, runner))
    .job as J;
  await ok(
    "POST",
    `/api/runner/jobs/${String(job.id)}/ack`,
    { ok: true },
    runner,
  );
  return { person, agent, runner, session: String(s.id) };
}

/** An append, as githostd sends it: raw bytes at an offset. */
async function put(
  runner: H,
  session: string,
  offset: number,
  body: string | Uint8Array,
  final = false,
) {
  const r = await SELF.fetch(
    `http://h/api/runner/sessions/${session}/transcript?offset=${offset}${final ? "&final=1" : ""}`,
    {
      method: "PUT",
      headers: {
        authorization: runner.authorization!,
        "content-type": "application/x-ndjson",
      },
      body,
    },
  );
  return { status: r.status, json: await r.json<J>() };
}

async function read(who: H, agent: string, session: string, offset?: number) {
  const r = await SELF.fetch(
    `http://h/api/v3/users/${agent}/sessions/${session}/transcript${offset !== undefined ? `?offset=${offset}` : ""}`,
    { headers: who },
  );
  return {
    status: r.status,
    text: await r.text(),
    bytes: r.headers.get("x-githost-transcript-bytes"),
    complete: r.headers.get("x-githost-transcript-complete"),
    link: r.headers.get("link"),
  };
}

describe("a session's transcript", () => {
  it("appends by offset, so a retry repeats nothing, and closes once", async () => {
    const { person, agent, runner, session } = await running("tr-maya");
    expect(await put(runner, session, 0, '{"a":1}\n')).toEqual({
      status: 200,
      json: { bytes: 8, final: false },
    });
    // A retry of what githost has, or a gap: githost says where it ends.
    expect(await put(runner, session, 0, '{"a":1}\n')).toMatchObject({
      status: 409,
      json: { have: 8 },
    });
    expect(await put(runner, session, 20, "x")).toMatchObject({
      status: 409,
      json: { have: 8 },
    });
    expect((await put(runner, session, 8, '{"b":2}\n')).json).toEqual({
      bytes: 16,
      final: false,
    });
    // Read whole, and from a byte inside a part.
    const all = await read(person, agent, session);
    expect(all).toMatchObject({
      status: 200,
      text: '{"a":1}\n{"b":2}\n',
      bytes: "16",
      complete: "false",
      link: null,
    });
    expect((await read(person, agent, session, 3)).text).toBe(
      '":1}\n{"b":2}\n',
    );
    // At most `limit` bytes, across parts, with `next` where it stopped.
    const cut = await SELF.fetch(
      `http://h/api/v3/users/${agent}/sessions/${session}/transcript?offset=3&limit=7`,
      { headers: person },
    );
    expect(await cut.text()).toBe('":1}\n{"');
    expect(cut.headers.get("link")).toContain("offset=10");
    expect(
      (
        await SELF.fetch(
          `http://h/api/v3/users/${agent}/sessions/${session}/transcript?limit=0`,
          { headers: person },
        )
      ).status,
    ).toBe(422);
    // Tailing: from the end, nothing yet.
    expect((await read(person, agent, session, 16)).text).toBe("");
    // The agent reads its own; a stranger is told there's no such agent.
    const self = as(
      String(
        (
          await ok(
            "POST",
            `/api/principals/${encodeURIComponent(agent)}/token`,
            undefined,
            ADMIN,
          )
        ).token,
      ),
    );
    expect((await read(self, agent, session)).text).toBe('{"a":1}\n{"b":2}\n');
    expect((await read(await user("tr-stranger"), agent, session)).status).toBe(
      404,
    );
    // Closed by an empty final append; then it takes no more, and reads complete.
    expect((await put(runner, session, 16, "", true)).json).toEqual({
      bytes: 16,
      final: true,
    });
    expect(await put(runner, session, 16, "more")).toMatchObject({
      status: 409,
      json: { final: true },
    });
    expect(await read(person, agent, session)).toMatchObject({
      complete: "true",
      text: '{"a":1}\n{"b":2}\n',
    });
    // Completeness is the transcript's: a page short of the end says so too, and links on.
    const early = await SELF.fetch(
      `http://h/api/v3/users/${agent}/sessions/${session}/transcript?limit=8`,
      { headers: person },
    );
    expect(await early.text()).toBe('{"a":1}\n');
    expect(early.headers.get("x-githost-transcript-complete")).toBe("true");
    expect(early.headers.get("link")).toContain("offset=8");
  });

  it("only the session's own runner appends, and a piece is at most 4 MiB", async () => {
    const { runner, session } = await running("tr-ines");
    const other = await running("tr-olek");
    expect((await put(other.runner, session, 0, "x")).status).toBe(404);
    expect((await put(runner, "0".repeat(20), 0, "x")).status).toBe(404);
    expect(
      (
        await put(
          runner,
          session,
          0,
          new Uint8Array(TranscriptsSql.MAX_PIECE + 1),
        )
      ).status,
    ).toBe(413);
    expect((await put(runner, session, -1, "x")).status).toBe(422);
    // An agent's own token isn't a runner's.
    const r = await SELF.fetch(
      `http://h/api/runner/sessions/${session}/transcript?offset=0`,
      {
        method: "PUT",
        headers: ADMIN,
        body: "x",
      },
    );
    expect(r.status).toBe(401);
  });

  it("reads a page of parts at a time, with a link to the rest", async () => {
    const { person, agent, runner, session } = await running("tr-page");
    const n = TranscriptsSql.PAGE_PARTS + 3;
    let at = 0;
    for (let i = 0; i < n; i++) {
      const line = `{"i":${i}}\n`;
      await put(runner, session, at, line);
      at += line.length;
    }
    const first = await read(person, agent, session);
    expect(first.text.split("\n").filter((l) => l !== "")).toHaveLength(
      TranscriptsSql.PAGE_PARTS,
    );
    const next = /<([^>]+)>; rel="next"/.exec(first.link ?? "")?.[1];
    expect(next).toBeDefined();
    const offset = Number(new URL(next!).searchParams.get("offset"));
    expect(offset).toBe(first.text.length);
    const rest = await read(person, agent, session, offset);
    expect(first.text + rest.text).toBe(
      Array.from({ length: n }, (_, i) => `{"i":${i}}\n`).join(""),
    );
    expect(rest.link).toBeNull();
  });

  it("returns at most PAGE_BYTES a read, whatever limit asks, with a link to the rest", async () => {
    const { person, agent, runner, session } = await running("tr-bytes");
    const piece = "x".repeat(600 << 10) + "\n";
    for (let i = 0; i < 3; i++)
      expect((await put(runner, session, i * piece.length, piece)).status).toBe(
        200,
      );
    const total = 3 * piece.length;
    const page = TranscriptsSql.PAGE_BYTES;
    expect(total).toBeGreaterThan(page);
    const first = await read(person, agent, session);
    expect(first.text.length).toBe(page);
    expect(first.bytes).toBe(String(total));
    expect(first.link).toContain(`offset=${page}`);
    const asked = await SELF.fetch(
      `http://h/api/v3/users/${agent}/sessions/${session}/transcript?limit=99999999`,
      { headers: person },
    );
    expect((await asked.text()).length).toBe(page);
    const rest = await read(person, agent, session, page);
    expect(rest.text.length).toBe(total - page);
    expect(rest.link).toBeNull();
  });

  it("deletes the parts of a session the record let go, from R2, by a retention pass", async () => {
    const { agent, runner, session } = await running("tr-gone");
    await put(runner, session, 0, "one\n");
    await put(runner, session, 4, "two\n");
    const part = (start: number) =>
      TranscriptsSql.partKey(agent, session, {
        start,
        length: 4,
        merged: false,
      });
    const key = part(4);
    expect(await env.packs.head(key)).not.toBeNull();
    await runInDurableObject(
      await constructed(accountStubByLogin(env, agent)),
      async (_, state) => {
        const sql = state.storage.sql;
        // As the record's own prune does past KEEP_SESSIONS.
        sql.exec("DELETE FROM sessions WHERE id = ?", session);
        const now = Date.now();
        expect(TranscriptsSql.prune(sql, agent, now)).toBe(true);
        expect(TranscriptsSql.get(sql, session).parts).toBe(0);
        // Kept for reads that listed them, then deleted.
        expect(await TranscriptsSql.dropGone(sql, env.packs, now)).toBe(
          now + TranscriptsSql.GONE_GRACE_MS,
        );
        expect(await env.packs.head(key)).not.toBeNull();
        expect(
          await TranscriptsSql.dropGone(
            sql,
            env.packs,
            now + TranscriptsSql.GONE_GRACE_MS,
          ),
        ).toBeUndefined();
        expect(
          sql.exec("SELECT count(*) AS n FROM transcript_gone").one().n,
        ).toBe(0);
      },
    );
    expect(await env.packs.head(key)).toBeNull();
    expect(await env.packs.head(part(0))).toBeNull();
  });

  it("merges a run of small appends into one part, and the transcript reads the same", async () => {
    const { person, agent, runner, session } = await running("tr-merge");
    const lines = Array.from(
      { length: TranscriptsSql.MERGE_AT },
      (_, i) => `{"turn":${i}}\n`,
    );
    let at = 0;
    for (const l of lines) {
      await put(runner, session, at, l);
      at += l.length;
    }
    const stub = accountStubByLogin(env, agent);
    const parts = () =>
      runInDurableObject(stub, (_, state) =>
        state.storage.sql
          .exec<{ start: number; length: number; merged: number }>(
            "SELECT start, length, merged FROM transcript_parts WHERE session = ? ORDER BY start",
            session,
          )
          .toArray(),
      );
    expect(await parts()).toHaveLength(TranscriptsSql.MERGE_AT);
    // The alarm merges the run's first MERGE_PARTS into one.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const after = await parts();
    expect(after).toHaveLength(
      TranscriptsSql.MERGE_AT - TranscriptsSql.MERGE_PARTS + 1,
    );
    const head = after[0]!;
    expect(head).toMatchObject({ start: 0, merged: 1 });
    expect(head.length).toBe(
      lines.slice(0, TranscriptsSql.MERGE_PARTS).join("").length,
    );
    // It reads the same, whole and from inside the merged part.
    let text = "";
    let from = 0;
    for (let i = 0; i < 4; i++) {
      const r = await read(person, agent, session, from);
      text += r.text;
      const next = /<([^>]+)>; rel="next"/.exec(r.link ?? "")?.[1];
      if (next === undefined) break;
      from = Number(new URL(next).searchParams.get("offset"));
    }
    expect(text).toBe(lines.join(""));
    const inside = await read(person, agent, session, 5);
    const end = Number(
      new URL(/<([^>]+)>/.exec(inside.link ?? "")![1]!).searchParams.get(
        "offset",
      ),
    );
    expect(inside.text).toBe(lines.join("").slice(5, end));
    // Appending goes on where it ended.
    expect((await put(runner, session, at, "{}\n")).json).toMatchObject({
      bytes: at + 3,
    });
  });

  it("keeps the newest bytes: past the most it keeps, the oldest parts go", async () => {
    const { agent, session } = await running("tr-long");
    await runInDurableObject(
      await constructed(accountStubByLogin(env, agent)),
      (_, state) => {
        const sql = state.storage.sql;
        const piece = TranscriptsSql.MAX_PIECE;
        const n = TranscriptsSql.MAX_BYTES / piece + 2;
        for (let i = 0; i < n; i++)
          expect(
            TranscriptsSql.append(
              sql,
              agent,
              session,
              i * piece,
              piece,
              false,
              0,
            ),
          ).toMatchObject({ ok: true, gone: i >= n - 2 });
        const t = TranscriptsSql.get(sql, session);
        expect(t.bytes).toBe(n * piece);
        expect(t.keptFrom).toBe(2 * piece);
        expect(t.bytes - t.keptFrom).toBe(TranscriptsSql.MAX_BYTES);
        expect(t.parts).toBe(n - 2);
        expect(
          sql.exec("SELECT count(*) AS n FROM transcript_gone").one().n,
        ).toBe(2);
      },
    );
  });
});

describe("how long a transcript is kept", () => {
  it("a listed session says how much transcript it has, from where, and whether it's closed", async () => {
    const { person, agent, runner, session } = await running("tr-list");
    const listed = async () =>
      (
        (await ok("GET", `/api/v3/users/${agent}/sessions`, undefined, person))
          .sessions as J[]
      )[0]!.transcript;
    expect(await listed()).toBeNull();
    await put(runner, session, 0, "one\n");
    expect(await listed()).toEqual({ bytes: 4, start: 0, complete: false });
    await put(runner, session, 4, "", true);
    expect(await listed()).toEqual({ bytes: 4, start: 0, complete: true });
  });

  it("goes 90 days after its session ends", async () => {
    const { person, agent, runner, session } = await running("tr-age");
    await put(runner, session, 0, "one\n");
    await ok(
      "POST",
      `/api/v3/users/${agent}/sessions/${session}/stop`,
      undefined,
      person,
    );
    const job = (await ok("POST", "/api/runner/jobs/take", { wait: 0 }, runner))
      .job as J;
    await ok(
      "POST",
      `/api/runner/jobs/${String(job.id)}/ack`,
      { ok: true },
      runner,
    );
    await runInDurableObject(
      await constructed(accountStubByLogin(env, agent)),
      (_, state) => {
        const sql = state.storage.sql;
        const day = 24 * 3600_000;
        // Its end scheduled the pass for then.
        const due = sql
          .exec<{ due: number }>(
            "SELECT due FROM _retention WHERE pass = 'transcripts-age'",
          )
          .one().due;
        expect(due).toBeGreaterThan(Date.now() + 89 * day);
        // Before then, kept; after, gone, its parts waiting for the gone pass.
        expect(TranscriptsSql.expire(sql, agent, Date.now()).dropped).toBe(
          false,
        );
        const r = TranscriptsSql.expire(sql, agent, due);
        expect(r).toEqual({ next: undefined, dropped: true });
        expect(TranscriptsSql.get(sql, session).bytes).toBe(0);
        expect(
          sql.exec("SELECT count(*) AS n FROM transcript_gone").one().n,
        ).toBe(1);
      },
    );
  });
});

describe("a program's .githost/config says how its sessions' transcripts are kept", () => {
  /** The goal repository's config as a record compute stored it. */
  const config = async (repo: string, keys: Record<string, unknown>) =>
    runInDurableObject(await constructed(repoStub(env, repo)), (_, state) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO record_summary (id, githost, config, body, tips, gen, computed_at) VALUES (1, 1, ?, '{}', '{}', 1, 0)",
        JSON.stringify({ keys, warnings: [] }),
      );
    });
  async function startOn(p: string, repo: string) {
    const person = await user(p);
    const agent = `${p}/${p}-agent`;
    await ok("POST", "/api/v3/user/agents", { login: agent }, person);
    const r = await ok("POST", "/api/v3/user/runners", { name: "box" }, person);
    const runner = as(String(r.token));
    const s = await ok(
      "POST",
      `/api/v3/users/${agent}/sessions`,
      { runner: r.id, goal: { repo, number: 1 } },
      person,
    );
    const job = (await ok("POST", "/api/runner/jobs/take", { wait: 0 }, runner))
      .job as J;
    await ok(
      "POST",
      `/api/runner/jobs/${String(job.id)}/ack`,
      { ok: true },
      runner,
    );
    return { agent, runner, session: String(s.id), job };
  }

  it("transcripts: off keeps none: the job says so, and an upload is closed", async () => {
    await config("tr-off/notes", { transcripts: "off" });
    const { runner, session, job } = await startOn("tr-off", "tr-off/notes");
    expect(job.transcripts).toBe(false);
    expect(await put(runner, session, 0, "x\n")).toMatchObject({
      status: 409,
      json: { final: true },
    });
  });

  it("transcripts_days sets how long; without a config, 90 days", async () => {
    // As config.rs parses `transcripts_days: 7`: a string.
    await config("tr-days/notes", { transcripts_days: "7" });
    const a = await startOn("tr-days", "tr-days/notes");
    expect(a.job.transcripts).toBeUndefined();
    const b = await startOn("tr-dflt", "tr-dflt/notes");
    for (const [x, days] of [
      [a, 7],
      [b, null],
    ] as const)
      await runInDurableObject(
        await constructed(accountStubByLogin(env, x.agent)),
        (_, state) => {
          expect(TranscriptsSql.keepDays(state.storage.sql, x.session)).toBe(
            days,
          );
        },
      );
  });
});

describe("retention says what it let go", () => {
  it("the sessions list says from when ended sessions past KEEP_SESSIONS are gone", async () => {
    const { person, agent } = await running("tr-pruned");
    const listed = () =>
      ok(
        "GET",
        `/api/v3/users/${agent}/sessions?per_page=1`,
        undefined,
        person,
      );
    expect((await listed()).pruned_before).toBeNull();
    await runInDurableObject(
      await constructed(accountStubByLogin(env, agent)),
      (_, state) => {
        const sql = state.storage.sql;
        // KEEP_SESSIONS + 5 ended sessions, started at 1..205 s, older than the real one.
        sql.exec("UPDATE sessions SET state = 'ended'");
        for (let t = 1; t <= SessionsSql.KEEP_SESSIONS + 5; t++)
          sql.exec(
            "INSERT INTO sessions (id, runner, runner_owner, state, since, started_at, started_by) VALUES (?, 'r', 'o', 'ended', ?, ?, 'p')",
            `old-${t}`,
            t * 1000,
            t * 1000,
          );
        // A start prunes: of 206 ended, the 6 oldest go.
        SessionsSql.insert(sql, {
          id: "new",
          runner: "r",
          runnerOwner: "o",
          startedBy: "p",
          goal: null,
          message: null,
          renews: null,
          now: Date.now(),
        });
        expect(
          sql
            .exec("SELECT count(*) AS n FROM sessions WHERE id LIKE 'old-%'")
            .one().n,
        ).toBe(SessionsSql.KEEP_SESSIONS - 1);
      },
    );
    expect((await listed()).pruned_before).toBe("1970-01-01T00:00:06Z");
  });

  it("the runner's page says from when done jobs past KEEP_DONE are gone", async () => {
    const { person, agent, runner } = await running("tr-jpruned");
    const listed = await ok("GET", "/api/v3/user/runners", undefined, person);
    const id = String((listed.runners as J[])[0]!.id);
    const page = () =>
      ok("GET", `/api/v3/user/runners/${id}`, undefined, person);
    expect((await page()).jobs_pruned_before).toBeNull();
    await runInDurableObject(
      await constructed(runnerQueueStub(env, id)),
      (_, state) => {
        // 205 done jobs, done at 1..205 s, older than the real one.
        for (let t = 1; t <= 205; t++)
          state.storage.sql.exec(
            "INSERT INTO jobs (id, kind, agent, session, spec, state, created_at, done_at) VALUES (?, 'start', ?, 's', '{}', 'done', ?, ?)",
            `old-${t}`,
            agent,
            t * 1000,
            t * 1000,
          );
      },
    );
    // A job finishing prunes: stop the session, and the runner acks it.
    const sessions = await ok(
      "GET",
      `/api/v3/users/${agent}/sessions?per_page=1`,
      undefined,
      person,
    );
    const live = (sessions.sessions as J[])[0]!;
    await ok(
      "POST",
      `/api/v3/users/${agent}/sessions/${String(live.id)}/stop`,
      {},
      person,
    );
    const job = (await ok("POST", "/api/runner/jobs/take", { wait: 0 }, runner))
      .job as J | null;
    expect(job, "the stop's job").not.toBeNull();
    await ok(
      "POST",
      `/api/runner/jobs/${String(job!.id)}/ack`,
      { ok: true },
      runner,
    );
    // Of 207 done (205 old, the start, the stop), the 7 oldest go.
    expect((await page()).jobs_pruned_before).toBe("1970-01-01T00:00:07Z");
  });
});
