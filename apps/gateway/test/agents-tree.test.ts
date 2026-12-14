// V2-1 (program projects/platform/notebooks/agents-tree.md): agents make agents, each within its
// creator's grant (422 naming the excess); roles narrow at request time to the lowest along the
// chain, and say so; the chain shows on the agent, in the collaborators list and in the author
// rule; a person's agent from before V2 gets its person as chain, walks what that narrowed, and
// its person hears once. The program's own four-level tree and the team case.
import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { assert, describe, expect, it } from "vitest";
import { anyNumber, anyString } from "./matchers";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const as = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});
type H = Record<string, string>;
type J = Record<string, unknown>;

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
  let json: unknown = null;
  try {
    json = text !== "" ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: r.status, json: json as J & J[] };
}
const ok = async (
  method: string,
  path: string,
  body?: unknown,
  headers?: H,
) => {
  const r = await call(method, path, body, headers);
  expect(
    r.status,
    `${method} ${path}: ${r.status} ${JSON.stringify(r.json)}`,
  ).toBeLessThan(300);
  return r.json;
};
const user = async (login: string) =>
  as(String((await ok("POST", "/api/users", { login })).token));
/** A full-access token for an agent (the administrator's rotation, as an operator hands one over). */
const tokenFor = async (agent: string) =>
  as(
    String(
      (await ok("POST", `/api/principals/${encodeURIComponent(agent)}/token`))
        .token,
    ),
  );
/** A direct grant, accepted at once (an agent's by its owner, a person's by themselves). */
async function grant(
  repo: string,
  login: string,
  permission: string,
  by: H,
  acceptor: H,
) {
  // An invitation (with an id) when the grantee has to accept; nothing when it's applied at once.
  const r: unknown = await ok(
    "PUT",
    `/api/v3/repos/${repo}/collaborators/${encodeURIComponent(login)}`,
    { permission },
    by,
  );
  if (
    typeof r === "object" &&
    r !== null &&
    "id" in r &&
    typeof r.id === "number"
  )
    await ok(
      "PATCH",
      `/api/v3/users/${encodeURIComponent(login)}/repository_invitations/${r.id}`,
      undefined,
      acceptor,
    );
}
/** Whether `who` may write `repo`: deleting a ref that isn't there is refused (403) before it's looked for. */
const writeProbe = (repo: string, who: H) =>
  call(
    "DELETE",
    `/api/v3/repos/${repo}/git/refs/heads/no-such-branch`,
    undefined,
    who,
  );
const e = env;
async function until<T>(
  f: () => Promise<T>,
  done: (v: T) => boolean,
  what: string,
): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await f();
    if (done(v)) return v;
    if (Date.now() - t0 > 15_000) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("the four-level tree", () => {
  it("each agent makes the next within its grant; roles narrow to the lowest along the chain, and say why", async () => {
    const ines = await user("tr-ines");
    await ok(
      "POST",
      "/api/repos",
      { owner: "tr-ines", name: "app", visibility: "private" },
      ines,
    );
    await ok(
      "POST",
      "/api/repos",
      { owner: "tr-ines", name: "docs", visibility: "private" },
      ines,
    );

    // Level 2: a person's agent; no grant needed (it does at most what tr-ines can).
    const lead = (await ok(
      "POST",
      "/api/v3/user/agents",
      { login: "tr-lead" },
      ines,
    )) as J;
    expect(lead.creator).toBe("tr-ines");
    expect(lead.chain).toEqual([
      { login: "tr-ines", id: anyNumber, type: "User" },
    ]);
    const leadT = await tokenFor("tr-ines/tr-lead");

    // Level 3: an agent's agent must be given a grant…
    const none = await call(
      "POST",
      "/api/v3/user/agents",
      { login: "tr-plat" },
      leadT,
    );
    expect(none.status).toBe(422);
    const plat = (await ok(
      "POST",
      "/api/v3/user/agents",
      {
        login: "tr-plat",
        grant: {
          permissions: { contents: "write", metadata: "read" },
          repositories: ["tr-ines/app"],
        },
      },
      leadT,
    )) as J;
    expect(plat.agent_owner).toEqual({ login: "tr-ines", type: "User" });
    expect((plat.chain as J[]).map((l) => l.login)).toEqual([
      "tr-ines/tr-lead",
      "tr-ines",
    ]);
    const platT = await tokenFor("tr-ines/tr-plat");

    // Level 4: …within its creator's, or 422 naming the excess.
    const wider = await call(
      "POST",
      "/api/v3/user/agents",
      {
        login: "tr-d1",
        grant: {
          permissions: { contents: "write", metadata: "read" },
          repositories: ["tr-ines/app", "tr-ines/docs"],
        },
      },
      platT,
    );
    expect(wider.status).toBe(422);
    expect(JSON.stringify(wider.json)).toContain("tr-ines/docs");
    const more = await call(
      "POST",
      "/api/v3/user/agents",
      {
        login: "tr-d1",
        grant: {
          permissions: { contents: "write", issues: "write", metadata: "read" },
          repositories: ["tr-ines/app"],
        },
      },
      platT,
    );
    expect(more.status).toBe(422);
    expect(JSON.stringify(more.json)).toContain("issues");
    const d1 = (await ok(
      "POST",
      "/api/v3/user/agents",
      {
        login: "tr-d1",
        grant: {
          permissions: { contents: "read", metadata: "read" },
          repositories: ["tr-ines/app"],
        },
      },
      platT,
    )) as J;
    expect((d1.chain as J[]).map((l) => l.login)).toEqual([
      "tr-ines/tr-plat",
      "tr-ines/tr-lead",
      "tr-ines",
    ]);
    expect((d1.grant as J).repositories).toEqual(["tr-ines/app"]);
    const d1T = await tokenFor("tr-ines/tr-d1");

    // Each holds its own write; tr-ines owns the repository.
    for (const a of ["tr-ines/tr-lead", "tr-ines/tr-plat", "tr-ines/tr-d1"])
      await grant("tr-ines/app", a, "push", ines, ines);
    expect((await writeProbe("tr-ines/app", platT)).status).not.toBe(403);
    // tr-d1's grant is read: its write is refused by the grant, saying so.
    const byGrant = await writeProbe("tr-ines/app", d1T);
    expect(byGrant.status).toBe(403);
    expect(JSON.stringify(byGrant.json)).toContain("grant");
    // Outside its grant's repositories: not there.
    await grant("tr-ines/docs", "tr-ines/tr-d1", "pull", ines, ines);
    const outside = await call(
      "GET",
      "/api/v3/repos/tr-ines/docs",
      undefined,
      d1T,
    );
    expect(outside.status, JSON.stringify(outside.json)).toBe(404);

    // tr-lead drops to read: tr-plat, below it, now writes no more, and the refusal names tr-lead.
    await grant("tr-ines/app", "tr-ines/tr-lead", "pull", ines, ines);
    const capped = await writeProbe("tr-ines/app", platT);
    expect(capped.status).toBe(403);
    expect(JSON.stringify(capped.json)).toContain(
      "limited to what tr-ines/tr-lead can do",
    );
    expect(
      (await call("GET", "/api/v3/repos/tr-ines/app", undefined, platT)).status,
    ).toBe(200);
    // The permission API reports the role can() acts on, and by whom it's limited.
    const perm = (await ok(
      "GET",
      "/api/v3/repos/tr-ines/app/collaborators/tr-ines%2Ftr-plat/permission",
      undefined,
      ines,
    )) as J;
    expect([perm.role_name, perm.permission, perm.limited_by]).toEqual([
      "read",
      "read",
      { login: "tr-ines/tr-lead", role_name: "read" },
    ]);
    expect(
      (
        (await ok(
          "GET",
          "/api/v3/repos/tr-ines/app/collaborators/tr-ines%2Ftr-lead/permission",
          undefined,
          ines,
        )) as J
      ).limited_by,
    ).toBeNull();

    // The collaborators list says the same, by the lowest link.
    const people = await until(
      async () =>
        (await ok(
          "GET",
          "/api/v3/repos/tr-ines/app/collaborators?affiliation=all",
          undefined,
          ines,
        )) as J[],
      (ps) => ps.some((p) => p.login === "tr-ines"),
      "the owner listed",
    );
    const row = (l: string) => people.find((p) => p.login === l)!;
    expect(row("tr-ines/tr-plat").role_name).toBe("write");
    expect(row("tr-ines/tr-plat").limited_by).toEqual({
      login: "tr-ines/tr-lead",
      role_name: "read",
    });
    expect(row("tr-ines/tr-lead").limited_by).toBeNull();
    expect(row("tr-ines").limited_by).toBeUndefined();

    // Its page: creator and chain for anyone; grant only for those near it.
    const seen = (await ok(
      "GET",
      "/api/v3/users/tr-ines%2Ftr-d1",
      undefined,
      ines,
    )) as J;
    expect((seen.creator as J).login).toBe("tr-ines/tr-plat");
    expect((seen.grant as J).permissions).toEqual({
      contents: "read",
      metadata: "read",
    });
    const stranger = await user("tr-stranger");
    const far = (await ok(
      "GET",
      "/api/v3/users/tr-ines%2Ftr-d1",
      undefined,
      stranger,
    )) as J;
    expect((far.chain as J[]).length).toBe(3);
    expect("grant" in far).toBe(false);
  });

  it("an agent can't approve its chain's change: the author rule goes by chain", async () => {
    const ines = await user("tr-ana");
    await ok(
      "POST",
      "/api/repos",
      { owner: "tr-ana", name: "rv", visibility: "private" },
      ines,
    );
    await ok("POST", "/api/v3/user/agents", { login: "tr-ana-lead" }, ines);
    const leadT = await tokenFor("tr-ana/tr-ana-lead");
    await ok(
      "POST",
      "/api/v3/user/agents",
      {
        login: "tr-ana-rev",
        grant: {
          permissions: {
            pull_requests: "write",
            contents: "read",
            metadata: "read",
          },
          repositories: "all",
        },
      },
      leadT,
    );
    for (const a of ["tr-ana/tr-ana-lead", "tr-ana/tr-ana-rev"])
      await grant("tr-ana/rv", a, "push", ines, ines);
    // The rule itself, as the gate and every review path apply it.
    const { isAuthorish } = await import("../src/auth/can");
    const rev = (await ok(
      "GET",
      "/api/v3/users/tr-ana%2Ftr-ana-rev",
      undefined,
      ines,
    )) as J;
    const ids = (rev.chain as J[]).map((l) => l.id as number);
    const lead = (await ok(
      "GET",
      "/api/v3/users/tr-ana%2Ftr-ana-lead",
      undefined,
      ines,
    )) as J;
    const [, ownerId] = ids;
    assert(ownerId !== undefined, "tr-ana-rev's chain has no second link");
    const who = {
      id: rev.id as number,
      login: "tr-ana/tr-ana-rev",
      type: "Bot" as const,
      owner: "tr-ana",
      ownerId,
      chainIds: ids,
    };
    expect(
      isAuthorish(who, { login: "tr-ana/tr-ana-lead", id: lead.id as number }),
    ).toBe(true);
    expect(isAuthorish(who, { login: "tr-ana", id: ownerId })).toBe(true);
    expect(
      isAuthorish(
        { ...who, chainIds: [], owner: null, ownerId: null },
        { login: "tr-ana/tr-ana-lead", id: lead.id as number },
      ),
    ).toBe(false);
  });
});

describe("the team case", () => {
  it("two people in one org, each with an agent, and one org-shared agent: each narrows to its creator", async () => {
    const owner = await user("tc-own");
    const p = await user("tc-p");
    const q = await user("tc-q");
    await ok("POST", "/api/orgs", { login: "tc-org" }, owner);
    for (const [login, auth] of [
      ["tc-p", p],
      ["tc-q", q],
    ] as const) {
      await ok(
        "PUT",
        `/api/orgs/tc-org/members/${login}`,
        { role: "member" },
        owner,
      );
      await ok(
        "PATCH",
        "/api/v3/user/memberships/orgs/tc-org",
        { state: "active" },
        auth,
      );
    }
    await ok(
      "POST",
      "/api/repos",
      { owner: "tc-org", name: "app", visibility: "private" },
      owner,
    );
    await grant("tc-org/app", "tc-p", "push", owner, p);
    await grant("tc-org/app", "tc-q", "pull", owner, q);

    await ok("POST", "/api/v3/user/agents", { login: "tc-p-bot" }, p);
    await ok("POST", "/api/v3/user/agents", { login: "tc-q-bot" }, q);
    const shared = (await ok(
      "POST",
      "/api/v3/orgs/tc-org/agents",
      { login: "tc-builder" },
      owner,
    )) as J;
    expect(shared.agent_owner).toEqual({
      login: "tc-org",
      type: "Organization",
    });
    expect((shared.chain as J[]).map((l) => l.login)).toEqual(["tc-own"]);
    // P's shared agent: made by P as an org owner would be; here P asks the owner's org route, so make P an owner for it.
    await ok("PUT", "/api/orgs/tc-org/members/tc-p", { role: "owner" }, owner);
    const pShared = (await ok(
      "POST",
      "/api/v3/orgs/tc-org/agents",
      { login: "tc-o-builder" },
      p,
    )) as J;
    expect((pShared.chain as J[]).map((l) => l.login)).toEqual(["tc-p"]);
    await ok("PUT", "/api/orgs/tc-org/members/tc-p", { role: "member" }, owner);
    await grant("tc-org/app", "tc-p", "push", owner, p);

    for (const [a, by] of [
      ["tc-p/tc-p-bot", p],
      ["tc-q/tc-q-bot", q],
      ["tc-org/tc-o-builder", owner],
    ] as const)
      await grant("tc-org/app", a, "admin", owner, by);
    const qT = await tokenFor("tc-q/tc-q-bot");
    const pT = await tokenFor("tc-p/tc-p-bot");
    const oT = await tokenFor("tc-org/tc-o-builder");
    // q-bot reads (Q's role), p-bot and the shared agent write (P's), none administers.
    expect((await writeProbe("tc-org/app", qT)).status).toBe(403);
    expect(
      (await call("GET", "/api/v3/repos/tc-org/app", undefined, qT)).status,
    ).toBe(200);
    expect((await writeProbe("tc-org/app", pT)).status).not.toBe(403);
    expect((await writeProbe("tc-org/app", oT)).status).not.toBe(403);
    const admin = await call(
      "PATCH",
      "/api/v3/repos/tc-org/app",
      { description: "x" },
      oT,
    );
    expect(admin.status).toBe(403);
    expect(JSON.stringify(admin.json)).toContain("limited to what tc-p can do");

    const people = (await ok(
      "GET",
      "/api/v3/repos/tc-org/app/collaborators?affiliation=all",
      undefined,
      owner,
    )) as J[];
    const row = (l: string) => people.find((x) => x.login === l)!;
    expect(row("tc-q/tc-q-bot").limited_by).toEqual({
      login: "tc-q",
      role_name: "read",
    });
    expect(row("tc-p/tc-p-bot").limited_by).toEqual({
      login: "tc-p",
      role_name: "write",
    });
    expect(row("tc-org/tc-o-builder").limited_by).toEqual({
      login: "tc-p",
      role_name: "write",
    });
  });
});

describe("a person's agent from before V2", () => {
  it("gets its person as chain, walks what that narrowed, and its person hears once", async () => {
    const pat = await user("tw-pat");
    const zed = await user("tw-zed");
    await ok("POST", "/api/v3/user/agents", { login: "tw-bot" }, pat);
    const stub = e.ACCOUNT.get(e.ACCOUNT.idFromName("tw-pat/tw-bot"));
    // As an agent made before V2: a root, nothing walked.
    await runInDurableObject(stub, (_i, state: DurableObjectState) =>
      state.storage.sql.exec(
        "UPDATE account SET creator_id = NULL, creator_login = NULL, chain = NULL, narrow_state = NULL",
      ),
    );
    await ok(
      "POST",
      "/api/repos",
      { owner: "tw-zed", name: "lib", visibility: "private" },
      zed,
    );
    await grant("tw-zed/lib", "tw-pat/tw-bot", "push", zed, pat);
    await grant("tw-zed/lib", "tw-pat", "pull", zed, pat);
    const botT = await tokenFor("tw-pat/tw-bot");
    // A root: its own write.
    expect((await writeProbe("tw-zed/lib", botT)).status).not.toBe(403);

    // Its home tenant lists it there once the grant's event arrives (the walk reads that list).
    await until(
      async () =>
        ((await ok("GET", "/api/v3/user/repos", undefined, botT)) as J[]).map(
          (r) => r.full_name,
        ),
      (n) => n.includes("tw-zed/lib"),
      "tw-bot's repositories list tw-zed/lib",
    );
    // Any alarm of its own (an invitation's, a grant's) runs pending work, so under load the walk
    // may already have run while the tenant didn't list tw-zed/lib yet, found nothing and finished.
    // Before V2 again, now that the list has it: the walk below is the one that counts.
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE account SET creator_id = NULL, creator_login = NULL, chain = NULL, narrow_state = NULL, narrow_after = NULL",
      );
      state.storage.sql.exec("DELETE FROM narrowed");
    });
    await runDurableObjectAlarm(stub);
    const after = (await ok(
      "GET",
      "/api/v3/users/tw-pat%2Ftw-bot",
      undefined,
      pat,
    )) as J;
    expect((after.chain as J[]).map((l) => l.login)).toEqual(["tw-pat"]);
    expect(after.narrowed).toEqual([
      {
        repository: "tw-zed/lib",
        was: "write",
        now: "read",
        limited_by: "tw-pat",
        at: anyString,
      },
    ]);
    const capped = await writeProbe("tw-zed/lib", botT);
    expect(capped.status).toBe(403);
    expect(JSON.stringify(capped.json)).toContain(
      "limited to what tw-pat can do",
    );
    const state = await runInDurableObject(
      stub,
      (_i, s: DurableObjectState) =>
        s.storage.sql
          .exec<{ n: string }>("SELECT narrow_state AS n FROM account")
          .one().n,
    );
    expect(state).toBe("done");
  });
});

describe("a restore fails closed (accounts format 2, scripts/backup.ts)", () => {
  const restored = (name: string, owner: string, restore: unknown) =>
    ok("POST", "/api/principals", {
      name,
      kind: "agent",
      owner,
      token: false,
      restore,
    });
  const canRead = async (agent: string, repo: string) =>
    (
      await call(
        "GET",
        `/api/v3/repos/${repo}`,
        undefined,
        await tokenFor(agent),
      )
    ).status;

  it("an agent whose creator doesn't resolve comes back with no access, and says so", async () => {
    const own = await user("rs-own");
    await ok(
      "POST",
      "/api/repos",
      { owner: "rs-own", name: "r", visibility: "private" },
      own,
    );
    const r = (await restored("rs-lost", "rs-own", {
      creator: "rs-nobody",
      grant: null,
    })) as J;
    expect(r.restore).toEqual({ creator: "unresolved", grant: "empty" });
    await grant("rs-own/r", "rs-lost", "push", own, own);
    expect(await canRead("rs-lost", "rs-own/r")).toBe(404);
    const g = (await ok("GET", "/api/v3/users/rs-lost", undefined, own)) as J;
    expect(g.grant).toEqual({
      permissions: {},
      repositories: [],
      refs: null,
      paths: null,
      expires_at: null,
    });
    expect((g.chain as J[]).map((l) => l.login)).toEqual(["rs-own"]);
  });

  it("an org's agent a format-1 backup can't place comes back with no access", async () => {
    const own = await user("rs-oo");
    await ok("POST", "/api/orgs", { login: "rs-org" }, own);
    const r = (await restored("rs-obot", "rs-org", {
      creator: null,
      grant: "empty",
    })) as J;
    expect(r.restore).toEqual({ creator: "none", grant: "empty" });
    expect(
      ((await ok("GET", "/api/v3/users/rs-obot", undefined, ADMIN)) as J).grant,
    ).toMatchObject({ repositories: [] });
  });

  it("a member-made org agent comes back capped by its member; its grant only once its repositories resolve, and within its creator's", async () => {
    const own = await user("rs-mo");
    const mem = await user("rs-mem");
    await ok("POST", "/api/orgs", { login: "rs-morg" }, own);
    await ok(
      "PUT",
      "/api/orgs/rs-morg/members/rs-mem",
      { role: "member" },
      own,
    );
    await ok(
      "PATCH",
      "/api/v3/user/memberships/orgs/rs-morg",
      { state: "active" },
      mem,
    );
    const r = (await restored("rs-mbot", "rs-morg", {
      creator: "rs-mem",
      grant: null,
    })) as J;
    expect(r.restore).toEqual({ creator: "ok", grant: "none" });
    expect(
      ((await ok("GET", "/api/v3/users/rs-mbot", undefined, own)) as J).chain,
    ).toEqual([{ login: "rs-mem", id: anyNumber, type: "User" }]);

    // An agent's agent: its grant waits (empty) until set, which must name repositories that are here…
    await ok(
      "POST",
      "/api/repos",
      { owner: "rs-morg", name: "a", visibility: "private" },
      own,
    );
    const kid = (await restored("rs-mkid", "rs-morg", {
      creator: "rs-mbot",
      grant: "pending",
    })) as J;
    expect(kid.restore).toEqual({ creator: "ok", grant: "pending" });
    const missing = await call("PUT", "/api/admin/accounts/rs-mkid/grant", {
      grant: {
        permissions: { contents: "read", metadata: "read" },
        repositories: ["rs-morg/gone"],
      },
    });
    expect(missing.status).toBe(422);
    expect(
      ((await ok("GET", "/api/v3/users/rs-mkid", undefined, ADMIN)) as J).grant,
    ).toMatchObject({ repositories: [] });
    // …and lie within its creator's (rs-mbot has none: everything its roles allow), then it holds.
    const set = (await ok("PUT", "/api/admin/accounts/rs-mkid/grant", {
      grant: {
        permissions: { contents: "read", metadata: "read" },
        repositories: ["rs-morg/a"],
      },
    })) as J;
    expect((set.grant as J).repositories).toEqual(["rs-morg/a"]);
    // Once set, a grant is set for good: no widening, no removing (narrow by recreating).
    const again = await call("PUT", "/api/admin/accounts/rs-mkid/grant", {
      grant: {
        permissions: { contents: "write", metadata: "read" },
        repositories: ["rs-morg/a"],
      },
    });
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.json)).toContain(
      "its creator makes a new agent",
    );
    expect(
      (
        await call("PUT", "/api/admin/accounts/rs-mbot/grant", {
          grant: {
            permissions: { metadata: "read" },
            repositories: ["rs-morg/a"],
          },
        })
      ).status,
    ).toBe(409);
    expect(
      ((await ok("GET", "/api/v3/users/rs-mkid", undefined, ADMIN)) as J).grant,
    ).toMatchObject({ permissions: { contents: "read", metadata: "read" } });
    // A grant can't be set to none either.
    const sib = (await restored("rs-msib", "rs-morg", {
      creator: "rs-mkid",
      grant: "pending",
    })) as J;
    expect(sib.restore).toEqual({ creator: "ok", grant: "pending" });
    expect(
      (await call("PUT", "/api/admin/accounts/rs-msib/grant", { grant: null }))
        .status,
    ).toBe(422);
    // A narrower creator refuses a wider child grant.
    const wider = await call("PUT", "/api/admin/accounts/rs-msib/grant", {
      grant: {
        permissions: { contents: "write", metadata: "read" },
        repositories: ["rs-morg/a"],
      },
    });
    expect(wider.status).toBe(422);
    expect(JSON.stringify(wider.json)).toContain("contents");
  });
});
