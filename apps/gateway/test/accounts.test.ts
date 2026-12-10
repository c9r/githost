// Accounts increment 3 (platform): memberships copies, team repository lists, repository
// deletion. Through the API in the Workers runtime (no engine: nothing here reads objects).
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { repoStub } from "../src/env";
import { packKey } from "../src/packstore";
import type { Repo } from "../src/repo";
import { ledgerName } from "../src/forks/store";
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

  it("sends repository/deleted before the wipe, and a recreated repository continues the event seqs", async () => {
    const owner = await user("acc-sowner");
    expect((await call("POST", "/api/repos", { owner: "acc-sowner", name: "seq" }, owner.auth)).status).toBe(201);
    const stub = repoStub(env, "acc-sowner/seq");
    const events = () =>
      runInDurableObject(stub, (_: Repo, state) =>
        state.storage.sql.exec<{ seq: number; type: string; action: string | null; sent: number }>("SELECT seq, type, action, sent FROM repo_events ORDER BY seq").toArray(),
      );
    const before = await events();
    expect(before.length).toBeGreaterThan(0);
    const last = before[before.length - 1].seq;
    expect((await call("DELETE", "/api/repos/acc-sowner%2Fseq", undefined, owner.auth)).status).toBe(204);
    // The deleted event went out (sent) before deleteAll; only the seq marker remains.
    const wiped = await events();
    expect(wiped).toEqual([{ seq: last + 1, type: "githost.wiped", action: null, sent: 1 }]);
    expect((await call("POST", "/api/repos", { owner: "acc-sowner", name: "seq" }, owner.auth)).status).toBe(201);
    const after = (await events()).filter((e) => e.type !== "githost.wiped");
    expect(after[0]).toMatchObject({ type: "repository", action: "created" });
    expect(after[0].seq).toBeGreaterThan(last + 1);
  });

  it("sweeps a deleted repository's R2 objects under its id, after the grace period", async () => {
    const owner = await user("acc-powner");
    expect((await call("POST", "/api/repos", { owner: "acc-powner", name: "packs" }, owner.auth)).status).toBe(201);
    expect((await call("POST", "/api/repos", { owner: "acc-powner", name: "keep" }, owner.auth)).status).toBe(201);
    const stub = repoStub(env as never, "acc-powner/packs");
    const id = (await stub.policy(null))!.id;
    const keepId = (await repoStub(env as never, "acc-powner/keep").policy(null))!.id;
    const R2 = (env as unknown as { PACKS: R2Bucket }).PACKS;
    const mine = [packKey(`r${id}/1-test.pack`), `search/r${id}/seg-1.seg`, `ci/r${id}/logs/1`, `tmp/imports/r${id}/u`];
    const theirs = [packKey(`r${keepId}/1-test.pack`), `search/r${keepId}/seg-1.seg`];
    for (const k of [...mine, ...theirs]) await R2.put(k, "x");
    expect((await call("DELETE", "/api/repos/acc-powner%2Fpacks", undefined, owner.auth)).status).toBe(204);
    // Nothing goes before the grace period: a fetch may still be reading the packs.
    await runDurableObjectAlarm(stub);
    expect(await R2.head(mine[0])).not.toBeNull();
    await runInDurableObject(stub, (_: Repo, state) => state.storage.sql.exec("UPDATE sweeps SET at = 0"));
    for (let i = 0; i < 6; i++) await runInDurableObject(stub, async (_: Repo, state) => { await state.storage.setAlarm(Date.now()); }).then(() => runDurableObjectAlarm(stub));
    for (const k of mine) expect(await R2.head(k), k).toBeNull();
    for (const k of theirs) expect(await R2.head(k), k).not.toBeNull();
    expect(await runInDurableObject(stub, (_: Repo, state) => state.storage.sql.exec("SELECT 1 FROM sweeps").toArray().length)).toBe(0);
  });

  it("in a fork network, releases the deleted repository's packs to the ledger: what a fork borrows stays", async () => {
    const owner = await user("acc-nowner");
    expect((await call("POST", "/api/repos", { owner: "acc-nowner", name: "root" }, owner.auth)).status).toBe(201);
    const stub = repoStub(env as never, "acc-nowner/root");
    const id = (await stub.policy(null))!.id;
    const R2 = (env as unknown as { PACKS: R2Bucket }).PACKS;
    const shared = `r${id}/1-shared.pack`;
    const own = `r${id}/2-own.pack`;
    for (const k of [shared, own]) {
      await R2.put(packKey(k), "x");
      await stub.addPack(k, 1, 1, 0, "acc-nowner");
    }
    const REPO = (env as unknown as { REPO: DurableObjectNamespace<Repo> }).REPO;
    const ledger = REPO.get(REPO.idFromName(ledgerName("net-1")));
    await runInDurableObject(stub, (inst: Repo) => (inst as unknown as { setMeta(k: string, v: string): void }).setMeta("network", "net-1"));
    await ledger.borrowPacks(`r${id}`, "rfork", [shared]);
    expect((await call("DELETE", "/api/repos/acc-nowner%2Froot", undefined, owner.auth)).status).toBe(204);
    await runInDurableObject(stub, (_: Repo, state) => {
      state.storage.sql.exec("UPDATE sweeps SET at = 0");
      state.storage.sql.exec("UPDATE pack_releases SET at = 0");
    });
    for (let i = 0; i < 6; i++) await runInDurableObject(stub, async (_: Repo, state) => { await state.storage.setAlarm(Date.now()); }).then(() => runDurableObjectAlarm(stub));
    expect(await R2.head(packKey(own))).toBeNull();
    expect(await R2.head(packKey(shared)), "the fork still holds it").not.toBeNull();
    await ledger.releasePacks("rfork", [shared]);
    expect(await R2.head(packKey(shared))).toBeNull();
  });

  it("refuses to delete acceptance repositories", async () => {
    const r = await call("POST", "/acceptance/repos", { name: "acc-keep", writers: [], readers: [] });
    expect(r.status).toBe(201);
    expect((await call("DELETE", "/api/repos/acc-keep")).status).toBe(422);
  });
});
