// Every R2 multipart upload under a repository's storage has an owner, its Repo DO
// (repo/uploads.ts): served, it's forgotten; failed and aborted by its client, forgotten; abandoned
// (the engine died mid-upload), the alarm aborts it once past its deadline. Counted, not timed: the
// owner's rows, and the uploads R2 would still complete.
import {
  SELF,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { packKey } from "../src/packstore";

const ADMIN = { authorization: "Bearer test-admin" };
const SECRET = { "x-githost-secret": "s" };

async function internal(
  method: string,
  path: string,
  body?: string,
): Promise<Response> {
  return SELF.fetch(`http://h/internal/packs/${path}`, {
    method,
    headers: {
      ...SECRET,
      ...(body !== undefined
        ? { "content-length": String(new TextEncoder().encode(body).length) }
        : {}),
    },
    body: body ?? null,
  });
}

/** Does R2 still hold this upload open? Completing it is the only question R2 answers. */
async function open(key: string, uploadId: string): Promise<boolean> {
  const up = env.packs.resumeMultipartUpload(key, uploadId);
  try {
    const p = await up.uploadPart(9, "probe");
    return p.etag !== "";
  } catch {
    return false;
  }
}

describe("R2 multipart uploads have an owner", () => {
  it("the engine's: served and failed are forgotten; one whose engine died is aborted by the alarm", async () => {
    const made = await SELF.fetch("http://h/api/repos", {
      method: "POST",
      headers: { ...ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ name: "uploads-owner", writers: [], readers: [] }),
    });
    expect(made.status).toBe(201);
    const stub = repoStub(env, "acceptance/uploads-owner");
    const key = await runInDurableObject(
      stub,
      (_o, state) =>
        state.storage.sql
          .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'key'")
          .one().v,
    );
    const start = async (name: string) => {
      const r = await internal("POST", `${key}/${name}.pack/uploads`);
      expect(r.status).toBe(201);
      const { uploadId } = await r.json<{ uploadId: string }>();
      const p = await internal(
        "PUT",
        `${key}/${name}.pack/uploads/${uploadId}/1`,
        "pack bytes",
      );
      expect(p.status).toBe(200);
      return {
        uploadId,
        part: await p.json<{ partNumber: number; etag: string }>(),
      };
    };

    // Served: started, one part, completed. Nothing owned, the object stored.
    const served = await start("served");
    expect(await stub.ownedUploads()).toBe(1);
    const done = await SELF.fetch(
      `http://h/internal/packs/${key}/served.pack/uploads/${served.uploadId}/complete`,
      {
        method: "POST",
        headers: { ...SECRET, "content-type": "application/json" },
        body: JSON.stringify([served.part]),
      },
    );
    expect(done.status).toBe(201);
    expect(await stub.ownedUploads()).toBe(0);
    expect(await env.packs.head(packKey(`${key}/served.pack`))).not.toBeNull();

    // Failed, and the engine knew: it aborts (Upload's Drop). Nothing owned, nothing open.
    const failed = await start("failed");
    expect(
      (
        await internal(
          "DELETE",
          `${key}/failed.pack/uploads/${failed.uploadId}`,
        )
      ).status,
    ).toBe(204);
    expect(await stub.ownedUploads()).toBe(0);
    expect(await open(packKey(`${key}/failed.pack`), failed.uploadId)).toBe(
      false,
    );

    // Abandoned: the engine died after a part, and nothing ended the upload. Owned, and open in R2.
    const died = await start("died");
    const dk = packKey(`${key}/died.pack`);
    expect(await stub.ownedUploads()).toBe(1);
    expect(await open(dk, died.uploadId)).toBe(true);
    // Its deadline passes (EGRESS_TOKEN_MS; no engine call can continue it after): the alarm aborts it.
    await runInDurableObject(stub, (_o, state) => {
      state.storage.sql.exec("UPDATE r2_uploads SET until = 0");
    });
    await stub.ownUpload(dk, died.uploadId, 0);
    await runDurableObjectAlarm(stub);
    expect(await stub.ownedUploads()).toBe(0);
    expect(await open(dk, died.uploadId)).toBe(false);
  });

  it("aborts at most UPLOAD_SWEEP a turn and comes back for the rest", async () => {
    const stub = repoStub(env, "acceptance/uploads-many");
    await SELF.fetch("http://h/api/repos", {
      method: "POST",
      headers: { ...ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ name: "uploads-many", writers: [], readers: [] }),
    });
    const ids: { key: string; id: string }[] = [];
    for (let i = 0; i < 13; i++) {
      const key = `tmp/test/${i}`;
      const up = await env.packs.createMultipartUpload(key);
      await up.uploadPart(1, "x");
      ids.push({ key, id: up.uploadId });
      await stub.ownUpload(key, up.uploadId, 0);
    }
    expect(await stub.ownedUploads()).toBe(13);
    expect(await open(ids[0]?.key ?? "", ids[0]?.id ?? "")).toBe(true);
    await runDurableObjectAlarm(stub);
    expect(await stub.ownedUploads()).toBe(3);
    await runDurableObjectAlarm(stub);
    expect(await stub.ownedUploads()).toBe(0);
    let stillOpen = 0;
    for (const u of ids) if (await open(u.key, u.id)) stillOpen++;
    expect(stillOpen).toBe(0);
  });
});
