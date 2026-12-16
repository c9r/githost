// A job's log: its live parts, the whole of it, and reading them.
import { env } from "cloudflare:workers";
import { importIssuerKeys, openClaims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import * as CiLogsOps from "../src/ci/ci-logs-ops.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import type { LogGet, LogPut } from "../src/ci/ci-service.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import { handleRepoService } from "../src/service.ts";
import {
  personSeal,
  registered,
  reportSeal,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";
import { TEST_KEYS } from "./keys.ts";

describe("job logs", () => {
  /** A Repo answer's status, or its HttpError's, for ops called inside the Domain. */
  const failed = async (p: Promise<unknown>): Promise<number | "ok"> => {
    try {
      await p;
      return "ok";
    } catch (e) {
      if (e instanceof HttpError) return e.status;
      throw e;
    }
  };

  it("RepoService takes a job's log whole: grant, the engine's put, and the engine's size recorded", async () => {
    const w = await world();
    const r = await registered(w);
    const puts: { key: string; bytes: number; body: string }[] = [];
    const logPut: LogPut = async (_access, req, log) => {
      const body = await new Response(log).text();
      puts.push({ key: req.key, bytes: req.bytes, body });
      return { key: req.key, bytes: new TextEncoder().encode(body).byteLength };
    };
    const url = "https://repo/ci/" + String(w.repoId) + r.path + "/log";
    const upload = (init: RequestInit) =>
      handleRepoService(new Request(url, { method: "POST", ...init }), env, {
        logPut,
      });
    const text = "build ✓\n";
    const sent = new TextEncoder().encode(text);
    // A request built here carries no Content-Length of its own; one through a binding does.
    const res = await upload({
      headers: {
        authorization: "Bearer " + r.seal,
        "content-length": String(sent.byteLength),
      },
      body: sent,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const job = await res.json<{ log: string; logExpiresAt: number | null }>();
    expect(job.log).toBe("stored");
    const key = "ci/r" + String(w.repoId) + "/logs/" + String(r.build);
    expect(puts).toEqual([{ key, bytes: sent.byteLength, body: text }]);

    // Refused before any call: no Content-Length (411), past the cap (413), no claims (401).
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1]));
        c.close();
      },
    });
    expect(
      (
        await upload({
          headers: { authorization: "Bearer " + r.seal },
          body: stream,
        })
      ).status,
    ).toBe(411);
    expect(
      (
        await upload({
          headers: {
            authorization: "Bearer " + r.seal,
            "content-length": String(CiLogsOps.LOG_MAX_BYTES + 1),
          },
        })
      ).status,
    ).toBe(413);
    expect((await upload({ body: "x" })).status).toBe(401);
    // A malformed escape in the job's id names no route: 404, not a thrown URIError.
    expect(
      (
        await handleRepoService(
          new Request(url.replace("/running/", "/running/%E0%A4%A"), {
            method: "POST",
            headers: {
              authorization: "Bearer " + r.seal,
              "content-length": "1",
            },
            body: "x",
          }),
          env,
          { logPut },
        )
      ).status,
    ).toBe(404);
    expect(puts).toHaveLength(1);
    // Another job's claims: the Repo refuses the grant, and nothing reaches the engine.
    const other = await reportSeal(w, r.test);
    expect(
      (
        await upload({
          headers: { authorization: "Bearer " + other, "content-length": "1" },
          body: "x",
        })
      ).status,
    ).toBe(403);
    expect(puts).toHaveLength(1);
  });

  it("RepoService downloads a stored log whole, streamed with its length, to readers only", async () => {
    const w = await world();
    const r = await registered(w);
    const stored = new Map<string, Uint8Array>();
    const logPut: LogPut = async (_access, req, log) => {
      const bytes = new Uint8Array(await new Response(log).arrayBuffer());
      stored.set(req.key, bytes);
      return { key: req.key, bytes: bytes.byteLength };
    };
    const gets: string[] = [];
    const logGet: LogGet = async (_access, req) => {
      gets.push(req.key);
      const bytes = stored.get(req.key);
      if (bytes === undefined)
        throw new HttpError({ status: 404, message: req.key });
      return {
        body: new Response(bytes).body as ReadableStream<Uint8Array>,
        size: bytes.byteLength,
      };
    };
    const ports = { logPut, logGet };
    const download = (authorization: string | null) =>
      handleRepoService(
        new Request(
          "https://repo/ci/" +
            String(w.repoId) +
            "/jobs/" +
            String(r.build) +
            "/log",
          {
            headers: authorization === null ? {} : { authorization },
          },
        ),
        env,
        ports,
      );
    const ownerSeal = "Bearer " + (await personSeal());
    // No log yet: 404, and the engine isn't asked.
    expect((await download(ownerSeal)).status).toBe(404);
    expect(gets).toEqual([]);
    const text = "step 1\nstep 2 \u2713\n";
    const sent = new TextEncoder().encode(text);
    const up = await handleRepoService(
      new Request("https://repo/ci/" + String(w.repoId) + r.path + "/log", {
        method: "POST",
        headers: {
          authorization: "Bearer " + r.seal,
          "content-length": String(sent.byteLength),
        },
        body: sent,
      }),
      env,
      ports,
    );
    expect(up.status, await up.clone().text()).toBe(200);
    // The owner gets it whole, with its length; the engine is asked once, for the job's own key.
    const res = await download(ownerSeal);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(sent.byteLength));
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toBe(text);
    expect(gets).toEqual([
      "ci/r" + String(w.repoId) + "/logs/" + String(r.build),
    ]);
    // A private repository's log isn't anyone's: an anonymous caller is refused before the engine.
    expect((await download(null)).status).not.toBe(200);
    expect(gets).toHaveLength(1);
  });

  it("takes a running job's log in live parts, pages them to readers, and drops them after the whole log", async () => {
    const w = await world();
    const r = await registered(w);
    const post = (path: string, body: unknown) =>
      w.stub.fetch("https://repo/ci/running/" + path, {
        method: "POST",
        headers: { authorization: "Bearer " + r.seal },
        body: JSON.stringify(body),
      });
    const base = "ci/r" + String(w.repoId) + "/logs/" + String(r.build);
    const part = (seq: number): string => base + "/parts/" + String(seq);
    // Each part's grant writes only its own key; the part is counted at once.
    for (const seq of [0, 2, 7]) {
      const res = await post(String(r.build) + "/log/parts/" + String(seq), {});
      expect(res.status, await res.clone().text()).toBe(200);
      const upload = await res.json<{
        key: string;
        scope: { keys: string[] };
        maxBytes: number;
      }>();
      expect(upload).toMatchObject({
        key: part(seq),
        scope: { keys: [part(seq)] },
        maxBytes: CiLogsOps.LOG_PART_MAX_BYTES,
      });
    }
    expect(
      (
        await post(
          String(r.build) + "/log/parts/" + String(CiLogsOps.MAX_LOG_PARTS),
          {},
        )
      ).status,
    ).toBe(422);
    const job = await withAccess(w, (a) =>
      CiRunsSql.selectJob(a.context.sql, w.repoId, r.build),
    );
    expect(job).toMatchObject({ log: "live", logParts: 8 });
    // Parts 0 and 2 landed, 1 didn't: it reads as "", and the page goes on, LIVE_PAGE at most.
    w.logs.set(part(0), new TextEncoder().encode("one\n"));
    w.logs.set(part(2), new TextEncoder().encode("three\n"));
    const calls = w.engineCalls.length;
    const first = await withAccess(w, (a) => CiLogsOps.liveLog(a, r.build, 0));
    expect(first).toEqual({
      jobId: r.build,
      status: job?.status,
      complete: false,
      parts: 8,
      next: CiLogsOps.LIVE_PAGE,
      text: "one\nthree\n",
    });
    const asked = w.engineCalls.slice(calls);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.[0]).toBe("logParts");
    expect(asked[0]?.[1]).toMatchObject({ keys: [0, 1, 2, 3, 4, 5].map(part) });
    const rest = await withAccess(w, (a) =>
      CiLogsOps.liveLog(a, r.build, first.next),
    );
    expect(rest).toMatchObject({ next: 8, complete: false, text: "" });
    // Read to the end: no engine call.
    const before = w.engineCalls.length;
    expect(
      await withAccess(w, (a) => CiLogsOps.liveLog(a, r.build, 8)),
    ).toMatchObject({ next: 8, text: "" });
    expect(w.engineCalls.length).toBe(before);

    // The whole log stored: complete once every part was read, no more parts, and the parts'
    // drop queued for later, so a reader tailing them finishes first.
    const t0 = Date.now();
    w.logs.set(base, new TextEncoder().encode("one\nthree\n"));
    expect(
      (await post(String(r.build) + "/log/stored", { bytes: 10 })).status,
    ).toBe(200);
    expect(
      await withAccess(w, (a) => CiLogsOps.liveLog(a, r.build, 8)),
    ).toMatchObject({ complete: true });
    expect((await post(String(r.build) + "/log/parts/8", {})).status).toBe(409);
    const queued = await withAccess(w, (a) =>
      a.context.sql
        .exec<{ payload: string; scheduled: number }>(
          "SELECT payload, scheduled FROM actor_queue WHERE type = 'ci/drop-parts'",
        )
        .toArray(),
    );
    expect(queued).toHaveLength(1);
    expect(queued[0]?.scheduled).toBeGreaterThanOrEqual(t0 + 10 * 60_000);
    const message = JSON.parse(
      queued[0]?.payload ?? "{}",
    ) as CiLogsOps.DropPartsMessage;
    expect(message).toEqual({
      type: "ci/drop-parts",
      jobId: r.build,
      parts: 8,
    });
    await withAccess(w, (a) => CiLogsOps.dropParts(a.context, message));
    const dropped = w.engineCalls.at(-1);
    expect(dropped?.[0]).toBe("deleteLogs");
    expect(dropped?.[1]).toMatchObject({
      keys: [0, 1, 2, 3, 4, 5, 6, 7].map(part),
    });
    expect(w.logs.has(part(0))).toBe(false);
    expect(w.logs.has(base)).toBe(true);
  });

  it("RepoService takes a live part: the Repo's grant, then the engine's put, at most a MiB", async () => {
    const w = await world();
    const r = await registered(w);
    const puts: { key: string; body: string }[] = [];
    const logPut: LogPut = async (_access, req, log) => {
      const body = await new Response(log).text();
      puts.push({ key: req.key, body });
      return { key: req.key, bytes: body.length };
    };
    const url = "https://repo/ci/" + String(w.repoId) + r.path + "/log/parts/";
    const upload = (seq: string, length: number, body?: string) =>
      handleRepoService(
        new Request(url + seq, {
          method: "POST",
          headers: {
            authorization: "Bearer " + r.seal,
            "content-length": String(length),
          },
          ...(body === undefined ? {} : { body }),
        }),
        env,
        { logPut },
      );
    const res = await upload("0", 6, "build\n");
    expect(res.status, await res.clone().text()).toBe(204);
    expect(puts).toEqual([
      {
        key:
          "ci/r" + String(w.repoId) + "/logs/" + String(r.build) + "/parts/0",
        body: "build\n",
      },
    ]);
    expect((await upload("1", CiLogsOps.LOG_PART_MAX_BYTES + 1)).status).toBe(
      413,
    );
    expect((await upload("01", 1, "x")).status).toBe(404);
    expect(puts).toHaveLength(1);
  });

  it("grants the runner its job's one log key, records it stored, and reads it a bounded range at a time", async () => {
    const w = await world();
    const r = await registered(w);
    const post = (path: string, body: unknown, seal: string) =>
      w.stub.fetch("https://repo/ci/running/" + path, {
        method: "POST",
        headers: { authorization: "Bearer " + seal },
        body: JSON.stringify(body),
      });

    // The upload grant: a `log` grant that writes this repository, its scope the job's one key.
    const res = await post(String(r.build) + "/log", {}, r.seal);
    expect(res.status, await res.clone().text()).toBe(200);
    const upload = await res.json<{
      grant: string;
      scope: { read: string[]; keys: string[]; forget: string[] };
      key: string;
      maxBytes: number;
    }>();
    const key = "ci/r" + String(w.repoId) + "/logs/" + String(r.build);
    expect(upload.key).toBe(key);
    expect(upload.scope).toEqual({
      read: ["r" + String(w.repoId)],
      keys: [key],
      forget: [],
    });
    expect(upload.maxBytes).toBe(CiLogsOps.LOG_MAX_BYTES);
    const keys = await importIssuerKeys(
      TEST_KEYS.principalPublic,
      TEST_KEYS.servicePublic,
    );
    const opened = await openClaims(upload.grant, {
      keys,
      self: "engine",
      now: Date.now(),
    });
    expect(opened.claims).toMatchObject({
      kind: "packs",
      purpose: "log",
      repo: "r" + String(w.repoId),
      write: "r" + String(w.repoId),
    });
    // Another job's claims, and its own on another's path, are refused.
    const other = await reportSeal(w, r.test);
    expect((await post(String(r.build) + "/log", {}, other)).status).toBe(403);
    expect((await post(String(r.test) + "/log", {}, r.seal)).status).toBe(403);

    // No log yet: the job says none, and a read is 404 without asking the engine.
    expect(
      await failed(
        withAccess(w, (a) => CiLogsOps.readLog(a, r.build, 0, Date.now())),
      ),
    ).toBe(404);

    // A log just over one range, a three-byte character across the range's edge.
    const range = CiLogsOps.LOG_RANGE_BYTES;
    const text = "a".repeat(range - 1) + "\u2713end\n";
    const bytes = new TextEncoder().encode(text);
    w.logs.set(key, bytes);
    expect(
      (await post(String(r.build) + "/log/stored", { bytes: -1 }, r.seal))
        .status,
    ).toBe(422);
    const storedRes = await post(
      String(r.build) + "/log/stored",
      { bytes: bytes.byteLength },
      r.seal,
    );
    expect(storedRes.status, await storedRes.clone().text()).toBe(200);
    const job = await storedRes.json<{
      log: string;
      logExpiresAt: number | null;
      updatedAt: number;
    }>();
    expect(job.log).toBe("stored");
    expect(job.logExpiresAt).toBe(job.updatedAt + CiSql.LOG_RETENTION_MS);
    // Stored: no second upload overwrites it (main's {cancel: true}).
    expect((await post(String(r.build) + "/log", {}, r.seal)).status).toBe(409);

    const calls = w.engineCalls.length;
    const first = await withAccess(w, (a) =>
      CiLogsOps.readLog(a, r.build, 0, Date.now()),
    );
    // Cut before the character the range ends inside; the next range starts at it.
    expect(first).toEqual({
      text: "a".repeat(range - 1),
      from: 0,
      next: range - 1,
      size: bytes.byteLength,
    });
    const second = await withAccess(w, (a) =>
      CiLogsOps.readLog(a, r.build, first.next ?? -1, Date.now()),
    );
    expect(second).toMatchObject({ text: "\u2713end\n", next: null });
    expect(first.text + second.text).toBe(text);
    // One engine call a range, each at most LOG_RANGE_BYTES, under a grant that writes nothing.
    const asked = w.engineCalls.slice(calls);
    expect(asked.map(([what]) => what)).toEqual(["logRange", "logRange"]);
    for (const [, call] of asked) {
      const c = call as { granted: { grant: string }; length: number };
      expect(c.length).toBeLessThanOrEqual(range);
      const g = await openClaims(c.granted.grant, {
        keys,
        self: "engine",
        now: Date.now(),
      });
      expect(g.claims).toMatchObject({ purpose: "log", write: null });
    }
    // At the end: nothing more, and no engine call; past it, 416.
    expect(
      await withAccess(w, (a) =>
        CiLogsOps.readLog(a, r.build, bytes.byteLength, Date.now()),
      ),
    ).toEqual({
      text: "",
      from: bytes.byteLength,
      next: null,
      size: bytes.byteLength,
    });
    expect(
      await failed(
        withAccess(w, (a) =>
          CiLogsOps.readLog(a, r.build, bytes.byteLength + 1, Date.now()),
        ),
      ),
    ).toBe(416);
    expect(w.engineCalls.length).toBe(calls + 2);
    // Expired: 410, and the job says so.
    const later = (job.logExpiresAt ?? 0) + 1;
    expect(
      await failed(
        withAccess(w, (a) => CiLogsOps.readLog(a, r.build, 0, later)),
      ),
    ).toBe(410);
    expect(
      CiSql.logOf(job.updatedAt, null, CiSql.LOG_RETENTION_MS, later).log,
    ).toBe("expired");
  });

  it("cuts a range only before a character it ends inside", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const cut = (b: Uint8Array) => CiLogsOps.wholeCharacters(b);
    expect(cut(enc("abc"))).toBe(3);
    expect(cut(enc("ab\u2713"))).toBe(5);
    expect(cut(enc("ab\u2713").slice(0, 4))).toBe(2);
    expect(cut(enc("a\u{1F600}").slice(0, 4))).toBe(1);
    expect(cut(enc("a\u{1F600}"))).toBe(5);
    expect(cut(enc("\u00e9").slice(0, 1))).toBe(1);
  });
});
