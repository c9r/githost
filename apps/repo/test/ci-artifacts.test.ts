// What a job uploads: artifacts and step summaries, and no upload left open.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as CiArtifactsOps from "../src/ci/ci-artifacts-ops.ts";
import * as CiCachesOps from "../src/ci/ci-caches-ops.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { handleRepoService } from "../src/service.ts";
import {
  type Started,
  type World,
  personSeal,
  registered,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";
import { addRepo } from "./directory.ts";

describe("artifacts", () => {
  /** RepoService, on `token`'s claims. */
  const service = (
    w: World,
    method: string,
    path: string,
    token: string | null,
    init: { body?: string; headers?: Record<string, string> } = {},
  ): Promise<Response> =>
    handleRepoService(
      new Request("https://repo/ci/" + String(w.repoId) + path, {
        method,
        headers: {
          ...(token === null ? {} : { authorization: "Bearer " + token }),
          ...init.headers,
        },
        ...(init.body === undefined ? {} : { body: init.body }),
      }),
      env,
    );

  it("uploads through RepoService as one multipart upload, lists, serves its ZIP, and deletes", async () => {
    const w = await world();
    // The directory names it: its url is the run page's link, by that name.
    await addRepo(env.directory, {
      ownerId: 11,
      owner: "acme",
      repoId: w.repoId,
      name: "kiosk",
    });
    const r = await registered(w);
    const jobPath = r.path + "/artifacts";
    const bytes = "PK\u0003\u0004 an artifact";
    const started = await service(w, "POST", jobPath, r.seal, {
      body: JSON.stringify({
        name: "dist",
        size: bytes.length,
        digest: "",
        overwrite: false,
      }),
    });
    expect(started.status, await started.clone().text()).toBe(201);
    const s = await started.json<{
      artifactId: number;
      uploadId: string;
      partSize: number;
      url: string;
    }>();
    expect(s.partSize).toBe(CiArtifactsOps.ARTIFACT_PART);
    expect(s.url).toMatch(
      new RegExp(
        "^https?://[^/]+/acme/kiosk/actions/runs/\\d+/artifacts/" +
          String(s.artifactId) +
          "$",
      ),
    );
    expect(w.reserves).toEqual([
      { repoId: w.repoId, bytes: bytes.length, use: "artifact" },
    ]);
    const at = jobPath + "/" + String(s.artifactId);
    // Another upload id than the artifact's own is refused.
    const wrong = await service(w, "PUT", at + "/parts/1", r.seal, {
      body: bytes,
      headers: {
        "x-githost-upload-id": "not-it",
        "content-length": String(bytes.length),
      },
    });
    expect(wrong.status).toBe(403);
    const part = await service(w, "PUT", at + "/parts/1", r.seal, {
      body: bytes,
      headers: {
        "x-githost-upload-id": s.uploadId,
        "content-length": String(bytes.length),
      },
    });
    expect(part.status, await part.clone().text()).toBe(200);
    const uploaded = await part.json<{ partNumber: number; etag: string }>();
    // Not listed until complete.
    const owner = await personSeal();
    const list = async () =>
      (
        await w.stub.fetch("https://repo/ci/artifacts?run=" + String(r.runId), {
          headers: { authorization: "Bearer " + owner },
        })
      ).json<{
        total: number;
        artifacts: { artifactId: number; name: string; bytes: number }[];
      }>();
    expect((await list()).total).toBe(0);
    const done = await service(w, "POST", at + "/complete", r.seal, {
      body: JSON.stringify({ uploadId: s.uploadId, parts: [uploaded] }),
    });
    expect(done.status, await done.clone().text()).toBe(200);
    expect(await list()).toMatchObject({
      total: 1,
      artifacts: [
        { artifactId: s.artifactId, name: "dist", bytes: bytes.length },
      ],
    });
    const zip = await service(
      w,
      "GET",
      "/artifacts/" + String(s.artifactId) + "/zip",
      owner,
    );
    expect(zip.status, await zip.clone().text()).toBe(200);
    expect(zip.headers.get("content-length")).toBe(String(bytes.length));
    expect(await zip.text()).toBe(bytes);
    // download-artifact, on the job's claims: its run's list, and the ZIP.
    const runs = await service(
      w,
      "GET",
      r.path + "/runs/" + String(r.runId) + "/artifacts",
      r.seal,
    );
    expect(runs.status, await runs.clone().text()).toBe(200);
    expect(await runs.json()).toEqual({
      artifacts: [
        { id: s.artifactId, name: "dist", size: bytes.length, digest: "" },
      ],
    });
    const runnerZip = await service(
      w,
      "GET",
      r.path + "/artifacts/" + String(s.artifactId) + "/zip",
      r.seal,
    );
    expect(runnerZip.status, await runnerZip.clone().text()).toBe(200);
    expect(await runnerZip.text()).toBe(bytes);
    // Not another run's.
    expect(
      (
        await service(
          w,
          "GET",
          r.path + "/runs/" + String(r.runId + 1000) + "/artifacts",
          r.seal,
        )
      ).status,
    ).toBe(403);
    // A stranger can't read a private repository's artifacts.
    expect(
      (
        await service(
          w,
          "GET",
          "/artifacts/" + String(s.artifactId) + "/zip",
          null,
        )
      ).status,
    ).not.toBe(200);
    // Its expiry was queued as it was reserved; past it, it lists as expired and its ZIP is 410.
    const queued = await withAccess(
      w,
      (a) =>
        a.context.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM actor_queue WHERE type = 'ci/expire-artifacts'",
          )
          .one().n,
    );
    expect(queued).toBe(1);
    await withAccess(w, (a) => {
      a.context.sql.exec(
        "UPDATE ci_artifacts SET expires_at = 1 WHERE artifact_id = ?",
        s.artifactId,
      );
      // Another, uploaded since, whose expiry the one message covers too: the step queues it.
      const later = Date.now() + 86_400_000;
      a.context.sql.exec(
        "INSERT INTO ci_artifacts (repo_id, run_id, attempt, job_id, name, bytes, state, created_at, " +
          "updated_at, expires_at) SELECT repo_id, run_id, attempt, job_id, 'later', 1, 'uploading', 1, 1, ? " +
          "FROM ci_artifacts WHERE artifact_id = ?",
        later,
        s.artifactId,
      );
      a.context.sql.exec(
        "DELETE FROM actor_queue WHERE type = 'ci/expire-artifacts'",
      );
      expect(CiArtifactsOps.expireArtifacts(a.context, Date.now())).toBe(false);
      expect(
        a.context.sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'ci/expire-artifacts'",
          )
          .toArray(),
      ).toEqual([{ scheduled: later }]);
    });
    const expired = await w.stub.fetch(
      "https://repo/ci/artifacts/" + String(s.artifactId),
      {
        headers: { authorization: "Bearer " + owner },
      },
    );
    expect(await expired.json()).toMatchObject({ state: "expired" });
    expect(
      (
        await service(
          w,
          "GET",
          "/artifacts/" + String(s.artifactId) + "/zip",
          owner,
        )
      ).status,
    ).toBe(410);
    const gone = await w.stub.fetch(
      "https://repo/ci/artifacts/" + String(s.artifactId),
      {
        method: "DELETE",
        headers: { authorization: "Bearer " + owner },
      },
    );
    expect(gone.status, await gone.clone().text()).toBe(204);
    expect((await list()).total).toBe(0);
  });

  it("checks the name, the size, the plan, a run's 500 and a name's clash at the start, and a part's size", async () => {
    const w = await world();
    const r = await registered(w);
    const jobPath = r.path + "/artifacts";
    const start = (body: unknown) =>
      service(w, "POST", jobPath, r.seal, { body: JSON.stringify(body) });
    expect((await start({ name: "a/b", size: 1 })).status).toBe(400);
    expect((await start({ name: "", size: 1 })).status).toBe(400);
    expect((await start({ name: "ok", size: 0 })).status).toBe(400);
    expect(
      (await start({ name: "ok", size: CiArtifactsOps.MAX_ARTIFACT + 1 }))
        .status,
    ).toBe(400);
    expect(
      (await start({ name: "ok", size: 1, retentionDays: -1 })).status,
    ).toBe(400);
    expect(w.reserves).toHaveLength(0);
    // The owner's plan has no room: 403, and nothing reserved here.
    w.reserve = { ok: false, reason: "over-limit", message: "no room" };
    const full = await start({ name: "ok", size: 1 });
    expect(full.status).toBe(403);
    w.reserve = { ok: true, reservationId: "res-1" };
    const count = () =>
      runInDurableObject(
        w.stub,
        (_i: RepoDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM ci_artifacts")
            .one().n,
      );
    expect(await count()).toBe(0);
    // A ready one by the name: 409 unless overwrite.
    await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "INSERT INTO ci_artifacts (repo_id, run_id, attempt, job_id, name, bytes, state, created_at, updated_at, expires_at) VALUES (?, ?, 1, ?, 'dist', 1, 'ready', 0, 0, ?)",
          w.repoId,
          r.runId,
          r.build,
          Date.now() + 86_400_000,
        );
      },
    );
    expect((await start({ name: "dist", size: 1 })).status).toBe(409);
    expect(
      (await start({ name: "dist", size: 1, overwrite: true })).status,
    ).toBe(201);
    // A run holds at most 500.
    await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        for (let i = 0; i < CiArtifactsOps.MAX_RUN_ARTIFACTS - 2; i++)
          state.storage.sql.exec(
            "INSERT INTO ci_artifacts (repo_id, run_id, attempt, job_id, name, bytes, state, created_at, updated_at, expires_at) VALUES (?, ?, 1, ?, ?, 1, 'uploading', 0, 0, ?)",
            w.repoId,
            r.runId,
            r.build,
            "n" + String(i),
            Date.now() + 86_400_000,
          );
      },
    );
    const over = await start({ name: "one-more", size: 1 });
    expect(over.status, await over.clone().text()).toBe(409);
    expect(await over.text()).toContain("500");
    // A part past ARTIFACT_PART: 413 before any call.
    const big = await service(w, "PUT", jobPath + "/1/parts/1", r.seal, {
      headers: {
        "x-githost-upload-id": "u",
        "content-length": String(CiArtifactsOps.ARTIFACT_PART + 1),
      },
      body: "x",
    });
    expect(big.status).toBe(413);
    const zeroPart = await service(w, "PUT", jobPath + "/1/parts/0", r.seal, {
      headers: { "x-githost-upload-id": "u" },
      body: "x",
    });
    expect(zeroPart.status).toBe(400);
    // A step summary: at most 1 MiB (413 before any call), else noted and stored.
    const summaryPath = r.path + "/summary";
    const huge = await service(w, "PUT", summaryPath, r.seal, {
      headers: { "content-length": String(CiArtifactsOps.MAX_SUMMARY + 1) },
      body: "x",
    });
    expect(huge.status).toBe(413);
    const summary = await service(w, "PUT", summaryPath, r.seal, {
      headers: { "content-length": "7" },
      body: "# done\n",
    });
    expect(summary.status, await summary.clone().text()).toBe(201);
    const stored = await env.packs.get(
      "ci/r" + String(w.repoId) + "/summaries/" + String(r.build),
    );
    expect(await stored?.text()).toBe("# done\n");
    // Read back by whoever reads the repository's Actions: the job says it has one, and how long.
    const owner = await personSeal();
    const job = await w.stub.fetch("https://repo/ci/jobs/" + String(r.build), {
      headers: { authorization: "Bearer " + owner },
    });
    expect(await job.json()).toMatchObject({ summaryBytes: 7 });
    const read = await service(
      w,
      "GET",
      "/jobs/" + String(r.build) + "/summary",
      owner,
    );
    expect(read.status, await read.clone().text()).toBe(200);
    expect(read.headers.get("content-type")).toContain("text/markdown");
    expect(await read.text()).toBe("# done\n");
    expect(
      (await service(w, "GET", "/jobs/999999/summary", owner)).status,
    ).toBe(404);
  });
});

describe("CI uploads: none left open", () => {
  /** Whether R2 still has the upload open: a part it takes. */
  async function isOpen(key: string, uploadId: string): Promise<boolean> {
    try {
      await env.packs
        .resumeMultipartUpload(key, uploadId)
        .uploadPart(9, "probe");
      return true;
    } catch {
      return false;
    }
  }

  /** The Repo's context, for a receiver the alarm would run. */
  const inRepo = (w: World, f: (c: Repo.Context) => Promise<void>) =>
    runInDurableObject(w.stub, async (instance: RepoDomain) => {
      instance.context = undefined;
      const context = instance.initContext();
      if (context === undefined) throw new Error("no repository");
      await f(context);
    });

  /** When the queued message of `type` naming `field` = `id` is due. */
  const due = (w: World, type: string, field: string, id: number) =>
    runInDurableObject(w.stub, (_: RepoDomain, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ scheduled: number }>(
          "SELECT scheduled FROM actor_queue WHERE type = ? AND json_extract(payload, '$.' || ?) = ?",
          type,
          field,
          id,
        )
        .toArray()
        .map((r) => r.scheduled),
    );

  /** RepoService at `path` under the job, on the job's own claims. */
  const door = (
    w: World,
    r: Started,
    path: string,
    method: string,
    body?: string,
    headers: Record<string, string> = {},
  ) =>
    handleRepoService(
      new Request("https://repo/ci/" + String(w.repoId) + r.path + path, {
        method,
        headers: { authorization: "Bearer " + r.seal, ...headers },
        ...(body === undefined ? {} : { body }),
      }),
      env,
    );

  it("caches: served, failed and abandoned, only the served entry is left, and no upload open", async () => {
    const w = await world();
    const r = await registered(w);
    const V = "d".repeat(64);
    const start = async (key: string) => {
      const before = Date.now();
      const res = await door(
        w,
        r,
        "/caches",
        "POST",
        JSON.stringify({ key, version: V, size: 5 }),
      );
      expect(res.status, await res.clone().text()).toBe(201);
      const up = await res.json<{ cacheId: number; uploadId: string }>();
      const [at] = await due(w, "ci/abandon-cache", "cacheId", up.cacheId);
      expect(at).toBeGreaterThanOrEqual(before + CiCachesOps.STALE_UPLOAD_MS);
      return {
        ...up,
        key: "ci/r" + String(w.repoId) + "/caches/" + String(up.cacheId),
      };
    };
    const part = async (c: { cacheId: number; uploadId: string }) => {
      const p = await door(
        w,
        r,
        "/caches/" + String(c.cacheId) + "/parts/1",
        "PUT",
        "hello",
        {
          "x-githost-upload-id": c.uploadId,
          "content-length": "5",
        },
      );
      expect(p.status, await p.clone().text()).toBe(200);
      return (await p.json<{ etag: string }>()).etag;
    };
    const complete = (c: { cacheId: number; uploadId: string }, etag: string) =>
      door(
        w,
        r,
        "/caches/" + String(c.cacheId) + "/complete",
        "POST",
        JSON.stringify({
          uploadId: c.uploadId,
          parts: [{ partNumber: 1, etag }],
        }),
      );

    const served = await start("served");
    expect((await complete(served, await part(served))).status).toBe(200);
    const failed = await start("failed");
    await part(failed);
    expect(
      (await complete(failed, "not-its-etag")).status,
    ).toBeGreaterThanOrEqual(400);
    const abandoned = await start("abandoned");
    expect([
      await isOpen(failed.key, failed.uploadId),
      await isOpen(abandoned.key, abandoned.uploadId),
    ]).toEqual([true, true]);

    // Their ci/abandon-cache messages, as the alarm runs them once they're due.
    await inRepo(w, async (context) => {
      for (const c of [served, failed, abandoned])
        await CiCachesOps.receiveAbandon(
          context,
          { type: "ci/abandon-cache", cacheId: c.cacheId },
          Date.now() + CiCachesOps.STALE_UPLOAD_MS,
        );
    });
    expect([
      await isOpen(failed.key, failed.uploadId),
      await isOpen(abandoned.key, abandoned.uploadId),
    ]).toEqual([false, false]);
    expect(await env.packs.head(served.key)).not.toBeNull();
    expect([
      await env.packs.head(failed.key),
      await env.packs.head(abandoned.key),
    ]).toEqual([null, null]);
    // The served entry is still restorable; the others never were.
    const found = await door(
      w,
      r,
      "/caches/lookup",
      "POST",
      JSON.stringify({ keys: ["served", "failed", "abandoned"], version: V }),
    );
    expect(await found.json()).toMatchObject({ hit: { id: served.cacheId } });
  });

  it("artifacts: served, failed and abandoned, only the served one is left, and no upload open", async () => {
    const w = await world();
    const r = await registered(w);
    const jobPath = "/artifacts";
    const bytes = "PK\u0003\u0004 an artifact";
    const start = async (name: string) => {
      const before = Date.now();
      const res = await door(
        w,
        r,
        jobPath,
        "POST",
        JSON.stringify({
          name,
          size: bytes.length,
          digest: "",
          overwrite: false,
        }),
      );
      expect(res.status, await res.clone().text()).toBe(201);
      const a = await res.json<{ artifactId: number; uploadId: string }>();
      const [at] = await due(
        w,
        "ci/abandon-artifact",
        "artifactId",
        a.artifactId,
      );
      expect(at).toBeGreaterThanOrEqual(before + CiArtifactsOps.ABANDON_MS);
      return { ...a, key: CiArtifactsOps.artifactKey(w.repoId, a.artifactId) };
    };
    const part = async (a: { artifactId: number; uploadId: string }) => {
      const p = await door(
        w,
        r,
        jobPath + "/" + String(a.artifactId) + "/parts/1",
        "PUT",
        bytes,
        {
          "x-githost-upload-id": a.uploadId,
          "content-length": String(bytes.length),
        },
      );
      expect(p.status, await p.clone().text()).toBe(200);
      return p.json<{ partNumber: number; etag: string }>();
    };
    const complete = (
      a: { artifactId: number; uploadId: string },
      parts: unknown,
    ) =>
      door(
        w,
        r,
        jobPath + "/" + String(a.artifactId) + "/complete",
        "POST",
        JSON.stringify({ uploadId: a.uploadId, parts }),
      );

    const served = await start("served");
    expect((await complete(served, [await part(served)])).status).toBe(200);
    const failed = await start("failed");
    await part(failed);
    expect(
      (await complete(failed, [{ partNumber: 1, etag: "not-its-etag" }]))
        .status,
    ).toBeGreaterThanOrEqual(400);
    const abandoned = await start("abandoned");
    expect([
      await isOpen(failed.key, failed.uploadId),
      await isOpen(abandoned.key, abandoned.uploadId),
    ]).toEqual([true, true]);

    await inRepo(w, async (context) => {
      for (const a of [served, failed, abandoned])
        await CiArtifactsOps.receiveAbandon(
          context,
          { type: "ci/abandon-artifact", artifactId: a.artifactId },
          Date.now() + CiArtifactsOps.ABANDON_MS,
        );
    });
    expect([
      await isOpen(failed.key, failed.uploadId),
      await isOpen(abandoned.key, abandoned.uploadId),
    ]).toEqual([false, false]);
    expect(await env.packs.head(served.key)).not.toBeNull();
    expect([
      await env.packs.head(failed.key),
      await env.packs.head(abandoned.key),
    ]).toEqual([null, null]);
  });
});
