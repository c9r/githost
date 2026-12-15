// The merged reads in repo's service scope, end to end in the Workers runtime: real Tenants for the
// reads fixtures' world (member reads org's private ledger), the root reading member's home for its
// sources, and the child (in this same call, as handleRepoService runs it without ctx.exports)
// pulling each source on member's seal.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import type * as Reads from "../src/reads/reads.ts";
import * as Merge from "../src/reads/reads-merge.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { handleRepoService } from "../src/service.ts";
import { expectFixtureAnswer } from "./domain-replay.ts";
import { ACCOUNTS as A, REPOS } from "./fixtures/fixture.ts";
import { READS_FIXTURES as F } from "./fixtures/reads.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const LOGINS = { person: "mona", org: "kiosk-co", member: "lisa" } as const;
type Who = keyof typeof LOGINS;

function user(who: Who): Principal {
  return {
    kind: "user",
    id: A[who],
    login: LOGINS[who],
    owner: null,
    chain: [],
    token: null,
    session: null,
    grantVersion: null,
  };
}

const principalSeal = (who: Who): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: user(who) });

/** A front's `reads` claim on `who`'s seal (api here: the tests hold api's ring). */
async function readsClaim(who: Who): Promise<string> {
  return testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "reads", on: await principalSeal(who) },
  });
}

const authClaim = (purpose: string): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

const repoClaim = (purpose: string): Promise<string> =>
  testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

async function tenant(
  id: number,
  method: string,
  path: string,
  token: string,
  body: unknown = null,
): Promise<unknown> {
  const res = await env.TenantDomain.getByName("t" + String(id)).fetch(
    "https://tenant.local" + path,
    {
      method,
      headers: {
        Authorization: "Bearer " + token,
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    },
  );
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      method + " " + path + " → " + String(res.status) + " " + text,
    );
  return text === "" ? null : JSON.parse(text);
}

async function deliver(
  id: number,
  stream: Ingest.StreamRef,
  events: readonly Ingest.StreamEvent[],
): Promise<void> {
  const token =
    stream.kind === "repo"
      ? await repoClaim("replication")
      : await authClaim("replication");
  await tenant(id, "POST", "/replication/deliver", token, { stream, events });
}

function created(who: Who, kind: "User" | "Organization"): Ingest.StreamEvent {
  return {
    type: "account/created",
    seq: 1,
    at: 0,
    accountId: A[who],
    login: LOGINS[who],
    kind,
    ownerId: null,
    name: LOGINS[who],
  };
}

async function addRepo(
  tenantId: number,
  repoId: number,
  name: string,
  visibility: "public" | "private",
): Promise<void> {
  await deliver(tenantId, { kind: "repo", id: repoId }, [
    {
      type: "repo/created",
      seq: 1,
      at: 0,
      repoId,
      name,
      ownerId: tenantId,
      visibility,
    },
  ]);
}

/** The reads fixtures' world: person owns org, whose private ledger member reads as a member. */
async function buildWorld(): Promise<void> {
  const del = await authClaim("delete");
  for (const id of [A.person, A.org, A.member])
    await tenant(id, "DELETE", "/", del);
  const construct = await authClaim("construct");
  await tenant(A.person, "POST", "/", construct, {
    tenantId: A.person,
    kind: "User",
    firstOwner: null,
  });
  await tenant(A.member, "POST", "/", construct, {
    tenantId: A.member,
    kind: "User",
    firstOwner: null,
  });
  await tenant(A.org, "POST", "/", construct, {
    tenantId: A.org,
    kind: "Organization",
    firstOwner: A.person,
  });
  await deliver(A.person, { kind: "account", id: A.person }, [
    created("person", "User"),
  ]);
  await deliver(A.member, { kind: "account", id: A.member }, [
    created("member", "User"),
  ]);
  await deliver(A.org, { kind: "account", id: A.org }, [
    created("org", "Organization"),
  ]);
  await addRepo(A.person, REPOS.personRepo, "kiosk", "public");
  await addRepo(A.org, REPOS.orgRepo, "ledger", "private");
  const person = await principalSeal("person");
  await tenant(A.org, "PUT", "/reach/base", person, { base: "read" });
  await tenant(A.org, "POST", "/reach/invitations", person, {
    kind: "org",
    repoId: null,
    inviteeId: A.member,
    role: "member",
  });
  await tenant(
    A.org,
    "POST",
    "/reach/invitations/1/accept",
    await principalSeal("member"),
  );
  // The org tells member's home it's a source through its queue: run it now.
  await runInDurableObject(
    env.TenantDomain.getByName("t" + String(A.org)),
    async (instance: TenantDomain, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
      await instance.alarm();
    },
  );
}

async function service(
  method: "GET" | "POST",
  path: string,
  token: string,
  body: unknown = null,
): Promise<Response> {
  return handleRepoService(
    new Request("https://repo.local" + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    }),
    env,
  );
}

async function readRepos(
  who: Who,
  q: string,
): Promise<{ names: string[]; cursor: string | null }> {
  const res = await service("GET", "/reads/repos" + q, await readsClaim(who));
  expect(res.status).toBe(200);
  const a = await res.json<Reads.ReposAnswer>();
  return { names: a.repos.map((r) => r.name), cursor: a.cursor };
}

describe("the merged reads", () => {
  beforeEach(buildWorld);

  it("answers the fixture: member's repositories, merged with the org's", async () => {
    await expectFixtureAnswer(
      F.webReadsAMembersRepositories,
      await service(
        "GET",
        F.webReadsAMembersRepositories.path,
        await readsClaim("member"),
      ),
    );
  });

  it("pages across sources in name order, nothing skipped or repeated", async () => {
    await addRepo(A.member, 601, "notes", "public");
    await addRepo(A.org, 602, "zeta", "private");
    await addRepo(A.org, 603, "abacus", "private");
    expect((await readRepos("member", "?limit=30")).names).toEqual([
      "abacus",
      "ledger",
      "notes",
      "zeta",
    ]);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const page = await readRepos(
        "member",
        "?limit=1" + (cursor === null ? "" : "&cursor=" + cursor),
      );
      seen.push(...page.names);
      cursor = page.cursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual(["abacus", "ledger", "notes", "zeta"]);
  });

  it("reads only the home when the reader has no sources", async () => {
    expect((await readRepos("person", "")).names).toEqual(["kiosk"]);
  });

  it("answers reviews merged, and refuses a filter it doesn't know", async () => {
    const res = await service(
      "GET",
      "/reads/reviews?filter=all&state=open",
      await readsClaim("member"),
    );
    expect(await res.json()).toEqual({ reviews: [], cursor: null });
    const bad = await service(
      "GET",
      "/reads/reviews?filter=everyone",
      await readsClaim("member"),
    );
    expect(bad.status).toBe(400);
  });

  it("refuses a principal's own seal and a cursor it didn't give", async () => {
    expect(
      (await service("GET", "/reads/repos", await principalSeal("member")))
        .status,
    ).toBe(403);
    expect(
      (
        await service(
          "GET",
          "/reads/repos?cursor=nope",
          await readsClaim("member"),
        )
      ).status,
    ).toBe(400);
  });

  it("splits a child of more than four sources, and answers null for one that fails", async () => {
    const claim = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: {
        kind: "service",
        purpose: "sources",
        on: await principalSeal("member"),
      },
    });
    const ids = [A.org, A.person, A.member, 9001, 9002, 9003];
    const res = await service("POST", "/reads/sources", claim, {
      mode: "page",
      kind: "repos",
      limit: 30,
      filter: null,
      state: null,
      sources: ids.map((tenantId) => ({
        tenantId,
        sig: null,
        epoch: 0,
        cursor: null,
      })),
    } satisfies Reads.SourcesBody);
    expect(res.status).toBe(200);
    const a = await res.json<Reads.SourcesAnswer>();
    expect(a.pages.map((p) => p.tenantId)).toEqual(ids);
    expect(
      a.pages.map((p) => p.page?.repos?.map((r) => r.name) ?? null),
    ).toEqual([["ledger"], ["kiosk"], [], null, null, null]);
    expect(a.pages[0]?.ranked).not.toBeNull();
  });

  it("replays the child's fixture by shape", async () => {
    const f = F.theRootAsksItsChildForPages;
    const claim = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: {
        kind: "service",
        purpose: "sources",
        on: await principalSeal("member"),
      },
    });
    await expectFixtureAnswer(f, await service("POST", f.path, claim, f.body));
  });
});

describe("the merge", () => {
  const entry = (name: string, repoId: number) => ({
    repoId,
    name,
    ownerId: 1,
    ownerLogin: "o",
    visibility: "public" as const,
    createdAt: 0,
    description: null,
    defaultBranch: null,
    parentId: null,
    updatedAt: 0,
    pushedAt: null,
    role: "read" as const,
  });

  it("takes nothing past the nearest source that has more", () => {
    const m = Merge.mergePages(
      Merge.REPOS,
      [
        {
          tenantId: 1,
          items: [entry("b", 1)],
          cursor: Merge.REPOS.after(entry("b", 1)),
        },
        { tenantId: 2, items: [entry("a", 2), entry("c", 3)], cursor: null },
      ],
      new Map(),
      10,
    );
    expect(m.items.map((e) => e.name)).toEqual(["a", "b"]);
    expect(m.positions.get(1)).toBe(Merge.REPOS.after(entry("b", 1)));
    expect(m.positions.get(2)).toBe(Merge.REPOS.after(entry("a", 2)));
  });

  it("ends a source that answered everything, and a cursor of all ends is null", () => {
    const m = Merge.mergePages(
      Merge.REPOS,
      [{ tenantId: 1, items: [entry("a", 1)], cursor: null }],
      new Map(),
      10,
    );
    expect(m.positions.get(1)).toBe(Merge.END);
    expect(Merge.encodeCursor(m.positions)).toBeNull();
  });

  it("round-trips a compound cursor", () => {
    const p = new Map<number, Merge.Position>([
      [1, null],
      [2, "name.asc.3.b"],
      [3, Merge.END],
    ]);
    const c = Merge.encodeCursor(p);
    expect(c).not.toBeNull();
    expect([...Merge.decodeCursor(c)]).toEqual([...p]);
  });
});
