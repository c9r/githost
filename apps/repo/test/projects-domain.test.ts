// GitHub's Projects, end to end in the Workers runtime: an owner's Tenant numbers and makes one, the
// Project decides who reads and writes by the Tenant's word on the caller, and its items copy their
// issue's facts once, from the issue's own Repo on the caller's seal. Tenants, Repos and the directory
// are real.
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import {
  projectByNumber,
  ownerProjects,
} from "@githost/directory/project-reads";
import { reads } from "@githost/directory/d1";
import type * as Audit from "@githost/lib/audit";
import type { ProjectDomain } from "../src/projects/projects-domain.ts";
import type * as Projects from "../src/projects/projects.ts";
import type * as Pulls from "../src/pulls/pulls.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { handleRepoService } from "../src/service.ts";
import { PROJECT_ITEMS_ROUTES } from "../src/project-items/project-items-routes.ts";
import { PROJECTS_ROUTES } from "../src/projects/projects-routes.ts";
import * as ProjectsSql from "../src/projects/projects-sql.ts";
import migration0017 from "../migrations/projects/0017-item-states.sql";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { declared, rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const OWNER = 4801;
const MEMBER = 4802;
const STRANGER = 4803;
const ORG = 4804;

const person = (id: number): Principal => ({
  kind: "user",
  id,
  login: "p" + String(id),
  owner: null,
  chain: [],
  token: null,
  session: null,
  credential: { kind: "signed-in" },
  grantVersion: null,
});

const sealOf = (id: number): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: person(id) });

interface Answered<T> {
  readonly status: number;
  readonly body: T;
}

async function call<T>(
  stub: { fetch(url: string, init: RequestInit): Promise<Response> },
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answered<T>> {
  const res = await stub.fetch("https://do.local" + path, {
    method,
    headers: {
      ...(token === undefined ? {} : { Authorization: "Bearer " + token }),
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const answered: unknown = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: answered as T };
}

async function ok<T>(answer: Promise<Answered<T>>): Promise<T> {
  const { status, body } = await answer;
  if (status >= 300)
    throw new Error(String(status) + " " + JSON.stringify(body));
  return body;
}

const tenantOf = (id: number) =>
  env.TenantDomain.getByName("t" + String(id)) as never;
const repoOf = (id: number) =>
  env.RepoDomain.getByName("r" + String(id)) as never;
const projectOf = (id: number) =>
  env.ProjectDomain.getByName("p" + String(id)) as never;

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
  await ok(call(tenantOf(tenantId), token, "POST", path, body));
}

/** A person joins an org: an owner invites them, and they accept. */
async function join(orgId: number, accountId: number): Promise<void> {
  const made = await ok(
    call(tenantOf(orgId), await sealOf(OWNER), "POST", "/reach/invitations", {
      kind: "org",
      repoId: null,
      inviteeId: accountId,
      role: "member",
    }),
  );
  const id = String(Reflect.get(Object(made), "inviteId"));
  await ok(
    call(
      tenantOf(orgId),
      await sealOf(accountId),
      "POST",
      "/reach/invitations/" + id + "/accept",
    ),
  );
}

let names = 0;
async function makeRepo(
  ownerId: number,
): Promise<{ id: number; name: string }> {
  const name = "proj-" + String(names++);
  const token = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "create", on: await sealOf(OWNER) },
  });
  const res = await handleRepoService(
    new Request("https://repo/repos", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        owner: { id: ownerId },
        name,
        visibility: "private",
      }),
    }),
    env,
  );
  const made: unknown = await res.json();
  if (res.status !== 201) throw new Error(JSON.stringify(made));
  return { id: Number(Reflect.get(Object(made), "repoId")), name };
}

async function makeProject(
  ownerId: number,
  ownerLogin: string,
  by: number,
  title: string,
): Promise<Projects.ProjectVal> {
  return ok(
    call<Projects.ProjectVal>(
      tenantOf(ownerId),
      await sealOf(by),
      "POST",
      "/projects",
      {
        title,
        ownerLogin,
      },
    ),
  );
}

beforeAll(async () => {
  await applyDirectory(env.directory);
  for (const id of [OWNER, MEMBER, STRANGER]) {
    await addAccount(env.directory, { id, login: "p" + String(id) });
    await fromAuth(id, "/", "construct", {
      tenantId: id,
      kind: "User",
      firstOwner: null,
    });
  }
  await addAccount(env.directory, { id: ORG, login: "projorg" });
  await env.directory
    .prepare("UPDATE accounts SET type = 'Organization' WHERE id = ?")
    .bind(ORG)
    .run();
  await fromAuth(ORG, "/", "construct", {
    tenantId: ORG,
    kind: "Organization",
    firstOwner: OWNER,
  });
});

describe("a Project", () => {
  it("is numbered by its owner, from 1, and found by owner and number", async () => {
    const a = await makeProject(OWNER, "p4801", OWNER, "Roadmap");
    const b = await makeProject(OWNER, "p4801", OWNER, "Hooks");
    expect([a.number, b.number]).toEqual([1, 2]);
    expect(a.ownerType).toBe("User");
    const found = await projectByNumber(reads(env.directory), "P4801", 2);
    expect(found?.id).toBe(b.id);
    const page = await ownerProjects(reads(env.directory), OWNER, {
      query: "road",
      first: 10,
      before: undefined,
    });
    expect(page.projects.map((p) => p.title)).toEqual(["Roadmap"]);
  });

  it("starts with GitHub's built-in fields and Status's three options", async () => {
    const p = await makeProject(OWNER, "p4801", OWNER, "Fields");
    const { fields } = await ok(
      call<Projects.Framed>(
        projectOf(p.id),
        await sealOf(OWNER),
        "GET",
        "/fields",
      ),
    );
    expect(fields.map((f) => f.name).slice(0, 3)).toEqual([
      "Title",
      "Assignees",
      "Status",
    ]);
    expect(
      fields.find((f) => f.name === "Status")?.options.map((o) => o.name),
    ).toEqual(["Todo", "In Progress", "Done"]);
  });

  it("is its owner's alone while private, and anyone's to read once public", async () => {
    const p = await makeProject(OWNER, "p4801", OWNER, "Private");
    expect(
      (await call(projectOf(p.id), await sealOf(STRANGER), "GET", "/")).status,
    ).toBe(404);
    expect((await call(projectOf(p.id), undefined, "GET", "/")).status).toBe(
      404,
    );
    await ok(
      call(projectOf(p.id), await sealOf(OWNER), "PATCH", "/", {
        public: true,
      }),
    );
    const seen = await ok(
      call<Projects.ProjectView>(
        projectOf(p.id),
        await sealOf(STRANGER),
        "GET",
        "/",
      ),
    );
    expect(seen.role).toBe("read");
    expect(
      (
        await call(projectOf(p.id), await sealOf(STRANGER), "POST", "/drafts", {
          title: "x",
        })
      ).status,
    ).toBe(403);
    const indexed = await projectByNumber(
      reads(env.directory),
      "p4801",
      p.number,
    );
    expect(indexed?.public).toBe(true);
  });

  it("lets an organization's members write, and outsiders make none there", async () => {
    await join(ORG, MEMBER);
    const p = await makeProject(ORG, "projorg", MEMBER, "Board");
    expect(p.baseRole).toBe("write");
    const { item: draft } = await ok(
      call<Projects.FramedItem>(
        projectOf(p.id),
        await sealOf(MEMBER),
        "POST",
        "/drafts",
        {
          title: "Plan it",
          body: "first",
        },
      ),
    );
    expect(draft.content.type).toBe("DraftIssue");
    expect(
      (
        await call(tenantOf(ORG), await sealOf(STRANGER), "POST", "/projects", {
          title: "no",
          ownerLogin: "projorg",
        })
      ).status,
    ).toBe(404);
    // Only an admin renames it: its creator is one (githost#133), a member who didn't make it isn't.
    expect(
      (
        await call(projectOf(p.id), await sealOf(MEMBER), "PATCH", "/", {
          title: "Mine",
        })
      ).status,
    ).toBe(200);
    const theirs = await makeProject(ORG, "projorg", OWNER, "Owner's board");
    expect(
      (
        await call(projectOf(theirs.id), await sealOf(MEMBER), "PATCH", "/", {
          title: "Mine",
        })
      ).status,
    ).toBe(403);
  });

  it("lets an organization's own agent read its Projects with organization_projects:read, and make one with write", async () => {
    // An agent the org owns, given a grant through auth's account stream, as auth replicates it.
    const grantAgent = (id: number, scopes: Record<string, "read" | "write">) =>
      fromAuth(ORG, "/replication/deliver", "replication", {
        stream: { kind: "account", id },
        events: [
          {
            type: "account/created",
            seq: 1,
            at: 0,
            accountId: id,
            login: "a" + String(id),
            kind: "Bot",
            ownerId: ORG,
            name: "",
          },
          {
            type: "account/grant",
            seq: 2,
            at: 0,
            accountId: id,
            version: 0,
            grant: {
              scopes,
              repos: "all",
              refs: null,
              paths: null,
              expiresAt: null,
              makesRepos: false,
            },
            stopped: null,
          },
        ],
      });
    const agentSeal = (id: number) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "agent",
          id,
          login: "a" + String(id),
          owner: ORG,
          chain: [OWNER],
          token: null,
          session: null,
          credential: { kind: "signed-in" },
          grantVersion: 0,
        },
      });
    const NONE = 2 ** 40 + 4805;
    const READER = 2 ** 40 + 4806;
    const WRITER = 2 ** 40 + 4807;
    await grantAgent(NONE, { administration: "write", contents: "write" });
    await grantAgent(READER, { organization_projects: "read" });
    await grantAgent(WRITER, { organization_projects: "write" });
    const p = await makeProject(ORG, "projorg", OWNER, "Agents' board");
    const make = async (id: number) =>
      (
        await call<Projects.ProjectVal>(
          tenantOf(ORG),
          await agentSeal(id),
          "POST",
          "/projects",
          {
            title: "By an agent",
            ownerLogin: "projorg",
          },
        )
      ).status;
    const read = async (id: number) =>
      (await call(projectOf(p.id), await agentSeal(id), "GET", "/")).status;
    const draft = async (id: number) =>
      (
        await call(projectOf(p.id), await agentSeal(id), "POST", "/drafts", {
          title: "From " + String(id),
        })
      ).status;
    // The org's own agent reads its Projects without the permission, as its members do; writing and
    // making one take organization_projects:write.
    expect([await read(NONE), await draft(NONE), await make(NONE)]).toEqual([
      200, 403, 403,
    ]);
    // Read reads, and writes nothing whatever the base role (write).
    expect([
      await read(READER),
      await draft(READER),
      await make(READER),
    ]).toEqual([200, 403, 403]);
    // Write is a member's: it writes items and makes the org's Project, the agent its creator.
    expect([await read(WRITER), await draft(WRITER)]).toEqual([200, 201]);
    const made = await ok(
      call<Projects.ProjectVal>(
        tenantOf(ORG),
        await agentSeal(WRITER),
        "POST",
        "/projects",
        {
          title: "By an agent",
          ownerLogin: "projorg",
        },
      ),
    );
    expect([made.ownerId, made.ownerType, made.creator.id]).toEqual([
      ORG,
      "Organization",
      WRITER,
    ]);
    // A collaborator's role gives an agent no more than its grant's organization_projects: none
    // without it, read with read. Write is the most a grant gives (there's no admin level), so it
    // leaves the named role whole: admin.
    await ok(
      call(projectOf(p.id), await sealOf(OWNER), "PUT", "/collaborators", {
        collaborators: [NONE, READER, WRITER].map((id) => ({
          id,
          login: "a" + String(id),
          type: "Bot",
          role: "admin",
        })),
      }),
    );
    const rename = async (id: number) =>
      (
        await call(projectOf(p.id), await agentSeal(id), "PATCH", "/", {
          title: "Renamed by " + String(id),
        })
      ).status;
    expect([await draft(NONE), await rename(NONE)]).toEqual([403, 403]);
    expect([await draft(READER), await rename(READER)]).toEqual([403, 403]);
    expect([await draft(WRITER), await rename(WRITER)]).toEqual([201, 200]);
  });

  it("gives a collaborator their own role on the Project, higher than their standing, and takes it away", async () => {
    const owner = await sealOf(OWNER);
    const stranger = await sealOf(STRANGER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Shared");
    const P = projectOf(p.id);
    const set = (token: string, role: string) =>
      call<Projects.FramedCollaborators>(P, token, "PUT", "/collaborators", {
        collaborators: [{ id: STRANGER, login: "p4803", type: "User", role }],
      });
    const read = async () => (await call(P, stranger, "GET", "/")).status;
    const draft = async () =>
      (await call(P, stranger, "POST", "/drafts", { title: "theirs" })).status;
    expect(await read()).toBe(404);
    // Only an admin shares it.
    expect((await set(stranger, "write")).status).toBe(404);
    const shared = await ok(set(owner, "read"));
    // Its creator is its admin, a collaborator like any other (githost#133).
    const creator = {
      person: { id: OWNER, login: "p4801", type: "User" },
      role: "admin",
    };
    expect(shared.collaborators).toEqual([
      creator,
      { person: { id: STRANGER, login: "p4803", type: "User" }, role: "read" },
    ]);
    expect([await read(), await draft()]).toEqual([200, 403]);
    await ok(set(owner, "write"));
    expect([await read(), await draft()]).toEqual([200, 201]);
    const gone = await ok(set(owner, "none"));
    expect([gone.collaborators, await read()]).toEqual([[creator], 404]);
    // At most MAX_COLLABORATORS (100) a call, refused whole.
    const many = Array.from({ length: 101 }, (_, i) => ({
      id: 9000 + i,
      login: "c" + String(i),
      type: "User",
      role: "read",
    }));
    expect(
      (await call(P, owner, "PUT", "/collaborators", { collaborators: many }))
        .status,
    ).toBe(400);
  });

  it("judges the person under mcp's claim exactly as it judges them bare, and takes no other service's", async () => {
    const through = (
      on: string,
      iss: "mcp" | "api" = "mcp",
      purpose = "projects",
    ) =>
      testSeal({
        iss,
        key: iss === "mcp" ? TEST_KEYS.mcpPrivate : TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose, on },
      });
    const own = await makeProject(OWNER, "p4801", OWNER, "Through mcp");
    const org = await makeProject(ORG, "projorg", OWNER, "Org through mcp");
    const read = async (pid: number, token: string) =>
      (await call(projectOf(pid), token, "GET", "/")).status;
    const draft = async (pid: number, token: string) =>
      (await call(projectOf(pid), token, "POST", "/drafts", { title: "t" }))
        .status;
    const readToken = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...person(OWNER),
        token: {
          id: "t-mcp",
          scopes: { organization_projects: "read" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
    });
    for (const [pid, seal, expected] of [
      [own.id, await sealOf(OWNER), [200, 201]],
      [own.id, await sealOf(STRANGER), [404, 404]],
      [own.id, readToken, [404, 404]],
      [org.id, readToken, [200, 403]],
    ] as const) {
      expect([await read(pid, seal), await draft(pid, seal)]).toEqual(expected);
      const claim = await through(seal);
      expect([await read(pid, claim), await draft(pid, claim)]).toEqual(
        expected,
      );
    }
    // The list's question to the Tenant: the same standing either way.
    const standing = (token: string) =>
      ok(
        call<Projects.StandingAnswer>(
          tenantOf(OWNER),
          token,
          "POST",
          "/projects/standing",
          { repos: [] },
        ),
      );
    for (const id of [OWNER, STRANGER])
      expect(await standing(await through(await sealOf(id)))).toEqual(
        await standing(await sealOf(id)),
      );
    expect((await standing(await through(await sealOf(OWNER)))).standing).toBe(
      "owner",
    );
    // Another purpose of mcp's, or another service's, is a stranger's, even on the owner's seal.
    for (const claim of [
      await through(await sealOf(OWNER), "mcp", "session"),
      await through(await sealOf(OWNER), "api"),
    ]) {
      expect([await read(own.id, claim), await draft(own.id, claim)]).toEqual([
        404, 401,
      ]);
      expect((await standing(claim)).standing).toBe("outside");
    }
  });

  it("holds a person's fine-grained token to its Projects permission, and a full credential to none", async () => {
    const tokenSeal = (id: number, scopes: Record<string, "read" | "write">) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...person(id),
          token: {
            id: "t" + String(id),
            scopes,
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
    const org = await makeProject(ORG, "projorg", OWNER, "Token board");
    const own = await makeProject(OWNER, "p4801", OWNER, "Token own");
    const read = async (pid: number, token: string) =>
      (await call(projectOf(pid), token, "GET", "/")).status;
    const draft = async (pid: number, token: string) =>
      (await call(projectOf(pid), token, "POST", "/drafts", { title: "t" }))
        .status;
    const none = await tokenSeal(OWNER, { contents: "write" });
    const reads = await tokenSeal(OWNER, { organization_projects: "read" });
    const writes = await tokenSeal(OWNER, { organization_projects: "write" });
    // An org's Project: without the permission outside; read reads (the base role isn't none); write
    // keeps the owner's standing.
    expect([await read(org.id, none), await draft(org.id, none)]).toEqual([
      404, 404,
    ]);
    expect([await read(org.id, reads), await draft(org.id, reads)]).toEqual([
      200, 403,
    ]);
    expect([await read(org.id, writes), await draft(org.id, writes)]).toEqual([
      200, 201,
    ]);
    // Where the base role reads nothing, an owner on a read token still reads (both allow it); a
    // member on one doesn't.
    await ok(
      call(projectOf(org.id), await sealOf(OWNER), "PUT", "/base-role", {
        role: "none",
      }),
    );
    const memberReads = await tokenSeal(MEMBER, {
      organization_projects: "read",
    });
    expect([
      await read(org.id, reads),
      await read(org.id, memberReads),
    ]).toEqual([200, 404]);
    // A person's own Project: GitHub has no user permission for Projects, so a fine-grained token
    // doesn't reach it, whatever it holds; a full credential does.
    expect(await read(own.id, writes)).toBe(404);
    const full = await sealOf(OWNER);
    expect([await read(own.id, full), await draft(own.id, full)]).toEqual([
      200, 201,
    ]);
    // Nor does a collaborator's role reach past the token.
    await ok(
      call(projectOf(own.id), full, "PUT", "/collaborators", {
        collaborators: [
          { id: STRANGER, login: "p4803", type: "User", role: "admin" },
        ],
      }),
    );
    expect(
      await read(
        own.id,
        await tokenSeal(STRANGER, { organization_projects: "write" }),
      ),
    ).toBe(404);
    expect(await read(own.id, await sealOf(STRANGER))).toBe(200);
  });

  it("shows each viewer the items of the repositories it reads", async () => {
    const owner = await sealOf(OWNER);
    // Two private repositories, an issue in each, on their owner's board.
    const a = await makeRepo(OWNER);
    const b = await makeRepo(OWNER);
    const issue = async (repo: { id: number }, title: string) =>
      (
        await ok(
          call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
            title,
            body: "",
          }),
        )
      ).number;
    const p = await makeProject(OWNER, "p4801", OWNER, "Across repositories");
    const P = projectOf(p.id);
    for (const [repo, title] of [
      [a, "Alpha task"],
      [b, "Bravo task"],
    ] as const)
      await ok(
        call(P, owner, "POST", "/items", {
          repoId: repo.id,
          owner: "p4801",
          repo: repo.name,
          number: await issue(repo, title),
        }),
      );
    // Two who read the Project: one reads b too, the other neither repository.
    const NOREPO = 4808;
    const READS_B = 4809;
    for (const id of [NOREPO, READS_B]) {
      await addAccount(env.directory, { id, login: "p" + String(id) });
      await fromAuth(id, "/", "construct", {
        tenantId: id,
        kind: "User",
        firstOwner: null,
      });
    }
    await ok(
      call(P, owner, "PUT", "/collaborators", {
        collaborators: [NOREPO, READS_B].map((id) => ({
          id,
          login: "p" + String(id),
          type: "User",
          role: "read",
        })),
      }),
    );
    const invited = await ok(
      call(tenantOf(OWNER), owner, "POST", "/reach/invitations", {
        kind: "repo",
        repoId: b.id,
        inviteeId: READS_B,
        role: "read",
        refs: null,
        paths: null,
      }),
    );
    await ok(
      call(
        tenantOf(OWNER),
        await sealOf(READS_B),
        "POST",
        "/reach/invitations/" +
          String(Reflect.get(Object(invited), "inviteId")) +
          "/accept",
      ),
    );
    // The owner's agent, its grant reading repository a alone.
    const AGENT = 2 ** 40 + 4810;
    await fromAuth(OWNER, "/replication/deliver", "replication", {
      stream: { kind: "account", id: AGENT },
      events: [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: AGENT,
          login: "a" + String(AGENT),
          kind: "Bot",
          ownerId: OWNER,
          name: "",
        },
        {
          type: "account/grant",
          seq: 2,
          at: 0,
          accountId: AGENT,
          version: 0,
          grant: {
            scopes: {
              issues: "read",
              metadata: "read",
            },
            repos: [a.id],
            refs: null,
            paths: null,
            expiresAt: null,
            makesRepos: false,
          },
          stopped: null,
        },
      ],
    });
    // It's given read on both repositories, as its person accepts for it; its grant narrows that to a.
    await env.directory
      .prepare(
        "INSERT OR IGNORE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'scout', 'scout')",
      )
      .bind(AGENT, OWNER)
      .run();
    for (const repo of [a, b]) {
      const made = await ok(
        call(tenantOf(OWNER), owner, "POST", "/reach/invitations", {
          kind: "repo",
          repoId: repo.id,
          inviteeId: AGENT,
          role: "read",
        }),
      );
      await ok(
        call(
          tenantOf(OWNER),
          owner,
          "POST",
          "/reach/invitations/" +
            String(Reflect.get(Object(made), "inviteId")) +
            "/accept",
        ),
      );
    }
    const agent = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "agent",
        id: AGENT,
        login: "a" + String(AGENT),
        owner: OWNER,
        chain: [OWNER],
        token: null,
        session: null,
        credential: { kind: "signed-in" },
        grantVersion: 0,
      },
    });
    const shown = (rows: readonly Projects.ItemVal[]) =>
      rows.map((i) =>
        i.content.type === "Issue" ? i.content.facts.title : i.content.type,
      );
    const seenBy = async (token: string) => {
      const items = await ok(
        call<Projects.FramedItems>(P, token, "GET", "/items?first=10"),
      );
      const one = await ok(
        call<Projects.FramedItem>(
          P,
          token,
          "GET",
          "/items/" + String(items.page.rows[1]?.itemId),
        ),
      );
      const view = await ok(
        call<Projects.FramedItems>(P, token, "GET", "/views/1/items?first=10"),
      );
      const found = await ok(
        call<Projects.Grid>(P, token, "GET", "/views/1/grid?filter=Bravo"),
      );
      return {
        items: shown(items.page.rows),
        one: shown([one.item]),
        view: shown(view.page.rows),
        found: found.total,
      };
    };
    const hidden = {
      items: ["Alpha task", "Redacted"],
      one: ["Redacted"],
      view: ["Alpha task", "Redacted"],
      found: 0,
    };
    expect(await seenBy(agent)).toEqual(hidden);
    expect(await seenBy(await sealOf(NOREPO))).toEqual({
      ...hidden,
      items: ["Redacted", "Redacted"],
      view: ["Redacted", "Redacted"],
    });
    expect(await seenBy(await sealOf(READS_B))).toEqual({
      items: ["Redacted", "Bravo task"],
      one: ["Bravo task"],
      view: ["Redacted", "Bravo task"],
      found: 1,
    });
    expect(await seenBy(owner)).toEqual({
      items: ["Alpha task", "Bravo task"],
      one: ["Bravo task"],
      view: ["Alpha task", "Bravo task"],
      found: 1,
    });
    // Public, the Project is anyone's to read, and its private repositories' items still aren't,
    // nor the values the Project holds on them.
    const { fields } = await ok(
      call<Projects.Framed>(P, owner, "GET", "/fields"),
    );
    const status = fields.find((f) => f.name === "Status");
    const first = await ok(
      call<Projects.FramedItems>(P, owner, "GET", "/items?first=1"),
    );
    const target = first.page.rows[0];
    await ok(
      call(P, owner, "PATCH", "/items/" + String(target?.itemId), {
        values: [
          {
            fieldId: status?.fieldId,
            value: { optionId: status?.options[0]?.id },
          },
        ],
        expect: target?.updatedAt,
      }),
    );
    await ok(call(P, owner, "PATCH", "/", { public: true }));
    const signedOut = await ok(
      call<Projects.FramedItems>(P, undefined, "GET", "/items?first=10"),
    );
    expect(shown(signedOut.page.rows)).toEqual(["Redacted", "Redacted"]);
    expect(signedOut.page.rows.map((r) => r.values)).toEqual([[], []]);
    const grid = await ok(
      call<Projects.Grid>(
        P,
        undefined,
        "GET",
        "/views/1/grid?filter=status:Todo",
      ),
    );
    expect(grid.total).toBe(0);
    const ownerSees = await ok(
      call<Projects.FramedItems>(P, owner, "GET", "/items?first=1"),
    );
    expect(ownerSees.page.rows[0]?.values.length).toBeGreaterThan(0);
    // Archived, they're hidden the same, and no search finds, or counts, what its reader can't read.
    const all = await ok(
      call<Projects.FramedItems>(P, owner, "GET", "/items?first=10"),
    );
    await ok(
      call(P, owner, "POST", "/archive", {
        items: all.page.rows.map((r) => r.itemId),
        archived: true,
      }),
    );
    const archived = async (token: string | undefined, query: string) => {
      const { page } = await ok(
        call<Projects.FramedArchive>(P, token, "GET", "/archive" + query),
      );
      return [page.total, shown(page.rows)];
    };
    const readsB = await sealOf(READS_B);
    expect(await archived(undefined, "")).toEqual([
      2,
      ["Redacted", "Redacted"],
    ]);
    expect(await archived(undefined, "?query=alpha")).toEqual([0, []]);
    expect(await archived(readsB, "")).toEqual([2, ["Bravo task", "Redacted"]]);
    expect(await archived(readsB, "?query=alpha")).toEqual([0, []]);
    expect(await archived(readsB, "?query=TASK")).toEqual([1, ["Bravo task"]]);
    expect(await archived(owner, "?query=task%20alp")).toEqual([
      1,
      ["Alpha task"],
    ]);
    // One who only reads the Project archives nothing and brings nothing back.
    expect(
      (
        await call(P, readsB, "POST", "/archive", {
          items: all.page.rows.map((r) => r.itemId),
          archived: false,
        })
      ).status,
    ).toBe(403);
  });
});

describe("its fields and items", () => {
  it("adds an issue with its facts, sets values, orders and archives items", async () => {
    const p = await makeProject(OWNER, "p4801", OWNER, "Work");
    const repo = await makeRepo(OWNER);
    const owner = await sealOf(OWNER);
    const opened = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "Fix the hooks",
        body: "They drop deliveries",
      }),
    );
    const { item } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number: opened.number,
      }),
    );
    expect(item.content.type).toBe("Issue");
    if (item.content.type === "Issue") {
      expect(item.content.facts.title).toBe("Fix the hooks");
      expect(item.content.facts).not.toHaveProperty("body");
    }
    // Added again, it's the same item.
    const { item: again } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number: opened.number,
      }),
    );
    expect(again.itemId).toBe(item.itemId);
    // Someone who can't read the repository can't add from it, even to a Project they write.
    const pub = await makeProject(STRANGER, "p4803", STRANGER, "Theirs");
    expect(
      (
        await call(
          projectOf(pub.id),
          await sealOf(STRANGER),
          "POST",
          "/items",
          {
            repoId: repo.id,
            owner: "p4801",
            repo: repo.name,
            number: opened.number,
          },
        )
      ).status,
    ).toBe(404);

    const { fields } = await ok(
      call<Projects.Framed>(projectOf(p.id), owner, "GET", "/fields"),
    );
    const status = fields.find((f) => f.name === "Status");
    const done = status?.options.find((o) => o.name === "Done");
    const { field: due } = await ok(
      call<Projects.FramedField>(projectOf(p.id), owner, "POST", "/fields", {
        name: "Due",
        dataType: "DATE",
      }),
    );
    const { field: sprint } = await ok(
      call<Projects.FramedField>(projectOf(p.id), owner, "POST", "/fields", {
        name: "Sprint",
        dataType: "ITERATION",
        iteration: { startDate: "2026-12-14", duration: 14, iterations: [] },
      }),
    );
    expect(sprint.iteration?.iterations.map((i) => i.startDate)).toEqual([
      "2026-12-14",
      "2026-12-28",
      "2027-01-11",
    ]);
    const { item: set } = await ok(
      call<Projects.FramedItem>(
        projectOf(p.id),
        owner,
        "PATCH",
        "/items/" + String(item.itemId),
        {
          values: [
            { fieldId: status?.fieldId, value: { optionId: done?.id } },
            { fieldId: due.fieldId, value: { raw: "2027-01-05" } },
            {
              fieldId: sprint.fieldId,
              value: { iterationId: sprint.iteration?.iterations[0]?.id },
            },
          ],
        },
      ),
    );
    expect(set.values.map((v) => v.kind).sort()).toEqual([
      "date",
      "iteration",
      "option",
    ]);
    expect(
      (
        await call(
          projectOf(p.id),
          owner,
          "PATCH",
          "/items/" + String(item.itemId),
          {
            values: [{ fieldId: due.fieldId, value: { raw: "not a date" } }],
          },
        )
      ).status,
    ).toBe(422);

    const { item: second } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/drafts", {
        title: "Second",
      }),
    );
    await ok(
      call(
        projectOf(p.id),
        owner,
        "PUT",
        "/items/" + String(second.itemId) + "/position",
        {
          after: null,
        },
      ),
    );
    const { page } = await ok(
      call<Projects.FramedItems>(
        projectOf(p.id),
        owner,
        "GET",
        "/items?first=1",
      ),
    );
    expect(page.rows.map((r) => r.itemId)).toEqual([second.itemId]);
    expect(page.total).toBe(2);
    const { page: next } = await ok(
      call<Projects.FramedItems>(
        projectOf(p.id),
        owner,
        "GET",
        "/items?first=1&after=" + String(page.after),
      ),
    );
    expect(next.rows.map((r) => r.itemId)).toEqual([item.itemId]);
    expect(next.after).toBeNull();

    await ok(
      call(projectOf(p.id), owner, "PATCH", "/items/" + String(item.itemId), {
        archived: true,
      }),
    );
    const { page: open } = await ok(
      call<Projects.FramedItems>(projectOf(p.id), owner, "GET", "/items"),
    );
    expect(open.rows.map((r) => r.itemId)).toEqual([second.itemId]);

    // Options replaced: a value naming one gone is cleared.
    await ok(
      call(
        projectOf(p.id),
        owner,
        "PATCH",
        "/fields/" + String(status?.fieldId),
        {
          options: [
            { name: "Todo", color: "GREEN", id: status?.options[0]?.id },
          ],
        },
      ),
    );
    const { item: after } = await ok(
      call<Projects.FramedItem>(
        projectOf(p.id),
        owner,
        "GET",
        "/items/" + String(item.itemId),
      ),
    );
    expect(after.values.some((v) => v.kind === "option")).toBe(false);
  });

  it("says what a field's values are used by, changes one only as it was read, and keeps Status's workflows through a rename", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Fields");
    const P = projectOf(p.id);
    const { field: size } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Size",
        dataType: "SINGLE_SELECT",
        options: ["S", "M", "L"].map((name) => ({ name, color: "GRAY" })),
      }),
    );
    const at = "/fields/" + String(size.fieldId);
    const [s, m] = size.options;
    for (const [i, o] of [s, s, m].entries()) {
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
          title: "Draft " + String(i),
        }),
      );
      await ok(
        call(P, owner, "PATCH", "/items/" + String(item.itemId), {
          values: [{ fieldId: size.fieldId, value: { optionId: o?.id } }],
          // An archived item's value goes with the field too, so it's counted.
          ...(i === 0 ? { archived: true } : {}),
        }),
      );
    }
    const use = await ok(
      call<Projects.FramedFieldUse>(P, owner, "GET", at + "/use"),
    );
    expect([use.used, use.usedBy]).toEqual([
      3,
      { [String(s?.id)]: 2, [String(m?.id)]: 1 },
    ]);
    const stranger = await sealOf(STRANGER);
    expect((await call(P, stranger, "GET", at + "/use")).status).toBe(404);

    const stale = await call(P, owner, "PATCH", at, {
      name: "Effort",
      expectUpdatedAt: use.field.updatedAt - 1,
    });
    expect(stale.status).toBe(409);
    const { field: named } = await ok(
      call<Projects.FramedField>(P, owner, "PATCH", at, {
        name: "Effort",
        expectUpdatedAt: use.field.updatedAt,
      }),
    );
    expect(named.name).toBe("Effort");

    // Status: never renamed, and "Done" under another name is still what closing sets.
    const status = use.fields.find((f) => f.name === "Status");
    const statusAt = "/fields/" + String(status?.fieldId);
    expect(
      (await call(P, owner, "PATCH", statusAt, { name: "Stage" })).status,
    ).toBe(422);
    const done = status?.options.find((o) => o.name === "Done");
    await ok(
      call(P, owner, "PATCH", statusAt, {
        options: status?.options.map((o) =>
          o === done ? { ...o, name: "Shipped" } : o,
        ),
      }),
    );
    const { workflows } = await ok(
      call<Projects.FramedWorkflows>(P, owner, "GET", "/workflows"),
    );
    expect(workflows.find((w) => w.kind === "item_closed")?.optionId).toBe(
      done?.id,
    );
  });

  /** A day `days` from today (UTC), as an iteration's startDate. */
  const dayFrom = (days: number): string =>
    new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

  /**
   * A weekly iteration field of `completed` iterations ended by today, the active one (today's) and
   * `upcoming` after it, and its id.
   */
  async function weekly(
    P: ReturnType<typeof projectOf>,
    owner: string,
    completed: number,
    upcoming: number,
  ): Promise<Projects.FieldVal> {
    const iterations = Array.from(
      { length: completed + 1 + upcoming },
      (_, i) => ({
        title: "Week " + String(i + 1),
        startDate: dayFrom(7 * (i - completed)),
        duration: 7,
      }),
    );
    const { field } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Week",
        dataType: "ITERATION",
        iteration: {
          startDate: iterations[0]?.startDate,
          duration: 7,
          iterations,
        },
      }),
    );
    return field;
  }

  const storedIterations = (P: ReturnType<typeof projectOf>, fieldId: number) =>
    runInDurableObject(P, (_o, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ title: string }>(
          "SELECT title FROM field_iterations WHERE field_id = ?",
          fieldId,
        )
        .toArray()
        .map((r) => r.title)
        .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5))),
    );

  it("keeps an iteration field's window: the active one, 50 upcoming and the last 3 completed", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Windowed");
    const P = projectOf(p.id);
    const week = await weekly(P, owner, 10, 60);
    const titles = week.iteration?.iterations.map((i) => i.title) ?? [];
    // Weeks 1-10 completed, 11 today's, 12-71 upcoming.
    expect(titles).toEqual([
      "Week 8",
      "Week 9",
      "Week 10",
      "Week 11",
      ...Array.from({ length: 50 }, (_, i) => "Week " + String(12 + i)),
    ]);
    // Read again after a wake, the same window; every iteration is still stored.
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      ProjectsSql.forget(state.storage.sql);
    });
    const { field } = await ok(
      call<Projects.FramedField>(
        P,
        owner,
        "GET",
        "/fields/" + String(week.fieldId),
      ),
    );
    expect(field.iteration?.iterations.map((i) => i.title)).toEqual(titles);
    expect(await storedIterations(P, week.fieldId)).toHaveLength(71);
  });

  it("keeps a long active iteration however many have started since, and @current finds it", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Long sprint");
    const P = projectOf(p.id);
    // An iteration runs 98 days at most, as the field's own duration does.
    const tooLong = await call(P, owner, "POST", "/fields", {
      name: "Quarter",
      dataType: "ITERATION",
      iteration: {
        startDate: dayFrom(-60),
        duration: 7,
        iterations: [{ title: "Q", startDate: dayFrom(-60), duration: 99 }],
      },
    });
    expect(tooLong.status).toBe(422);
    expect(JSON.stringify(tooLong.body)).toContain("at most 98 days");
    // A 90-day iteration started 60 days ago, and 10 shorter ones started since (the last active).
    const iterations = [
      { title: "Long", startDate: dayFrom(-60), duration: 90 },
      ...Array.from({ length: 10 }, (_, i) => ({
        title: "Short " + String(i + 1),
        startDate: dayFrom(-59 + 6 * i),
        duration: 6,
      })),
    ];
    const { field } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Sprint",
        dataType: "ITERATION",
        iteration: { startDate: dayFrom(-60), duration: 7, iterations },
      }),
    );
    const titles = field.iteration?.iterations.map((i) => i.title) ?? [];
    expect(titles).toContain("Long");
    expect(titles).toContain("Short 10");
    // As read after a wake.
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      ProjectsSql.forget(state.storage.sql);
    });
    const { field: read } = await ok(
      call<Projects.FramedField>(
        P,
        owner,
        "GET",
        "/fields/" + String(field.fieldId),
      ),
    );
    const long = read.iteration?.iterations.find((i) => i.title === "Long");
    expect(long).toBeDefined();
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title: "Big" }),
    );
    await ok(
      call(P, owner, "PATCH", "/items/" + String(item.itemId), {
        values: [
          { fieldId: field.fieldId, value: { iterationId: long?.id ?? "" } },
        ],
      }),
    );
    await ok(call(P, owner, "POST", "/drafts", { title: "Other" }));
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      ProjectsSql.forget(state.storage.sql);
    });
    const found = await ok(
      call<Projects.Grid>(
        P,
        owner,
        "GET",
        "/views/1/grid?filter=" + encodeURIComponent("sprint:@current"),
      ),
    );
    expect(found.total).toBe(1);
    const { view } = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Now",
        layout: "table",
        filter: "sprint:@current",
      }),
    );
    const { page } = await ok(
      call<Projects.FramedViewItems>(
        P,
        owner,
        "GET",
        "/views/" + String(view.number) + "/items",
      ),
    );
    expect(page.rows.map((r) => r.itemId)).toEqual([item.itemId]);
  });

  it("finds an older iteration a saved filter names by title", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Old sprint");
    const P = projectOf(p.id);
    const week = await weekly(P, owner, 10, 4);
    expect(
      week.iteration?.iterations.some(
        (i) => i.title === "Week 2" || i.title === "Week 3",
      ),
    ).toBe(false);
    const [stored] = await runInDurableObject(
      P,
      (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ iteration_id: string }>(
            "SELECT iteration_id FROM field_iterations WHERE field_id = ? AND title = 'Week 2'",
            week.fieldId,
          )
          .toArray(),
    );
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title: "Old" }),
    );
    await ok(
      call(P, owner, "PATCH", "/items/" + String(item.itemId), {
        values: [
          {
            fieldId: week.fieldId,
            value: { iterationId: stored?.iteration_id ?? "" },
          },
        ],
      }),
    );
    await ok(call(P, owner, "POST", "/drafts", { title: "New" }));
    const { view } = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Week 2",
        layout: "table",
        filter: 'week:"week 2"',
      }),
    );
    const { page } = await ok(
      call<Projects.FramedViewItems>(
        P,
        owner,
        "GET",
        "/views/" + String(view.number) + "/items",
      ),
    );
    expect(page.rows.map((r) => r.itemId)).toEqual([item.itemId]);
    const grid = await ok(
      call<Projects.Grid>(
        P,
        owner,
        "GET",
        "/views/1/grid?filter=" + encodeURIComponent('week:"Week 2"'),
      ),
    );
    expect(grid.total).toBe(1);
    // A title no item names: read for the filter, and the answer's fields resolve it.
    const { view: none } = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Week 3",
        layout: "table",
        filter: 'week:"Week 3"',
      }),
    );
    const empty = await ok(
      call<Projects.FramedViewItems>(
        P,
        owner,
        "GET",
        "/views/" + String(none.number) + "/items",
      ),
    );
    expect(empty.page.rows).toEqual([]);
    expect(
      empty.fields
        .find((f) => f.fieldId === week.fieldId)
        ?.iteration?.iterations.some((i) => i.title === "Week 3"),
    ).toBe(true);
  });

  it("keeps the iterations a patch couldn't see, and items still name theirs", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Kept sprints");
    const P = projectOf(p.id);
    const week = await weekly(P, owner, 10, 4);
    // Items naming old completed weeks: set by id, though the window doesn't hold them.
    const stored = await runInDurableObject(
      P,
      (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ iteration_id: string; title: string }>(
            "SELECT iteration_id, title FROM field_iterations WHERE field_id = ?",
            week.fieldId,
          )
          .toArray(),
    );
    const idOf = (title: string): string =>
      stored.find((r) => r.title === title)?.iteration_id ?? "";
    expect(week.iteration?.iterations.some((i) => i.title === "Week 2")).toBe(
      false,
    );
    const items: number[] = [];
    for (const title of ["Week 2", "Week 5"]) {
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
      );
      const { item: set, fields } = await ok(
        call<Projects.FramedItem>(
          P,
          owner,
          "PATCH",
          "/items/" + String(item.itemId),
          {
            values: [
              { fieldId: week.fieldId, value: { iterationId: idOf(title) } },
            ],
          },
        ),
      );
      expect(set.values).toContainEqual({
        fieldId: week.fieldId,
        kind: "iteration",
        iterationId: idOf(title),
      });
      expect(
        fields
          .find((f) => f.fieldId === week.fieldId)
          ?.iteration?.iterations.some((i) => i.id === idOf(title)),
      ).toBe(true);
      items.push(item.itemId);
    }
    // An id the field never held is still refused.
    expect(
      (
        await call(P, owner, "PATCH", "/items/" + String(items[0]), {
          values: [
            { fieldId: week.fieldId, value: { iterationId: "nothere" } },
          ],
        })
      ).status,
    ).toBe(422);

    // An editor that sees the window (3 completed) saves exactly what it saw.
    const { field: seen } = await ok(
      call<Projects.FramedField>(
        P,
        owner,
        "GET",
        "/fields/" + String(week.fieldId),
      ),
    );
    const shown = seen.iteration?.iterations ?? [];
    expect(shown.map((i) => i.title)).toEqual([
      "Week 8",
      "Week 9",
      "Week 10",
      "Week 11",
      "Week 12",
      "Week 13",
      "Week 14",
      "Week 15",
    ]);
    await ok(
      call(P, owner, "PATCH", "/fields/" + String(week.fieldId), {
        iteration: {
          startDate: shown[0]?.startDate,
          duration: 7,
          iterations: shown,
        },
      }),
    );
    expect(await storedIterations(P, week.fieldId)).toEqual(
      Array.from({ length: 15 }, (_, i) => "Week " + String(i + 1)),
    );
    // Each item still names its old week, and the answer's fields resolve it.
    for (const [i, title] of [
      [0, "Week 2"],
      [1, "Week 5"],
    ] as const) {
      const { item, fields } = await ok(
        call<Projects.FramedItem>(
          P,
          owner,
          "GET",
          "/items/" + String(items[i]),
        ),
      );
      expect(item.values).toContainEqual({
        fieldId: week.fieldId,
        kind: "iteration",
        iterationId: idOf(title),
      });
      expect(
        fields
          .find((f) => f.fieldId === week.fieldId)
          ?.iteration?.iterations.find((x) => x.id === idOf(title))?.title,
      ).toBe(title);
    }
    const { page, fields } = await ok(
      call<Projects.FramedItems>(P, owner, "GET", "/items"),
    );
    expect(page.rows).toHaveLength(2);
    expect(
      fields
        .find((f) => f.fieldId === week.fieldId)
        ?.iteration?.iterations.map((x) => x.title),
    ).toEqual([
      "Week 2",
      "Week 5",
      "Week 8",
      "Week 9",
      "Week 10",
      "Week 11",
      "Week 12",
      "Week 13",
      "Week 14",
      "Week 15",
    ]);

    // A patch dropping a week it saw drops that one, and only that one.
    await ok(
      call(P, owner, "PATCH", "/fields/" + String(week.fieldId), {
        iteration: {
          startDate: shown[0]?.startDate,
          duration: 7,
          iterations: shown.filter((x) => x.title !== "Week 15"),
        },
      }),
    );
    expect(await storedIterations(P, week.fieldId)).toEqual(
      Array.from({ length: 14 }, (_, i) => "Week " + String(i + 1)),
    );
  });

  it("sets values by the names people see, and answers a view's page with the view and its tabs", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "By name");
    const P = projectOf(p.id);
    for (const field of [
      { name: "Points", dataType: "NUMBER" },
      { name: "Due", dataType: "DATE" },
      {
        name: "Sprint",
        dataType: "ITERATION",
        iteration: { startDate: "2026-12-14", duration: 14, iterations: [] },
      },
    ])
      await ok(call(P, owner, "POST", "/fields", field));
    const { fields } = await ok(
      call<Projects.Framed>(P, owner, "GET", "/fields"),
    );
    const sprint = fields.find((f) => f.name === "Sprint")?.iteration
      ?.iterations[0];
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title: "One" }),
    );
    const set = (named: unknown) =>
      call<Projects.FramedItem>(
        P,
        owner,
        "PATCH",
        "/items/" + String(item.itemId),
        { named },
      );
    const { item: after } = await ok(
      set([
        { field: "status", value: "done" },
        { field: "Points", value: 3 },
        { field: "Due", value: "2027-01-05" },
        { field: "Sprint", value: sprint?.title },
      ]),
    );
    expect(after.values.map((v) => v.kind).sort()).toEqual([
      "date",
      "iteration",
      "number",
      "option",
    ]);
    // One wrong name refuses the whole write, and says what there is.
    const wrong = await set([
      { field: "Points", value: 8 },
      { field: "Status", value: "Shipped" },
    ]);
    expect(wrong.status).toBe(422);
    expect(JSON.stringify(wrong.body)).toContain("Todo, In Progress, Done");
    const nowhere = await set([{ field: "Size", value: 1 }]);
    expect(nowhere.status).toBe(422);
    expect(JSON.stringify(nowhere.body)).toContain("Points");
    const { item: same } = await ok(
      call<Projects.FramedItem>(
        P,
        owner,
        "GET",
        "/items/" + String(item.itemId),
      ),
    );
    expect(same.values).toEqual(after.values);
    const { item: cleared } = await ok(set([{ field: "Points", value: null }]));
    expect(cleared.values.map((v) => v.kind)).not.toContain("number");

    // View 0 is the first tab, whichever view was moved there.
    const { view: made } = await ok(
      call<{ view: Projects.ViewVal }>(P, owner, "POST", "/views", {
        name: "Board",
        layout: "board",
      }),
    );
    await ok(
      call(P, owner, "PATCH", "/views/" + String(made.number), { after: null }),
    );
    const first = await ok(
      call<Projects.FramedViewItems>(P, owner, "GET", "/views/0/items"),
    );
    expect(first.view.name).toBe("Board");
    expect(first.views.map((v) => v.name)).toEqual(["Board", "View 1"]);
    expect(first.page.rows.map((r) => r.itemId)).toEqual([item.itemId]);
    expect((await call(P, owner, "GET", "/views/99/items")).status).toBe(404);
  });

  it("changes one column of a board and one option of its field, and leaves the others", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Columns");
    const P = projectOf(p.id);
    const { fields } = await ok(
      call<Projects.Framed>(P, owner, "GET", "/fields"),
    );
    const status = fields.find((f) => f.name === "Status");
    const [todo, doing, done] = status?.options ?? [];
    if (
      status === undefined ||
      todo === undefined ||
      doing === undefined ||
      done === undefined
    )
      throw new Error("no Status");
    const column = (body: unknown) =>
      call<Projects.FramedView>(P, owner, "PATCH", "/views/1/column", body);
    await ok(column({ key: doing.id, limit: 3 }));
    await ok(column({ key: done.id, hidden: true }));
    await ok(column({ key: todo.id, limit: 9 }));
    const { view } = await ok(column({ key: todo.id, limit: null }));
    expect(view.columns).toEqual({
      limits: { [doing.id]: 3 },
      hidden: [done.id],
    });
    expect(
      (await ok(column({ key: done.id, hidden: false }))).view.columns,
    ).toEqual({ limits: { [doing.id]: 3 }, hidden: [] });
    expect((await column({ key: done.id, limit: 0 })).status).toBe(422);
    expect((await column({ key: done.id, limit: "3" })).status).toBe(400);
    expect((await column({ limit: 3 })).status).toBe(400);

    // An item done stays done when Done is renamed; the other options are as they were.
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title: "One" }),
    );
    const { item: set } = await ok(
      call<Projects.FramedItem>(
        P,
        owner,
        "PATCH",
        "/items/" + String(item.itemId),
        { named: [{ field: "Status", value: "Done" }] },
      ),
    );
    const option = (body: unknown) =>
      call<Projects.FramedField>(
        P,
        owner,
        "PATCH",
        "/fields/" + String(status.fieldId) + "/option",
        body,
      );
    const shipped = {
      id: done.id,
      name: "Shipped",
      color: "PINK",
      description: "Live",
    };
    expect((await ok(option(shipped))).field.options).toEqual([
      todo,
      doing,
      shipped,
    ]);
    expect(
      (
        await ok(
          call<Projects.FramedItem>(
            P,
            owner,
            "GET",
            "/items/" + String(item.itemId),
          ),
        )
      ).item.values,
    ).toEqual(set.values);
    expect((await option({ ...shipped, name: todo.name })).status).toBe(422);
    expect((await option({ ...shipped, id: "gone" })).status).toBe(404);
  });

  it("archives several items in one write, lists the latest archived first, and brings them back in place", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Archive");
    const P = projectOf(p.id);
    const ids: number[] = [];
    for (const title of ["One", "Two", "Three", "Four"])
      ids.push(
        (
          await ok(
            call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
          )
        ).item.itemId,
      );
    const [one = 0, two = 0, three = 0, four = 0] = ids;
    const set = async (items: readonly number[], archived: boolean) =>
      (
        await ok(
          call<Projects.FramedArchived>(P, owner, "POST", "/archive", {
            items,
            archived,
          }),
        )
      ).items.map((i) => i.itemId);
    const list = async (query: string) =>
      (
        await ok(
          call<Projects.FramedArchive>(P, owner, "GET", "/archive" + query),
        )
      ).page;
    const live = async () =>
      (
        await ok(call<Projects.FramedItems>(P, owner, "GET", "/items"))
      ).page.rows.map((r) => r.itemId);

    expect(await set([three], true)).toEqual([three]);
    await new Promise((r) => setTimeout(r, 5));
    // One there already, and one that isn't here, are left out of the answer.
    expect(await set([two, one, three, 9999], true)).toEqual([one, two]);
    expect(await live()).toEqual([four]);

    // Two went together, after Three: the latest first, a page at a time.
    const first = await list("?first=2");
    expect(first.rows.map((r) => r.itemId)).toEqual([two, one]);
    expect(first.total).toBe(3);
    const rest = await list("?first=2&after=" + String(first.after));
    expect(rest.rows.map((r) => r.itemId)).toEqual([three]);
    expect(rest.after).toBeNull();

    // Back where they were, and the directory's count with them.
    expect(await set([three, one], false)).toEqual([one, three]);
    expect(await live()).toEqual([one, three, four]);
    expect((await list("")).rows.map((r) => r.itemId)).toEqual([two]);
    const row = await projectByNumber(reads(env.directory), "p4801", p.number);
    expect(row?.items).toBe(3);
    // The counts kept on the Project's row (migration 0011's triggers) agree with its items, after
    // adds, archives, restores and a delete.
    const counts = () =>
      runInDurableObject(P, (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ all: number; open: number; n: number; m: number }>(
            'SELECT items_all AS "all", items_open AS open, (SELECT count(*) FROM items) AS n, ' +
              "(SELECT count(*) FROM items WHERE archived_at IS NULL) AS m FROM project",
          )
          .one(),
      );
    expect(await counts()).toEqual({ all: 4, open: 3, n: 4, m: 3 });
    for (const gone of [two, four])
      expect(
        (await call(P, owner, "DELETE", "/items/" + String(gone))).status,
      ).toBe(200);
    expect(await counts()).toEqual({ all: 2, open: 2, n: 2, m: 2 });
    // The archive's page, count and repositories read only the archived rows (items_archived).
    const plans = await runInDurableObject(P, (_o, state: DurableObjectState) =>
      [
        "SELECT item_id FROM items WHERE archived_at IS NOT NULL ORDER BY archived_at DESC, item_id DESC LIMIT 30",
        "SELECT count(*) AS n FROM items WHERE archived_at IS NOT NULL",
        "SELECT repo_id FROM items INDEXED BY items_archived WHERE archived_at IS NOT NULL AND repo_id IS NOT NULL GROUP BY repo_id ORDER BY max(archived_at) DESC LIMIT 100",
      ].map((q) =>
        state.storage.sql
          .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + q)
          .toArray()
          .map((r) => r.detail)
          .join("; "),
      ),
    );
    for (const plan of plans) expect(plan).toContain("items_archived");

    const status = async (body: unknown) =>
      (await call(P, owner, "POST", "/archive", body)).status;
    expect(await status({ items: [], archived: true })).toBe(400);
    expect(await status({ items: [one] })).toBe(400);
    expect(
      await status({
        items: Array.from({ length: 101 }, (_, i) => i + 1),
        archived: true,
      }),
    ).toBe(400);
  });

  it("drops a card in one write, says what it was, and refuses a stale one", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Board");
    const other = await makeProject(OWNER, "p4801", OWNER, "Other");
    const statusOf = async (id: number) =>
      (
        await ok(call<Projects.Framed>(projectOf(id), owner, "GET", "/fields"))
      ).fields.find((f) => f.name === "Status");
    const status = await statusOf(p.id);
    // Each Project's own option ids, as GitHub's.
    expect(status?.options.map((o) => o.id)).not.toEqual(
      (await statusOf(other.id))?.options.map((o) => o.id),
    );
    const draft = async (title: string) =>
      (
        await ok(
          call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/drafts", {
            title,
          }),
        )
      ).item;
    const a = await draft("A");
    const b = await draft("B");
    // The directory counts them, for a list that doesn't open each Project.
    expect(
      await projectByNumber(reads(env.directory), "p4801", p.number),
    ).toMatchObject({ items: 2, fields: 11 });
    const done = status?.options.find((o) => o.name === "Done");
    const dropped = await ok(
      call<Projects.ChangedItem>(
        projectOf(p.id),
        owner,
        "PATCH",
        "/items/" + String(b.itemId),
        {
          values: [{ fieldId: status?.fieldId, value: { optionId: done?.id } }],
          position: { after: null },
          expect: b.updatedAt,
        },
      ),
    );
    expect(dropped.before).toEqual({
      values: [{ fieldId: status?.fieldId, value: null }],
      after: a.itemId,
    });
    expect(dropped.item.position < a.position).toBe(true);
    // Read before that drop: told, with the item as it is now.
    const stale = await call<Projects.FramedItem>(
      projectOf(p.id),
      owner,
      "PUT",
      "/items/" + String(b.itemId) + "/position",
      { after: a.itemId, expect: b.updatedAt - 1 },
    );
    expect(stale.status).toBe(409);
    expect(stale.body.item.itemId).toBe(b.itemId);
  });

  it("is deleted by an admin, and the directory forgets it", async () => {
    const p = await makeProject(OWNER, "p4801", OWNER, "Gone");
    await ok(call(projectOf(p.id), await sealOf(OWNER), "DELETE", "/"));
    expect(
      await projectByNumber(reads(env.directory), "p4801", p.number),
    ).toBeUndefined();
    expect(
      (await call(projectOf(p.id), await sealOf(OWNER), "GET", "/")).status,
    ).toBe(404);
  });
});

describe("its items follow their issues", () => {
  const members = (repoId: number) =>
    runInDurableObject(repoOf(repoId), (_o, state: DurableObjectState) =>
      state.storage.sql
        .exec<{
          number: number;
          project_id: number;
          item_id: number;
          pending: number;
          status_name: string | null;
        }>(
          "SELECT number, project_id, item_id, pending, status_name FROM project_items ORDER BY project_id",
        )
        .toArray(),
    );

  it("adds a repository's issues in one batch, each with the column's Status, and says which were here or unread", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Batch");
    const repo = await makeRepo(OWNER);
    const open = async (title: string) =>
      (
        await ok(
          call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
            title,
            body: "",
          }),
        )
      ).number;
    const [one, two, three] = [
      await open("One"),
      await open("Two"),
      await open("Three"),
    ];
    const at = { repoId: repo.id, owner: "p4801", repo: repo.name };
    const { item: first } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/items", {
        ...at,
        number: one,
      }),
    );
    const view = await ok(
      call<Projects.ProjectView>(projectOf(p.id), owner, "GET", "/"),
    );
    const status = view.fieldVals.find((f) => f.name === "Status");
    const doing = status?.options.find((o) => o.name === "In Progress");
    if (status === undefined || doing === undefined)
      throw new Error("no Status field");
    const batch = await ok(
      call<Projects.FramedItemsAdded>(
        projectOf(p.id),
        owner,
        "POST",
        "/items/batch",
        {
          ...at,
          numbers: [one, two, three, 999, two],
          values: [{ fieldId: status.fieldId, value: { optionId: doing.id } }],
        },
      ),
    );
    expect(
      batch.added.map((i) =>
        i.content.type === "Issue" ? i.content.facts.title : i.content.type,
      ),
    ).toEqual(["Two", "Three"]);
    expect(
      batch.added.every((i) =>
        i.values.some(
          (v) =>
            v.fieldId === status.fieldId &&
            v.kind === "option" &&
            v.optionId === doing.id,
        ),
      ),
    ).toBe(true);
    expect(batch.already).toEqual([one]);
    expect(batch.unreadable).toEqual([999]);
    // Its Repo holds each membership with the Status it has; the one already here kept its own.
    const held = await members(repo.id);
    expect(
      held
        .filter((m) => m.project_id === p.id)
        .map((m) => [m.number, m.status_name])
        .sort((a, b) => Number(a[0]) - Number(b[0])),
    ).toEqual([
      [one, null],
      [two, "In Progress"],
      [three, "In Progress"],
    ]);
    expect(
      held.find((m) => m.number === one && m.project_id === p.id)?.item_id,
    ).toBe(first.itemId);
    // Someone who can't read the repository adds none of it, and learns nothing of what's there.
    const theirs = await makeProject(STRANGER, "p4803", STRANGER, "Theirs");
    const none = await ok(
      call<Projects.FramedItemsAdded>(
        projectOf(theirs.id),
        await sealOf(STRANGER),
        "POST",
        "/items/batch",
        { ...at, numbers: [one, 999], values: [] },
      ),
    );
    expect([none.added, none.already, none.unreadable]).toEqual([
      [],
      [],
      [one, 999],
    ]);
    // A value that doesn't fit refuses the whole batch, before anything is added.
    const four = await open("Four");
    expect(
      (
        await call(projectOf(p.id), owner, "POST", "/items/batch", {
          ...at,
          numbers: [four],
          values: [{ fieldId: status.fieldId, value: { optionId: "nope" } }],
        })
      ).status,
    ).toBe(422);
    expect((await members(repo.id)).some((m) => m.number === four)).toBe(false);
  });

  it("records the membership at the add, and a change reaches the item through the Repo's queue, closed → Done", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Follow");
    const gone = await makeProject(OWNER, "p4801", OWNER, "Deleted later");
    const repo = await makeRepo(OWNER);
    const opened = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "Ship it",
        body: "",
      }),
    );
    const add = {
      repoId: repo.id,
      owner: "p4801",
      repo: repo.name,
      number: opened.number,
    };
    const { item } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/items", add),
    );
    const { item: other } = await ok(
      call<Projects.FramedItem>(
        projectOf(gone.id),
        owner,
        "POST",
        "/items",
        add,
      ),
    );
    expect(await members(repo.id)).toEqual([
      {
        number: opened.number,
        project_id: p.id,
        item_id: item.itemId,
        pending: 0,
        status_name: null,
      },
      {
        number: opened.number,
        project_id: gone.id,
        item_id: other.itemId,
        pending: 0,
        status_name: null,
      },
    ]);
    await ok(call(projectOf(gone.id), owner, "DELETE", "/"));

    // Two changes, one message per Project: the second finds each already waiting.
    await ok(
      call(
        repoOf(repo.id),
        owner,
        "PATCH",
        "/issues/" + String(opened.number),
        {
          title: "Shipped",
        },
      ),
    );
    await ok(
      call(
        repoOf(repo.id),
        owner,
        "PATCH",
        "/issues/" + String(opened.number),
        {
          state: "closed",
        },
      ),
    );
    expect((await members(repo.id)).map((m) => m.pending)).toEqual([1, 1]);
    const queued = await runInDurableObject(
      repoOf(repo.id),
      (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM actor_queue WHERE type = 'project-items/facts'",
          )
          .toArray()[0]?.n,
    );
    expect(queued).toBe(2);
    await runDurableObjectAlarm(repoOf(repo.id));

    const now = await ok(
      call<Projects.FramedItem>(
        projectOf(p.id),
        owner,
        "GET",
        "/items/" + String(item.itemId),
      ),
    );
    if (now.item.content.type !== "Issue") throw new Error("not an issue");
    expect(now.item.content.facts.title).toBe("Shipped");
    expect(now.item.content.facts.state).toBe("closed");
    const status = now.fields.find((f) => f.name === "Status");
    const done = status?.options.find((o) => o.name === "Done");
    expect(now.item.values.find((v) => v.fieldId === status?.fieldId)).toEqual({
      fieldId: status?.fieldId,
      kind: "option",
      optionId: done?.id,
    });
    // The deleted Project answered 404: its membership is gone; the other's waits no more.
    expect(await members(repo.id)).toEqual([
      {
        number: opened.number,
        project_id: p.id,
        item_id: item.itemId,
        pending: 0,
        status_name: "Done",
      },
    ]);

    // Status set by hand on a closed item stays when the issue changes again.
    const todo = status?.options.find((o) => o.name === "Todo");
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/items/" + String(item.itemId), {
        values: [{ fieldId: status?.fieldId, value: { optionId: todo?.id } }],
      }),
    );
    await ok(
      call(
        repoOf(repo.id),
        owner,
        "PATCH",
        "/issues/" + String(opened.number),
        {
          title: "Shipped, twice",
        },
      ),
    );
    await runDurableObjectAlarm(repoOf(repo.id));
    const later = await ok(
      call<Projects.FramedItem>(
        projectOf(p.id),
        owner,
        "GET",
        "/items/" + String(item.itemId),
      ),
    );
    expect(
      later.item.values.find((v) => v.fieldId === status?.fieldId),
    ).toEqual({ fieldId: status?.fieldId, kind: "option", optionId: todo?.id });

    // The Status set by hand reached the Repo with the write; its list reads it.
    const listed = await ok(
      call<{
        rows: { projectId: number; itemId: number; status: unknown }[];
        total: number;
      }>(
        repoOf(repo.id),
        owner,
        "GET",
        "/project-items/" + String(opened.number),
      ),
    );
    expect(listed).toEqual({
      rows: [
        {
          projectId: p.id,
          itemId: item.itemId,
          status: { optionId: todo?.id, name: "Todo" },
        },
      ],
      total: 1,
      after: null,
    });
    // Home's ask: which Projects a few issues are on, in one read; a number on none is left out.
    const projectsOf = () =>
      ok(
        call<{ projects: { projectId: number; numbers: number[] }[] }>(
          repoOf(repo.id),
          owner,
          "GET",
          "/project-items/projects?numbers=" + String(opened.number) + ",9999",
        ),
      );
    expect(await projectsOf()).toEqual({
      projects: [{ projectId: p.id, numbers: [opened.number] }],
    });
    // Within the rows it declares, which don't grow with the Projects an issue is on.
    const used = await rowsOf(repoOf(repo.id), projectsOf);
    const most = declared(
      PROJECT_ITEMS_ROUTES,
      "GET",
      "/project-items/projects",
    );
    expect(used.read).toBeLessThanOrEqual(most.read);
    expect(used.written).toBeLessThanOrEqual(most.written);

    // Deleting the item ends the membership in the Repo, and answers the item as it was.
    const deleted = await ok(
      call<{ item: { itemId: number; content: { type: string } } }>(
        projectOf(p.id),
        owner,
        "DELETE",
        "/items/" + String(item.itemId),
      ),
    );
    expect(deleted.item.itemId).toBe(item.itemId);
    expect(deleted.item.content.type).toBe("Issue");
    expect(await members(repo.id)).toEqual([]);
  });

  it("sends a parent's new title to its sub-issues' items, as the Parent issue column shows it", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Parents");
    const repo = await makeRepo(OWNER);
    const open = async (title: string) =>
      (
        await ok(
          call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
            title,
            body: "",
          }),
        )
      ).number;
    const parent = await open("Plan the harbor");
    const child = await open("Paint the pier");
    await ok(
      call(
        repoOf(repo.id),
        owner,
        "POST",
        "/issues/" + String(parent) + "/sub_issues",
        { sub_issue_id: child },
      ),
    );
    await runDurableObjectAlarm(repoOf(repo.id));
    const { item } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number: child,
      }),
    );
    const parentTitle = async () => {
      const now = await ok(
        call<Projects.FramedItem>(
          projectOf(p.id),
          owner,
          "GET",
          "/items/" + String(item.itemId),
        ),
      );
      if (now.item.content.type !== "Issue") throw new Error("not an issue");
      return now.item.content.facts.parentTitle;
    };
    expect(await parentTitle()).toBe("Plan the harbor");
    await ok(
      call(repoOf(repo.id), owner, "PATCH", "/issues/" + String(parent), {
        title: "Plan the new harbor",
      }),
    );
    await runDurableObjectAlarm(repoOf(repo.id));
    expect(await parentTitle()).toBe("Plan the new harbor");
  });

  it("fills what it keeps on waking with a read of each table, 1 + fields + options + iterations + views", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Woken");
    const P = projectOf(p.id);
    await ok(
      call(P, owner, "POST", "/fields", {
        name: "Size",
        dataType: "SINGLE_SELECT",
        options: [
          { name: "S", color: "GRAY", description: "" },
          { name: "M", color: "BLUE", description: "" },
          { name: "L", color: "RED", description: "" },
        ],
      }),
    );
    const page = () => ok(call(P, owner, "GET", "/views/1/items?first=10"));
    await page();
    const warm = await rowsOf(P, page);
    const cold = await rowsOf(P, async () => {
      await runInDurableObject(P, (_o, state: DurableObjectState) => {
        ProjectsSql.forget(state.storage.sql);
      });
      return page();
    });
    const tables = await runInDurableObject(
      P,
      (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT (SELECT count(*) FROM fields) + (SELECT count(*) FROM field_options) + " +
              "(SELECT count(*) FROM field_iterations) + (SELECT count(*) FROM views) AS n",
          )
          .one().n,
    );
    expect(cold.read - warm.read).toBeLessThanOrEqual(1 + tables);
    expect(cold.written).toBe(warm.written);
  });

  it("pages a view in its own order down the index, and a sorted one from the items it keeps current", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Paged");
    const P = projectOf(p.id);
    const { field: points } = await ok(
      call<{ field: Projects.FieldVal }>(P, owner, "POST", "/fields", {
        name: "Points",
        dataType: "NUMBER",
      }),
    );
    const ids: number[] = [];
    for (let i = 1; i <= 60; i++)
      ids.push(
        (
          await ok(
            call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
              title: "Item " + String(i),
            }),
          )
        ).item.itemId,
      );
    const setPoints = (id: number, n: number | null) =>
      ok(
        call(P, owner, "PATCH", "/items/" + String(id), {
          values: [
            {
              fieldId: points.fieldId,
              value: n === null ? null : { number: n },
            },
          ],
        }),
      );
    for (const [i, id] of ids.slice(0, 20).entries())
      await setPoints(id, i % 7);
    const pageOf = (n: number, after: string | null) =>
      ok(
        call<Projects.FramedViewItems>(
          P,
          owner,
          "GET",
          "/views/" +
            String(n) +
            "/items?first=25" +
            (after === null ? "" : "&after=" + encodeURIComponent(after)),
        ),
      );
    const whole = async (n: number) => {
      const seenIds: number[] = [];
      let after: string | null = null;
      let total = 0;
      do {
        const got: Projects.FramedViewItems = await pageOf(n, after);
        seenIds.push(...got.page.rows.map((r) => r.itemId));
        ({ after } = got.page);
        total = got.page.total;
      } while (after !== null);
      return { ids: seenIds, total };
    };
    // View 1 has no filter or sort: the Project's order, a page at a time, read down the index.
    expect(await whole(1)).toEqual({ ids, total: 60 });
    const coldPage = () =>
      rowsOf(P, async () => {
        await runInDurableObject(P, (_o, state: DurableObjectState) => {
          ProjectsSql.forget(state.storage.sql);
        });
        return pageOf(1, null);
      });
    const coldAt60 = await coldPage();

    const { view } = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Most points",
        layout: "table",
        filter: "points:>=1",
        sortBy: [{ fieldId: points.fieldId, direction: "desc" }],
      }),
    );
    // What the object keeps, after each write, is what a fresh read gives.
    const kept = async (why: string) => {
      const warm = await whole(view.number);
      await runInDurableObject(P, (_o, state: DurableObjectState) => {
        ProjectsSql.forget(state.storage.sql);
      });
      expect(warm, why).toEqual(await whole(view.number));
      return warm;
    };
    const start = await kept("as made");
    expect(start.total).toBe(17);
    const warmAt60 = await rowsOf(P, () => pageOf(view.number, null));

    const [a = 0, b = 0, c = 0, d = 0] = ids.slice(30);
    await setPoints(a, 9);
    await setPoints(ids[1] ?? 0, null);
    expect((await kept("values set and cleared")).ids[0]).toBe(a);
    await ok(
      call(P, owner, "PATCH", "/items/" + String(b), {
        values: [{ fieldId: points.fieldId, value: { number: 9 } }],
        position: { after: null },
      }),
    );
    // Equal points keep the Project's order: b, moved to the top, comes before a.
    expect((await kept("moved")).ids.slice(0, 2)).toEqual([b, a]);
    await ok(
      call(P, owner, "POST", "/archive", { items: [a], archived: true }),
    );
    expect((await kept("archived")).ids).not.toContain(a);
    await ok(
      call(P, owner, "POST", "/archive", { items: [a], archived: false }),
    );
    expect((await kept("restored")).ids).toContain(a);
    await ok(call(P, owner, "DELETE", "/items/" + String(b)));
    expect((await kept("deleted")).ids).not.toContain(b);
    await ok(
      call(P, owner, "PATCH", "/items/" + String(c), {
        draft: { title: "Renamed", body: null },
        values: [{ fieldId: points.fieldId, value: { number: 4 } }],
      }),
    );
    const { item: added } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title: "New" }),
    );
    await setPoints(added.itemId, 5);
    await setPoints(d, 2);
    const end = await kept("renamed and added");
    expect(end.ids).toContain(added.itemId);
    expect(end.ids).toContain(c);

    // Twice the items: a cold page in the Project's order, and a warm page of the sorted view, read
    // what they read at 60 (a page's rows and values, what the object keeps), not the items.
    for (let i = 1; i <= 60; i++)
      await ok(
        call(P, owner, "POST", "/drafts", { title: "More " + String(i) }),
      );
    const coldAt120 = await coldPage();
    await pageOf(view.number, null);
    const warmAt120 = await rowsOf(P, () => pageOf(view.number, null));
    expect(coldAt120.read).toBeLessThanOrEqual(coldAt60.read);
    expect(warmAt120.read).toBeLessThanOrEqual(warmAt60.read);
  });

  it("draws a table in its own order a page at a time, reading the same rows at 60 items as at 120", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "A long table");
    const P = projectOf(p.id);
    const ids: number[] = [];
    const add = async (n: number) => {
      for (let i = 1; i <= n; i++)
        ids.push(
          (
            await ok(
              call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
                title: "Row " + String(ids.length + 1),
              }),
            )
          ).item.itemId,
        );
    };
    await add(60);
    const page = (after: string | null) =>
      ok(
        call<Projects.Grid>(
          P,
          owner,
          "GET",
          "/views/1/grid?layout=table&perCell=25" +
            (after === null
              ? ""
              : "&group=all&column=all&after=" + encodeURIComponent(after)),
        ),
      );
    const whole = async () => {
      const got: number[] = [];
      let after: string | null = null;
      let total = 0;
      do {
        const g: Projects.Grid = await page(after);
        const cell = g.groups[0]?.cells[0];
        got.push(...(cell?.rows ?? []).map((r) => r.itemId));
        after = cell?.after ?? null;
        total = g.total;
        expect(cell?.count).toBe(total);
      } while (after !== null);
      return { got, total };
    };
    expect(await whole()).toEqual({ got: ids, total: 60 });
    const cold = () =>
      rowsOf(P, async () => {
        await runInDurableObject(P, (_o, state: DurableObjectState) => {
          ProjectsSql.forget(state.storage.sql);
        });
        return page(null);
      });
    const at60 = await cold();
    await add(60);
    expect(await whole()).toEqual({ got: ids, total: 120 });
    const at120 = await cold();
    expect(at120.read).toBeLessThanOrEqual(at60.read);
  });

  it("says past 10,000 open items that it can't filter yet, still pages in order, and pauses auto-archive", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Too many");
    const P = projectOf(p.id);
    await ok(
      call(P, owner, "PUT", "/workflows/auto-archive", {
        enabled: true,
        filter: "is:closed",
      }),
    );
    const paused = async () =>
      (await ok(call<Projects.FramedWorkflows>(P, owner, "GET", "/workflows")))
        .autoArchivePaused;
    expect(await paused()).toBeNull();
    // One past Projects.MAX_COPIED_ITEMS.
    const open = 10_001;
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      const sql = state.storage.sql;
      const creator = { id: 1, login: "p4801", type: "User" } as const;
      ProjectsSql.takeItemIds(sql, open).forEach((id, i) =>
        ProjectsSql.insertItem(
          sql,
          id,
          {
            type: "DraftIssue",
            draft: { title: "Item " + String(i), body: "", assignees: [] },
          },
          creator,
          i,
        ),
      );
    });
    const refused = await call(
      P,
      owner,
      "GET",
      "/views/1/grid?filter=" + encodeURIComponent("Item"),
    );
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain("10,001 open items");
    // In its own order, a page, at any size.
    const items = await ok(
      call<Projects.FramedViewItems>(P, owner, "GET", "/views/1/items?first=5"),
    );
    expect([items.page.rows.length, items.page.total]).toEqual([5, open]);
    const table = await ok(
      call<Projects.Grid>(
        P,
        owner,
        "GET",
        "/views/1/grid?layout=table&perCell=5",
      ),
    );
    expect(table.total).toBe(open);
    expect(await paused()).toContain("10,001 open items");
  });

  it("sets an item, and pages its archived items, for the same rows at 100 items as at 200", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Growing");
    const P = projectOf(p.id);
    const { field: points } = await ok(
      call<{ field: Projects.FieldVal }>(P, owner, "POST", "/fields", {
        name: "Points",
        dataType: "NUMBER",
      }),
    );
    const ids: number[] = [];
    const add = async (n: number) => {
      for (let i = 0; i < n; i++)
        ids.push(
          (
            await ok(
              call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
                title: "Item " + String(ids.length + 1),
              }),
            )
          ).item.itemId,
        );
    };
    await add(100);
    await ok(
      call(P, owner, "POST", "/archive", {
        items: ids.slice(10, 16),
        archived: true,
      }),
    );
    // The last item: everything else is ahead of it.
    const set = (n: number) =>
      rowsOf(P, () =>
        ok(
          call(P, owner, "PATCH", "/items/" + String(ids[99]), {
            values: [{ fieldId: points.fieldId, value: { number: n } }],
          }),
        ),
      );
    const archivedPages = async () => {
      const first = await ok(
        call<Projects.FramedItems>(
          P,
          owner,
          "GET",
          "/items?archived=yes&first=3",
        ),
      );
      const second = await rowsOf(P, () =>
        ok(
          call<Projects.FramedItems>(
            P,
            owner,
            "GET",
            "/items?archived=yes&first=3&after=" +
              encodeURIComponent(first.page.after ?? ""),
          ),
        ),
      );
      const firstRows = await rowsOf(P, () =>
        ok(call(P, owner, "GET", "/items?archived=yes&first=3")),
      );
      return {
        first: firstRows.read,
        second: second.read,
        ids: first.page.rows.map((r) => r.itemId),
      };
    };
    await set(1);
    const setAt100 = await set(2);
    const pagesAt100 = await archivedPages();
    expect(pagesAt100.ids).toEqual(ids.slice(10, 13));
    await add(100);
    await set(3);
    const setAt200 = await set(4);
    const pagesAt200 = await archivedPages();
    expect(setAt200.read).toBeLessThanOrEqual(setAt100.read);
    expect(pagesAt200.first).toBeLessThanOrEqual(pagesAt100.first);
    expect(pagesAt200.second).toBeLessThanOrEqual(pagesAt100.second);
    const plans = await runInDurableObject(P, (_o, state: DurableObjectState) =>
      [
        "SELECT item_id FROM items WHERE (position, item_id) < (1, 1) ORDER BY position DESC, item_id DESC LIMIT 1",
        "SELECT item_id FROM items WHERE archived_at IS NOT NULL AND (position, item_id) > (1, 1) ORDER BY position, item_id LIMIT 4",
      ].map((q) =>
        state.storage.sql
          .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + q)
          .toArray()
          .map((r) => r.detail)
          .join("; "),
      ),
    );
    expect(plans[0]).toContain("items_position");
    expect(plans[1]).toContain("items_archived_order");
    for (const plan of plans) expect(plan).not.toContain("TEMP B-TREE");
  });

  it("reads its open items once a wake, at open items × (1 + values set) rows", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Many");
    const P = projectOf(p.id);
    const { field: points } = await ok(
      call<{ field: Projects.FieldVal }>(P, owner, "POST", "/fields", {
        name: "Points",
        dataType: "NUMBER",
      }),
    );
    const { field: note } = await ok(
      call<{ field: Projects.FieldVal }>(P, owner, "POST", "/fields", {
        name: "Note",
        dataType: "TEXT",
      }),
    );
    // WAKE_ITEMS=10000 measures the larger figure; the suite holds the bound at 1,000.
    const open = 1000;
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      const sql = state.storage.sql;
      const creator = { id: 1, login: "p4801", type: "User" } as const;
      const ids = ProjectsSql.takeItemIds(sql, open + 500);
      ids.forEach((id, i) => {
        ProjectsSql.insertItem(
          sql,
          id,
          {
            type: "DraftIssue",
            draft: { title: "Item " + String(i), body: "", assignees: [] },
          },
          creator,
          i,
        );
        ProjectsSql.setValue(
          sql,
          id,
          points.fieldId,
          { kind: "number", number: i % 13 },
          i,
        );
        ProjectsSql.setValue(
          sql,
          id,
          note.fieldId,
          { kind: "text", text: "n" + String(i) },
          i,
        );
        if (i >= open) ProjectsSql.setArchived(sql, id, i, i);
      });
    });
    let count = 0;
    const read = await rowsOf(P, () =>
      runInDurableObject(P, (_o, state: DurableObjectState) => {
        ProjectsSql.forget(state.storage.sql);
        count = ProjectsSql.selectLiveItems(state.storage.sql).length;
      }),
    );
    expect(count).toBe(open);
    // Each item's row and the step past its last value, and each value: not the archived ones.
    expect(read.read).toBeLessThanOrEqual(open * (2 + 2) + 1);
    const plan = await runInDurableObject(P, (_o, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT i.item_id FROM items i LEFT JOIN item_values v ON v.item_id = i.item_id WHERE i.archived_at IS NULL ORDER BY i.position, i.item_id",
        )
        .toArray()
        .map((r) => r.detail)
        .join("; "),
    );
    expect(plan).toContain("items_open");
    expect(plan).not.toContain("TEMP B-TREE");
    // Kept: the second ask reads nothing.
    const again = await rowsOf(P, () =>
      runInDurableObject(P, (_o, state: DurableObjectState) => {
        ProjectsSql.selectLiveItems(state.storage.sql);
      }),
    );
    expect(again.read).toBe(0);
  });

  it("finds its archive's repositories one index entry each, however many items are archived", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Shelved a lot");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const numbers: number[] = [];
    for (let i = 1; i <= 12; i++)
      numbers.push(
        (
          await ok(
            call<{ number: number }>(
              repoOf(repo.id),
              owner,
              "POST",
              "/issues",
              {
                title: "Shelf " + String(i),
              },
            ),
          )
        ).number,
      );
    const added = await ok(
      call<Projects.FramedItemsAdded>(P, owner, "POST", "/items/batch", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        numbers,
        values: [],
      }),
    );
    await ok(
      call(P, owner, "POST", "/archive", {
        items: added.added.map((i) => i.itemId),
        archived: true,
      }),
    );
    let repos: number[] = [];
    const used = await rowsOf(P, () =>
      runInDurableObject(P, (_o, state: DurableObjectState) => {
        repos = ProjectsSql.selectArchivedRepos(state.storage.sql);
      }),
    );
    expect(repos).toEqual([repo.id]);
    // A few rows for the repository and the step past it (5 measured), not the twelve items.
    expect(used.read).toBeLessThanOrEqual(6);
    const plan = await runInDurableObject(P, (_o, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT min(repo_id) FROM items WHERE archived_at IS NOT NULL AND repo_id IS NOT NULL AND repo_id > 0",
        )
        .toArray()
        .map((r) => r.detail)
        .join("; "),
    );
    expect(plan).toContain("items_archived_repo");
    expect(plan).not.toContain("TEMP B-TREE");
    // And a search of the archive still finds them.
    const found = await ok(
      call<Projects.FramedArchive>(P, owner, "GET", "/archive?query=Shelf"),
    );
    expect(found.page.total).toBe(12);
  });

  it("adds a draft and a field to a 100-item Project for the rows it declares, as to an empty one", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "A hundred");
    const P = projectOf(p.id);
    const draft = (title: string) =>
      ok(call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }));
    for (let i = 1; i <= 100; i++) await draft("Item " + String(i));
    const most = (method: string, path: string) =>
      declared(PROJECTS_ROUTES, method, path);
    const added = await rowsOf(P, () => draft("One more"));
    expect(added.read).toBeLessThanOrEqual(most("POST", "/drafts").read);
    expect(added.written).toBeLessThanOrEqual(most("POST", "/drafts").written);
    const field = await rowsOf(P, () =>
      ok(call(P, owner, "POST", "/fields", { name: "Due", dataType: "DATE" })),
    );
    expect(field.read).toBeLessThanOrEqual(most("POST", "/fields").read);
    expect(field.written).toBeLessThanOrEqual(most("POST", "/fields").written);
  });

  it("says an issue's linked pull requests and a pull request's reviewers, as they change", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Linked");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const other = await makeRepo(OWNER);
    const R = repoOf(repo.id);
    const invited = await ok(
      call(tenantOf(OWNER), owner, "POST", "/reach/invitations", {
        kind: "repo",
        repoId: repo.id,
        inviteeId: MEMBER,
        role: "write",
      }),
    );
    const invite = String(Reflect.get(Object(invited), "inviteId"));
    await ok(
      call(
        tenantOf(OWNER),
        await sealOf(MEMBER),
        "POST",
        "/reach/invitations/" + invite + "/accept",
      ),
    );
    const { number: issue } = await ok(
      call<{ number: number }>(R, owner, "POST", "/issues", {
        title: "Wrap the header",
        body: "",
      }),
    );
    const open = async (
      at: { id: number },
      title: string,
      body: string,
    ): Promise<number> =>
      (
        await ok(
          call<Pulls.Stored>(repoOf(at.id), owner, "POST", "/pulls", {
            title,
            body,
            head: { ref: title, oid: "b".repeat(40), repoId: at.id },
            base: { ref: "main", oid: "a".repeat(40), repoId: at.id },
          }),
        )
      ).issue.number;
    const add = async (number: number): Promise<number> =>
      (
        await ok(
          call<Projects.FramedItem>(P, owner, "POST", "/items", {
            repoId: repo.id,
            owner: "p4801",
            repo: repo.name,
            number,
          }),
        )
      ).item.itemId;
    const factsOf = async (itemId: number) => {
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "GET", "/items/" + String(itemId)),
      );
      if (item.content.type !== "Issue" && item.content.type !== "PullRequest")
        throw new Error("no content");
      return item.content.facts;
    };

    const issueItem = await add(issue);
    expect((await factsOf(issueItem)).linkedPulls).toEqual([]);

    // A pull request here names it, and one in another private repository does too: only the first is
    // said, since whoever reads the item may not read the other.
    const pull = await open(repo, "wrap", "Fixes #" + String(issue));
    await open(
      other,
      "elsewhere",
      "For p4801/" + repo.name + "#" + String(issue),
    );
    await runDurableObjectAlarm(repoOf(other.id));
    await runDurableObjectAlarm(R);
    const linked = { number: pull, title: "wrap", merged: false, draft: false };
    expect((await factsOf(issueItem)).linkedPulls).toEqual([
      { ...linked, state: "open" },
    ]);

    // The pull request closes: the issue didn't change, and its item says so.
    await ok(
      call(R, owner, "PATCH", "/pulls/" + String(pull), { state: "closed" }),
    );
    await runDurableObjectAlarm(R);
    expect((await factsOf(issueItem)).linkedPulls).toEqual([
      { ...linked, state: "closed" },
    ]);

    // A reviewer is asked, then approves.
    const asking = await open(repo, "review-me", "");
    const pullItem = await add(asking);
    expect((await factsOf(pullItem)).reviewers).toEqual([]);
    const member = { id: MEMBER, login: "p4802", type: "User" };
    const path = "/pulls/" + String(asking);
    await ok(
      call(R, owner, "POST", path + "/requested_reviewers", {
        reviewers: [MEMBER],
      }),
    );
    await runDurableObjectAlarm(R);
    expect((await factsOf(pullItem)).reviewers).toEqual([
      { person: member, word: "requested" },
    ]);
    await ok(
      call(R, await sealOf(MEMBER), "POST", path + "/reviews", {
        event: "APPROVE",
      }),
    );
    await runDurableObjectAlarm(R);
    expect((await factsOf(pullItem)).reviewers).toEqual([
      { person: member, word: "approved" },
    ]);

    // Items from before the two were kept are told once, by the migration.
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE items SET facts = json_remove(facts, '$.linkedPulls', '$.reviewers')",
      );
    });
    expect(await factsOf(pullItem)).not.toHaveProperty("reviewers");
    await runInDurableObject(R, (o: RepoDomain, state: DurableObjectState) => {
      const { sql } = state.storage;
      sql.exec("DROP INDEX issue_events_xref_source");
      sql.exec("DELETE FROM _schema");
      o.schema.forget();
      sql.exec(
        "DELETE FROM _migrations WHERE aspect = 'project-items' AND version = 5",
      );
    });
    await ok(call(R, owner, "GET", "/issues/" + String(issue)));
    await runDurableObjectAlarm(R);
    expect((await factsOf(issueItem)).linkedPulls).toHaveLength(1);
    expect((await factsOf(pullItem)).reviewers).toHaveLength(1);
  });

  it("keeps no copy of an issue's text: asked for it, it says what the issue says now, to who can read it", async () => {
    const owner = await sealOf(OWNER);
    // The member reads the organization's Project as its member, whichever tests ran before this one.
    await join(ORG, MEMBER).catch(() => undefined);
    const p = await makeProject(ORG, "projorg", OWNER, "Says it now");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const { number } = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "Reworded",
        body: "The first wording",
      }),
    );
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number,
      }),
    );
    const { item: draft } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
        title: "A draft",
        body: "The draft's own text",
      }),
    );
    const texts = async (by: string, ...ids: number[]) =>
      call<Projects.ItemTexts>(
        P,
        by,
        "GET",
        "/items/texts?items=" + ids.join(","),
      );
    const stored = () =>
      runInDurableObject(P, (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ facts: string }>("SELECT facts FROM items ORDER BY item_id")
          .toArray()
          .map((r) => r.facts),
      );
    expect((await stored())[0]).not.toContain("The first wording");
    expect((await ok(texts(owner, item.itemId, draft.itemId))).texts).toEqual([
      { itemId: item.itemId, body: "The first wording" },
    ]);

    await ok(
      call(repoOf(repo.id), owner, "PATCH", "/issues/" + String(number), {
        body: "The second wording",
      }),
    );
    // Before the repository has told the Project anything.
    expect((await ok(texts(owner, item.itemId))).texts).toEqual([
      { itemId: item.itemId, body: "The second wording" },
    ]);
    await runDurableObjectAlarm(repoOf(repo.id));
    expect((await stored())[0]).not.toContain("wording");

    // A member reads the Project and not the private repository; a stranger reads neither.
    expect(
      await texts(await sealOf(MEMBER), item.itemId, draft.itemId),
    ).toEqual({ status: 200, body: { texts: [] } });
    expect((await texts(await sealOf(STRANGER), item.itemId)).status).toBe(404);
    // Nor is the issue in a member's chart, which says one item is left out.
    const drawn = await ok(
      call<Projects.Insights>(P, await sealOf(MEMBER), "GET", "/insights"),
    );
    expect([drawn.total, drawn.unread]).toEqual([1, 1]);

    // A token says what it says of the repository itself: without Issues, no issue's text.
    const token = async (scopes: Record<string, "read">) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...person(OWNER),
          token: {
            id: "texts",
            scopes: { organization_projects: "read", ...scopes },
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
    const held = async (scopes: Record<string, "read">) =>
      (await ok(texts(await token(scopes), item.itemId))).texts.length;
    expect([
      await held({}),
      await held({ pull_requests: "read" }),
      await held({ issues: "read" }),
    ]).toEqual([0, 0, 1]);
    // And a pull request's text takes Pull requests, as reading it does.
    await runInDurableObject(
      repoOf(repo.id),
      (_o, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE issues SET is_pull = 1 WHERE number = ?",
          number,
        );
      },
    );
    expect([
      await held({ issues: "read" }),
      await held({ pull_requests: "read" }),
    ]).toEqual([0, 1]);
  });

  it("says which of a repository's numbers are its items, archived ones too, to who reads the repository", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Which are mine");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const numbers: number[] = [];
    for (const title of ["One", "Two", "Three"])
      numbers.push(
        (
          await ok(
            call<{ number: number }>(
              repoOf(repo.id),
              owner,
              "POST",
              "/issues",
              {
                title,
              },
            ),
          )
        ).number,
      );
    const [one, two, three] = numbers as [number, number, number];
    const added: number[] = [];
    for (const number of [one, three])
      added.push(
        (
          await ok(
            call<Projects.FramedItem>(P, owner, "POST", "/items", {
              repoId: repo.id,
              owner: "p4801",
              repo: repo.name,
              number,
            }),
          )
        ).item.itemId,
      );
    await ok(
      call(P, owner, "POST", "/archive", { items: [added[1]], archived: true }),
    );
    const contains = (by: string, query: string) =>
      call<Projects.Contains>(P, by, "GET", "/items/contains?" + query);
    const asked = `repoId=${String(repo.id)}&numbers=${String(three)},${String(two)},${String(one)},999`;
    expect(await contains(owner, asked)).toEqual({
      status: 200,
      body: { numbers: [one, three] },
    });
    // A number asked twice is answered once.
    expect(
      (
        await ok(
          contains(
            owner,
            `repoId=${String(repo.id)}&numbers=${String(one)},${String(one)}`,
          ),
        )
      ).numbers,
    ).toEqual([one]);
    expect(
      (await ok(contains(owner, "repoId=" + String(repo.id) + "&numbers=")))
        .numbers,
    ).toEqual([]);
    // Within the rows it declares: a batch's numbers, found by the index on (repo_id, number).
    const used = await rowsOf(P, () =>
      contains(
        owner,
        `repoId=${String(repo.id)}&numbers=${Array.from({ length: 50 }, (_, i) => i + 1).join(",")}`,
      ),
    );
    const most = declared(PROJECTS_ROUTES, "GET", "/items/contains");
    expect(used.read).toBeLessThanOrEqual(most.read);
    expect(used.written).toBe(0);

    // A stranger can't read the private Project; once it's public, they read it and not the private
    // repository, so nothing about its issues.
    const stranger = await sealOf(STRANGER);
    expect((await contains(stranger, asked)).status).toBe(404);
    await ok(call(P, owner, "PATCH", "/", { public: true }));
    expect(await contains(stranger, asked)).toEqual({
      status: 200,
      body: { numbers: [] },
    });

    // At most a batch's numbers, and only numbers.
    const many = Array.from({ length: 51 }, (_, i) => i + 1); // MAX_BATCH_ADD and one more
    for (const query of [
      `repoId=${String(repo.id)}&numbers=${many.join(",")}`,
      `repoId=${String(repo.id)}&numbers=1,x`,
      "numbers=1",
    ])
      expect((await contains(owner, query)).status).toBe(400);
  });

  it("clears the issue text older items kept, and leaves a draft's", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Kept a copy");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const { number } = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "An issue",
        body: "",
      }),
    );
    await ok(
      call(P, owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number,
      }),
    );
    await ok(
      call(P, owner, "POST", "/drafts", {
        title: "A draft",
        body: "The draft's own text",
      }),
    );
    const facts = (state: DurableObjectState) =>
      state.storage.sql
        .exec<{ facts: string }>("SELECT facts FROM items ORDER BY item_id")
        .toArray()
        .map((r) => JSON.parse(r.facts) as Record<string, unknown>);
    const before = await runInDurableObject(
      P,
      (o: ProjectDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        const had = facts(state);
        // As older code left it: a copy of the body, and the migration not yet run.
        sql.exec(
          "UPDATE items SET facts = json_set(facts, '$.body', 'An old copy') WHERE content_type <> 'DraftIssue'",
        );
        sql.exec("DELETE FROM _schema");
        o.schema.forget();
        sql.exec(
          "DELETE FROM _migrations WHERE aspect = 'projects' AND version = 7",
        );
        return had;
      },
    );
    await ok(call(P, owner, "GET", "/items"));
    const after = await runInDurableObject(P, (_o, state: DurableObjectState) =>
      facts(state),
    );
    expect(after).toEqual(before);
    expect(after[0]).not.toHaveProperty("body");
    expect(after[1]).toMatchObject({ body: "The draft's own text" });
  });

  it("draws GitHub's burn-up from each item's kept history: added, closed, reopened, deleted, filtered, and the past seeded", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Burn up");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const R = repoOf(repo.id);
    const issue = async (title: string) =>
      (
        await ok(
          call<{ number: number }>(R, owner, "POST", "/issues", {
            title,
            body: "",
          }),
        )
      ).number;
    const add = async (number: number) =>
      (
        await ok(
          call<Projects.FramedItem>(P, owner, "POST", "/items", {
            repoId: repo.id,
            owner: "p4801",
            repo: repo.name,
            number,
          }),
        )
      ).item.itemId;
    const told = async (number: number, change: Record<string, unknown>) => {
      await ok(call(R, owner, "PATCH", "/issues/" + String(number), change));
      await runDurableObjectAlarm(R);
    };
    const [na, nb, nc] = [await issue("A"), await issue("B"), await issue("C")];
    const [a, b, c] = [await add(na), await add(nb), await add(nc)];
    await ok(call(P, owner, "POST", "/drafts", { title: "D" }));
    await told(na, { state: "closed" });
    await told(nb, { state: "closed", stateReason: "not_planned" });
    // A change that isn't one of state keeps no row.
    await told(nc, { title: "C, renamed" });

    const read = (q = "") =>
      ok(call<Projects.Burnup>(P, owner, "GET", "/insights/burnup" + q));
    const today = await read();
    expect([today.range, today.step, today.points.length]).toEqual([
      "2w",
      "day",
      15,
    ]);
    expect(today.points.at(-1)).toMatchObject({
      at: today.to,
      open: 2,
      completed: 1,
      notPlanned: 1,
      closed: 0,
    });
    expect([today.historyFrom, today.cut, today.total, today.unread]).toEqual([
      null,
      null,
      4,
      0,
    ]);
    const rowsOfItem = (itemId: number) =>
      runInDurableObject(P, (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ state: string; was: string | null }>(
            "SELECT state, was FROM item_states WHERE item_id = ? ORDER BY at",
            itemId,
          )
          .toArray(),
      );
    expect(await rowsOfItem(a)).toEqual([
      { state: "open", was: null },
      { state: "completed", was: "open" },
    ]);
    expect(await rowsOfItem(c)).toEqual([{ state: "open", was: null }]);

    // Spread over days: all added ten days ago, A completed five days ago, B not planned two.
    const DAY = 86_400_000;
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      const sql = state.storage.sql;
      sql.exec(
        "UPDATE item_states SET at = at - ? WHERE was IS NULL",
        10 * DAY,
      );
      sql.exec(
        "UPDATE item_states SET at = at - ? WHERE item_id = ? AND was IS NOT NULL",
        5 * DAY,
        a,
      );
      sql.exec(
        "UPDATE item_states SET at = at - ? WHERE item_id = ? AND was IS NOT NULL",
        2 * DAY,
        b,
      );
    });
    const spread = await read();
    const day = (ago: number) => {
      const point = spread.points[14 - ago];
      return point === undefined
        ? undefined
        : [point.open, point.completed, point.notPlanned, point.closed];
    };
    expect(day(11)).toEqual([0, 0, 0, 0]);
    expect(day(10)).toEqual([4, 0, 0, 0]);
    expect(day(6)).toEqual([4, 0, 0, 0]);
    expect(day(5)).toEqual([3, 1, 0, 0]);
    expect(day(2)).toEqual([2, 1, 1, 0]);
    expect(day(0)).toEqual([2, 1, 1, 0]);

    // A filter like a view's, on what the items are now: the draft left out.
    const issues = await read("?filter=is%3Aissue");
    expect(issues.total).toBe(3);
    expect(issues.points.at(-1)).toMatchObject({ open: 1 });
    expect(issues.points[4]).toMatchObject({ open: 3 });

    // Reopened, A's change is kept with the state it left; deleted, C and its history go.
    await told(na, { state: "open" });
    expect((await rowsOfItem(a)).map((r) => [r.state, r.was])).toEqual([
      ["open", null],
      ["completed", "open"],
      ["open", "completed"],
    ]);
    await ok(call(P, owner, "DELETE", "/items/" + String(c)));
    expect(await rowsOfItem(c)).toEqual([]);
    const after = await read();
    expect(after.points.at(-1)).toMatchObject({
      open: 2,
      completed: 0,
      notPlanned: 1,
    });
    expect(after.points[9]).toMatchObject({ open: 2, completed: 1 });

    // Everything: from the oldest item's add. A range it doesn't know is refused.
    expect((await read("?range=max")).points.at(-1)).toMatchObject({ open: 2 });
    expect(
      (await call(P, owner, "GET", "/insights/burnup?range=1y")).status,
    ).toBe(400);

    // Its rows stay within what the route declares, warm.
    const used = await rowsOf(P, () => read("?range=3m"));
    expect(used.read).toBeLessThanOrEqual(
      declared(PROJECTS_ROUTES, "GET", "/insights/burnup").read,
    );
    expect(used.written).toBe(0);

    // The past seeded as migration 0017 does: each item open from its add, and closed at its closedAt.
    await told(nb, { state: "closed", stateReason: "not_planned" });
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      const sql = state.storage.sql;
      sql.exec("DELETE FROM item_states");
      for (const statement of migration0017.split(";"))
        if (
          /^\s*(--[^\n]*\n\s*)*(INSERT INTO item_states|UPDATE project)/.test(
            statement,
          )
        )
          sql.exec(statement);
    });
    expect((await rowsOfItem(b)).map((r) => [r.state, r.was])).toEqual([
      ["open", null],
      ["not_planned", "open"],
    ]);
    expect((await rowsOfItem(a)).map((r) => [r.state, r.was])).toEqual([
      ["open", null],
    ]);
    const seeded = await read();
    expect(seeded.historyFrom).not.toBeNull();
    expect(seeded.points.at(-1)).toMatchObject({ open: 2, notPlanned: 1 });
  });

  it("draws insights charts: counts or sums by a field, grouped and filtered; saved, changed and deleted", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Insights");
    const P = projectOf(p.id);
    const { fields } = await ok(
      call<Projects.Framed>(P, owner, "GET", "/fields"),
    );
    const status = fields.find((f) => f.name === "Status");
    const optionOf = (name: string) =>
      status?.options.find((o) => o.name === name)?.id;
    const { field: points } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Points",
        dataType: "NUMBER",
      }),
    );
    const { field: size } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Size",
        dataType: "SINGLE_SELECT",
        options: [
          { name: "S", color: "GREEN", description: "" },
          { name: "L", color: "RED", description: "" },
        ],
      }),
    );
    const sizeOf = (name: string) =>
      size.options.find((o) => o.name === name)?.id;
    const add = async (
      title: string,
      st: string | null,
      n: number,
      sz: string,
    ) => {
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
      );
      await ok(
        call(P, owner, "PATCH", "/items/" + String(item.itemId), {
          values: [
            ...(st === null
              ? []
              : [
                  {
                    fieldId: status?.fieldId,
                    value: { optionId: optionOf(st) },
                  },
                ]),
            { fieldId: points.fieldId, value: { number: n } },
            { fieldId: size.fieldId, value: { optionId: sizeOf(sz) } },
          ],
        }),
      );
    };
    await add("one", "Todo", 1, "S");
    await add("two", "Todo", 2, "L");
    await add("three", "Done", 5, "L");
    await add("four", null, 3, "S");

    // Before any is saved: the default, items by Status; "No Status" only because an item has none.
    const first = await ok(
      call<Projects.Insights>(P, owner, "GET", "/insights"),
    );
    expect(first.charts).toEqual([]);
    expect(first.chart).toMatchObject({
      number: 0,
      layout: "column",
      xField: status?.fieldId,
    });
    expect(first.x.map((h) => h.name)).toEqual([
      "No Status",
      "Todo",
      "In Progress",
      "Done",
    ]);
    expect(first.values).toEqual([[1], [2], [0], [1]]);
    expect(first.total).toBe(4);

    // Unsaved: Points summed, grouped by Size, filtered.
    const q = new URLSearchParams({
      sumField: String(points.fieldId),
      groupField: String(size.fieldId),
      filter: "-status:Done",
    });
    const drawn = await ok(
      call<Projects.Insights>(P, owner, "GET", "/insights?" + q.toString()),
    );
    expect(drawn.groups.map((h) => h.name)).toEqual(["S", "L"]);
    expect(drawn.x.map((h) => h.name)).toEqual([
      "No Status",
      "Todo",
      "In Progress",
      "Done",
    ]);
    expect(drawn.values).toEqual([
      [3, 0],
      [1, 2],
      [0, 0],
      [0, 0],
    ]);
    expect(drawn.total).toBe(6);

    // Saved, changed, refused where a field can't go, deleted.
    const made = await ok(
      call<{ number: number }>(P, owner, "POST", "/charts", {
        name: "Points by size",
        layout: "stacked_column",
        xField: status?.fieldId,
        groupField: size.fieldId,
        sumField: points.fieldId,
        filter: null,
      }),
    );
    expect(made.number).toBe(1);
    await ok(
      call(P, owner, "PATCH", "/charts/1", {
        layout: "stacked_bar",
        groupField: null,
      }),
    );
    const saved = await ok(
      call<Projects.Insights>(P, owner, "GET", "/insights?chart=1"),
    );
    expect(saved.charts.map((c) => [c.number, c.name, c.layout])).toEqual([
      [1, "Points by size", "stacked_bar"],
    ]);
    expect(saved.groups.map((h) => h.name)).toEqual(["Sum of Points"]);
    expect(saved.values).toEqual([[3], [3], [0], [5]]);
    // A saved filter holds until the query gives another; an empty one takes it off.
    await ok(call(P, owner, "PATCH", "/charts/1", { filter: "-status:Done" }));
    const filterOf = async (q: string): Promise<string | null> =>
      (await ok(call<Projects.Insights>(P, owner, "GET", "/insights" + q)))
        .chart.filter;
    expect([
      await filterOf("?chart=1"),
      await filterOf("?chart=1&filter=status:Done"),
      await filterOf("?chart=1&filter="),
    ]).toEqual(["-status:Done", "status:Done", null]);
    await ok(call(P, owner, "PATCH", "/charts/1", { filter: null }));
    const title = fields.find((f) => f.dataType === "TITLE");
    expect(
      (
        await call(P, owner, "POST", "/charts", {
          name: "x",
          layout: "bar",
          xField: title?.fieldId,
          groupField: null,
          sumField: null,
          filter: null,
        })
      ).status,
    ).toBe(422);
    expect(
      (await call(P, owner, "PATCH", "/charts/1", { sumField: size.fieldId }))
        .status,
    ).toBe(422);
    // A deleted field falls back as the chart is read.
    await ok(call(P, owner, "DELETE", "/fields/" + String(points.fieldId)));
    const fell = await ok(
      call<Projects.Insights>(P, owner, "GET", "/insights?chart=1"),
    );
    expect(fell.chart.sumField).toBeNull();
    expect(fell.total).toBe(4);
    expect((await call(P, owner, "DELETE", "/charts/1")).status).toBe(204);
    expect((await call(P, owner, "GET", "/insights?chart=1")).status).toBe(404);
    expect(
      (
        await call(P, await sealOf(STRANGER), "POST", "/charts", {
          name: "theirs",
          layout: "bar",
          xField: status?.fieldId,
          groupField: null,
          sumField: null,
          filter: null,
        })
      ).status,
    ).toBe(404);
  });

  it("runs its workflows as set: Item added, closed and reopened set Status, or nothing when off", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Workflows");
    const repo = await makeRepo(OWNER);
    const listed = await ok(
      call<Projects.FramedWorkflows>(
        projectOf(p.id),
        owner,
        "GET",
        "/workflows",
      ),
    );
    // GitHub's defaults: closed and merged set Done; the rest are off.
    expect(listed.workflows.map((w) => [w.number, w.name, w.enabled])).toEqual([
      [1, "Item added to project", false],
      [2, "Item reopened", false],
      [3, "Item closed", true],
      [4, "Pull request merged", true],
    ]);
    const status = listed.fields.find((f) => f.name === "Status");
    const option = (name: string) =>
      status?.options.find((o) => o.name === name)?.id ?? "";
    expect(listed.workflows[2]?.optionId).toBe(option("Done"));
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/workflows/1", {
        enabled: true,
        optionId: option("In Progress"),
      }),
    );
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/workflows/2", { enabled: true }),
    );
    const off = await ok(
      call<Projects.FramedWorkflows>(
        projectOf(p.id),
        owner,
        "PATCH",
        "/workflows/3",
        {
          enabled: false,
        },
      ),
    );
    expect(off.workflows.map((w) => w.enabled)).toEqual([
      true,
      true,
      false,
      true,
    ]);
    const refused = await call(
      projectOf(p.id),
      owner,
      "PATCH",
      "/workflows/1",
      {
        optionId: "nope",
      },
    );
    expect(refused.status).toBe(422);

    const opened = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "Wire it",
        body: "",
      }),
    );
    const { item } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number: opened.number,
      }),
    );
    const statusOf = async (): Promise<unknown> =>
      (
        await ok(
          call<Projects.FramedItem>(
            projectOf(p.id),
            owner,
            "GET",
            "/items/" + String(item.itemId),
          ),
        )
      ).item.values.find((v) => v.fieldId === status?.fieldId);
    const holds = (name: string) => ({
      fieldId: status?.fieldId,
      kind: "option",
      optionId: option(name),
    });
    expect(await statusOf()).toEqual(holds("In Progress"));
    // Its Repo heard the Status the workflow set.
    const members = await ok(
      call<{ rows: { status: unknown }[] }>(
        repoOf(repo.id),
        owner,
        "GET",
        "/project-items/" + String(opened.number),
      ),
    );
    expect(members.rows[0]?.status).toEqual({
      optionId: option("In Progress"),
      name: "In Progress",
    });
    const { item: draft } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/drafts", {
        title: "Later",
      }),
    );
    expect(draft.values.find((v) => v.fieldId === status?.fieldId)).toEqual(
      holds("In Progress"),
    );

    // Item closed is off: Status stays. Reopened is on, with its default, In Progress.
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/items/" + String(item.itemId), {
        values: [
          { fieldId: status?.fieldId, value: { optionId: option("Todo") } },
        ],
      }),
    );
    await ok(
      call(
        repoOf(repo.id),
        owner,
        "PATCH",
        "/issues/" + String(opened.number),
        { state: "closed" },
      ),
    );
    await runDurableObjectAlarm(repoOf(repo.id));
    expect(await statusOf()).toEqual(holds("Todo"));
    await ok(
      call(
        repoOf(repo.id),
        owner,
        "PATCH",
        "/issues/" + String(opened.number),
        { state: "open" },
      ),
    );
    await runDurableObjectAlarm(repoOf(repo.id));
    expect(await statusOf()).toEqual(holds("In Progress"));
  });

  it("lists who has a role to its admins only, and sets what an organization's members get, audited", async () => {
    const owner = await sealOf(OWNER);
    const member = await sealOf(MEMBER);
    await join(ORG, MEMBER).catch(() => undefined);
    const p = await makeProject(ORG, "projorg", OWNER, "Access");
    const P = projectOf(p.id);
    const was = await ok(
      call<Projects.FramedAccess>(P, owner, "GET", "/access"),
    );
    expect(was.collaborators.map((c) => [c.person.id, c.role])).toEqual([
      [OWNER, "admin"],
    ]);
    for (const role of ["read", "write"] as const) {
      await ok(call(P, owner, "PUT", "/base-role", { role }));
      const seen = await ok(call<Projects.ProjectView>(P, member, "GET", "/"));
      expect(seen.role).toBe(role);
      expect((await call(P, member, "GET", "/access")).status).toBe(403);
      expect(
        (await call(P, member, "PUT", "/base-role", { role: "admin" })).status,
      ).toBe(403);
    }
    await ok(call(P, owner, "PUT", "/base-role", { role: "none" }));
    expect((await call(P, member, "GET", "/")).status).toBe(404);
    expect(
      (await call(P, owner, "PUT", "/base-role", { role: "owner" })).status,
    ).toBe(400);
    const entries = await runInDurableObject(
      P,
      (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM audit_log WHERE entry LIKE '%base-role%'",
          )
          .one().n,
    );
    expect(entries).toBeGreaterThanOrEqual(3);
    const mine = await makeProject(OWNER, "p4801", OWNER, "No members");
    expect(
      (
        await call(projectOf(mine.id), owner, "PUT", "/base-role", {
          role: "read",
        })
      ).status,
    ).toBe(422);
  });

  it("adds what opens or changes in a repository where an auto-add's filter takes it, once, as its person", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Auto-add");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const R = repoOf(repo.id);
    const open = (title: string) =>
      ok(
        call<{ number: number }>(R, owner, "POST", "/issues", {
          title,
          body: "",
        }),
      );
    const before = await open("Here already");
    const add = {
      repoId: repo.id,
      owner: "p4801",
      repo: repo.name,
      filter: "is:issue launch",
      enabled: true,
    };
    // A part that doesn't apply would add more than was meant, and @me is nobody.
    for (const filter of ["nosuch:thing", "assignee:@me"])
      expect(
        (
          await call(P, owner, "POST", "/workflows/auto-add", {
            ...add,
            filter,
          })
        ).status,
      ).toBe(422);
    const set = await ok(
      call<Projects.FramedWorkflows>(
        P,
        owner,
        "POST",
        "/workflows/auto-add",
        add,
      ),
    );
    expect(set.autoAdds).toMatchObject([
      {
        number: 1,
        repo: repo.name,
        filter: "is:issue launch",
        enabled: true,
        by: { id: OWNER },
      },
    ]);
    const { fields } = set;
    const status = fields.find((f) => f.name === "Status");
    await ok(call(P, owner, "PATCH", "/workflows/1", { enabled: true }));
    const held = async (): Promise<string[]> =>
      (
        await ok(call<Projects.FramedItems>(P, owner, "GET", "/items"))
      ).page.rows.map((i) =>
        "facts" in i.content ? i.content.facts.title : "",
      );
    const taken = await open("Plan the launch");
    const left = await open("Something else");
    await runDurableObjectAlarm(R);
    expect(await held()).toEqual(["Plan the launch"]);
    const listed = await ok(
      call<{ rows: { projectId: number; status: { name: string } | null }[] }>(
        R,
        owner,
        "GET",
        "/project-items/" + String(taken.number),
      ),
    );
    expect(listed.rows).toMatchObject([
      { projectId: p.id, status: { name: "Todo" } },
    ]);
    const { page } = await ok(
      call<Projects.FramedItems>(P, owner, "GET", "/items"),
    );
    expect(page.rows[0]?.creator.id).toBe(OWNER);
    expect(
      page.rows[0]?.values.some((v) => v.fieldId === status?.fieldId),
    ).toBe(true);

    // A change is offered again: one that now matches, and one here before; an item once only.
    await ok(
      call(R, owner, "PATCH", "/issues/" + String(left.number), {
        title: "Launch party",
      }),
    );
    await ok(
      call(R, owner, "PATCH", "/issues/" + String(before.number), {
        title: "Launch list",
      }),
    );
    await ok(
      call(R, owner, "PATCH", "/issues/" + String(taken.number), {
        title: "Plan the launch day",
      }),
    );
    await runDurableObjectAlarm(R);
    expect((await held()).sort()).toEqual([
      "Launch list",
      "Launch party",
      "Plan the launch day",
    ]);

    // Off, the repository stops offering; deleted, it's gone.
    await ok(
      call(P, owner, "PATCH", "/workflows/auto-add/1", { enabled: false }),
    );
    const listening = () =>
      runInDurableObject(
        R,
        (_o, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM auto_add_projects")
            .one().n,
      );
    expect(await listening()).toBe(0);
    await open("Launch, missed");
    await runDurableObjectAlarm(R);
    expect((await held()).length).toBe(3);
    await ok(
      call(P, owner, "PATCH", "/workflows/auto-add/1", { enabled: true }),
    );
    expect(await listening()).toBe(1);
    const none = await ok(
      call<Projects.FramedWorkflows>(
        P,
        owner,
        "DELETE",
        "/workflows/auto-add/1",
      ),
    );
    expect(none.autoAdds).toEqual([]);
    expect(await listening()).toBe(0);
  });

  it("sets an auto-add only for an admin who reads the repository, and names it only to its readers", async () => {
    const owner = await sealOf(OWNER);
    const stranger = await sealOf(STRANGER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Auto-add, who");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    await ok(call(P, owner, "PATCH", "/", { public: true }));
    const add = {
      repoId: repo.id,
      owner: "p4801",
      repo: repo.name,
      filter: "",
      enabled: true,
    };
    // A reader of the Project: not an admin.
    expect(
      (await call(P, stranger, "POST", "/workflows/auto-add", add)).status,
    ).toBe(403);
    expect(
      (
        await call(P, stranger, "PUT", "/workflows/auto-archive", {
          enabled: true,
          filter: "is:closed",
        })
      ).status,
    ).toBe(403);
    // An admin of their own Project who can't read the repository: refused by the repository.
    const theirs = await makeProject(STRANGER, "p4803", STRANGER, "Theirs");
    expect(
      (
        await call(
          projectOf(theirs.id),
          stranger,
          "POST",
          "/workflows/auto-add",
          add,
        )
      ).status,
    ).toBe(404);
    const listening = await runInDurableObject(
      repoOf(repo.id),
      (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM auto_add_projects")
          .one().n,
    );
    expect(listening).toBe(0);
    await ok(call(P, owner, "POST", "/workflows/auto-add", add));
    const seen = await ok(
      call<Projects.FramedWorkflows>(P, stranger, "GET", "/workflows"),
    );
    expect(seen.autoAdds).toEqual([]);
    // Nobody but a repository offers, and nobody but a Project listens.
    expect(
      (await call(P, owner, "PUT", "/items/offer", {})).status,
    ).toBeGreaterThanOrEqual(401);
    expect(
      (
        await call(
          repoOf(repo.id),
          owner,
          "PUT",
          "/project-items/auto/" + String(p.id),
        )
      ).status,
    ).toBeGreaterThanOrEqual(401);
  });

  it("archives by itself what its filter matches, from the alarm, and nothing when the filter no longer applies", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Auto-archive");
    const P = projectOf(p.id);
    const { field: size } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Size",
        dataType: "SINGLE_SELECT",
        options: [{ name: "S", color: "GREEN" }],
      }),
    );
    const draft = async (title: string, small: boolean) => {
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
      );
      if (small)
        await ok(
          call(P, owner, "PATCH", "/items/" + String(item.itemId), {
            values: [
              {
                fieldId: size.fieldId,
                value: { optionId: size.options[0]?.id },
              },
            ],
          }),
        );
    };
    await draft("small", true);
    await draft("big", false);
    const live = async (): Promise<number> =>
      (
        await ok(call<Projects.FramedItems>(P, owner, "GET", "/items"))
      ).page.rows.filter((i) => i.archivedAt === null).length;
    const first = await ok(
      call<Projects.FramedWorkflows>(P, owner, "GET", "/workflows"),
    );
    expect(first.autoArchive).toEqual({
      enabled: false,
      filter: "is:closed updated:<@today-2w",
      updatedAt: null,
    });
    for (const filter of ["", "nosuch:thing", "assignee:@me"])
      expect(
        (
          await call(P, owner, "PUT", "/workflows/auto-archive", {
            enabled: true,
            filter,
          })
        ).status,
      ).toBe(422);
    await ok(
      call(P, owner, "PUT", "/workflows/auto-archive", {
        enabled: true,
        filter: "size:S",
      }),
    );
    await runDurableObjectAlarm(P);
    expect(await live()).toBe(1);
    const counted = await env.directory
      .prepare("SELECT items FROM projects WHERE id = ?")
      .bind(p.id)
      .first<{ items: number }>();
    expect(counted?.items).toBe(1);
    // Due again later, not at once.
    const nextAt = () =>
      runInDurableObject(
        P,
        (_o, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ next_at: number }>("SELECT next_at FROM auto_archive")
            .one().next_at,
      );
    expect(await nextAt()).toBeGreaterThan(Date.now() + 60_000);
    // A change brings the next look to within a minute: what came to match goes then, not hours on.
    const { item: later } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
        title: "Sized later",
      }),
    );
    expect(await nextAt()).toBeLessThanOrEqual(Date.now() + 60_000);
    await ok(
      call(P, owner, "PATCH", "/items/" + String(later.itemId), {
        values: [
          { fieldId: size.fieldId, value: { optionId: size.options[0]?.id } },
        ],
      }),
    );
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE auto_archive SET next_at = next_at - 60000",
      );
    });
    await runDurableObjectAlarm(P);
    expect(await live()).toBe(1);
    // One restored stays, however often it looks, until the filter stops matching it; then it can go.
    const look = async () => {
      await runInDurableObject(P, (_o, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE auto_archive SET next_at = 0");
      });
      await runDurableObjectAlarm(P);
    };
    const gone = (
      await ok(
        call<Projects.FramedItems>(P, owner, "GET", "/items?archived=yes"),
      )
    ).page.rows[0];
    if (gone === undefined) throw new Error("nothing was archived");
    const item = "/items/" + String(gone.itemId);
    await ok(call(P, owner, "PATCH", item, { archived: false }));
    await look();
    await look();
    expect(await live()).toBe(2);
    await ok(
      call(P, owner, "PATCH", item, {
        values: [{ fieldId: size.fieldId, value: null }],
      }),
    );
    await look();
    expect(await live()).toBe(2);
    await ok(
      call(P, owner, "PATCH", item, {
        values: [
          { fieldId: size.fieldId, value: { optionId: size.options[0]?.id } },
        ],
      }),
    );
    await look();
    expect(await live()).toBe(1);
    // Its field deleted, the filter doesn't apply whole: nothing more goes.
    await ok(call(P, owner, "DELETE", "/fields/" + String(size.fieldId)));
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE auto_archive SET next_at = 0");
    });
    await runDurableObjectAlarm(P);
    expect(await nextAt()).toBeGreaterThan(Date.now());
    expect(await live()).toBe(1);
    // Off, no alarm is left for it.
    await ok(
      call(P, owner, "PUT", "/workflows/auto-archive", {
        enabled: false,
        filter: "is:closed",
      }),
    );
  });

  it("marks an organization's Project as a template, the directory too, and no person's", async () => {
    const owner = await sealOf(OWNER);
    const org = await makeProject(ORG, "projorg", OWNER, "Template");
    const marked = await ok(
      call<Projects.ProjectVal>(projectOf(org.id), owner, "PATCH", "/", {
        template: true,
      }),
    );
    expect(marked.template).toBe(true);
    const row = await env.directory
      .prepare("SELECT template FROM projects WHERE id = ?")
      .bind(org.id)
      .first<{ template: number }>();
    expect(row?.template).toBe(1);
    const mine = await makeProject(OWNER, "p4801", OWNER, "Mine");
    const refused = await call(projectOf(mine.id), owner, "PATCH", "/", {
      template: true,
    });
    expect(refused.status).toBe(422);
  });

  it("refuses a README written over one that has changed since, and keeps the one there", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Two writers");
    const write = (body: object) =>
      call<Projects.ProjectVal>(projectOf(p.id), owner, "PATCH", "/", body);
    await ok(write({ readme: "one", readmeWas: "" }));
    expect((await write({ readme: "two", readmeWas: "" })).status).toBe(409);
    const seen = await ok(
      call<Projects.ProjectView>(projectOf(p.id), owner, "GET", "/"),
    );
    expect(seen.project.readme).toBe("one");
    // Read as it is now, the same text already there, or not asked: each goes through.
    expect((await ok(write({ readme: "two", readmeWas: "one" }))).readme).toBe(
      "two",
    );
    await ok(write({ readme: "two", readmeWas: "one" }));
    expect((await ok(write({ readme: "three" }))).readme).toBe("three");
  });

  it("copies a Project: its fields, views, workflows and drafts, numbered by the new owner, as the caller", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Source");
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/", {
        shortDescription: "What ships",
        readme: "# Read me",
      }),
    );
    const { field: size } = await ok(
      call<Projects.FramedField>(projectOf(p.id), owner, "POST", "/fields", {
        name: "Size",
        dataType: "SINGLE_SELECT",
        options: [
          { name: "S", color: "GREEN" },
          { name: "L", color: "RED" },
        ],
      }),
    );
    await ok(
      call(projectOf(p.id), owner, "POST", "/views", {
        name: "By size",
        layout: "board",
        verticalGroupBy: [size.fieldId],
      }),
    );
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/workflows/3", { enabled: false }),
    );
    const { item: d } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/drafts", {
        title: "Carry me",
        body: "Along",
      }),
    );
    const large = size.options.find((o) => o.name === "L")?.id;
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/items/" + String(d.itemId), {
        values: [{ fieldId: size.fieldId, value: { optionId: large } }],
      }),
    );
    const made = await ok(
      call<Projects.ProjectVal>(projectOf(p.id), owner, "POST", "/copy", {
        ownerId: OWNER,
        ownerLogin: "p4801",
        title: "[COPY] Source",
        includeDrafts: true,
      }),
    );
    expect([
      made.title,
      made.number > p.number,
      made.shortDescription,
      made.readme,
    ]).toEqual(["[COPY] Source", true, "What ships", "# Read me"]);
    const views = await ok(
      call<{ views: Projects.ViewVal[]; fields: Projects.FieldVal[] }>(
        projectOf(made.id),
        owner,
        "GET",
        "/views",
      ),
    );
    const copied = views.fields.find((f) => f.name === "Size");
    expect(copied?.options.map((o) => [o.id, o.name])).toEqual(
      size.options.map((o) => [o.id, o.name]),
    );
    expect(
      views.views.map((v) => [v.name, v.layout, v.verticalGroupBy]),
    ).toEqual([
      ["View 1", "table", []],
      ["By size", "board", [copied?.fieldId]],
    ]);
    const flows = await ok(
      call<Projects.FramedWorkflows>(
        projectOf(made.id),
        owner,
        "GET",
        "/workflows",
      ),
    );
    expect(flows.workflows.find((w) => w.number === 3)?.enabled).toBe(false);
    const { page: items } = await ok(
      call<Projects.FramedItems>(projectOf(made.id), owner, "GET", "/items"),
    );
    expect(
      items.rows.map((i) => [
        i.content.type === "DraftIssue" ? i.content.draft.title : "",
        i.values.find((v) => v.fieldId === copied?.fieldId),
      ]),
    ).toEqual([
      [
        "Carry me",
        { fieldId: copied?.fieldId, kind: "option", optionId: large },
      ],
    ]);
    // A stranger can't make a Project where they're outside.
    const refused = await call(
      projectOf(p.id),
      await sealOf(STRANGER),
      "POST",
      "/copy",
      {
        ownerId: OWNER,
        ownerLogin: "p4801",
        title: "Mine now",
        includeDrafts: false,
      },
    );
    expect(refused.status).toBe(404);
  });

  it("converts a draft to an issue in a repository: the same item, its values kept", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Convert");
    const repo = await makeRepo(OWNER);
    const { item: draft, fields } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/drafts", {
        title: "Sketch the panel",
        body: "First notes.",
      }),
    );
    const status = fields.find((f) => f.name === "Status");
    const todo = status?.options.find((o) => o.name === "Todo")?.id;
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/items/" + String(draft.itemId), {
        values: [{ fieldId: status?.fieldId, value: { optionId: todo } }],
      }),
    );
    const to = { repoId: repo.id, owner: "p4801", repo: repo.name };
    const { item } = await ok(
      call<Projects.FramedItem>(
        projectOf(p.id),
        owner,
        "POST",
        "/items/" + String(draft.itemId) + "/convert",
        to,
      ),
    );
    expect(item.itemId).toBe(draft.itemId);
    if (item.content.type !== "Issue") throw new Error("not an issue");
    expect(item.content.facts.title).toBe("Sketch the panel");
    // Its text went to the issue, and the Project keeps none of it.
    expect(item.content.facts).not.toHaveProperty("body");
    expect(
      (
        await ok(
          call<Projects.ItemTexts>(
            projectOf(p.id),
            owner,
            "GET",
            "/items/texts?items=" + String(item.itemId),
          ),
        )
      ).texts,
    ).toEqual([{ itemId: item.itemId, body: "First notes." }]);
    expect(item.values.find((v) => v.fieldId === status?.fieldId)).toEqual({
      fieldId: status?.fieldId,
      kind: "option",
      optionId: todo,
    });
    const issue = await ok(
      call<{ title: string }>(
        repoOf(repo.id),
        owner,
        "GET",
        "/issues/" + String(item.content.facts.number),
      ),
    );
    expect(issue.title).toBe("Sketch the panel");
    // An issue isn't a draft: a second convert is refused.
    const again = await call(
      projectOf(p.id),
      owner,
      "POST",
      "/items/" + String(draft.itemId) + "/convert",
      to,
    );
    expect(again.status).toBe(422);
  });

  it("is a folder's board by its admin's link, which the folder's repository keeps", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Hooks folder");
    const repo = await makeRepo(OWNER);
    const linked = await ok(
      call<Projects.ProjectVal>(projectOf(p.id), owner, "PUT", "/folder", {
        repoId: repo.id,
        path: "/projects/hooks/",
      }),
    );
    expect(linked.folder).toBe(String(repo.id) + ":projects/hooks");
    const folders = () =>
      runInDurableObject(repoOf(repo.id), (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ project_id: number; path: string }>(
            "SELECT project_id, path FROM folder_projects",
          )
          .toArray(),
      );
    expect(await folders()).toEqual([
      { project_id: p.id, path: "projects/hooks" },
    ]);
    expect(
      (await projectByNumber(reads(env.directory), "p4801", p.number))?.folder,
    ).toBe(String(repo.id) + ":projects/hooks");
    // A path that isn't a folder is refused by the repository, and nothing changes.
    expect(
      (
        await call(projectOf(p.id), owner, "PUT", "/folder", {
          repoId: repo.id,
          path: "../up",
        })
      ).status,
    ).toBe(400);
    // Its items' writes ask the folder's repository (the path rule): its admin writes them.
    await ok(
      call(projectOf(p.id), owner, "POST", "/drafts", {
        title: "In the folder",
      }),
    );
    // To another repository's folder: the old one lets go, the new one keeps it.
    const other = await makeRepo(OWNER);
    await ok(
      call(projectOf(p.id), owner, "PUT", "/folder", {
        repoId: other.id,
        path: "docs",
      }),
    );
    const foldersAt = (id: number) =>
      runInDurableObject(repoOf(id), (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ project_id: number; path: string }>(
            "SELECT project_id, path FROM folder_projects",
          )
          .toArray(),
      );
    expect(await folders()).toEqual([]);
    expect(await foldersAt(other.id)).toEqual([
      { project_id: p.id, path: "docs" },
    ]);
    await ok(call(projectOf(p.id), owner, "DELETE", "/folder"));
    expect(await foldersAt(other.id)).toEqual([]);
    // A deleted Project lets go of its folder first.
    await ok(
      call(projectOf(p.id), owner, "PUT", "/folder", {
        repoId: repo.id,
        path: "projects/hooks",
      }),
    );
    await ok(call(projectOf(p.id), owner, "DELETE", "/"));
    expect(await folders()).toEqual([]);
  });

  it("takes the membership routes only from a Project", async () => {
    const repo = await makeRepo(OWNER);
    expect(
      (
        await call(
          repoOf(repo.id),
          await sealOf(OWNER),
          "POST",
          "/project-items/1",
          {
            projectId: 1,
            itemId: 1,
          },
        )
      ).status,
    ).toBe(401);
  });
});

describe("a Project's views", () => {
  it("starts with GitHub's View 1, and keeps tables, boards and roadmaps a writer makes", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Views");
    const listed = await ok(
      call<Projects.FramedViews>(projectOf(p.id), owner, "GET", "/views"),
    );
    const id = (name: string): number =>
      listed.fields.find((f) => f.name === name)?.fieldId ?? 0;
    expect(listed.views).toHaveLength(1);
    expect(listed.views[0]).toMatchObject({
      number: 1,
      name: "View 1",
      layout: "table",
      visibleFields: [id("Title"), id("Assignees"), id("Status")],
      verticalGroupBy: [],
    });
    // A board takes Status columns when none are named, as GitHub's does.
    const board = await ok(
      call<Projects.FramedView>(projectOf(p.id), owner, "POST", "/views", {
        name: "Sprint Board",
        layout: "board",
        filter: "is:issue is:open label:sprint",
      }),
    );
    expect(board.view).toMatchObject({
      number: 2,
      layout: "board",
      filter: "is:issue is:open label:sprint",
      verticalGroupBy: [id("Status")],
    });
    const refused = async (body: unknown, path = "/views", method = "POST") =>
      (await call(projectOf(p.id), owner, method, path, body)).status;
    expect(
      await refused({ name: "x", layout: "table", groupBy: [id("Title")] }),
    ).toBe(422);
    expect(
      await refused({
        name: "x",
        layout: "table",
        groupBy: [id("Status"), id("Labels")],
      }),
    ).toBe(422);
    expect(
      await refused({
        name: "x",
        layout: "board",
        verticalGroupBy: [id("Labels")],
      }),
    ).toBe(422);
    expect(
      await refused({
        name: "x",
        layout: "roadmap",
        visibleFields: [id("Title")],
      }),
    ).toBe(422);
    expect(await refused({ name: "x", layout: "gantt" })).toBe(400);
    // githost's own settings: a roadmap's date fields, its slice and sums, a board's column limits.
    const date = await ok(
      call<Projects.FramedField>(projectOf(p.id), owner, "POST", "/fields", {
        name: "Due",
        dataType: "DATE",
      }),
    );
    const estimate = await ok(
      call<Projects.FramedField>(projectOf(p.id), owner, "POST", "/fields", {
        name: "Estimate",
        dataType: "NUMBER",
      }),
    );
    const roadmap = await ok(
      call<Projects.FramedView>(projectOf(p.id), owner, "POST", "/views", {
        name: "Roadmap",
        layout: "roadmap",
      }),
    );
    expect(roadmap.view.visibleFields).toEqual([]);
    const set = await ok(
      call<Projects.FramedView>(
        projectOf(p.id),
        owner,
        "PATCH",
        "/views/" + String(roadmap.view.number),
        {
          sliceBy: id("Status"),
          fieldSums: { fields: [estimate.field.fieldId], count: true },
          roadmap: {
            startField: null,
            targetField: date.field.fieldId,
            zoom: "quarter",
            markers: [
              { kind: "milestone" },
              { kind: "date", fieldId: date.field.fieldId },
            ],
          },
        },
      ),
    );
    expect(set.view.sliceBy).toBe(id("Status"));
    expect(set.view.roadmap.zoom).toBe("quarter");
    expect(
      await refused(
        { fieldSums: { fields: [date.field.fieldId] } },
        "/views/" + String(roadmap.view.number),
        "PATCH",
      ),
    ).toBe(422);
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/views/2", {
        columns: { limits: { someOption: 5 }, hidden: ["none"] },
      }),
    );
    // A deleted field leaves every view it was in.
    await ok(
      call(
        projectOf(p.id),
        owner,
        "DELETE",
        "/fields/" + String(date.field.fieldId),
      ),
    );
    const after = await ok(
      call<Projects.FramedView>(
        projectOf(p.id),
        owner,
        "GET",
        "/views/" + String(roadmap.view.number),
      ),
    );
    expect(after.view.roadmap.targetField).toBeNull();
    expect(after.view.roadmap.markers).toEqual([{ kind: "milestone" }]);
    // A view made whole in one create (Duplicate, "Save as new view"): githost's settings too.
    const whole = await ok(
      call<Projects.FramedView>(projectOf(p.id), owner, "POST", "/views", {
        name: "Copy",
        layout: "table",
        groupBy: [id("Status")],
        sliceBy: id("Status"),
        fieldSums: { fields: [estimate.field.fieldId], count: true },
        roadmap: { startField: null, targetField: null, zoom: "year" },
        columns: { limits: {}, hidden: ["none"] },
      }),
    );
    expect(whole.view).toMatchObject({
      groupBy: [id("Status")],
      sliceBy: id("Status"),
      fieldSums: { fields: [estimate.field.fieldId], count: true },
      columns: { hidden: ["none"] },
    });
    expect(whole.view.roadmap.zoom).toBe("year");
    // Reordered (updateProjectV2ViewPosition): after a view, or first; a patch without `after`
    // leaves the order, and a null slice on the wire clears it.
    const order = async () =>
      (
        await ok(
          call<Projects.FramedViews>(projectOf(p.id), owner, "GET", "/views"),
        )
      ).views.map((v) => v.number);
    const before = await order();
    const w = String(whole.view.number);
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/views/" + w, { after: null }),
    );
    expect(await order()).toEqual([whole.view.number, ...before.slice(0, -1)]);
    const first = before[0] ?? 0;
    const moved = await ok(
      call<Projects.FramedView>(
        projectOf(p.id),
        owner,
        "PATCH",
        "/views/" + w,
        {
          after: first,
          sliceBy: null,
        },
      ),
    );
    expect(moved.view.sliceBy).toBeNull();
    expect(await order()).toEqual([
      first,
      whole.view.number,
      ...before.slice(1, -1),
    ]);
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/views/" + w, { name: "Copied" }),
    );
    expect(await order()).toEqual([
      first,
      whole.view.number,
      ...before.slice(1, -1),
    ]);
    expect(await refused({ after: Number(w) }, "/views/" + w, "PATCH")).toBe(
      422,
    );
    expect(await refused({ after: 999 }, "/views/" + w, "PATCH")).toBe(422);
    await ok(call(projectOf(p.id), owner, "DELETE", "/views/" + w));
    // Deleted, a number isn't reused; the last view stays.
    await ok(call(projectOf(p.id), owner, "DELETE", "/views/2"));
    await ok(call(projectOf(p.id), owner, "DELETE", "/views/3"));
    const again = await ok(
      call<Projects.FramedView>(projectOf(p.id), owner, "POST", "/views", {
        name: "Again",
        layout: "table",
      }),
    );
    expect(again.view.number).toBe(5);
    await ok(call(projectOf(p.id), owner, "DELETE", "/views/5"));
    expect(
      (await call(projectOf(p.id), owner, "DELETE", "/views/1")).status,
    ).toBe(422);
    // Only a writer makes one.
    expect(
      (
        await call(projectOf(p.id), await sealOf(STRANGER), "POST", "/views", {
          name: "no",
          layout: "table",
        })
      ).status,
    ).toBeGreaterThanOrEqual(403);
  });
});

describe("a view's grid", () => {
  it("draws a board in one read: No Status first, each column paged and counted, filters and overrides applied", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Grid");
    const draft = async (title: string) =>
      (
        await ok(
          call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/drafts", {
            title,
          }),
        )
      ).item.itemId;
    const ids = [];
    for (const t of [
      "Plan alpha",
      "Plan beta",
      "Ship gamma",
      "Ship delta",
      "Fix epsilon",
    ])
      ids.push(await draft(t));
    const { fields } = await ok(
      call<Projects.Framed>(projectOf(p.id), owner, "GET", "/fields"),
    );
    const status = fields.find((f) => f.name === "Status");
    const [todo, doing, done] = status?.options ?? [];
    const pri = await ok(
      call<Projects.FramedField>(projectOf(p.id), owner, "POST", "/fields", {
        name: "Priority",
        dataType: "SINGLE_SELECT",
        options: [
          { name: "High", color: "RED", description: "" },
          { name: "Low", color: "GRAY", description: "" },
        ],
      }),
    );
    const [high, low] = pri.field.options;
    const set = (
      item: number | undefined,
      fieldId: number | undefined,
      optionId: string | undefined,
    ) =>
      ok(
        call(projectOf(p.id), owner, "PATCH", "/items/" + String(item), {
          values: [{ fieldId, value: { optionId } }],
        }),
      );
    await set(ids[0], status?.fieldId, todo?.id);
    await set(ids[1], status?.fieldId, todo?.id);
    await set(ids[2], status?.fieldId, doing?.id);
    await set(ids[3], status?.fieldId, done?.id);
    await set(ids[0], pri.field.fieldId, high?.id);
    await set(ids[2], pri.field.fieldId, low?.id);
    const board = await ok(
      call<Projects.FramedView>(projectOf(p.id), owner, "POST", "/views", {
        name: "Board",
        layout: "board",
      }),
    );
    const n = String(board.view.number);
    const grid = (query: string) =>
      ok(
        call<Projects.Grid>(
          projectOf(p.id),
          owner,
          "GET",
          "/views/" + n + "/grid" + query,
        ),
      );
    const g = await grid("?perCell=1");
    expect(g.columns.map((c) => [c.name, c.count])).toEqual([
      ["No Status", 1],
      ["Todo", 2],
      ["In Progress", 1],
      ["Done", 1],
    ]);
    expect(g.manualOrder).toBe(true);
    expect(g.total).toBe(5);
    expect(g.groups).toHaveLength(1);
    const todoCell = g.groups[0]?.cells[1];
    expect([todoCell?.count, todoCell?.rows.map((r) => r.title)]).toEqual([
      2,
      ["Plan alpha"],
    ]);
    // "Load more": the cell's next page.
    const more = await grid(
      "?perCell=1&group=all&column=" +
        encodeURIComponent(todo?.id ?? "") +
        "&after=" +
        encodeURIComponent(todoCell?.after ?? ""),
    );
    expect(
      more.groups[0]?.cells.map((c) => c.rows.map((r) => r.title)),
    ).toEqual([["Plan beta"]]);
    // Unsaved overrides: a filter (free text, a field, a negation), a sort, swimlanes by Priority.
    const f = await grid(
      "?filter=" +
        encodeURIComponent("plan -status:done bogus:x") +
        "&groupBy=" +
        String(pri.field.fieldId) +
        "&sortBy=" +
        String(fields.find((x) => x.name === "Title")?.fieldId) +
        ":desc",
    );
    expect(f.filterErrors.map((e) => e.qualifier)).toEqual(["bogus:x"]);
    expect(f.manualOrder).toBe(false);
    expect(f.total).toBe(2);
    expect(f.groups.map((x) => [x.name, x.count])).toEqual([
      ["No Priority", 1],
      ["High", 1],
      ["Low", 0],
    ]);
    // Hidden columns are listed and counted, with no cell.
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/views/" + n, {
        columns: { limits: { [todo?.id ?? ""]: 3 }, hidden: ["none"] },
      }),
    );
    const h = await grid("");
    expect(h.columns.map((c) => [c.key === "none", c.hidden, c.limit])).toEqual(
      [
        [true, true, null],
        [false, false, 3],
        [false, false, null],
        [false, false, null],
      ],
    );
    expect(h.groups[0]?.cells).toHaveLength(3);
    // An unsaved layout: View 1, a saved table, drawn as a board gets Status's columns.
    const asBoard = await ok(
      call<Projects.Grid>(
        projectOf(p.id),
        owner,
        "GET",
        "/views/1/grid?layout=board",
      ),
    );
    expect([
      asBoard.applied.layout,
      asBoard.columns.map((c) => c.name),
    ]).toEqual(["board", ["No Status", "Todo", "In Progress", "Done"]]);
    // GitHub's view items: the saved filter, in order.
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/views/" + n, { filter: "ship" }),
    );
    const items = await ok(
      call<Projects.FramedItems>(
        projectOf(p.id),
        owner,
        "GET",
        "/views/" + n + "/items?first=1",
      ),
    );
    expect([
      items.page.total,
      items.page.rows.length,
      items.page.after !== null,
    ]).toEqual([2, 1, true]);
  });

  it("draws a roadmap in one read: bars from date and iteration fields, spans over a whole group, markers' dates", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4802", OWNER, "Roadmap");
    const P = projectOf(p.id);
    const draft = async (title: string) =>
      (
        await ok(
          call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
        )
      ).item.itemId;
    const a = await draft("Alpha");
    const b = await draft("Beta");
    const c = await draft("Gamma");
    const field = async (body: object) =>
      (await ok(call<Projects.FramedField>(P, owner, "POST", "/fields", body)))
        .field;
    const start = await field({ name: "Start", dataType: "DATE" });
    const launch = await field({ name: "Launch", dataType: "DATE" });
    const sprint = await field({
      name: "Sprint",
      dataType: "ITERATION",
      iteration: { startDate: "2026-12-14", duration: 14, iterations: [] },
    });
    const [s1, s2] = sprint.iteration?.iterations ?? [];
    const set = (item: number, values: object[]) =>
      ok(call(P, owner, "PATCH", "/items/" + String(item), { values }));
    await set(a, [
      { fieldId: start.fieldId, value: { date: "2026-12-10" } },
      { fieldId: sprint.fieldId, value: { iterationId: s1?.id } },
      { fieldId: launch.fieldId, value: { date: "2026-12-20" } },
    ]);
    await set(b, [
      { fieldId: start.fieldId, value: { date: "2026-12-16" } },
      { fieldId: sprint.fieldId, value: { iterationId: s2?.id } },
    ]);
    const v = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Plan",
        layout: "roadmap",
      }),
    );
    const n = String(v.view.number);
    await ok(
      call(P, owner, "PATCH", "/views/" + n, {
        roadmap: {
          startField: start.fieldId,
          targetField: sprint.fieldId,
          zoom: "month",
          markers: [
            { kind: "iteration", fieldId: sprint.fieldId },
            { kind: "date", fieldId: launch.fieldId },
            { kind: "milestone" },
          ],
        },
      }),
    );
    const read = (query: string) =>
      ok(
        call<Projects.Roadmap>(
          P,
          owner,
          "GET",
          "/views/" + n + "/roadmap" + query,
        ),
      );
    const r = await read("?perCell=2");
    expect([r.role, r.views.map((x) => x.layout)]).toEqual([
      "admin",
      ["table", "roadmap"],
    ]);
    expect(r.applied.targetField).toBe(sprint.fieldId);
    expect(r.groups).toHaveLength(1);
    const g = r.groups[0];
    // The span runs from the earliest start to the last day of the latest sprint, over all three.
    expect([g?.count, g?.span]).toEqual([
      3,
      { start: "2026-12-10", target: "2027-01-10" },
    ]);
    expect(g?.rows.map((x) => [x.title, x.start, x.target])).toEqual([
      ["Alpha", { date: "2026-12-10" }, { iteration: s1 }],
      ["Beta", { date: "2026-12-16" }, { iteration: s2 }],
    ]);
    expect(g?.rows[0]?.dates).toEqual({
      [String(launch.fieldId)]: "2026-12-20",
    });
    expect(r.iterations.map((x) => [x.fieldId, x.iterations.length])).toEqual([
      [sprint.fieldId, 3],
    ]);
    // The group's next page: its one cell, "all".
    const more = await read(
      "?perCell=2&group=all&column=all&after=" +
        encodeURIComponent(g?.after ?? ""),
    );
    expect(more.groups[0]?.rows.map((x) => [x.itemId, x.start])).toEqual([
      [c, null],
    ]);
    // Unsaved markers: a milestone line only, so no iterations and no marker dates.
    const m = await read("?markers=milestone");
    expect([
      m.applied.markers,
      m.iterations.length,
      m.groups[0]?.rows[0]?.dates,
    ]).toEqual([[{ kind: "milestone" }], 1, {}]);
    const bad = await call(
      P,
      owner,
      "GET",
      "/views/" + n + "/roadmap?markers=date:" + String(sprint.fieldId),
    );
    expect(bad.status).toBe(422);
    // An unsaved target field, and one that can't be a bar's end.
    const o = await read("?targetField=" + String(launch.fieldId));
    expect(o.groups[0]?.span).toEqual({
      start: "2026-12-10",
      target: "2026-12-20",
    });
    const title = (
      await ok(call<Projects.Framed>(P, owner, "GET", "/fields"))
    ).fields.find((f) => f.name === "Title");
    const refused = await call(
      P,
      owner,
      "GET",
      "/views/" + n + "/roadmap?targetField=" + String(title?.fieldId),
    );
    expect(refused.status).toBe(422);
    // A view page: the roadmap for a saved roadmap, a grid when the query draws it as a table.
    const page = (query: string) =>
      ok(
        call<Projects.ViewPage>(
          P,
          owner,
          "GET",
          "/views/" + n + "/page" + query,
        ),
      );
    const asSaved = await page("?perCell=2");
    expect([
      asSaved.kind,
      asSaved.kind === "roadmap" ? asSaved.roadmap.groups[0]?.span : undefined,
    ]).toEqual(["roadmap", { start: "2026-12-10", target: "2027-01-10" }]);
    const asTable = await page("?layout=table&from=2026-12-01&to=2026-12-31");
    expect([
      asTable.kind,
      asTable.kind === "grid" ? asTable.grid.applied.layout : undefined,
    ]).toEqual(["grid", "table"]);
  });

  it("keeps the target a roadmap was drawing when only a start is chosen, tried or saved", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4804", OWNER, "Dates one at a time");
    const P = projectOf(p.id);
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
        title: "Pilot guide",
      }),
    );
    const field = async (name: string) =>
      (
        await ok(
          call<Projects.FramedField>(P, owner, "POST", "/fields", {
            name,
            dataType: "DATE",
          }),
        )
      ).field.fieldId;
    const target = await field("Target date");
    await ok(
      call(P, owner, "PATCH", "/items/" + String(item.itemId), {
        values: [{ fieldId: target, value: { date: "2026-12-20" } }],
      }),
    );
    const { view } = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Plan",
        layout: "roadmap",
      }),
    );
    const at = "/views/" + String(view.number);
    const drawn = async (query: string) => {
      const r = await ok(
        call<Projects.Roadmap>(P, owner, "GET", at + "/roadmap" + query),
      );
      return [
        r.applied.startField,
        r.applied.targetField,
        r.groups[0]?.rows[0]?.target,
      ];
    };
    const dated = { date: "2026-12-20" };
    expect(await drawn("")).toEqual([null, target, dated]);
    const start = await field("Start date");
    expect(await drawn("?startField=" + String(start))).toEqual([
      start,
      target,
      dated,
    ]);
    await ok(
      call(P, owner, "PATCH", at, {
        roadmap: {
          zoom: "month",
          startField: start,
          targetField: null,
          markers: [],
        },
      }),
    );
    expect(await drawn("")).toEqual([start, target, dated]);
  });

  it("slices a view by a field, counting each value under the filter, and sums its number fields per column, group and cell", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4803", OWNER, "Slices");
    const P = projectOf(p.id);
    const draft = async (title: string) =>
      (
        await ok(
          call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
        )
      ).item.itemId;
    const a = await draft("Alpha");
    const b = await draft("Beta");
    await draft("Gamma");
    const field = async (body: object) =>
      (await ok(call<Projects.FramedField>(P, owner, "POST", "/fields", body)))
        .field;
    const points = await field({ name: "Points", dataType: "NUMBER" });
    const sprint = await field({
      name: "Sprint",
      dataType: "ITERATION",
      iteration: { startDate: "2026-12-14", duration: 14, iterations: [] },
    });
    const [s1] = sprint.iteration?.iterations ?? [];
    const set = (item: number, values: object[]) =>
      ok(call(P, owner, "PATCH", "/items/" + String(item), { values }));
    await set(a, [
      { fieldId: points.fieldId, value: { number: 3 } },
      { fieldId: sprint.fieldId, value: { iterationId: s1?.id } },
    ]);
    await set(b, [
      { fieldId: points.fieldId, value: { number: 5 } },
      { fieldId: sprint.fieldId, value: { iterationId: s1?.id } },
    ]);
    const v = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Sprint board",
        layout: "board",
      }),
    );
    const n = String(v.view.number);
    const grid = (query: string) =>
      ok(call<Projects.Grid>(P, owner, "GET", "/views/" + n + "/grid" + query));
    // No slice and no sums until the view asks.
    const plain = await grid("");
    expect([
      plain.slice,
      plain.groups[0]?.sums,
      plain.columns[0]?.sums,
    ]).toEqual([null, null, null]);
    // An unsaved slice and sums answer as saved ones would, and the view keeps neither.
    const unsaved = await grid(
      `?sliceBy=${String(sprint.fieldId)}&fieldSums=count,${String(points.fieldId)}`,
    );
    expect([unsaved.slice?.field, unsaved.groups[0]?.sums]).toEqual([
      sprint.fieldId,
      { count: 3, fields: { [String(points.fieldId)]: 8 } },
    ]);
    expect([unsaved.view.sliceBy, unsaved.view.fieldSums.count]).toEqual([
      null,
      false,
    ]);
    // An unsaved field's values come with the rows, and only those asked for; the view keeps its own.
    const carried = (g: Projects.Grid) => [
      ...new Set(
        g.groups.flatMap((x) =>
          x.cells.flatMap((c) =>
            c.rows.flatMap((r) => r.values.map((v) => v.fieldId)),
          ),
        ),
      ),
    ];
    expect(carried(plain)).toEqual([]);
    const shown = await grid(`?visibleFields=${String(points.fieldId)}`);
    expect(carried(shown)).toEqual([points.fieldId]);
    expect(shown.view.visibleFields).toEqual(plain.view.visibleFields);
    await ok(
      call(P, owner, "PATCH", "/views/" + n, {
        sliceBy: sprint.fieldId,
        fieldSums: { fields: [points.fieldId], count: true },
      }),
    );
    const all = await grid("");
    expect(
      all.slice?.values.map((x) => [
        x.key === "none" ? "none" : x.name,
        x.count,
      ]),
    ).toEqual([
      ["none", 1],
      [s1?.title, 2],
      [sprint.iteration?.iterations[1]?.title, 0],
      [sprint.iteration?.iterations[2]?.title, 0],
    ]);
    expect([all.slice?.applied, all.total]).toEqual([null, 3]);
    const pts = String(points.fieldId);
    expect(all.groups[0]?.sums).toEqual({ count: 3, fields: { [pts]: 8 } });
    // Every item is in "No Status": its column and cell sum the same.
    expect(all.columns[0]?.sums).toEqual({ count: 3, fields: { [pts]: 8 } });
    expect(all.groups[0]?.cells[0]?.sums).toEqual({
      count: 3,
      fields: { [pts]: 8 },
    });
    // An address can turn the view's own off.
    const off = await grid("?sliceBy=&fieldSums=");
    expect([off.slice, off.groups[0]?.sums]).toEqual([null, null]);
    // The slice picks a value: counts stay the filter's, totals and sums are the slice's.
    const one = await grid("?slice=" + encodeURIComponent(s1?.id ?? ""));
    expect([
      one.slice?.applied,
      one.total,
      one.slice?.values[1]?.count,
    ]).toEqual([s1?.id, 2, 2]);
    expect(one.groups[0]?.sums).toEqual({ count: 2, fields: { [pts]: 8 } });
    const none = await grid(
      "?slice=none&filter=" + encodeURIComponent("-title:Gamma"),
    );
    expect([none.total, none.slice?.values[0]?.count]).toEqual([0, 0]);
  });
});

describe("a Project's admins (githost#133)", () => {
  /** An agent `ORG` owns, its grant as auth replicates it, and a seal for it made by `maker`. */
  async function orgAgent(
    id: number,
    maker: number,
    scopes: Record<string, "read" | "write">,
  ): Promise<(stopped?: { at: number; by: string }) => Promise<string>> {
    await fromAuth(ORG, "/replication/deliver", "replication", {
      stream: { kind: "account", id },
      events: [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: id,
          login: "a" + String(id),
          kind: "Bot",
          ownerId: ORG,
          name: "",
        },
        {
          type: "account/grant",
          seq: 2,
          at: 0,
          accountId: id,
          version: 0,
          grant: {
            scopes,
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            makesRepos: false,
          },
          stopped: null,
        },
      ],
    });
    return (stopped) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "agent",
          id,
          login: "a" + String(id),
          owner: ORG,
          chain: [maker],
          token: null,
          session: null,
          credential: { kind: "signed-in" },
          grantVersion: 0,
          ...(stopped === undefined ? {} : { stopped }),
        },
      });
  }

  const rename = async (pid: number, token: string): Promise<number> =>
    (
      await call(projectOf(pid), token, "PATCH", "/", {
        title: "Renamed " + String(Date.now()),
      })
    ).status;

  /** The Project's own audit log, oldest first. */
  const auditOf = (pid: number): Promise<Audit.Entry[]> =>
    runInDurableObject(
      projectOf(pid),
      (_o, state: DurableObjectState): Audit.Entry[] =>
        state.storage.sql
          .exec<{ entry: string }>("SELECT entry FROM audit_log ORDER BY seq")
          .toArray()
          // Written by the audit_entry trigger from an Act and a Def.
          .map((r) => JSON.parse(r.entry) as Audit.Entry),
    );

  it("makes an agent that creates one its admin, recorded, and its stop still stops it", async () => {
    const WRITER = 2 ** 40 + 4811;
    const seal = await orgAgent(WRITER, OWNER, {
      organization_projects: "write",
    });
    const made = await ok(
      call<Projects.ProjectVal>(
        tenantOf(ORG),
        await seal(),
        "POST",
        "/projects",
        {
          title: "The program's",
          ownerLogin: "projorg",
        },
      ),
    );
    // Admin: it renames it, shares it, and links nothing it can't write.
    expect(await rename(made.id, await seal())).toBe(200);
    const shared = await ok(
      call<Projects.FramedCollaborators>(
        projectOf(made.id),
        await seal(),
        "PUT",
        "/collaborators",
        {
          collaborators: [
            { id: STRANGER, login: "p4803", type: "User", role: "read" },
          ],
        },
      ),
    );
    expect(shared.collaborators.map((c) => [c.person.id, c.role])).toEqual([
      [WRITER, "admin"],
      [STRANGER, "read"],
    ]);
    // Each role given is an entry: the creator's as the Project was made, then the share, by the agent.
    const entries = await auditOf(made.id);
    expect(
      entries.map((e) => [
        e.what,
        e.who?.id,
        e.on.kind,
        e.after?.["role"],
        e.from?.why ?? null,
      ]),
    ).toEqual([
      ["role", WRITER, "project", "admin", "project-made"],
      ["role", STRANGER, "project", "read", null],
    ]);
    expect(entries[1]?.by?.id).toBe(WRITER);
    // Copied to the owner's Tenant, where the organization's audit log reads it.
    await runDurableObjectAlarm(projectOf(made.id));
    const log = await ok(
      call<{ entries: { entry: { on: { kind: string; id: number } } }[] }>(
        tenantOf(ORG),
        await sealOf(OWNER),
        "GET",
        "/audit?what=role",
      ),
    );
    expect(
      log.entries.filter(
        (l) => l.entry.on.kind === "project" && l.entry.on.id === made.id,
      ).length,
    ).toBe(2);
    // Stopped, its admin acts are refused like any write of a stopped agent.
    const stopped = await seal({ at: Date.now(), by: "p4801" });
    expect(await rename(made.id, stopped)).toBe(403);
  });

  it("gives a Project made before the rule its creator as admin, by a migration with an audit act", async () => {
    const p = await makeProject(ORG, "projorg", MEMBER, "Made before");
    // As it stood before: no row for its creator, and the migration not yet run.
    await runInDurableObject(
      projectOf(p.id),
      (o: ProjectDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        // Older code recorded no version of today's list (lib/migrate.ts Schema), and the next
        // request comes to a new isolate that remembers nothing.
        sql.exec("DELETE FROM _schema");
        o.schema.forget();
        sql.exec("DROP TRIGGER audit_collaborators_ad");
        sql.exec("DELETE FROM collaborators");
        sql.exec(
          "DELETE FROM _migrations WHERE aspect = 'project-audit' AND version = 2",
        );
        sql.exec(
          "CREATE TRIGGER audit_collaborators_ad AFTER DELETE ON collaborators BEGIN " +
            "INSERT INTO audit_entry SELECT 'role', 'account', old.account_id, 'project', id, " +
            "json_object('role', old.role), NULL FROM project; END",
        );
      },
    );
    expect(await rename(p.id, await sealOf(MEMBER))).toBe(200);
    const entries = await auditOf(p.id);
    const last = entries.at(-1);
    expect([
      last?.who?.id,
      last?.after?.["role"],
      last?.by,
      last?.from?.why,
    ]).toEqual([MEMBER, "admin", null, "project-creator"]);
  });

  it("makes the org's admins admins of every Project in it, an agent only when its people are owners", async () => {
    const p = await makeProject(ORG, "projorg", OWNER, "Everyone's");
    const share = async (token: string) =>
      (
        await call(projectOf(p.id), token, "PUT", "/collaborators", {
          collaborators: [
            { id: STRANGER, login: "p4803", type: "User", role: "read" },
          ],
        })
      ).status;
    const scopes = {
      administration: "write",
      organization_projects: "write",
    } as const;
    // Made by an owner, with the org's admin rights and Projects write: an admin.
    const admin = await orgAgent(2 ** 40 + 4812, OWNER, scopes);
    expect(await share(await admin())).toBe(200);
    // The same grant, made by a member: a member, so it writes items but isn't an admin.
    const members = await orgAgent(2 ** 40 + 4813, MEMBER, scopes);
    expect(await share(await members())).toBe(403);
    // The org's admin rights without Projects write: not an admin either.
    const noProjects = await orgAgent(2 ** 40 + 4814, OWNER, {
      administration: "write",
      organization_projects: "read",
    });
    expect(await share(await noProjects())).toBe(403);
  });

  it("deletes a retired agent's role as the list next changes, hides a revoked one's until it's restored, and gives neither one (githost#134)", async () => {
    const MAKER = 2 ** 40 + 4815;
    const OTHER = 2 ** 40 + 4816;
    const seal = await orgAgent(MAKER, OWNER, {
      organization_projects: "write",
    });
    const made = await ok(
      call<Projects.ProjectVal>(
        tenantOf(ORG),
        await seal(),
        "POST",
        "/projects",
        { title: "Made by one retired since", ownerLogin: "projorg" },
      ),
    );
    await ok(
      call(projectOf(made.id), await sealOf(OWNER), "PUT", "/collaborators", {
        collaborators: [
          { id: OTHER, login: "a" + String(OTHER), type: "Bot", role: "write" },
        ],
      }),
    );
    // As auth's saga copies it to the directory: MAKER retired, OTHER revoked.
    await env.directory
      .prepare(
        "INSERT INTO agents (id, owner_id, name, name_lc, retired_at, revoked) VALUES (?, ?, ?, ?, ?, 0), (?, ?, ?, ?, NULL, 1)",
      )
      .bind(
        MAKER,
        ORG,
        "maker",
        "maker",
        Date.now(),
        OTHER,
        ORG,
        "other",
        "other",
      )
      .run();
    const put = async (collaborators: unknown[]) =>
      call<Projects.FramedCollaborators>(
        projectOf(made.id),
        await sealOf(OWNER),
        "PUT",
        "/collaborators",
        { collaborators },
      );
    // Giving one a role is refused, and nothing changes.
    expect(
      (
        await put([
          { id: MAKER, login: "a" + String(MAKER), type: "Bot", role: "read" },
        ])
      ).status,
    ).toBe(422);
    // The next change deletes the retired one's, an act by nobody saying why, and hides the revoked one's.
    const after = await ok(
      put([{ id: STRANGER, login: "p4803", type: "User", role: "read" }]),
    );
    expect(after.collaborators.map((c) => c.person.id)).toEqual([STRANGER]);
    const swept = (await auditOf(made.id)).filter(
      (e) => e.after === null && e.on.kind === "project",
    );
    expect(swept.map((e) => [e.who?.id, e.by, e.from?.why])).toEqual([
      [MAKER, null, "agent-retired"],
    ]);
    // Restored, the revoked one has the role it had.
    await env.directory
      .prepare("UPDATE agents SET revoked = 0 WHERE id = ?")
      .bind(OTHER)
      .run();
    const restored = await ok(
      put([{ id: STRANGER, login: "p4803", type: "User", role: "write" }]),
    );
    expect(
      restored.collaborators
        .map((c) => [c.person.id, c.role])
        .sort((a, b) => Number(a[0]) - Number(b[0])),
    ).toEqual([
      [STRANGER, "write"],
      [OTHER, "write"],
    ]);
  });

  it("links a repository only for an admin who writes it", async () => {
    const p = await makeProject(OWNER, "p4801", OWNER, "Links");
    const repo = await makeRepo(OWNER);
    // STRANGER is the Project's admin too, and reads the repository only.
    await ok(
      call(projectOf(p.id), await sealOf(OWNER), "PUT", "/collaborators", {
        collaborators: [
          { id: STRANGER, login: "p4803", type: "User", role: "admin" },
        ],
      }),
    );
    const link = async (id: number) =>
      (
        await call(
          projectOf(p.id),
          await sealOf(id),
          "PUT",
          "/links/" + String(repo.id),
        )
      ).status;
    // Not reading it, it's not there for them.
    expect(await link(STRANGER)).toBe(404);
    const invited = await ok(
      call(tenantOf(OWNER), await sealOf(OWNER), "POST", "/reach/invitations", {
        kind: "repo",
        repoId: repo.id,
        inviteeId: STRANGER,
        role: "read",
      }),
    );
    await ok(
      call(
        tenantOf(OWNER),
        await sealOf(STRANGER),
        "POST",
        "/reach/invitations/" +
          String(Reflect.get(Object(invited), "inviteId")) +
          "/accept",
      ),
    );
    // Reading it isn't enough: linking takes write on it.
    expect(await link(STRANGER)).toBe(403);
    // Its owner writes it, and links it.
    expect(await link(OWNER)).toBe(204);
  });
});
