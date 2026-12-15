// Imports (src/imports.ts): what `complete` refuses before it touches the upload or the engine.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoName } from "../src/accounts/names";
import { authorize } from "../src/auth/authorize";
import { repoStub } from "../src/env";
import { importRoutes } from "../src/imports";
import { envWith } from "./env-with";
import {
  MAX_COMPLETE_BYTES,
  MAX_OPEN_IMPORTS,
  TOO_MANY_IMPORTS,
} from "../src/imports";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const SHA = "a".repeat(40);

async function started(name: string): Promise<string> {
  const made = await SELF.fetch("http://h/api/repos", {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify({ name, writers: [] }),
  });
  expect(made.status).toBeLessThan(300);
  const r = await SELF.fetch(`http://h/api/repos/${name}/imports`, {
    method: "POST",
    headers: ADMIN,
  });
  expect(r.status).toBe(201);
  return (await r.json<{ id: string }>()).id;
}

describe("POST /api/repos/:r/imports/:id/complete", () => {
  const complete = (name: string, id: string, body: string) =>
    SELF.fetch(`http://h/api/repos/${name}/imports/${id}/complete`, {
      method: "POST",
      headers: ADMIN,
      body,
    });

  it("refuses a body that isn't an object of parts, null included, as a 400", async () => {
    const name = `imp-body-${Date.now()}`;
    const id = await started(name);
    for (const body of ["null", "[]", '{"parts": "x"}']) {
      const r = await complete(name, id, body);
      expect(r.status, body).toBe(400);
      expect(await r.text(), body).toContain("parts must be");
    }
  });

  it("refuses an update whose old id isn't 40 hex; null stays the ref's current value", async () => {
    const name = `imp-old-${Date.now()}`;
    const id = await started(name);
    for (const old of [123, "main", ""]) {
      const r = await complete(
        name,
        id,
        JSON.stringify({
          parts: [{ partNumber: 1, etag: "e" }],
          updates: [{ ref: "refs/heads/main", old, new: SHA }],
        }),
      );
      expect(r.status, JSON.stringify(old)).toBe(400);
      expect(await r.text()).toContain("40-hex");
    }
  });

  it("refuses more ref updates than a push takes, before the upload or the engine", async () => {
    const name = `imp-many-${Date.now()}`;
    const id = await started(name);
    const updates = Array.from({ length: 5_001 }, (_, i) => ({
      ref: `refs/tags/v${String(i)}`,
      new: SHA,
    }));
    const r = await complete(
      name,
      id,
      JSON.stringify({ parts: [{ partNumber: 1, etag: "e" }], updates }),
    );
    expect(r.status).toBe(413);
    expect(await r.text()).toContain(
      "this host accepts at most 5000 ref updates in one import",
    );
  });

  it("refuses a body past its bound as a 413, without a length too", async () => {
    const name = `imp-big-${Date.now()}`;
    const id = await started(name);
    const big = "x".repeat(MAX_COMPLETE_BYTES + 1);
    const r = await complete(name, id, big);
    expect(r.status).toBe(413);
    const bytes = new TextEncoder().encode(big);
    const streamed = await SELF.fetch(
      `http://h/api/repos/${name}/imports/${id}/complete`,
      {
        method: "POST",
        headers: ADMIN,
        body: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(bytes);
            c.close();
          },
        }),
      },
    );
    expect(streamed.status).toBe(413);
  });
});

describe("POST /api/repos/:r/imports", () => {
  it("holds at most MAX_OPEN_IMPORTS open in one repository", async () => {
    const name = `imp-open-${Date.now()}`;
    await started(name);
    for (let i = 1; i < MAX_OPEN_IMPORTS; i += 1) {
      const r = await SELF.fetch(`http://h/api/repos/${name}/imports`, {
        method: "POST",
        headers: ADMIN,
      });
      expect(r.status).toBe(201);
    }
    const r = await SELF.fetch(`http://h/api/repos/${name}/imports`, {
      method: "POST",
      headers: ADMIN,
    });
    expect(r.status).toBe(409);
    expect(await r.text()).toContain(TOO_MANY_IMPORTS);
  });
});

describe("an import's updates get a push's checks", () => {
  it("a protected branch's force-push rule holds, with the engine asked as for a push", async () => {
    const name = `imp-prot-${Date.now()}`;
    const id = await started(name);
    const full = `acceptance/${name}`;
    const stub = repoStub(env, full);
    const [A, B] = ["a".repeat(40), "b".repeat(40)];
    const key = await runInDurableObject(stub, (_o, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT OR REPLACE INTO refs VALUES ('refs/heads/main', ?, NULL)",
        A,
      );
      return sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'key'").one()
        .v;
    });
    const set = await stub.setProtectionRule(
      { repo: full, name: "alice", kind: "user", id: 11 },
      "main",
      {
        reviews: null,
        checks: null,
        enforceAdmins: false,
        linearHistory: false,
        forcePushes: false,
        deletions: false,
        lock: false,
        conversationResolution: false,
        bypass: [],
        bypassTeams: [],
        mergeQueue: null,
      },
    );
    expect("error" in set).toBe(false);
    const bytes = new TextEncoder().encode("PACK");
    const part = await SELF.fetch(
      `http://h/api/repos/${name}/imports/${id}/parts/1`,
      {
        method: "PUT",
        headers: { ...ADMIN, "content-length": String(bytes.byteLength) },
        body: bytes,
      },
    );
    expect(part.status).toBe(200);
    const { partNumber, etag } = await part.json<{
      partNumber: number;
      etag: string;
    }>();

    const asked: unknown[] = [];
    // As engine-cache.test's: only what engineFetch calls of the namespace.
    const ns: {
      idFromName(name: string): unknown;
      get(id: unknown): { fetch(req: Request): Promise<Response> };
    } = {
      idFromName: (n) => n,
      get: () => ({
        fetch: async (req: Request) => {
          asked.push(await req.json());
          return Response.json({
            error: null,
            stored: false,
            objects: 0,
            bytes: 0,
            duplicates: 0,
            tips: [{ oid: B, kind: "commit", peeled: null }],
            commits: [],
            refs: [],
            protected: [
              { ref: "refs/heads/main", forced: true, merges: false },
            ],
          });
        },
      }),
    };
    const engine = envWith({
      EngineDomain: ns,
      ENGINE_URL: "http://engine",
    });
    const req = new Request(
      `http://h/api/repos/${name}/imports/${id}/complete`,
      {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({
          parts: [{ partNumber, etag }],
          updates: [{ ref: "refs/heads/main", new: B }],
        }),
      },
    );
    const auth = await authorize(engine, req, repoName("acceptance", name));
    const r = await importRoutes(
      req,
      engine,
      { repo: key, handle: name, auth, stub },
      [id, "complete"],
    );
    expect(r.status).toBe(409);
    const { results } = await r.json<{
      results: { ref: string; error: string | null }[];
    }>();
    expect(results[0]?.error).toContain("force pushes are not allowed");
    expect(asked).toMatchObject([{ updates: [["refs/heads/main", A, B]] }]);
    expect(
      await runInDurableObject(
        stub,
        (_o, state) =>
          state.storage.sql
            .exec<{ oid: string }>(
              "SELECT oid FROM refs WHERE name = 'refs/heads/main'",
            )
            .one().oid,
      ),
    ).toBe(A);
  });
});
