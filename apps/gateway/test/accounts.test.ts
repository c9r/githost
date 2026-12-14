// Accounts increment 3 (platform): memberships copies, team repository lists, repository
// deletion. Through the API in the Workers runtime (no engine: nothing here reads objects).
import { constructed } from "./construct";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { accountStubByLogin, repoStub } from "../src/env";
import type { Account } from "../src/accounts/account";
import { packKey } from "../src/packstore";
import type { Repo } from "../src/repo";
import { ledgerName } from "../src/forks/store";
import { authorizeAs } from "../src/auth/authorize";
import { parseRepo } from "../src/accounts/names";
import { describe, expect, it } from "vitest";
import { anyNumber } from "./matchers";

const ADMIN = { authorization: "Bearer test-admin" };

async function call<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = ADMIN,
) {
  const res = await SELF.fetch(`http://h${path}`, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  return {
    status: res.status,
    json: (text !== "" ? JSON.parse(text) : null) as T,
  };
}

async function user(login: string) {
  const r = await call<{ token: string }>("POST", "/api/users", { login });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return { login, auth: { authorization: `Bearer ${r.json.token}` } };
}

describe("memberships, team repositories, deletion", () => {
  it("keeps each member's org list in step with the org", async () => {
    const owner = await user("acc-owner");
    const mem = await user("acc-mem");
    expect(
      (await call("POST", "/api/orgs", { login: "acc-org" }, owner.auth))
        .status,
    ).toBe(201);
    expect(
      (await call("GET", "/api/me/orgs", undefined, owner.auth)).json,
    ).toEqual([{ org: "acc-org", role: "owner" }]);
    // Invited (threat review H6): a member once they accept.
    expect(
      (
        await call(
          "PUT",
          "/api/orgs/acc-org/members/acc-mem",
          { role: "member" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    expect(
      (await call("GET", "/api/me/orgs", undefined, mem.auth)).json,
    ).toEqual([]);
    expect(
      (
        await call(
          "PATCH",
          "/api/v3/user/memberships/orgs/acc-org",
          { state: "active" },
          mem.auth,
        )
      ).status,
    ).toBe(200);
    expect(
      (await call("GET", "/api/me/orgs", undefined, mem.auth)).json,
    ).toEqual([{ org: "acc-org", role: "member" }]);
    expect(
      (
        await call(
          "DELETE",
          "/api/orgs/acc-org/members/acc-mem",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(204);
    expect(
      (await call("GET", "/api/me/orgs", undefined, mem.auth)).json,
    ).toEqual([]);
  });

  it("an org's membership, team and base-role changes are events from its Account DO, in GitHub's shapes", async () => {
    const owner = await user("acc-eowner");
    const emem = await user("acc-emem");
    expect(
      (await call("POST", "/api/orgs", { login: "acc-eorg" }, owner.auth))
        .status,
    ).toBe(201);
    expect(
      (
        await call(
          "PUT",
          "/api/orgs/acc-eorg/members/acc-emem",
          { role: "member" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    // Joining is the invitee's own act: its event names them.
    expect(
      (
        await call(
          "PATCH",
          "/api/v3/user/memberships/orgs/acc-eorg",
          { state: "active" },
          emem.auth,
        )
      ).status,
    ).toBe(200);
    // Unchanged: no event.
    expect(
      (
        await call(
          "PUT",
          "/api/orgs/acc-eorg/members/acc-emem",
          { role: "member" },
          owner.auth,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          "POST",
          "/api/orgs/acc-eorg/teams",
          { name: "Ops" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await call(
          "PUT",
          "/api/orgs/acc-eorg/teams/ops/members/acc-emem",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          "PATCH",
          "/api/orgs/acc-eorg",
          { baseRole: "write" },
          owner.auth,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          "DELETE",
          "/api/orgs/acc-eorg/teams/ops/members/acc-emem",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await call(
          "DELETE",
          "/api/orgs/acc-eorg/members/acc-emem",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await call(
          "DELETE",
          "/api/orgs/acc-eorg/teams/ops",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(204);
    const rows = await runInDurableObject(
      await constructed(accountStubByLogin(env, "acc-eorg")),
      (_: Account, state) =>
        state.storage.sql
          .exec<{
            type: string;
            action: string;
            actor: string;
            payload: string;
            sent: number;
          }>(
            "SELECT type, action, actor, payload, sent FROM repo_events ORDER BY seq",
          )
          .toArray()
          .map((r) => ({
            ...r,
            actor: (JSON.parse(r.actor) as { login: string }).login,
            payload: JSON.parse(r.payload) as unknown,
          })),
    );
    const team = { id: anyNumber, slug: "ops", name: "Ops" };
    const m = (login: string, role: string) => ({
      membership: { user: { login }, role, state: "active" },
    });
    expect(
      rows.map(({ type, action, payload }) => ({ type, action, payload })),
    ).toEqual([
      {
        type: "account",
        action: "created",
        payload: {
          account: {
            id: anyNumber,
            login: "acc-eorg",
            type: "Organization",
          },
          site_admin: false,
        },
      },
      {
        type: "organization",
        action: "member_added",
        payload: m("acc-eowner", "admin"),
      },
      {
        type: "organization",
        action: "member_added",
        payload: {
          ...m("acc-emem", "member"),
          inviter: { login: "acc-eowner", id: anyNumber },
        },
      },
      { type: "team", action: "created", payload: { team } },
      {
        type: "membership",
        action: "added",
        payload: { scope: "team", member: { login: "acc-emem" }, team },
      },
      {
        type: "organization",
        action: "edited",
        payload: {
          default_repository_permission: "write",
          changes: { default_repository_permission: { from: "read" } },
        },
      },
      {
        type: "membership",
        action: "removed",
        payload: { scope: "team", member: { login: "acc-emem" }, team },
      },
      {
        type: "organization",
        action: "member_removed",
        payload: m("acc-emem", "member"),
      },
      { type: "team", action: "deleted", payload: { team } },
    ]);
    expect(rows.slice(1).map((r) => r.actor)).toEqual([
      "acc-eowner",
      "acc-emem",
      ...Array<string>(6).fill("acc-eowner"),
    ]);
    expect(rows.every((r) => r.sent === 1)).toBe(true);
    expect(rows[0]).toMatchObject({ actor: "admin", sent: 1 });
  });

  it("lists a team's repositories, and refuses grants to a team that doesn't exist", async () => {
    const owner = await user("acc-towner");
    await call("POST", "/api/orgs", { login: "acc-torg" }, owner.auth);
    expect(
      (
        await call(
          "POST",
          "/api/repos",
          { owner: "acc-torg", name: "svc" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await call(
          "POST",
          "/api/orgs/acc-torg/teams",
          { name: "Core" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await call(
          "PUT",
          "/api/repos/acc-torg%2Fsvc/teams/nope",
          { role: "write" },
          owner.auth,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          "PUT",
          "/api/repos/acc-torg%2Fsvc/teams/core",
          { role: "write" },
          owner.auth,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          "GET",
          "/api/orgs/acc-torg/teams/core/repos",
          undefined,
          owner.auth,
        )
      ).json,
    ).toEqual([{ repo: "acc-torg/svc", role: "write" }]);
    expect(
      (
        await call(
          "DELETE",
          "/api/repos/acc-torg%2Fsvc/teams/core",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await call(
          "GET",
          "/api/orgs/acc-torg/teams/core/repos",
          undefined,
          owner.auth,
        )
      ).json,
    ).toEqual([]);
  });

  it("a team deleted and made again under its slug doesn't inherit the old team's repository grants", async () => {
    const owner = await user("acc-rowner");
    const m1 = await user("acc-rm1");
    const m2 = await user("acc-rm2");
    expect(
      (
        await call(
          "POST",
          "/api/orgs",
          { login: "acc-rorg", baseRole: "none" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    for (const m of [m1, m2]) {
      expect(
        (
          await call(
            "PUT",
            `/api/orgs/acc-rorg/members/${m.login}`,
            { role: "member" },
            owner.auth,
          )
        ).status,
      ).toBe(201);
      expect(
        (
          await call(
            "PATCH",
            "/api/v3/user/memberships/orgs/acc-rorg",
            { state: "active" },
            m.auth,
          )
        ).status,
      ).toBe(200);
    }
    expect(
      (
        await call(
          "POST",
          "/api/repos",
          { owner: "acc-rorg", name: "vault" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await call(
          "POST",
          "/api/orgs/acc-rorg/teams",
          { name: "devs" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await call(
          "PUT",
          "/api/orgs/acc-rorg/teams/devs/members/acc-rm1",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          "PUT",
          "/api/repos/acc-rorg%2Fvault/teams/devs",
          { role: "write" },
          owner.auth,
        )
      ).status,
    ).toBe(200);
    expect(
      (await call("GET", "/api/repos/acc-rorg%2Fvault", undefined, m1.auth))
        .status,
    ).toBe(200);
    expect(
      (await call("GET", "/api/repos/acc-rorg%2Fvault", undefined, m2.auth))
        .status,
    ).toBe(404);
    // Delete the team; the Repo DO keeps its grant row for the slug.
    expect(
      (
        await call(
          "DELETE",
          "/api/orgs/acc-rorg/teams/devs",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(204);
    // Membership changes reach a repository within its owner-facts minute (repo.ts access()).
    await runInDurableObject(
      await constructed(repoStub(env, "acc-rorg/vault")),
      (r: Repo) => {
        for (const f of r["facts"].values()) f.at = 0;
      },
    );
    expect(
      (await call("GET", "/api/repos/acc-rorg%2Fvault", undefined, m1.auth))
        .status,
    ).toBe(404);
    // A new team under the same slug, with a new member: no access from the old grant.
    expect(
      (
        await call(
          "POST",
          "/api/orgs/acc-rorg/teams",
          { name: "devs" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await call(
          "PUT",
          "/api/orgs/acc-rorg/teams/devs/members/acc-rm2",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(200);
    expect(
      (await call("GET", "/api/repos/acc-rorg%2Fvault", undefined, m2.auth))
        .status,
    ).toBe(404);
    expect(
      (
        await call(
          "GET",
          "/api/orgs/acc-rorg/teams/devs/repos",
          undefined,
          owner.auth,
        )
      ).json,
    ).toEqual([]);
    // Granting the new team works as usual.
    expect(
      (
        await call(
          "PUT",
          "/api/repos/acc-rorg%2Fvault/teams/devs",
          { role: "read" },
          owner.auth,
        )
      ).status,
    ).toBe(200);
    expect(
      (await call("GET", "/api/repos/acc-rorg%2Fvault", undefined, m2.auth))
        .status,
    ).toBe(200);
  });

  it("deletes a repository: 404 at once, its name free, and a new one of that name starts empty", async () => {
    const owner = await user("acc-downer");
    const other = await user("acc-dother");
    expect(
      (
        await call(
          "POST",
          "/api/repos",
          { owner: "acc-downer", name: "gone" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    // Invited, and accepting (threat review H6).
    const inv = await call<{ invitation: { id: number } }>(
      "PUT",
      "/api/repos/acc-downer%2Fgone/grants/acc-dother",
      { role: "write" },
      owner.auth,
    );
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    expect(
      (
        await call(
          "PATCH",
          `/api/v3/user/repository_invitations/${inv.json.invitation.id}`,
          undefined,
          other.auth,
        )
      ).status,
    ).toBe(204);
    expect(
      (await call("GET", "/api/repos/acc-downer%2Fgone", undefined, other.auth))
        .status,
    ).toBe(200);
    expect(
      (
        await call(
          "DELETE",
          "/api/repos/acc-downer%2Fgone",
          undefined,
          other.auth,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          "DELETE",
          "/api/repos/acc-downer%2Fgone",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(204);
    expect(
      (await call("GET", "/api/repos/acc-downer%2Fgone", undefined, owner.auth))
        .status,
    ).toBe(404);
    expect(
      (
        await call(
          "DELETE",
          "/api/repos/acc-downer%2Fgone",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(404);
    const again = await call(
      "POST",
      "/api/repos",
      { owner: "acc-downer", name: "gone" },
      owner.auth,
    );
    expect(again.status, JSON.stringify(again.json)).toBe(201);
    const got = await call<{ grants: { name: string }[] }>(
      "GET",
      "/api/repos/acc-downer%2Fgone",
      undefined,
      owner.auth,
    );
    expect(got.status).toBe(200);
    expect(got.json.grants.map((g) => g.name)).not.toContain("acc-dother");
    expect(
      (await call("GET", "/api/repos/acc-downer%2Fgone", undefined, other.auth))
        .status,
    ).toBe(404);
    expect(
      (
        await call(
          "GET",
          "/api/repos/acc-downer%2Fgone/refs",
          undefined,
          owner.auth,
        )
      ).json,
    ).toEqual([]);
  });

  it("sends repository/deleted before the wipe, and a recreated repository continues the event seqs", async () => {
    const owner = await user("acc-sowner");
    expect(
      (
        await call(
          "POST",
          "/api/repos",
          { owner: "acc-sowner", name: "seq" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    const stub = await constructed(repoStub(env, "acc-sowner/seq"));
    const events = () =>
      runInDurableObject(stub, (_: Repo, state) =>
        state.storage.sql
          .exec<{
            seq: number;
            type: string;
            action: string | null;
            sent: number;
          }>("SELECT seq, type, action, sent FROM repo_events ORDER BY seq")
          .toArray(),
      );
    const before = await events();
    expect(before.length).toBeGreaterThan(0);
    const lastEvent = before.at(-1);
    if (lastEvent === undefined)
      throw new Error("no repo_events before the delete");
    const last = lastEvent.seq;
    expect(
      (
        await call(
          "DELETE",
          "/api/repos/acc-sowner%2Fseq",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(204);
    // The deleted event went out (sent) before deleteAll; only the seq marker remains.
    const wiped = await events();
    expect(wiped).toEqual([
      { seq: last + 1, type: "githost.wiped", action: null, sent: 1 },
    ]);
    expect(
      (
        await call(
          "POST",
          "/api/repos",
          { owner: "acc-sowner", name: "seq" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    const after = (await events()).filter((e) => e.type !== "githost.wiped");
    const [created] = after;
    if (created === undefined)
      throw new Error("no event after re-creating the repository");
    expect(created).toMatchObject({ type: "repository", action: "created" });
    expect(created.seq).toBeGreaterThan(last + 1);
  });

  it("sweeps a deleted repository's R2 objects under its id, after the grace period", async () => {
    const owner = await user("acc-powner");
    expect(
      (
        await call(
          "POST",
          "/api/repos",
          { owner: "acc-powner", name: "packs" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await call(
          "POST",
          "/api/repos",
          { owner: "acc-powner", name: "keep" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    const stub = await constructed(repoStub(env, "acc-powner/packs"));
    const id = (await stub.policy(null))!.id;
    const keepId = (await (
      await constructed(repoStub(env, "acc-powner/keep"))
    ).policy(null))!.id;
    const R2 = env.packs;
    const mine: readonly [string, ...string[]] = [
      packKey(`r${id}/1-test.pack`),
      `search/r${id}/seg-1.seg`,
      `ci/r${id}/logs/1`,
      `ci/live/r${id}/3/1`,
      `tmp/imports/r${id}/u`,
    ];
    const theirs = [
      packKey(`r${keepId}/1-test.pack`),
      `search/r${keepId}/seg-1.seg`,
    ];
    for (const k of [...mine, ...theirs]) await R2.put(k, "x");
    expect(
      (
        await call(
          "DELETE",
          "/api/repos/acc-powner%2Fpacks",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(204);
    // Nothing goes before the grace period: a fetch may still be reading the packs.
    await runDurableObjectAlarm(stub);
    expect(await R2.head(mine[0])).not.toBeNull();
    await runInDurableObject(stub, (_: Repo, state) =>
      state.storage.sql.exec("UPDATE sweeps SET at = 0"),
    );
    for (let i = 0; i < 6; i++)
      await runInDurableObject(stub, async (_: Repo, state) => {
        await state.storage.setAlarm(Date.now());
      }).then(() => runDurableObjectAlarm(stub));
    for (const k of mine) expect(await R2.head(k), k).toBeNull();
    for (const k of theirs) expect(await R2.head(k), k).not.toBeNull();
    expect(
      await runInDurableObject(
        stub,
        (_: Repo, state) =>
          state.storage.sql.exec("SELECT 1 FROM sweeps").toArray().length,
      ),
    ).toBe(0);
  });

  it("in a fork network, releases the deleted repository's packs to the ledger: what a fork borrows stays", async () => {
    const owner = await user("acc-nowner");
    expect(
      (
        await call(
          "POST",
          "/api/repos",
          { owner: "acc-nowner", name: "root" },
          owner.auth,
        )
      ).status,
    ).toBe(201);
    const stub = await constructed(repoStub(env, "acc-nowner/root"));
    const id = (await stub.policy(null))!.id;
    const R2 = env.packs;
    const shared = `r${id}/1-shared.pack`;
    const own = `r${id}/2-own.pack`;
    for (const k of [shared, own]) {
      await R2.put(packKey(k), "x");
      await stub.addPack(k, 1, 1, 0, "acc-nowner");
    }
    const REPO = env.REPO;
    const ledger = REPO.get(REPO.idFromName(ledgerName("net-1")));
    await runInDurableObject(stub, (inst: Repo) =>
      inst["setMeta"]("network", "net-1"),
    );
    await ledger.borrowPacks(`r${id}`, "rfork", [shared]);
    expect(
      (
        await call(
          "DELETE",
          "/api/repos/acc-nowner%2Froot",
          undefined,
          owner.auth,
        )
      ).status,
    ).toBe(204);
    await runInDurableObject(stub, (_: Repo, state) => {
      state.storage.sql.exec("UPDATE sweeps SET at = 0");
      state.storage.sql.exec("UPDATE pack_releases SET at = 0");
    });
    for (let i = 0; i < 6; i++)
      await runInDurableObject(stub, async (_: Repo, state) => {
        await state.storage.setAlarm(Date.now());
      }).then(() => runDurableObjectAlarm(stub));
    expect(await R2.head(packKey(own))).toBeNull();
    expect(
      await R2.head(packKey(shared)),
      "the fork still holds it",
    ).not.toBeNull();
    await ledger.releasePacks("rfork", [shared]);
    expect(await R2.head(packKey(shared))).toBeNull();
  });

  it("refuses to delete acceptance repositories", async () => {
    const r = await call("POST", "/acceptance/repos", {
      name: "acc-keep",
      writers: [],
      readers: [],
    });
    expect(r.status).toBe(201);
    expect((await call("DELETE", "/api/repos/acc-keep")).status).toBe(422);
  });
});

describe("authorizeAs (auto-merge acting for its enabler, no request)", () => {
  it("grants the account recorded by id; the same login under another id is anonymous", async () => {
    await user("aas-owner");
    const writer = await user("aas-writer");
    expect(
      (await call("POST", "/api/repos", { owner: "aas-owner", name: "am" }))
        .status,
    ).toBe(201);
    // Invited, and accepting (threat review H6).
    const inv = await call<{ invitation: { id: number } }>(
      "PUT",
      "/api/repos/aas-owner%2Fam/grants/aas-writer",
      { role: "write" },
    );
    expect(inv.status, JSON.stringify(inv.json)).toBe(201);
    expect(
      (
        await call(
          "PATCH",
          `/api/v3/user/repository_invitations/${inv.json.invitation.id}`,
          undefined,
          writer.auth,
        )
      ).status,
    ).toBe(204);
    const rn = parseRepo("aas-owner/am")!;
    const id = (await (
      await constructed(accountStubByLogin(env, "aas-writer"))
    ).profile())!.id;
    const as = (who: { login: string; id: number | null }) =>
      authorizeAs(env, who, rn);
    expect(
      (await as({ login: "aas-writer", id })).can(
        "pulls:merge",
        "refs/heads/main",
      ).ok,
    ).toBe(true);
    // A login re-registered since (another account id) inherits nothing.
    expect(
      (await as({ login: "aas-writer", id: id + 1000 })).can(
        "pulls:merge",
        "refs/heads/main",
      ).ok,
    ).toBe(false);
    expect(
      (await as({ login: "aas-writer", id: null })).can(
        "pulls:merge",
        "refs/heads/main",
      ).ok,
    ).toBe(false);
    expect(
      (await as({ login: "aas-nobody", id: 1 })).can(
        "pulls:merge",
        "refs/heads/main",
      ).ok,
    ).toBe(false);
    expect(
      (await as({ login: "admin", id: null })).can(
        "pulls:merge",
        "refs/heads/main",
      ).ok,
    ).toBe(true);
  });
});
