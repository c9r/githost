// Transcripts beyond their fixtures: a runner appends by offset, so a retry repeats nothing and a
// closed one takes no more; only the session's runner appends; a reader pages through it, the part
// holding `from` at a time; a pruned session's transcript and an expired one are let go, their R2
// objects deleted a grace later; and each route's calls counted against its row in routes.ts.
import type { R2Bucket } from "@cloudflare/workers-types";
import {
  getAuthClaims,
  importIssuerKeys,
  type OpenedClaims,
} from "@githost/lib/claims";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import type { Env } from "../../src/cloudflare.ts";
import type { Caller } from "../../src/route-guard.ts";
import { ACCOUNT_ROUTES, maxSubrequests } from "../../src/routes.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as Session from "../../src/session/session.ts";
import * as Transcript from "../../src/transcript/transcript.ts";
import * as TranscriptActor from "../../src/transcript/transcript-actor.ts";
import * as TranscriptDomain from "../../src/transcript/transcript-domain.ts";
import * as MachineSql from "../../src/machine/machine-sql.ts";
import * as TranscriptOps from "../../src/transcript/transcript-ops.ts";
import * as TranscriptSql from "../../src/transcript/transcript-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import {
  makeWorld,
  principalSeal,
  runnerSeal,
  setChain,
  setMembers,
  storeRunner,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;

function inAgent<R>(
  run: (context: Account.Context) => R | Promise<R>,
): Promise<R> {
  return runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
    async (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      return await run(context);
    },
  );
}

/** The agent's session `id` on the person's runner r1, running. */
function seedSession(context: Account.Context, id: string, at: number): void {
  const ref = { accountId: AGENT, id };
  SessionSql.insert(
    context.sql,
    {
      ...ref,
      runner: "r1",
      runnerOwnerId: ACCOUNTS.person,
      startedBy: ACCOUNTS.person,
      goal: null,
      message: null,
      renews: null,
      resumes: null,
      metered: false,
    },
    at,
  );
  SessionSql.move(context.sql, ref, "running", at, {});
}

/** The world: the agent with session s1 on its person owner's runner r1. */
async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  await inAgent((c) => {
    seedSession(c, "s1", Date.now());
  });
}

async function call(
  bearer: string,
  method: string,
  path: string,
  body: string | null,
): Promise<{ status: number; body: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: AGENT }),
  ).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + bearer },
    ...(body === null ? {} : { body }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

const r1 = (): Promise<string> => runnerSeal("r1", "person");

async function append(
  start: number,
  text: string,
  final = false,
  bearer?: string,
): Promise<unknown> {
  const answer = await call(
    bearer ?? (await r1()),
    "POST",
    "/transcripts/s1?start=" + String(start) + (final ? "&final=true" : ""),
    text,
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body;
}

async function read(
  from: number,
  as: "person" | "agent" | "stranger" | "admin" = "person",
  credential: "session" | "fine-grained" = "session",
) {
  return await call(
    await principalSeal(as, credential),
    "GET",
    "/transcripts/s1?from=" + String(from),
    null,
  );
}

/** The R2 keys under the agent's transcripts. */
async function objects(): Promise<string[]> {
  const listed = await env.transcripts.list({
    prefix: "transcripts/" + String(AGENT) + "/",
  });
  return listed.objects.map((o) => o.key);
}

async function emptyBucket(): Promise<void> {
  const keys = await objects();
  if (keys.length > 0) await env.transcripts.delete(keys);
}

const LINE1 = '{"type":"user","n":1}\n';
const LINE2 = '{"type":"assistant","n":2}\n';

describe("appending", () => {
  it("goes at the end only, so a retry repeats nothing, and a closed transcript takes no more", async () => {
    await world();
    await emptyBucket();
    const check = await call(
      await r1(),
      "PUT",
      "/transcripts/s1",
      JSON.stringify({ start: 0, length: LINE1.length }),
    );
    expect(check.body).toEqual({ ok: true });
    expect(await append(0, LINE1)).toEqual({
      bytes: LINE1.length,
      final: false,
    });
    // The retry: already there.
    expect(await append(0, LINE1)).toEqual({ have: LINE1.length });
    expect(await append(LINE1.length, LINE2, true)).toEqual({
      bytes: LINE1.length + LINE2.length,
      final: true,
    });
    expect(await append(LINE1.length + LINE2.length, LINE1)).toEqual({
      refused: "closed",
    });
    // One object per part that counted; the refused retry's went nowhere (the check came first).
    expect(await objects()).toHaveLength(2);
  });

  it("only from the runner that holds the session, a piece at most MAX_PIECE", async () => {
    await world();
    expect(
      await append(0, LINE1, false, await runnerSeal("r2", "person")),
    ).toEqual({ refused: "no-session" });
    expect(
      await append(0, LINE1, false, await runnerSeal("r1", "stranger")),
    ).toEqual({ refused: "no-session" });
    // A person, or the agent itself: a runner's session is its runner's alone (the agent appends
    // only to its own session on a machine, machine.test.ts).
    for (const as of ["person", "agent"] as const) {
      const other = await call(
        await principalSeal(as, as === "agent" ? "full" : "session"),
        "POST",
        "/transcripts/s1?start=0",
        LINE1,
      );
      expect(other.body).toEqual({ refused: "no-session" });
    }
    const big = await call(
      await r1(),
      "POST",
      "/transcripts/s1?start=0",
      "x".repeat(Transcript.MAX_PIECE + 1),
    );
    expect(big.status).toBe(413);
    // A day after its session ended, closed.
    await inAgent((c) => {
      SessionSql.move(
        c.sql,
        { accountId: AGENT, id: "s1" },
        "ended",
        Date.now() - Transcript.OPEN_AFTER_END_MS - 1,
        { why: "stopped" },
      );
    });
    expect(await append(0, LINE1)).toEqual({ refused: "closed" });
  });
});

/** A stream of `total` bytes in `chunk`-byte pulls, none ahead of its reader, counting the bytes pulled. */
function streamOf(
  total: number,
  chunk: number,
): { stream: ReadableStream<Uint8Array>; pulled: () => number } {
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled >= total) {
          controller.close();
          return;
        }
        const n = Math.min(chunk, total - pulled);
        pulled += n;
        controller.enqueue(new Uint8Array(n).fill(0x61));
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, pulled: () => pulled };
}

describe("an append's body", () => {
  const CHUNK = 64 << 10;

  it("without a Content-Length is read only to MAX_PIECE, and past it refused", async () => {
    const over = streamOf(Transcript.MAX_PIECE * 4, CHUNK);
    const request = new Request("https://auth/transcripts/s1?start=0", {
      method: "POST",
      body: over.stream,
    });
    expect(request.headers.get("Content-Length")).toBeNull();
    await expect(
      TranscriptDomain.readCapped(request, Transcript.MAX_PIECE),
    ).rejects.toMatchObject({ status: 413, type: "too-big" });
    expect(over.pulled()).toBeLessThanOrEqual(Transcript.MAX_PIECE + 2 * CHUNK);
    // Within it, the whole body.
    const under = streamOf(3 * CHUNK + 5, CHUNK);
    const bytes = await TranscriptDomain.readCapped(
      new Request("https://auth/", { method: "POST", body: under.stream }),
      Transcript.MAX_PIECE,
    );
    expect(bytes.byteLength).toBe(3 * CHUNK + 5);
  });

  it("with a Content-Length past MAX_PIECE is refused before anything is read", async () => {
    const body = streamOf(16, 16);
    const request = new Request("https://auth/", {
      method: "POST",
      headers: { "Content-Length": String(Transcript.MAX_PIECE + 1) },
      body: body.stream,
    });
    await expect(
      TranscriptDomain.readCapped(request, Transcript.MAX_PIECE),
    ).rejects.toMatchObject({ status: 413, type: "too-big" });
    expect(body.pulled()).toBe(0);
  });

  it("through the route: a stream past MAX_PIECE is refused and records nothing; one within it lands", async () => {
    await world();
    const post = async (
      stream: ReadableStream<Uint8Array>,
    ): Promise<Response> =>
      await env.AccountDomain.getByName(
        Account.objectName({ accountId: AGENT }),
      ).fetch("https://auth/transcripts/s1?start=0", {
        method: "POST",
        headers: { Authorization: "Bearer " + (await r1()) },
        body: stream,
      });
    const refused = await post(
      streamOf(Transcript.MAX_PIECE + CHUNK, CHUNK).stream,
    );
    expect(refused.status).toBe(413);
    expect(await refused.json()).toMatchObject({ type: "too-big" });
    expect(
      await inAgent((c) =>
        TranscriptSql.select(c.sql, { accountId: AGENT, session: "s1" }),
      ),
    ).toBeUndefined();
    const landed = await post(streamOf(100, 40).stream);
    expect(landed.status).toBe(200);
    expect(await landed.json()).toEqual({ bytes: 100, final: false });
  });
});

describe("reading", () => {
  it("pages a part at a time, from where it's asked; the agent reads, and no one outside the chain: not an administrator, a fine-grained token or a stranger", async () => {
    await world();
    await append(0, LINE1);
    await append(LINE1.length, LINE2, true);
    const first = await read(0);
    expect(first.body).toEqual({
      from: 0,
      text: LINE1,
      next: LINE1.length,
      final: true,
    });
    const second = await read(LINE1.length);
    expect(second.body).toEqual({
      from: LINE1.length,
      text: LINE2,
      next: null,
      final: true,
    });
    // From within a part: the rest of it.
    expect((await read(5)).body).toMatchObject({
      from: 5,
      text: LINE1.slice(5),
    });
    expect((await read(1000)).body).toEqual({
      from: 1000,
      text: "",
      next: null,
      final: true,
    });
    expect((await read(0, "agent")).status).toBe(200);
    // Refused as a session that isn't there is: the same status and body.
    const none = await call(
      await principalSeal("person", "session"),
      "GET",
      "/transcripts/s9",
      null,
    );
    expect(none.status).toBe(404);
    for (const [as, credential] of [
      ["admin", "session"],
      ["stranger", "session"],
      ["person", "fine-grained"],
    ] as const) {
      const refused = await read(0, as, credential);
      expect(refused.status, as + " " + credential).toBe(404);
      expect(refused.body, as + " " + credential).toEqual(none.body);
    }
  });

  it("counts a conversation copied from an earlier one as from when its first line was written", async () => {
    await world();
    const from = () =>
      inAgent((c) =>
        SessionSql.selectFrom(c.sql, { accountId: AGENT, id: "s1" }),
      );
    const started = await from();
    const old = new Date(Date.now() - 3_600_000).toISOString();
    await append(
      0,
      '{"type":"summary","summary":"what came before"}\n' +
        JSON.stringify({ type: "user", timestamp: old }) +
        "\n",
    );
    expect(started).toBeGreaterThan(Date.parse(old));
    expect(await from()).toBe(Date.parse(old));
  });

  it("returns at most `limit` bytes, and never more than PAGE_BYTES, cut before a character", async () => {
    await world();
    // One part of 2 MiB: "é" is two bytes, so a cut at an odd byte falls inside one.
    const big = "é".repeat(1 << 20);
    await append(0, big, true);
    const size = 2 << 20;
    const page = async (from: number, limit?: number) =>
      (
        await call(
          await principalSeal("person", "session"),
          "GET",
          "/transcripts/s1?from=" +
            String(from) +
            (limit === undefined ? "" : "&limit=" + String(limit)),
          null,
        )
      ).body as { from: number; text: string; next: number | null };
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    // No limit: PAGE_BYTES, not the whole part.
    const first = await page(0);
    expect(bytes(first.text)).toBe(Transcript.PAGE_BYTES);
    expect(first.next).toBe(Transcript.PAGE_BYTES);
    // A limit past PAGE_BYTES is held to it.
    expect(bytes((await page(0, 99_999_999)).text)).toBe(Transcript.PAGE_BYTES);
    // An odd limit stops before the character it would split.
    const odd = await page(0, 40_001);
    expect(bytes(odd.text)).toBe(40_000);
    expect(odd.text).toBe("é".repeat(20_000));
    expect(odd.next).toBe(40_000);
    // Read on from next to the end: every byte, once, in pages of at most the limit.
    let from = 0;
    let read = 0;
    let reads = 0;
    for (;;) {
      const p = await page(from, 300_001);
      expect(bytes(p.text)).toBeLessThanOrEqual(300_001);
      read += bytes(p.text);
      reads++;
      if (p.next === null) break;
      from = p.next;
    }
    expect([read, reads]).toEqual([size, 7]);
  });
});

describe("retention", () => {
  it("lets go of a pruned session's transcript, and deletes its objects a grace later", async () => {
    await world();
    await emptyBucket();
    await append(0, LINE1);
    expect(await objects()).toHaveLength(1);
    const now = Date.now();
    // The record lets the session go, as a start's prune does.
    await inAgent((c) => {
      SessionSql.move(c.sql, { accountId: AGENT, id: "s1" }, "ended", now, {
        why: "stopped",
      });
      for (let i = 0; i < Session.KEEP_SESSIONS; i++)
        seedEnded(c, "k" + String(i), now + 1 + i);
      c.storage.transactionSync(() => {
        const pruned = SessionSql.prune(c.sql, AGENT);
        expect(pruned.ids).toEqual(["s1"]);
        TranscriptOps.scheduleAfterChange(c);
      });
    });
    const pass = (at: number): Promise<void> =>
      inAgent(async (c) => {
        const mark = TranscriptSql.selectRetention(c.sql, AGENT);
        expect(mark).toBeDefined();
        await TranscriptOps.retain(c, mark?.generation ?? 0, at);
      });
    await pass(now);
    // Gone from the record, its object kept for the grace.
    expect(
      await inAgent((c) =>
        TranscriptSql.select(c.sql, { accountId: AGENT, session: "s1" }),
      ),
    ).toBeUndefined();
    expect(await objects()).toHaveLength(1);
    expect(
      await inAgent((c) => TranscriptSql.selectRetention(c.sql, AGENT)?.dueAt),
    ).toBe(now + Transcript.GONE_GRACE_MS);
    await pass(now + Transcript.GONE_GRACE_MS);
    expect(await objects()).toEqual([]);
    expect(
      await inAgent((c) => TranscriptSql.selectRetention(c.sql, AGENT)),
    ).toBeUndefined();
  });

  it("keeps an ended session's transcript its days, then lets it go; a stale pass does nothing", async () => {
    await world();
    await emptyBucket();
    await append(0, LINE1, true);
    const ended = Date.now();
    await inAgent((c) => {
      c.storage.transactionSync(() => {
        SessionSql.move(c.sql, { accountId: AGENT, id: "s1" }, "ended", ended, {
          why: "stopped",
        });
        TranscriptOps.scheduleAfterChange(c);
      });
    });
    const days = Transcript.TRANSCRIPT_DAYS * Transcript.DAY_MS;
    const mark = await inAgent((c) =>
      TranscriptSql.selectRetention(c.sql, AGENT),
    );
    expect(mark?.dueAt).toBe(ended + days);
    await inAgent(async (c) => {
      // Stale: another generation.
      await TranscriptOps.retain(c, (mark?.generation ?? 0) + 1, ended + days);
      expect(
        TranscriptSql.select(c.sql, { accountId: AGENT, session: "s1" }),
      ).toBeDefined();
      await TranscriptOps.retain(c, mark?.generation ?? 0, ended + days);
      expect(
        TranscriptSql.select(c.sql, { accountId: AGENT, session: "s1" }),
      ).toBeUndefined();
      const next = TranscriptSql.selectRetention(c.sql, AGENT);
      await TranscriptOps.retain(
        c,
        next?.generation ?? 0,
        ended + days + Transcript.GONE_GRACE_MS,
      );
    });
    expect(await objects()).toEqual([]);
  });
});

describe("deleting for good", () => {
  it("is its person's: reads are 410 after, nothing more is taken, and its objects go a grace later", async () => {
    await world();
    await emptyBucket();
    await append(0, LINE1);
    const del = async (
      as: "person" | "agent" | "stranger" | "admin",
      token: "session" | "full" | "fine-grained" = "session",
    ): Promise<number> =>
      (
        await call(
          await principalSeal(as, token),
          "DELETE",
          "/transcripts/s1",
          null,
        )
      ).status;
    // Nobody but a person who answers for it, signed in with a full credential.
    expect(await del("stranger")).toBe(404);
    expect(await del("admin")).toBe(404);
    expect(await del("agent")).toBe(404);
    expect(await del("person", "fine-grained")).toBe(404);
    expect((await read(0)).status).toBe(200);

    expect(await del("person")).toBe(204);
    const gone = await read(0);
    expect(gone.status).toBe(410);
    expect(gone.body).toMatchObject({ type: "deleted" });
    expect((await read(0, "agent")).status).toBe(410);
    expect((await read(0, "stranger")).status).toBe(404);
    // Its runner's next append is refused: it stops, and never starts it over.
    expect(await append(LINE1.length, LINE2)).toEqual({ refused: "deleted" });
    expect(await append(0, LINE1)).toEqual({ refused: "deleted" });
    // Asked again, it's done.
    expect(await del("person")).toBe(204);

    const now = Date.now();
    const pass = (at: number): Promise<void> =>
      inAgent(async (c) => {
        const mark = TranscriptSql.selectRetention(c.sql, AGENT);
        expect(mark).toBeDefined();
        await TranscriptOps.retain(c, mark?.generation ?? 0, at);
      });
    await pass(now);
    // Its parts are off the record, the row that refuses what comes later kept.
    expect(
      await inAgent((c) =>
        TranscriptSql.select(c.sql, { accountId: AGENT, session: "s1" }),
      ),
    ).toMatchObject({ parts: 0, keptFrom: LINE1.length });
    expect(await objects()).toHaveLength(1);
    await pass(now + Transcript.GONE_GRACE_MS);
    expect(await objects()).toEqual([]);
    expect(
      await inAgent((c) => TranscriptSql.selectRetention(c.sql, AGENT)),
    ).toBeUndefined();
    expect(await append(LINE1.length, LINE2)).toEqual({ refused: "deleted" });
    expect((await read(0)).status).toBe(410);
  });

  it("gives a person's agent's session to nobody else for being asked about its computer", async () => {
    await world();
    await append(0, LINE1);
    // Asked of someone other than its owner: never so for a person's agent, and nothing if it were.
    await inAgent((context) => {
      context.sql.exec("UPDATE Session SET runner = 'machine:0b5e2a4c'");
      MachineSql.upsertSessionMachine(context.sql, ACCOUNTS.agent, {
        session: "s1",
        machineId: "0b5e2a4c",
        name: "Studio",
        transcripts: "githost",
        askedId: ACCOUNTS.stranger,
      });
    });
    expect((await read(0, "stranger")).status).toBe(404);
    expect(
      (
        await call(
          await principalSeal("stranger", "session"),
          "DELETE",
          "/transcripts/s1",
          null,
        )
      ).status,
    ).toBe(404);
    expect((await read(0)).status).toBe(200);
  });

  it("holds before anything came: what comes later is refused", async () => {
    await world();
    expect(
      (
        await call(
          await principalSeal("person", "session"),
          "DELETE",
          "/transcripts/s1",
          null,
        )
      ).status,
    ).toBe(204);
    expect(await append(0, LINE1)).toEqual({ refused: "deleted" });
    expect(
      (
        await call(
          await principalSeal("person", "session"),
          "DELETE",
          "/transcripts/s9",
          null,
        )
      ).status,
    ).toBe(404);
  });
});

describe("retention of a large transcript", () => {
  it("moves its parts' keys a page a pass, the next pass due at once, until it's gone", async () => {
    await world();
    await emptyBucket();
    const PARTS = 2 * Transcript.MOVE_PER_PASS + 500;
    const ended = Date.now() - Transcript.TRANSCRIPT_DAYS * Transcript.DAY_MS;
    await inAgent((c) => {
      c.sql
        .exec(
          "INSERT INTO Transcript (accountId, session, bytes, keptFrom, parts, finalAt, keepDays) " +
            "VALUES (?, 's1', ?, 0, ?, NULL, NULL) RETURNING session",
          AGENT,
          PARTS * 10,
          PARTS,
        )
        .toArray();
      c.sql
        .exec(
          "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?) " +
            "INSERT INTO TranscriptPart (accountId, session, start, length, objectKey) " +
            "SELECT ?, 's1', i * 10, 10, 'transcripts/" +
            String(AGENT) +
            "/s1/' || i FROM n RETURNING start",
          PARTS - 1,
          AGENT,
        )
        .toArray();
      c.storage.transactionSync(() => {
        SessionSql.move(c.sql, { accountId: AGENT, id: "s1" }, "ended", ended, {
          why: "stopped",
        });
        TranscriptOps.scheduleAfterChange(c);
      });
    });
    const counts = (
      c: Account.Context,
    ): { parts: number; gone: number; row: Transcript.Val | undefined } => ({
      parts: c.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM TranscriptPart")
        .one().n,
      gone: c.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM TranscriptGone")
        .one().n,
      row: TranscriptSql.select(c.sql, { accountId: AGENT, session: "s1" }),
    });
    const now = Date.now();
    const seen: { parts: number; gone: number }[] = [];
    for (let pass = 0; pass < 10; pass++) {
      const done = await inAgent(async (c) => {
        const mark = TranscriptSql.selectRetention(c.sql, AGENT);
        if (mark === undefined || mark.dueAt > now) return true;
        await TranscriptOps.retain(c, mark.generation, now);
        const after = counts(c);
        seen.push({ parts: after.parts, gone: after.gone });
        if (after.row !== undefined) {
          // What's left is still a transcript, kept from past what went.
          expect(after.row.parts).toBe(after.parts);
          expect(after.row.keptFrom).toBe((PARTS - after.parts) * 10);
        }
        return false;
      });
      if (done) break;
    }
    expect(seen).toEqual([
      { parts: PARTS - 1000, gone: 1000 },
      { parts: PARTS - 2000, gone: 2000 },
      { parts: 0, gone: PARTS },
    ]);
    // The keys go from R2 a grace later, GONE_PER_PASS a pass.
    const later = now + Transcript.GONE_GRACE_MS;
    const gone: number[] = [];
    for (let pass = 0; pass < 10; pass++) {
      const done = await inAgent(async (c) => {
        const mark = TranscriptSql.selectRetention(c.sql, AGENT);
        if (mark === undefined) return true;
        expect(mark.dueAt).toBeLessThanOrEqual(later);
        await TranscriptOps.retain(c, mark.generation, later);
        gone.push(counts(c).gone);
        return false;
      });
      if (done) break;
    }
    expect(gone).toEqual([PARTS - 1000, PARTS - 2000, 0]);
    expect(await inAgent((c) => counts(c).row)).toBeUndefined();
  });
});

/** An ended session in the record. */
function seedEnded(context: Account.Context, id: string, at: number): void {
  seedSession(context, id, at);
  SessionSql.move(context.sql, { accountId: AGENT, id }, "ended", at, {
    why: "stopped",
  });
}

// ---- Each route's calls, counted at the bucket, against its row's `subrequests`.

function ceiling(key: string): number {
  const route = ACCOUNT_ROUTES.find((r) => r.method + " " + r.path === key);
  if (route === undefined) throw new Error("no route " + key);
  return route.subrequests;
}

/** A bucket that counts each call. */
function countingBucket(bucket: R2Bucket, calls: string[]): R2Bucket {
  return new Proxy(bucket, {
    get(target, prop): unknown {
      const value: unknown = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown => {
        calls.push(String(prop));
        return Reflect.apply(value, target, args);
      };
    },
  });
}

/** A namespace that counts each object's fetch, by its name. */
function countingTenants(
  namespace: DurableObjectNamespace,
  calls: string[],
): DurableObjectNamespace {
  return new Proxy(namespace, {
    get(target, prop): unknown {
      if (prop !== "getByName") {
        const value: unknown = Reflect.get(target, prop);
        return value;
      }
      return (name: string) =>
        new Proxy(target.getByName(name), {
          get(stub, key): unknown {
            if (key !== "fetch") {
              const value: unknown = Reflect.get(stub, key);
              return value;
            }
            return (...args: Parameters<typeof stub.fetch>) => {
              calls.push(name);
              return stub.fetch(...args);
            };
          },
        });
    },
  });
}

async function counted(
  bearer: string,
  run: (access: Account.ContextAccess) => unknown,
): Promise<string[]> {
  const calls: string[] = [];
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(
    new Request("https://x/", {
      headers: { Authorization: "Bearer " + bearer },
    }),
    { keys, self: "auth" },
  );
  if (opened === undefined) throw new Error("the seal didn't open");
  const caller: Caller = { kind: "claims", opened };
  await inAgent(async (context) => {
    const countedEnv: Env = {
      ...context.env,
      transcripts: countingBucket(context.env.transcripts, calls),
      TenantDomain: countingTenants(context.env.TenantDomain, calls),
      AccountDomain: countingTenants(context.env.AccountDomain, calls),
    };
    await run({
      context: { ...context, env: countedEnv },
      caller,
      rid: "test",
    });
  });
  return calls;
}

describe("each route's calls, within its row", () => {
  it("PUT none for a runner, the person's answer for a machine's session; POST one put; GET the chain's membership and one get", async () => {
    await world();
    const runner = await r1();
    // The worst GET asks: a reader in the chain, a person still a member of the owner's (1), then
    // the part (1).
    await setChain("agent", ["admin", "person"]);
    await setMembers("person", [], ["admin"]);
    const bytes = new TextEncoder().encode(LINE1).buffer;
    const runs: readonly [
      string,
      string,
      (a: Account.ContextAccess) => unknown,
      string[],
    ][] = [
      [
        "PUT /transcripts/:session",
        runner,
        (a) =>
          TranscriptOps.checkTranscript(
            a,
            "s1",
            { start: 0, length: LINE1.length },
            Date.now(),
          ),
        [],
      ],
      [
        "POST /transcripts/:session",
        runner,
        (a) =>
          TranscriptOps.appendTranscript(
            a,
            "s1",
            new URLSearchParams("start=0"),
            bytes,
            Date.now(),
          ),
        ["put"],
      ],
      [
        "GET /transcripts/:session",
        await principalSeal("admin", "session"),
        (a) => TranscriptOps.readTranscript(a, "s1", new URLSearchParams()),
        ["t" + String(ACCOUNTS.person), "get"],
      ],
    ];
    for (const [key, bearer, run, expected] of runs) {
      const calls = await counted(bearer, run);
      expect(calls, key).toEqual(expected);
      // An append's ceiling counts the ends of credentials found in it (transcript-leaks.ts), which
      // this one holds none of.
      // A check's counts its person's answer, which only a machine's session asks for (below).
      if (!key.startsWith("GET"))
        expect(calls.length, key).toBeLessThanOrEqual(ceiling(key));
      else expect(calls.length, key).toBe(ceiling(key));
    }
    // The same session on a person's own machine, checked by its agent: its person's object is asked.
    await inAgent((context) => {
      context.sql.exec("UPDATE Session SET runner = 'machine:0b5e2a4c'");
      MachineSql.upsertSessionMachine(context.sql, ACCOUNTS.agent, {
        session: "s1",
        machineId: "0b5e2a4c",
        name: "Studio",
        transcripts: "githost",
        askedId: ACCOUNTS.person,
      });
    });
    const check = "PUT /transcripts/:session";
    const asked = await counted(await principalSeal("agent", "full"), (a) =>
      TranscriptOps.checkTranscript(
        a,
        "s1",
        { start: 0, length: LINE1.length },
        Date.now(),
      ),
    );
    expect(asked).toEqual(["a" + String(ACCOUNTS.person)]);
    // An organization's agent asks whether they're still a member too (org-agents.test.ts).
    expect(asked.length + 1).toBe(ceiling(check));
  });
});

// ---- Merging small parts.

/** The whole transcript as a reader pages it, from its first kept byte. */
async function readAll(): Promise<string> {
  let text = "";
  let from: number | null = 0;
  while (from !== null) {
    const page = await read(from);
    expect(page.status).toBe(200);
    const body = page.body;
    const got: unknown =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "text")
        : undefined;
    const next: unknown =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "next")
        : undefined;
    if (typeof got !== "string") throw new Error(JSON.stringify(body));
    text += got;
    from = typeof next === "number" ? next : null;
  }
  return text;
}

/** s1's transcript row (its parts) and its queued merges. */
async function mergeState(): Promise<{
  parts: number;
  rows: number;
  queued: number;
  marked: boolean;
}> {
  return await inAgent((c) => ({
    parts:
      TranscriptSql.select(c.sql, { accountId: AGENT, session: "s1" })?.parts ??
      0,
    rows: c.sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM TranscriptPart WHERE session = 's1'",
      )
      .one().n,
    queued: c.sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM actor_queue WHERE type = 'transcript/merge'",
      )
      .one().n,
    marked:
      c.sql.exec("SELECT accountId FROM TranscriptMerge").toArray().length > 0,
  }));
}

/** A line of its own, `n` in it, `pad` long or so. */
const lineOf = (n: number, pad = 0): string =>
  JSON.stringify({ type: "assistant", n, text: "x".repeat(pad) }) + "\n";

/** Append lines from `at` through the route, one part each: the text appended. */
async function appendLines(
  at: number,
  lines: readonly string[],
): Promise<string> {
  let start = at;
  for (const line of lines) {
    const answer = await append(start, line);
    expect(answer).toEqual({ bytes: start + line.length, final: false });
    start += line.length;
  }
  return lines.join("");
}

/** Run the agent's alarm until no merge is queued: how many alarms it took. */
async function drainMerges(): Promise<number> {
  let alarms = 0;
  while ((await mergeState()).queued > 0) {
    await runDurableObjectAlarm(
      env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
    );
    alarms++;
    if (alarms > 100) throw new Error("merging never settles");
  }
  return alarms;
}

describe("merging small parts", () => {
  it("folds a run of small parts in passes, a reader's bytes unchanged, MERGE_COST R2 calls each", async () => {
    await world();
    await emptyBucket();
    expect(Transcript.MERGE_COST).toBeLessThanOrEqual(maxSubrequests());
    expect(TranscriptActor.policies["transcript/merge"].cost).toBe(
      Transcript.MERGE_COST,
    );
    const lines = Array.from({ length: 40 }, (_, i) => lineOf(i));
    const text = await appendLines(0, lines);
    expect(await readAll()).toBe(text);
    // The run reached MERGE_AT at the 16th: one merge queued, under its mark.
    expect(await mergeState()).toMatchObject({
      parts: 40,
      rows: 40,
      queued: 1,
      marked: true,
    });
    // One merge, its calls counted: MERGE_PARTS gets and a put.
    const calls = await counted(await r1(), (a) =>
      TranscriptOps.mergeParts(a.context),
    );
    expect(calls).toEqual([
      ...Array.from({ length: Transcript.MERGE_PARTS }, () => "get"),
      "put",
    ]);
    expect(calls.length).toBeLessThanOrEqual(Transcript.MERGE_COST);
    expect((await mergeState()).parts).toBe(40 - (Transcript.MERGE_PARTS - 1));
    expect(await readAll()).toBe(text);
    // The rest by the alarm, each within its budget, until the run is under MERGE_AT.
    await drainMerges();
    const after = await mergeState();
    expect(after).toMatchObject({ queued: 0, marked: false });
    expect(after.parts).toBe(after.rows);
    expect(after.parts).toBeLessThan(Transcript.MERGE_AT);
    expect(await readAll()).toBe(text);
    // Every byte at the same offset: read from inside what was merged.
    const at = lines[0]?.length ?? 0;
    const page = await read(at + 3);
    const next: unknown =
      typeof page.body === "object" && page.body !== null
        ? Reflect.get(page.body, "next")
        : undefined;
    expect(page.body).toMatchObject({
      from: at + 3,
      text: text.slice(at + 3, typeof next === "number" ? next : undefined),
    });
    // The merged parts' objects outlive the grace, then go with retention.
    const kept = await objects();
    expect(kept.length).toBeGreaterThan(after.parts);
    await inAgent(async (c) => {
      for (let pass = 0; pass < 5; pass++) {
        const mark = TranscriptSql.selectRetention(c.sql, AGENT);
        if (mark === undefined) break;
        await TranscriptOps.retain(
          c,
          mark.generation,
          Date.now() + Transcript.GONE_GRACE_MS,
        );
      }
    });
    expect(await objects()).toHaveLength(after.parts);
    expect(await readAll()).toBe(text);
  });

  it("keeps a session appending for long within a bounded count of parts, leaving large parts be", async () => {
    await world();
    await emptyBucket();
    let text = "";
    let most = 0;
    for (let round = 0; round < 12; round++) {
      // A large part now and then ends the run; it's never merged.
      const lines =
        round === 5
          ? [lineOf(round * 100, Transcript.SMALL)]
          : Array.from({ length: 10 }, (_, i) => lineOf(round * 100 + i));
      text += await appendLines(text.length, lines);
      await drainMerges();
      most = Math.max(most, (await mergeState()).parts);
    }
    expect(text.length).toBeGreaterThan(Transcript.SMALL);
    // 111 appends: never more than the large one, one small part it cut off, and a run under
    // MERGE_AT.
    expect(most).toBeLessThanOrEqual(Transcript.MERGE_AT + 1);
    expect(await readAll()).toBe(text);
    const large = await inAgent(
      (c) =>
        c.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM TranscriptPart WHERE length >= ?",
            Transcript.SMALL,
          )
          .one().n,
    );
    expect(large).toBe(1);
  });

  it("loses no append made during a merge, and a reader mid-merge reads the same bytes", async () => {
    await world();
    await emptyBucket();
    const lines = Array.from({ length: Transcript.MERGE_AT }, (_, i) =>
      lineOf(i),
    );
    const text = await appendLines(0, lines);
    const late = lineOf(99);
    const bearer = await r1();
    const caller: Caller = {
      kind: "claims",
      opened: await openSeal(bearer),
    };
    const reader = await inAgent(async (context) => {
      let during: Session.TranscriptPage | undefined;
      let oldKey = "";
      // While the merged object is being put: a reader finds the old first part, and an append lands.
      const bucket = new Proxy(context.env.transcripts, {
        get(target, prop): unknown {
          const value: unknown = Reflect.get(target, prop);
          if (typeof value !== "function") return value;
          if (prop !== "put")
            return (...args: unknown[]): unknown =>
              Reflect.apply(value, target, args);
          return async (...args: unknown[]): Promise<unknown> => {
            const put: unknown = await Reflect.apply(value, target, args);
            if (oldKey === "") {
              oldKey =
                TranscriptSql.selectPartAt(
                  context.sql,
                  { accountId: AGENT, session: "s1" },
                  0,
                )?.objectKey ?? "";
              during = await TranscriptOps.readTranscript(
                {
                  context,
                  caller: {
                    kind: "claims",
                    opened: await openSeal(
                      await principalSeal("person", "session"),
                    ),
                  },
                  rid: "test",
                },
                "s1",
                new URLSearchParams("from=0"),
              );
              const appended = await TranscriptOps.appendTranscript(
                { context, caller, rid: "test" },
                "s1",
                new URLSearchParams("start=" + String(text.length)),
                new TextEncoder().encode(late).buffer,
                Date.now(),
              );
              expect(appended).toEqual({
                bytes: text.length + late.length,
                final: false,
              });
            }
            return put;
          };
        },
      });
      await TranscriptOps.mergeParts({
        ...context,
        env: { ...context.env, transcripts: bucket },
      });
      // The reader that found the old part still reads it after the swap.
      const old = await env.transcripts.get(oldKey);
      return { during, old: old === null ? null : await old.text() };
    });
    expect(reader.during).toMatchObject({ from: 0, text: lines[0] });
    expect(reader.old).toBe(lines[0]);
    // The append landed after the merged parts, and nothing was lost.
    expect(await readAll()).toBe(text + late);
    expect((await mergeState()).parts).toBe(
      Transcript.MERGE_AT + 1 - (Transcript.MERGE_PARTS - 1),
    );
  });

  it("refuses an append past MAX_PARTS until merging frees some, and queues the merge again", async () => {
    await world();
    await emptyBucket();
    const text = await appendLines(
      0,
      Array.from({ length: Transcript.MERGE_AT }, (_, i) => lineOf(i)),
    );
    // Its merge message was dropped, and the transcript is at the cap.
    await inAgent((c) => {
      c.sql
        .exec(
          "DELETE FROM actor_queue WHERE type = 'transcript/merge' RETURNING messageId",
        )
        .toArray();
      TranscriptSql.clearMerge(c.sql, AGENT);
      c.sql
        .exec(
          "UPDATE Transcript SET parts = ? WHERE session = 's1' RETURNING session",
          Transcript.MAX_PARTS,
        )
        .toArray();
    });
    const before = await objects();
    const extra = lineOf(500);
    expect(await append(text.length, extra)).toEqual({ refused: "too-big" });
    // Refused before its bytes went anywhere, and the merge is queued again.
    expect(await objects()).toEqual(before);
    expect(await mergeState()).toMatchObject({
      parts: Transcript.MAX_PARTS,
      queued: 1,
      marked: true,
    });
    await drainMerges();
    expect(await append(text.length, extra)).toEqual({
      bytes: text.length + extra.length,
      final: false,
    });
    expect(await readAll()).toBe(text + extra);
  });
});

/** A bearer's seal, opened as the edge opens it. */
async function openSeal(bearer: string): Promise<OpenedClaims> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(
    new Request("https://x/", {
      headers: { Authorization: "Bearer " + bearer },
    }),
    { keys, self: "auth" },
  );
  if (opened === undefined) throw new Error("the seal didn't open");
  return opened;
}

describe("the whole transcript (program#390)", () => {
  async function whole(as: "person" | "agent" | "stranger" = "person") {
    const response = await env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    ).fetch("https://auth/transcripts/s1/whole", {
      headers: {
        Authorization: "Bearer " + (await principalSeal(as, "session")),
      },
    });
    return {
      status: response.status,
      headers: response.headers,
      bytes: new Uint8Array(await response.arrayBuffer()),
    };
  }

  /** Run the agent's alarm until no assembly step is queued: how many alarms it took. */
  async function drainWholes(): Promise<number> {
    let alarms = 0;
    for (;;) {
      const queued = await inAgent(
        (c) =>
          c.sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM TranscriptWholeMark WHERE accountId = ?",
              AGENT,
            )
            .one().n,
      );
      if (queued === 0) return alarms;
      await runDurableObjectAlarm(
        env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
      );
      alarms++;
      if (alarms > 50) throw new Error("assembling never settles");
    }
  }

  it("is assembled on the queue, then served whole and byte for byte, to its readers only", async () => {
    await world();
    await emptyBucket();
    const text = LINE1 + "é→" + LINE2;
    await append(0, LINE1);
    await append(LINE1.length, text.slice(LINE1.length), true);
    expect((await whole("stranger")).status).toBe(404);
    const asked = await whole();
    expect(asked.status).toBe(202);
    expect(JSON.parse(new TextDecoder().decode(asked.bytes))).toMatchObject({
      ready: false,
      done: 0,
    });
    await drainWholes();
    const got = await whole("agent");
    expect(got.status).toBe(200);
    expect(new TextDecoder().decode(got.bytes)).toBe(text);
    expect(got.headers.get("x-githost-transcript-from")).toBe("0");
    expect(got.headers.get("x-githost-transcript-complete")).toBe("true");
  });

  it("past one window is an R2 multipart upload, a uniform part a step, each step within WHOLE_COST", async () => {
    await world();
    await emptyBucket();
    const piece = (n: number) =>
      ("x".repeat(Transcript.MAX_PIECE - 1) + "\n").replace(/^x/, String(n));
    const pieces = [piece(1), piece(2), piece(3)];
    let start = 0;
    for (const [i, p] of pieces.entries()) {
      await append(start, p, i === pieces.length - 1);
      start += p.length;
    }
    expect((await whole()).status).toBe(202);
    // 12 MiB in 5 MiB windows: three steps, the last one shorter.
    await drainWholes();
    const got = await whole();
    expect(got.status).toBe(200);
    expect(got.bytes.byteLength).toBe(start);
    expect(new TextDecoder().decode(got.bytes)).toBe(pieces.join(""));
    expect(Transcript.WHOLE_COST).toBeLessThan(64);
    // One object of three uniform parts: a multipart upload's etag ends in its count of parts.
    const keys = (await objects()).filter((k) => k.includes("/whole-"));
    expect(keys).toHaveLength(1);
    const head = await env.transcripts.head(keys[0] ?? "");
    expect(head?.etag).toMatch(/-3$/);
  });

  it("is assembled again once the session has written more and its last is no longer fresh", async () => {
    await world();
    await emptyBucket();
    await append(0, LINE1);
    expect((await whole()).status).toBe(202);
    await drainWholes();
    expect((await whole()).status).toBe(200);
    await append(LINE1.length, LINE2);
    // Fresh: still served, as far as it went, while the session writes on.
    const fresh = await whole();
    expect(fresh.status).toBe(200);
    expect(fresh.headers.get("x-githost-transcript-to")).toBe(
      String(LINE1.length),
    );
    expect(fresh.headers.get("x-githost-transcript-complete")).toBe("false");
    // Its session closes: no longer fresh enough, it's assembled again to the end.
    await append(LINE1.length + LINE2.length, "", true);
    expect((await whole()).status).toBe(202);
    await drainWholes();
    const after = await whole();
    expect(new TextDecoder().decode(after.bytes)).toBe(LINE1 + LINE2);
    expect(after.headers.get("x-githost-transcript-complete")).toBe("true");
  });

  it("goes with its transcript when that's deleted for good: refused at once, out of R2 a grace later", async () => {
    await world();
    await emptyBucket();
    await append(0, LINE1);
    await append(LINE1.length, LINE2, true);
    expect((await whole()).status).toBe(202);
    await drainWholes();
    expect((await whole()).status).toBe(200);
    expect((await objects()).some((k) => k.includes("/whole-"))).toBe(true);

    const deleted = await call(
      await principalSeal("person", "session"),
      "DELETE",
      "/transcripts/s1",
      null,
    );
    expect(deleted.status).toBe(204);
    expect((await whole()).status).toBe(410);
    expect((await whole("agent")).status).toBe(410);
    expect((await whole("stranger")).status).toBe(404);

    const now = Date.now();
    const pass = (at: number): Promise<void> =>
      inAgent(async (c) => {
        const mark = TranscriptSql.selectRetention(c.sql, AGENT);
        expect(mark).toBeDefined();
        await TranscriptOps.retain(c, mark?.generation ?? 0, at);
      });
    await pass(now);
    await pass(now + Transcript.GONE_GRACE_MS);
    // Its parts and its whole, both.
    expect(await objects()).toEqual([]);
    expect((await whole()).status).toBe(410);
  });
});
