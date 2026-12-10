// Accounts increment 3 (platform): memberships copies, team repository lists, repository
// deletion. Through the API in the Workers runtime (no engine: nothing here reads objects).
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { repoStub } from "../src/env";
import { packKey } from "../src/packstore";
import type { Repo } from "../src/repo";
import { describe, expect, it } from "vitest";

const ADMIN = { authorization: "Bearer test-admin" };

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = ADMIN) {
  const res = await SELF.fetch(`http://h${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function user(login: string) {
  const r = await call("POST", "/api/users", { login });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return { login, auth: { authorization: `Bearer ${r.json.token}` } };
}

describe("memberships, team repositories, deletion", () => {
  it("keeps each member's org list in step with the org", async () => {
    const owner = await user("acc-owner");
    const mem = await user("acc-mem");
    expect((await call("POST", "/api/orgs", { login: "acc-org" }, owner.auth)).status).toBe(201);
    expect((await call("GET", "/api/me/orgs", undefined, owner.auth)).json).toEqual([{ org: "acc-org", role: "owner" }]);
    expect((await call("PUT", "/api/orgs/acc-org/members/acc-mem", { role: "member" }, owner.auth)).status).toBe(200);
    expect((await call("GET", "/api/me/orgs", undefined, mem.auth)).json).toEqual([{ org: "acc-org", role: "member" }]);
    expect((await call("DELETE", "/api/orgs/acc-org/members/acc-mem", undefined, owner.auth)).status).toBe(204);
    expect((await call("GET", "/api/me/orgs", undefined, mem.auth)).json).toEqual([]);
  });

  it("lists a team's repositories, and refuses grants to a team that doesn't exist", async () => {
    const owner = await user("acc-towner");
    await call("POST", "/api/orgs", { login: "acc-torg" }, owner.auth);
    expect((await call("POST", "/api/repos", { owner: "acc-torg", name: "svc" }, owner.auth)).status).toBe(201);
    expect((await call("POST", "/api/orgs/acc-torg/teams", { name: "Core" }, owner.auth)).status).toBe(201);
    expect((await call("PUT", "/api/repos/acc-torg%2Fsvc/teams/nope", { role: "write" }, owner.auth)).status).toBe(404);
    expect((await call("PUT", "/api/repos/acc-torg%2Fsvc/teams/core", { role: "write" }, owner.auth)).status).toBe(200);
    expect((await call("GET", "/api/orgs/acc-torg/teams/core/repos", undefined, owner.auth)).json).toEqual([{ repo: "acc-torg/svc", role: "write" }]);
    expect((await call("DELETE", "/api/repos/acc-torg%2Fsvc/teams/core", undefined, owner.auth)).status).toBe(204);
    expect((await call("GET", "/api/orgs/acc-torg/teams/core/repos", undefined, owner.auth)).json).toEqual([]);
  });

  it("deletes a repository: 404 at once, its name free, and a new one of that name starts empty", async () => {
    const owner = await user("acc-downer");
    const other = await user("acc-dother");
    expect((await call("POST", "/api/repos", { owner: "acc-downer", name: "gone", collaborators: [{ login: "acc-dother", role: "write" }] }, owner.auth)).status).toBe(201);
    expect((await call("GET", "/api/repos/acc-downer%2Fgone", undefined, other.auth)).status).toBe(200);
    expect((await call("DELETE", "/api/repos/acc-downer%2Fgone", undefined, other.auth)).status).toBe(403);
    expect((await call("DELETE", "/api/repos/acc-downer%2Fgone", undefined, owner.auth)).status).toBe(204);
    expect((await call("GET", "/api/repos/acc-downer%2Fgone", undefined, owner.auth)).status).toBe(404);
    expect((await call("DELETE", "/api/repos/acc-downer%2Fgone", undefined, owner.auth)).status).toBe(404);
    const again = await call("POST", "/api/repos", { owner: "acc-downer", name: "gone" }, owner.auth);
    expect(again.status, JSON.stringify(again.json)).toBe(201);
    const got = await call("GET", "/api/repos/acc-downer%2Fgone", undefined, owner.auth);
    expect(got.status).toBe(200);
    expect(got.json.grants.map((g: { name: string }) => g.name)).not.toContain("acc-dother");
    expect((await call("GET", "/api/repos/acc-downer%2Fgone", undefined, other.auth)).status).toBe(404);
    expect((await call("GET", "/api/repos/acc-downer%2Fgone/refs", undefined, owner.auth)).json).toEqual([]);
  });

  it("hands a deleted repository's packs to the garbage alarm, which deletes them from R2", async () => {
    const owner = await user("acc-powner");
    expect((await call("POST", "/api/repos", { owner: "acc-powner", name: "packs" }, owner.auth)).status).toBe(201);
    const stub = repoStub(env as never, "acc-powner/packs");
    const id = (await stub.policy(null))!.id;
    const key = `r${id}/1-test.pack`;
    await (env as unknown as { PACKS: R2Bucket }).PACKS.put(packKey(key), "PACK");
    await stub.addPack(key, 1, 4, 0, "acc-powner");
    expect((await call("DELETE", "/api/repos/acc-powner%2Fpacks", undefined, owner.auth)).status).toBe(204);
    const queued = await runInDurableObject(stub, (_: Repo, state) => ({
      keys: state.storage.sql.exec<{ key: string }>("SELECT key FROM pack_garbage").toArray().map((r) => r.key),
      packs: state.storage.sql.exec("SELECT 1 FROM packs").toArray().length,
    }));
    expect(queued).toEqual({ keys: [key], packs: 0 });
    // Past the grace period, the alarm deletes the object.
    await runInDurableObject(stub, (_: Repo, state) => state.storage.sql.exec("UPDATE pack_garbage SET at = 0"));
    await runDurableObjectAlarm(stub);
    expect(await (env as unknown as { PACKS: R2Bucket }).PACKS.head(packKey(key))).toBeNull();
  });

  it("refuses to delete acceptance repositories", async () => {
    const r = await call("POST", "/acceptance/repos", { name: "acc-keep", writers: [], readers: [] });
    expect(r.status).toBe(201);
    expect((await call("DELETE", "/api/repos/acc-keep")).status).toBe(422);
  });
});
