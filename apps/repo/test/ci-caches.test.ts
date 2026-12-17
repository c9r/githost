// The dependency cache: what a job keeps, and what may be kept.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type * as Ci from "../src/ci/ci.ts";
import { handleRepoService } from "../src/service.ts";
import {
  personSeal,
  registered,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";

describe("the dependency cache", () => {
  const V = "c".repeat(64);

  it("reserves against the plan, uploads through RepoService, restores by key or prefix, and deletes", async () => {
    const w = await world();
    const r = await registered(w);
    const base = "https://repo/ci/" + String(w.repoId) + r.path + "/caches";
    const door = (
      path: string,
      method: string,
      body?: string,
      headers: Record<string, string> = {},
    ) =>
      handleRepoService(
        new Request(base + path, {
          method,
          headers: { authorization: "Bearer " + r.seal, ...headers },
          ...(body === undefined ? {} : { body }),
        }),
        env,
        {},
      );
    const made = await door(
      "",
      "POST",
      JSON.stringify({ key: "npm-linux-1", version: V, size: 5 }),
    );
    expect(made.status, await made.clone().text()).toBe(201);
    const up = await made.json<{ cacheId: number; uploadId: string }>();
    expect(w.reserves).toEqual([
      { repoId: w.repoId, bytes: 5, use: "cache-entry" },
    ]);
    // A part outside the reservation is refused; the one part is taken.
    const put = (n: number, body: string) =>
      door("/" + String(up.cacheId) + "/parts/" + String(n), "PUT", body, {
        "x-githost-upload-id": up.uploadId,
        "content-length": String(body.length),
      });
    expect((await put(2, "hello")).status).toBe(413);
    const part = await put(1, "hello");
    expect(part.status, await part.clone().text()).toBe(200);
    const { etag } = await part.json<{ etag: string }>();
    const done = await door(
      "/" + String(up.cacheId) + "/complete",
      "POST",
      JSON.stringify({
        uploadId: up.uploadId,
        parts: [{ partNumber: 1, etag }],
      }),
    );
    expect(done.status, await done.clone().text()).toBe(200);
    // Restored by a restore key's prefix, then read whole.
    const found = await door(
      "/lookup",
      "POST",
      JSON.stringify({ keys: ["npm-other", "npm-linux-"], version: V }),
    );
    expect(await found.json()).toMatchObject({
      hit: { id: up.cacheId, key: "npm-linux-1", exact: false, size: 5 },
    });
    const got = await door("/" + String(up.cacheId), "GET");
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("hello");
    // GitHub's side: listed, measured, deleted by key.
    const seal = "Bearer " + (await personSeal());
    const call = (path: string, method = "GET", body?: unknown) =>
      w.stub.fetch("https://repo" + path, {
        method,
        headers: { authorization: seal },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    expect(await (await call("/ci/caches")).json()).toMatchObject({
      totalCount: 1,
      caches: [{ id: up.cacheId, ref: "refs/heads/main", sizeInBytes: 5 }],
    });
    expect(await (await call("/ci/caches/usage")).json()).toEqual({
      activeCachesSizeInBytes: 5,
      activeCachesCount: 1,
    });
    const policy = await call("/ci/caches/policy", "PUT", { bytes: 8 });
    expect(await policy.json()).toEqual({ maxBytes: 8 });
    const del = await call("/ci/caches?key=npm-linux-1", "DELETE");
    expect(await del.json()).toMatchObject({ remaining: 0 });
    expect(await (await call("/ci/caches")).json()).toMatchObject({
      totalCount: 0,
    });
    expect(
      (
        await door(
          "/lookup",
          "POST",
          JSON.stringify({ keys: ["npm-linux-1"], version: V }),
        )
      ).status,
    ).toBe(200);
  });

  it("evicts the oldest entries past the cap, refuses one larger than the cap or the plan, and releases an aborted one", async () => {
    const w = await world();
    const r = await registered(w);
    const seal = "Bearer " + (await personSeal());
    await w.stub.fetch("https://repo/ci/caches/policy", {
      method: "PUT",
      headers: { authorization: seal },
      body: JSON.stringify({ bytes: 10 }),
    });
    const repo = (path: string, body: unknown) =>
      w.stub.fetch("https://repo/ci" + r.path + "/caches" + path, {
        method: "POST",
        headers: { authorization: "Bearer " + r.seal },
        body: JSON.stringify(body),
      });
    const land = async (key: string, size: number): Promise<number> => {
      const res = await repo("", { key, version: V, size });
      expect(res.status, await res.clone().text()).toBe(201);
      const { cacheId } = await res.json<{ cacheId: number }>();
      const path = "/" + String(cacheId);
      expect(
        (await repo(path + "/upload", { uploadId: "u" + key })).status,
      ).toBe(200);
      const done = await repo(path + "/complete", {
        uploadId: "u" + key,
        size,
      });
      expect(done.status, await done.clone().text()).toBe(200);
      return cacheId;
    };
    const first = await land("a", 6);
    await land("b", 3);
    // c needs 4 of 10 with 9 held: a, the least recently used, goes.
    await land("c", 4);
    const listed = await (
      await w.stub.fetch(
        "https://repo/ci/caches?sort=created_at&direction=asc",
        {
          headers: { authorization: seal },
        },
      )
    ).json<Ci.Caches>();
    expect(listed.caches.map((c) => c.key)).toEqual(["b", "c"]);
    expect(listed.caches.some((c) => c.id === first)).toBe(false);
    // Larger than the cap: 413, and the plan's hold released.
    expect((await repo("", { key: "d", version: V, size: 11 })).status).toBe(
      413,
    );
    // The plan refuses: 403 with its message.
    w.reserve = {
      ok: false,
      reason: "over-limit",
      message: "over the plan's storage",
    };
    const refused = await repo("", { key: "e", version: V, size: 1 });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("over the plan's storage");
    w.reserve = { ok: true, reservationId: "res-2" };
    // An aborted upload holds nothing.
    const held = await repo("", { key: "f", version: V, size: 2 });
    const { cacheId } = await held.json<{ cacheId: number }>();
    expect((await repo("/" + String(cacheId) + "/abort", {})).status).toBe(200);
    const usage = await (
      await w.stub.fetch("https://repo/ci/caches/usage", {
        headers: { authorization: seal },
      })
    ).json<Ci.CacheUsage>();
    expect(usage).toEqual({ activeCachesSizeInBytes: 7, activeCachesCount: 2 });
  });

  it("keeps a pull_request_target job off the default branch's cache: it reads it, and writes a scope of its pull's own", async () => {
    const w = await world();
    const r = await registered(w);
    // The run's dispatch as pull_request_target's: at the default branch, for pull 7.
    await withAccess(w, (a) => {
      a.context.sql.exec(
        "UPDATE ci_dispatches SET body = json_set(body, '$.event', 'pull_request_target', '$.pr', json(?))",
        JSON.stringify({
          number: 7,
          baseRef: "main",
          baseSha: "a".repeat(40),
          headRef: "fix",
          fork: true,
        }),
      );
    });
    const base = "https://repo/ci/" + String(w.repoId) + r.path + "/caches";
    const door = (path: string, method: string, body?: string) =>
      handleRepoService(
        new Request(base + path, {
          method,
          headers: { authorization: "Bearer " + r.seal },
          ...(body === undefined ? {} : { body }),
        }),
        env,
        {},
      );
    const made = await door(
      "",
      "POST",
      JSON.stringify({ key: "npm-linux-1", version: V, size: 5 }),
    );
    expect(made.status, await made.clone().text()).toBe(201);
    const scopes = await withAccess(w, (a) =>
      a.context.sql
        .exec<{ scope: string }>("SELECT scope FROM ci_caches")
        .toArray()
        .map((c) => c.scope),
    );
    expect(scopes).toEqual(["refs/pull/7/target"]);
  });
});
