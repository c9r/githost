// An agent that makes a repository is its admin at once, with the real Tenant behind the create: what
// docs/api/accounts.md promises ("creates in its owner's account, the agent its admin"). Each test
// creates or forks through RepoService, then asks the new repository itself on the agent's own seal,
// with nothing drained or waited for between.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import * as MadeRepos from "../src/tenant/reach/made-repos.ts";
import { grantOf } from "../src/tenant/reach/reach-grant.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { handleRepoService } from "../src/service.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const PERSON = 4401;
const ORG = 4402;
const OTHER = 4403;
const AGENT = 2 ** 40 + 4401;
const CHILD = 2 ** 40 + 4402;
const ORG_AGENT = 2 ** 40 + 4403;
const NARROW = 2 ** 40 + 4404;
const LISTED = 2 ** 40 + 4405;
const LISTED_CHILD = 2 ** 40 + 4406;
const ORG_LEAD = 2 ** 40 + 4407;
const ORG_WORKER = 2 ** 40 + 4408;

const WHOLE: Reach.AgentGrant = {
  scopes: { contents: "write", administration: "write" },
  repos: "all",
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: true,
};

function agent(
  id: number,
  owner: number,
  chain: readonly number[],
  grantVersion = 0,
): Principal {
  return {
    kind: "agent",
    id,
    login: "a" + String(id),
    owner,
    chain,
    token: null,
    session: null,
    credential: { kind: "signed-in" },
    grantVersion,
  };
}

const person: Principal = {
  kind: "user",
  id: PERSON,
  login: "maker",
  owner: null,
  chain: [],
  token: null,
  session: null,
  credential: { kind: "signed-in" },
  grantVersion: null,
};
const scout = agent(AGENT, PERSON, [PERSON]);

const sealOf = (who: Principal): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: who });

/** auth's call to a Tenant, which must succeed. */
async function fromAuth(
  tenantId: number,
  path: string,
  purpose: string,
  body: unknown,
): Promise<void> {
  const token = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });
  const res = await env.TenantDomain.getByName("t" + String(tenantId)).fetch(
    "https://tenant.local" + path,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  const text = await res.text();
  if (res.status >= 300) throw new Error(path + ": " + text);
}

/** A call to a Tenant on `who`'s own seal, which must succeed. */
async function asPerson(
  who: Principal,
  tenantId: number,
  method: string,
  path: string,
  body: unknown,
): Promise<unknown> {
  const res = await env.TenantDomain.getByName("t" + String(tenantId)).fetch(
    "https://tenant.local" + path,
    {
      method,
      headers: {
        Authorization: "Bearer " + (await sealOf(who)),
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    },
  );
  const text = await res.text();
  if (res.status >= 300) throw new Error(path + ": " + text);
  return text === "" ? null : JSON.parse(text);
}

const asOwner = (tenantId: number, path: string, body: unknown) =>
  asPerson(person, tenantId, "PUT", path, body);

/** `id` becomes ORG's member: an owner invites, they accept. */
async function joinOrg(id: number): Promise<void> {
  const invited = await asPerson(person, ORG, "POST", "/reach/invitations", {
    kind: "org",
    repoId: null,
    inviteeId: id,
    role: "member",
  });
  await asPerson(
    { ...person, id, login: "other" },
    ORG,
    "POST",
    "/reach/invitations/" +
      String(Reflect.get(Object(invited), "inviteId")) +
      "/accept",
    null,
  );
}

/** An agent as auth's Account stream delivers it at its construction: the account, then its grant. */
function addAgent(
  id: number,
  ownerId: number,
  grant: Reach.AgentGrant | null,
  version = 0,
): Promise<void> {
  const events: Ingest.StreamEvent[] = [
    {
      type: "account/created",
      seq: 1,
      at: 0,
      accountId: id,
      login: "a" + String(id),
      kind: "Bot",
      ownerId,
      name: "",
    },
    {
      type: "account/grant",
      seq: 2,
      at: 0,
      accountId: id,
      version,
      grant,
      stopped: null,
    },
  ];
  return fromAuth(ownerId, "/replication/deliver", "replication", {
    stream: { kind: "account", id },
    events,
  });
}

/** RepoService's `path` on `who`'s create claim, with the Worker's own ports: the real Tenant. */
async function make(
  who: Principal,
  path: "/repos" | "/forks",
  body: unknown,
): Promise<{
  status: number;
  type: unknown;
  message: unknown;
  repoId: number;
}> {
  const claim = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "create", on: await sealOf(who) },
  });
  const res = await handleRepoService(
    new Request("https://repo" + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + claim,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    env,
  );
  const answer = Object(await res.json()) as object;
  return {
    status: res.status,
    type: Reflect.get(answer, "type"),
    message: Reflect.get(answer, "message"),
    repoId: Number(Reflect.get(answer, "repoId")),
  };
}

/** The role `who` holds, as the repository answers it; its status when it refuses. */
async function roleOn(repoId: number, who: Principal): Promise<unknown> {
  const res = await env.RepoDomain.getByName("r" + String(repoId)).fetch(
    "https://repo/",
    { headers: { Authorization: "Bearer " + (await sealOf(who)) } },
  );
  const body = Object(await res.json()) as object;
  return res.status === 200 ? Reflect.get(body, "permission") : res.status;
}

describe("an agent that makes a repository", () => {
  beforeAll(async () => {
    await applyDirectory(env.directory);
    await addAccount(env.directory, { id: PERSON, login: "maker" });
    await addAccount(env.directory, { id: ORG, login: "works" });
    await fromAuth(PERSON, "/", "construct", {
      tenantId: PERSON,
      kind: "User",
      firstOwner: null,
    });
    await fromAuth(ORG, "/", "construct", {
      tenantId: ORG,
      kind: "Organization",
      firstOwner: PERSON,
    });
    await fromAuth(PERSON, "/replication/deliver", "replication", {
      stream: { kind: "account", id: PERSON },
      events: [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: PERSON,
          login: "maker",
          kind: "User",
          ownerId: null,
          name: "",
        },
      ],
    });
    await fromAuth(ORG, "/replication/deliver", "replication", {
      stream: { kind: "account", id: ORG },
      events: [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: ORG,
          login: "works",
          kind: "Organization",
          ownerId: null,
          name: "",
        },
      ],
    });
    await addAgent(AGENT, PERSON, null);
    await addAgent(CHILD, PERSON, WHOLE);
    await addAgent(ORG_AGENT, ORG, WHOLE);
  });

  it.each(["private", "public"])(
    "is its admin at once, in its owner's account: %s",
    async (visibility) => {
      const made = await make(scout, "/repos", {
        owner: { id: PERSON },
        name: "made-" + visibility,
        visibility,
      });
      expect(made.status).toBe(201);
      expect(await roleOn(made.repoId, scout)).toBe("admin");
      expect(await roleOn(made.repoId, person)).toBe("admin");
      // Another of the owner's agents holds nothing it wasn't given.
      expect(await roleOn(made.repoId, agent(CHILD, PERSON, [PERSON]))).toBe(
        visibility === "public" ? "read" : 404,
      );
    },
  );

  it("is its admin when another agent started it; the agent above it is neutral there and reaches it only by its own role", async () => {
    const child = agent(CHILD, PERSON, [AGENT, PERSON]);
    const made = await make(child, "/repos", {
      owner: { id: PERSON },
      name: "by-a-child",
      visibility: "private",
    });
    expect(made.status).toBe(201);
    expect(await roleOn(made.repoId, child)).toBe("admin");
    expect(await roleOn(made.repoId, scout)).toBe(404);
  });

  it.each(["private", "public"])(
    "is its admin in its organization: %s",
    async (visibility) => {
      const bot = agent(ORG_AGENT, ORG, [PERSON]);
      const made = await make(bot, "/repos", {
        owner: { id: ORG },
        name: "org-" + visibility,
        visibility,
      });
      expect(made.status).toBe(201);
      expect(await roleOn(made.repoId, bot)).toBe("admin");
    },
  );

  it("creates no more in its organization once its creator is no longer an owner", async () => {
    const bot = agent(ORG_AGENT, ORG, [OTHER]);
    const create = (name: string) =>
      make(bot, "/repos", {
        owner: { id: ORG },
        name,
        visibility: "private",
      });
    const setRole = (role: "owner" | "member") =>
      asOwner(ORG, "/reach/members/" + String(OTHER), { role });
    // OTHER joins as people do, by accepting an owner's invitation.
    await joinOrg(OTHER);
    await setRole("owner");
    const made = await create("while-an-owner");
    expect(made.status).toBe(201);
    expect(await roleOn(made.repoId, bot)).toBe("admin");
    await setRole("member");
    expect(await create("after")).toMatchObject({
      status: 403,
      type: "forbidden",
    });
    // Nothing was made: the name is the owner's to take.
    const owner = await make(person, "/repos", {
      owner: { id: ORG },
      name: "after",
      visibility: "private",
    });
    expect(owner.status).toBe(201);
  });

  it("is the admin of a private repository's fork", async () => {
    const parent = await make(scout, "/repos", {
      owner: { id: PERSON },
      name: "private-parent",
      visibility: "private",
    });
    const fork = await make(scout, "/forks", {
      parent: { id: parent.repoId },
      owner: { id: PERSON },
      name: "private-fork",
    });
    expect(fork.status).toBe(202);
    expect(await roleOn(fork.repoId, scout)).toBe("admin");
  });

  it("is refused, and the name left free, where its grant wouldn't let it use what it made", async () => {
    const create = (grantVersion: number) =>
      make(agent(NARROW, PERSON, [PERSON], grantVersion), "/repos", {
        owner: { id: PERSON },
        name: "narrow",
        visibility: "private",
      });
    const grants: [Reach.AgentGrant, number, string][] = [
      // Every repository and administration: write, but not told it may make them.
      [{ ...WHOLE, makesRepos: false }, 403, "forbidden"],
      [{ ...WHOLE, expiresAt: 1 }, 401, "grant-expired"],
    ];
    await addAgent(NARROW, PERSON, WHOLE);
    for (const [i, [grant, status, type]] of grants.entries()) {
      await fromAuth(PERSON, "/replication/deliver", "replication", {
        stream: { kind: "account", id: NARROW },
        events: [
          {
            type: "account/grant",
            seq: 3 + i,
            at: 0,
            accountId: NARROW,
            version: 1 + i,
            grant,
            stopped: null,
          },
        ],
      });
      expect(await create(1 + i)).toMatchObject({ status, type });
    }
    // Told in words who to ask: its person, who started it.
    await fromAuth(PERSON, "/replication/deliver", "replication", {
      stream: { kind: "account", id: NARROW },
      events: [
        {
          type: "account/grant",
          seq: 3 + grants.length,
          at: 0,
          accountId: NARROW,
          version: 1 + grants.length,
          grant: { ...WHOLE, makesRepos: false },
          stopped: null,
        },
      ],
    });
    expect((await create(1 + grants.length)).message).toBe(
      "This agent may not make repositories. Ask maker to let it make repositories (its grant's makesRepos)",
    );
    // A seal from before the grant changed.
    expect(await create(0)).toMatchObject({ status: 401, type: "grant-stale" });
    // Nothing holds the name: its owner takes it.
    const theirs = await make(person, "/repos", {
      owner: { id: PERSON },
      name: "narrow",
      visibility: "private",
    });
    expect(theirs.status).toBe(201);
  });

  it("named repositories, it reaches what it makes, and the agent that started it doesn't", async () => {
    const LIST: Reach.AgentGrant = {
      scopes: { contents: "write" },
      repos: [999_998],
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: true,
    };
    await addAgent(LISTED, PERSON, LIST);
    await addAgent(LISTED_CHILD, PERSON, LIST);
    const listed = agent(LISTED, PERSON, [PERSON]);
    const child = agent(LISTED_CHILD, PERSON, [LISTED, PERSON]);
    const own = await make(listed, "/repos", {
      owner: { id: PERSON },
      name: "listed-own",
      visibility: "private",
    });
    expect(own.status).toBe(201);
    expect(await roleOn(own.repoId, listed)).toBe("admin");
    const made = await make(child, "/repos", {
      owner: { id: PERSON },
      name: "listed-child",
      visibility: "private",
    });
    expect(made.status).toBe(201);
    expect(await roleOn(made.repoId, child)).toBe("admin");
    expect(await roleOn(made.repoId, listed)).toBe(404);
    // auth sends the grant again, naming only what it gave: what they made stays theirs.
    const resend = (seq: number, version: number, grant: Reach.AgentGrant) =>
      fromAuth(PERSON, "/replication/deliver", "replication", {
        stream: { kind: "account", id: LISTED },
        events: [
          {
            type: "account/grant",
            seq,
            at: 0,
            accountId: LISTED,
            version,
            grant,
            stopped: null,
          },
        ],
      });
    await resend(3, 0, LIST);
    expect(await roleOn(own.repoId, listed)).toBe("admin");
    expect(await roleOn(made.repoId, listed)).toBe(404);
    // Told it may no longer make them (a narrowing: auth bumps the version), it reaches only what
    // it was given, on a seal of the new version.
    await resend(4, 1, { ...LIST, makesRepos: false });
    expect(await roleOn(own.repoId, agent(LISTED, PERSON, [PERSON], 1))).toBe(
      404,
    );
    // Let make them again, it reaches them again: they were its all along.
    await resend(5, 2, LIST);
    expect(await roleOn(own.repoId, agent(LISTED, PERSON, [PERSON], 2))).toBe(
      "admin",
    );
    // An older revocation arriving late changes nothing: what it made stays its.
    await resend(6, 1, { ...LIST, scopes: {}, repos: [], makesRepos: false });
    expect(await roleOn(own.repoId, agent(LISTED, PERSON, [PERSON], 2))).toBe(
      "admin",
    );
    // Revoked, then restored with a grant that makes repositories: what it made before isn't its,
    // and nor is the admin role making it gave it there (#105).
    const rolesOf = (id: number) =>
      runInDurableObject(
        env.TenantDomain.getByName("t" + String(PERSON)),
        (_i: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ repoId: number; role: string }>(
              "SELECT repo_id AS repoId, role FROM access WHERE account_id = ? ORDER BY repo_id",
              id,
            )
            .toArray(),
      );
    expect(await rolesOf(LISTED)).toEqual([
      { repoId: own.repoId, role: "admin" },
    ]);
    await resend(7, 3, { ...LIST, scopes: {}, repos: [], makesRepos: false });
    await resend(8, 4, { ...LIST, repos: [999_999] });
    expect(await roleOn(own.repoId, agent(LISTED, PERSON, [PERSON], 4))).toBe(
      404,
    );
    expect(await rolesOf(LISTED)).toEqual([]);
    expect(await rolesOf(LISTED_CHILD)).toEqual([
      { repoId: made.repoId, role: "admin" },
    ]);
    // A repository that leaves this home (purged, or moved to another account) leaves its makers'
    // lists; what auth gave them stays.
    expect(await roleOn(made.repoId, child)).toBe("admin");
    const lists = await runInDurableObject(
      env.TenantDomain.getByName("t" + String(PERSON)),
      (instance: TenantDomain) => {
        const context = instance.initContext();
        if (context === undefined) throw new Error("no Tenant");
        context.storage.transactionSync(() =>
          MadeRepos.left(context, made.repoId),
        );
        return context.sql
          .exec<{ limits: string }>(
            "SELECT limits FROM agent_grants WHERE account_id = ?",
            LISTED_CHILD,
          )
          .one().limits;
      },
    );
    expect(JSON.parse(lists)).toMatchObject({ repos: [999_998] });
  });

  it("in its organization, holds what its grant gives on what it makes; the agent above it holds nothing there", async () => {
    // pd-tryall's case: an organization's agent another agent started, whose grants write. Its
    // grant is its role there (no collaborator role, no base): write, theirs alike.
    const WRITES: Reach.AgentGrant = {
      scopes: { contents: "write" },
      repos: [],
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: true,
    };
    await addAgent(ORG_LEAD, ORG, WRITES);
    await addAgent(ORG_WORKER, ORG, WRITES);
    const lead = agent(ORG_LEAD, ORG, [PERSON]);
    const worker = agent(ORG_WORKER, ORG, [ORG_LEAD, PERSON]);
    const made = await make(worker, "/repos", {
      owner: { id: ORG },
      name: "worker-scratch",
      visibility: "private",
    });
    expect(made.status).toBe(201);
    expect(await roleOn(made.repoId, worker)).toBe("write");
    expect(await roleOn(made.repoId, lead)).toBe(404);
  });

  it("reads a grant from before makesRepos as what it could do then", () => {
    const before = {
      scopes: { contents: "write", administration: "write" },
      repos: "all",
      refs: null,
      paths: null,
      expiresAt: null,
    };
    expect(grantOf(before)?.makesRepos).toBe(true);
    expect(grantOf({ ...before, repos: [7] })?.makesRepos).toBe(false);
    expect(
      grantOf({ ...before, scopes: { contents: "write" } })?.makesRepos,
    ).toBe(false);
    expect(grantOf({ ...before, makesRepos: false })?.makesRepos).toBe(false);
    expect(grantOf({ ...before, makesRepos: "yes" })).toBeUndefined();
  });
});
