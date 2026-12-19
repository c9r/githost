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
import { reads } from "@githost/directory/d1";
import { indexFacts, type RepoFacts } from "@githost/directory/facts";
import { FACTS_MIGRATIONS } from "@githost/directory/schema";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { handleRepoService } from "../src/service.ts";
import {
  addAccount,
  addRepo as addDirectoryRepo,
  applyDirectory,
  placeRepo,
} from "./directory.ts";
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
    credential: { kind: "signed-in" },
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
  visibility: "public" | "private" | "internal",
): Promise<void> {
  await placeRepo(env.directory, repoId, tenantId);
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
    // The same pages by their numbers, and a cursor after one that goes on from it.
    const second = await readRepos("member", "?limit=2&skip=1");
    expect(second.names).toEqual(["ledger", "notes"]);
    const after = "?limit=2&cursor=" + String(second.cursor);
    expect((await readRepos("member", after)).names).toEqual(["zeta"]);
    expect(await readRepos("member", "?limit=2&skip=4")).toMatchObject({
      names: [],
      cursor: null,
    });
  });

  it("carries a source's sealed cursor past rows the reader can't see, and never their names", async () => {
    const person = await principalSeal("person");
    await tenant(A.org, "PUT", "/reach/base", person, { base: null });
    await addRepo(A.org, 602, "zz-open", "public");
    // 2,100 private repositories member can't see, between ledger and zz-open by name: the org's
    // scan stops among them.
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(A.org)),
      (_instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2100) " +
            "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at) " +
            "SELECT 10000 + i, 'hidden-' || printf('%04d', i), ?, 'private', 0, 0 FROM n",
          A.org,
        );
      },
    );
    const first = await readRepos("member", "?limit=30");
    expect(first.names).toEqual([]);
    expect(first.cursor).not.toBeNull();
    const cursor = first.cursor ?? "";
    const positions = atob(
      cursor.slice(3).replaceAll("-", "+").replaceAll("_", "/"),
    );
    expect(positions).toContain("s1.");
    expect(positions).not.toContain("hidden");
    expect(positions).not.toMatch(/1[01]\d{3}/);
    const next = await readRepos("member", "?limit=30&cursor=" + cursor);
    expect(next.names).toEqual(["zz-open"]);
    expect(next.cursor).toBeNull();
    // Counting stops where the scan does, so a numbered page is refused rather than empty.
    const counted = await service(
      "GET",
      "/reads/repos?limit=30&skip=30",
      await readsClaim("member"),
    );
    expect(counted.status).toBe(422);
    // Another reader can't resume from member's cursor: the org refuses it, and the merge reads
    // on without that source, as it would one that failed.
    const theirs = await readRepos("person", "?limit=30&cursor=" + cursor);
    expect(theirs.names.filter((n) => n.startsWith("hidden-"))).toEqual([]);
    expect(theirs.names).not.toContain("zz-open");
  });

  it("pages across sources by last update, newest first, for a reader's recent repositories", async () => {
    const updated = async (
      tenantId: number,
      repoId: number,
      updatedAt: number,
    ): Promise<void> => {
      await deliver(tenantId, { kind: "repo", id: repoId }, [
        {
          type: "repo/facts",
          seq: 2,
          at: updatedAt,
          repoId,
          description: null,
          defaultBranch: "main",
          parentId: null,
          updatedAt,
          pushedAt: null,
          lastPush: null,
          refs: 0,
          openPulls: 0,
        },
      ]);
    };
    await addRepo(A.member, 601, "notes", "public");
    await addRepo(A.org, 602, "zeta", "private");
    await updated(A.member, 601, 300);
    await updated(A.org, 602, 500);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const page = await readRepos(
        "member",
        "?sort=updated&limit=1" + (cursor === null ? "" : "&cursor=" + cursor),
      );
      seen.push(...page.names);
      cursor = page.cursor;
      if (cursor === null) break;
    }
    // ledger was never updated past its creation, so it's oldest.
    expect(seen).toEqual(["zeta", "notes", "ledger"]);
    const bad = await service(
      "GET",
      "/reads/repos?sort=stars",
      await readsClaim("member"),
    );
    expect(bad.status).toBe(400);
  });

  it("pages across sources by last push, newest first, a repository never pushed last", async () => {
    const pushed = async (
      tenantId: number,
      repoId: number,
      pushedAt: number,
    ): Promise<void> => {
      await deliver(tenantId, { kind: "repo", id: repoId }, [
        {
          type: "repo/facts",
          seq: 2,
          at: pushedAt,
          repoId,
          description: null,
          defaultBranch: "main",
          parentId: null,
          updatedAt: 1,
          pushedAt,
          lastPush: { accountId: A.member, ref: "refs/heads/main" },
          refs: 1,
          openPulls: 0,
        },
      ]);
    };
    await addRepo(A.member, 601, "notes", "public");
    await addRepo(A.org, 602, "zeta", "private");
    await pushed(A.member, 601, 700);
    await pushed(A.org, 602, 400);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const page = await readRepos(
        "member",
        "?sort=pushed&limit=1" + (cursor === null ? "" : "&cursor=" + cursor),
      );
      seen.push(...page.names);
      cursor = page.cursor;
      if (cursor === null) break;
    }
    // ledger was never pushed: last.
    expect(seen).toEqual(["notes", "zeta", "ledger"]);
    const all = await service(
      "GET",
      "/reads/repos?sort=pushed",
      await readsClaim("member"),
    );
    const a = await all.json<Reads.ReposAnswer>();
    expect(a.repos[0]).toMatchObject({
      name: "notes",
      pushedAt: 700,
      lastPush: { accountId: A.member, ref: "refs/heads/main" },
      refs: 1,
    });
  });

  it("reads the home and the org its reader founded, a source since the org's construction", async () => {
    expect((await readRepos("person", "")).names).toEqual(["kiosk", "ledger"]);
  });

  it("says how many sources it left out past 16, and nothing when it read them all", async () => {
    const answer = async (): Promise<Reads.ReposAnswer> => {
      const res = await service(
        "GET",
        "/reads/repos?limit=30",
        await readsClaim("member"),
      );
      expect(res.status).toBe(200);
      return res.json<Reads.ReposAnswer>();
    };
    expect(await answer()).not.toHaveProperty("omitted");
    // 16 more Tenants member reads, after the org by id: home, org and 14 of them are read.
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(A.member)),
      (_: TenantDomain, state: DurableObjectState) => {
        for (let i = 0; i < 16; i++)
          state.storage.sql.exec(
            "INSERT INTO sources (account_id, source_id, role) VALUES (?, ?, 'member')",
            A.member,
            950_000 + i,
          );
      },
    );
    const cut = await answer();
    expect(cut.omitted).toBe(2);
    expect(cut.repos.map((r) => r.name)).toEqual(["ledger"]);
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
    const one = await service(
      "GET",
      "/reads/reviews?filter=all&repoId=" + String(REPOS.orgRepo),
      await readsClaim("member"),
    );
    expect(await one.json()).toEqual({ reviews: [], cursor: null });
    const badRepo = await service(
      "GET",
      "/reads/reviews?repoId=x",
      await readsClaim("member"),
    );
    expect(badRepo.status).toBe(400);
  });

  it("searches issue and pull request titles across sources, and in one repository", async () => {
    const upsert = (
      repoId: number,
      number: number,
      title: string,
      updatedAt: number,
    ): Ingest.StreamEvent => ({
      type: "review/upsert",
      added: { mentioned: [], commenter: null },
      seq: number + 1,
      at: updatedAt,
      entry: {
        repoId,
        number,
        kind: "issue",
        state: "open",
        title,
        authorId: A.person,
        involved: [],
        assignees: [],
        requested: [],
        labelIds: [],
        parent: null,
        typeId: null,
        createdAt: 0,
        closedAt: null,
        mergedAt: null,
        queue: null,
        updatedAt,
        comments: 0,
        pull: null,
      },
    });
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      upsert(REPOS.orgRepo, 1, "Login fails", 100),
      upsert(REPOS.orgRepo, 2, "Faster merges", 200),
    ]);
    await addRepo(A.member, 601, "notes", "public");
    await deliver(A.member, { kind: "repo", id: 601 }, [
      upsert(601, 1, "Remember the login", 300),
    ]);
    const search = async (q: string): Promise<[number, number][]> => {
      const res = await service(
        "GET",
        "/reads/reviews?filter=all&state=all&" + q,
        await readsClaim("member"),
      );
      expect(res.status).toBe(200);
      return (await res.json<Reads.ReviewsAnswer>()).reviews.map((r) => [
        r.repoId,
        r.number,
      ]);
    };
    expect(await search("q=login")).toEqual([
      [601, 1],
      [REPOS.orgRepo, 1],
    ]);
    expect(await search("q=login&repoId=" + String(REPOS.orgRepo))).toEqual([
      [REPOS.orgRepo, 1],
    ]);
    // A search's qualifiers reach every source, and a first page's count sums theirs.
    const counted = async (q: string) =>
      (
        await (
          await service(
            "GET",
            "/reads/reviews?filter=all&state=all&count=1&" + q,
            await readsClaim("member"),
          )
        ).json<Reads.ReviewsAnswer>()
      ).total;
    expect(await counted("q=login&limit=1")).toEqual({
      count: 2,
      capped: false,
    });
    expect(await search("updated=150..")).toEqual([
      [601, 1],
      [REPOS.orgRepo, 2],
    ]);
    expect(await counted("authorId=" + String(A.member))).toEqual({
      count: 0,
      capped: false,
    });
    expect(
      (
        await service(
          "GET",
          "/reads/reviews?draft=maybe",
          await readsClaim("member"),
        )
      ).status,
    ).toBe(400);
    const long = await service(
      "GET",
      "/reads/reviews?q=" + "x".repeat(257),
      await readsClaim("member"),
    );
    expect(long.status).toBe(400);
  });

  it("reads one repository's reviews where it lives, for a stranger and a reader outside it too", async () => {
    const issue = (
      repoId: number,
      number: number,
      updatedAt: number,
    ): Ingest.StreamEvent => ({
      type: "review/upsert",
      added: { mentioned: [], commenter: null },
      seq: number + 1,
      at: updatedAt,
      entry: {
        repoId,
        number,
        kind: "issue",
        state: "open",
        title: "Issue " + String(number),
        authorId: A.person,
        involved: [],
        assignees: [],
        requested: [],
        labelIds: [],
        parent: null,
        typeId: null,
        createdAt: 0,
        closedAt: null,
        mergedAt: null,
        queue: null,
        updatedAt,
        comments: 0,
        pull: null,
      },
    });
    await deliver(A.person, { kind: "repo", id: REPOS.personRepo }, [
      issue(REPOS.personRepo, 1, 100),
      issue(REPOS.personRepo, 2, 200),
    ]);
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      issue(REPOS.orgRepo, 1, 300),
    ]);
    const stranger = (): Promise<string> =>
      testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose: "reads", anonymous: true },
      });
    const read = async (
      token: string,
      q: string,
    ): Promise<Reads.ReviewsAnswer> => {
      const res = await service("GET", "/reads/reviews?" + q, token);
      expect(res.status).toBe(200);
      return res.json<Reads.ReviewsAnswer>();
    };
    const numbers = (a: Reads.ReviewsAnswer): number[] =>
      a.reviews.map((r) => r.number);
    const kiosk = "state=all&repoId=" + String(REPOS.personRepo);
    // member isn't in kiosk's Tenant's sources: it reads kiosk because kiosk is public.
    expect(numbers(await read(await readsClaim("member"), kiosk))).toEqual([
      2, 1,
    ]);
    expect(numbers(await read(await stranger(), kiosk))).toEqual([2, 1]);
    // A page at a time, with a count on the first.
    const first = await read(await stranger(), kiosk + "&limit=1&count=1");
    expect(numbers(first)).toEqual([2]);
    expect(first.total).toEqual({ count: 2, capped: false });
    expect(first.cursor).not.toBeNull();
    const second = await read(
      await stranger(),
      kiosk + "&limit=1&cursor=" + String(first.cursor),
    );
    expect(numbers(second)).toEqual([1]);
    const third =
      second.cursor === null
        ? { reviews: [], cursor: null }
        : await read(
            await stranger(),
            kiosk + "&limit=1&cursor=" + second.cursor,
          );
    expect(third).toEqual({ reviews: [], cursor: null });
    // The private ledger: its member reads it, a stranger reads nothing, as if it weren't there.
    const ledger = "state=all&repoId=" + String(REPOS.orgRepo);
    expect(numbers(await read(await readsClaim("member"), ledger))).toEqual([
      1,
    ]);
    expect(numbers(await read(await stranger(), ledger))).toEqual([]);
    // An internal repository reads as a private one to everyone outside its account: reach gives
    // only `public` a rank of its own, so member (outside person's account) and a stranger read
    // nothing, and person reads it.
    await addRepo(A.person, 602, "drafts", "internal");
    await deliver(A.person, { kind: "repo", id: 602 }, [issue(602, 1, 400)]);
    const drafts = "state=all&repoId=602";
    expect(numbers(await read(await readsClaim("person"), drafts))).toEqual([
      1,
    ]);
    expect(numbers(await read(await readsClaim("member"), drafts))).toEqual([]);
    expect(numbers(await read(await stranger(), drafts))).toEqual([]);
    // A repository the directory doesn't know: nothing.
    expect(await read(await stranger(), "repoId=999999")).toEqual({
      reviews: [],
      cursor: null,
    });
    // Across sources is a reader's own: a stranger has none.
    expect(
      (await service("GET", "/reads/reviews?state=all", await stranger()))
        .status,
    ).toBeGreaterThanOrEqual(400);
  });

  it("merges open pull requests across sources the longest waiting first, a page at a time", async () => {
    const pullAt = (
      repoId: number,
      number: number,
      at: number,
    ): Ingest.StreamEvent => ({
      type: "review/upsert",
      added: { mentioned: [], commenter: null },
      seq: number + 1,
      at,
      entry: {
        repoId,
        number,
        kind: "pull",
        state: "open",
        title: "Pull " + String(number),
        authorId: A.person,
        involved: [],
        assignees: [],
        requested: [],
        labelIds: [],
        parent: null,
        typeId: null,
        createdAt: 0,
        closedAt: null,
        mergedAt: null,
        queue: null,
        updatedAt: at,
        comments: 0,
        pull: {
          baseRef: "main",
          draft: false,
          reviewState: "none",
          mergeable: "clean",
          waitingOn: { kind: "reviewers", accounts: [A.member] },
          failingRequired: [],
          failingUrls: [],
          checks: null,
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          revision: 1,
          verdicts: [],
        },
      },
    });
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      pullAt(REPOS.orgRepo, 1, 300),
      pullAt(REPOS.orgRepo, 2, 100),
    ]);
    await addRepo(A.member, 601, "notes", "public");
    await deliver(A.member, { kind: "repo", id: 601 }, [pullAt(601, 1, 200)]);
    const seen: [number, number][] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 5; i++) {
      const res = await service(
        "GET",
        "/reads/reviews?filter=all&sort=waiting&limit=1" +
          (cursor === null ? "" : "&cursor=" + cursor),
        await readsClaim("member"),
      );
      expect(res.status).toBe(200);
      const a = await res.json<Reads.ReviewsAnswer>();
      seen.push(
        ...a.reviews.map((r): [number, number] => [r.repoId, r.number]),
      );
      cursor = a.cursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual([
      [REPOS.orgRepo, 2],
      [601, 1],
      [REPOS.orgRepo, 1],
    ]);
  });

  it("pages events across sources newest first, then tails what arrives after", async () => {
    // seq follows delivery; `at` is the stream's own time, so a late arrival sits lower.
    const feed = (
      seq: number,
      at: number,
      repoId: number = REPOS.orgRepo,
    ): Ingest.StreamEvent => ({
      type: "feed/event",
      seq,
      at,
      repoId,
      actorId: A.person,
      actorHome: null,
      kind: "issues.opened",
      payload: { n: seq },
      involved: [],
      subject: null,
      title: null,
    });
    const orgAts = [100, 300, 200, 500];
    await deliver(
      A.org,
      { kind: "repo", id: REPOS.orgRepo },
      orgAts.map((at, i) => feed(i + 2, at)),
    );
    await addRepo(A.member, 601, "notes", "public");
    await deliver(A.member, { kind: "repo", id: 601 }, [
      feed(2, 250, 601),
      feed(3, 400, 601),
    ]);
    const all: Reads.MergedEvent[] = [];
    let cursor: string | null = null;
    let tail: string | null = null;
    for (let i = 0; i < 20; i++) {
      const res = await service(
        "GET",
        "/reads/events?limit=2" + (cursor === null ? "" : "&cursor=" + cursor),
        await readsClaim("member"),
      );
      expect(res.status).toBe(200);
      const a = await res.json<Reads.EventsAnswer>();
      expect(a.events.length).toBeLessThanOrEqual(2);
      all.push(...a.events);
      if (i === 0) tail = a.tail;
      else expect(a.tail).toBeNull();
      cursor = a.cursor;
      if (cursor === null) break;
    }
    expect(all.map((e) => [e.tenantId, e.at])).toEqual([
      [A.org, 500],
      [A.member, 400],
      [A.member, 250],
      [A.org, 200],
      // 300 came before 200 in org's feed, so it shows no later than 200.
      [A.org, 300],
      [A.org, 100],
    ]);

    // The tail: nothing yet, then what both sources added, oldest first.
    const readTail = async (
      after: string,
      q = "",
    ): Promise<Reads.EventsAnswer> => {
      const res = await service(
        "GET",
        "/reads/events?after=" + after + q,
        await readsClaim("member"),
      );
      expect(res.status).toBe(200);
      return res.json<Reads.EventsAnswer>();
    };
    expect(tail).not.toBeNull();
    const quiet = await readTail(tail ?? "");
    expect(quiet).toEqual({ events: [], cursor: null, tail });
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      feed(6, 700),
      feed(7, 650),
    ]);
    await deliver(A.member, { kind: "repo", id: 601 }, [feed(4, 680, 601)]);
    const fresh = await readTail(tail ?? "", "&limit=2");
    expect(fresh.events.map((e) => [e.tenantId, e.at])).toEqual([
      [A.member, 680],
      [A.org, 700],
    ]);
    const rest = await readTail(fresh.tail ?? "");
    // 650 arrived after 700 in org's feed, so it shows no earlier than 700.
    expect(rest.events.map((e) => [e.tenantId, e.at])).toEqual([[A.org, 650]]);
    // Waiting with nothing new probes a fixed number of times, then answers empty.
    const started = Date.now();
    const waited = await readTail(rest.tail ?? "", "&wait=2");
    expect(waited.events).toEqual([]);
    expect(waited.tail).toBe(rest.tail);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1500);
  });

  it("reads one repository's events, or one actor's, across sources", async () => {
    const feed = (
      seq: number,
      at: number,
      repoId: number,
      actorId: number,
    ): Ingest.StreamEvent => ({
      type: "feed/event",
      seq,
      at,
      repoId,
      actorId,
      actorHome: null,
      kind: "issues.opened",
      payload: { n: seq },
      involved: [],
      subject: null,
      title: null,
    });
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      feed(2, 100, REPOS.orgRepo, A.person),
      feed(3, 300, REPOS.orgRepo, A.member),
    ]);
    await addRepo(A.member, 601, "notes", "public");
    await deliver(A.member, { kind: "repo", id: 601 }, [
      feed(2, 200, 601, A.member),
    ]);
    const read = async (q: string): Promise<Reads.EventsAnswer> => {
      const res = await service(
        "GET",
        "/reads/events?" + q,
        await readsClaim("member"),
      );
      expect(res.status).toBe(200);
      return res.json<Reads.EventsAnswer>();
    };
    const inNotes = await read("repoId=601");
    expect(inNotes.events.map((e) => [e.tenantId, e.at])).toEqual([
      [A.member, 200],
    ]);
    const mine = await read("actorId=" + String(A.member));
    expect(mine.events.map((e) => [e.tenantId, e.at])).toEqual([
      [A.org, 300],
      [A.member, 200],
    ]);
    // The tail keeps the filter: only the member's new event in notes shows.
    await deliver(A.member, { kind: "repo", id: 601 }, [
      feed(3, 400, 601, A.person),
      feed(4, 500, 601, A.member),
    ]);
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      feed(4, 600, REPOS.orgRepo, A.member),
    ]);
    const after = await read(
      "repoId=601&actorId=" +
        String(A.member) +
        "&after=" +
        encodeURIComponent(inNotes.tail ?? ""),
    );
    expect(after.events.map((e) => [e.tenantId, e.at])).toEqual([
      [A.member, 500],
    ]);
    // A public repository whose Tenant is none of the reader's sources, and for a stranger: theirs
    // from where it lives, and its tail. A private one shows neither of them anything.
    const inNotesBy = async (
      claim: string,
      q: string,
    ): Promise<[number, number][]> => {
      const res = await service("GET", "/reads/events?" + q, claim);
      expect(res.status).toBe(200);
      const a = await res.json<Reads.EventsAnswer>();
      return a.events.map((e) => [e.tenantId, e.at]);
    };
    const outside = await readsClaim("person");
    const nobody = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "reads", anonymous: true },
    });
    const all = [
      [A.member, 500],
      [A.member, 400],
      [A.member, 200],
    ];
    expect(await inNotesBy(outside, "repoId=601")).toEqual(all);
    expect(await inNotesBy(nobody, "repoId=601")).toEqual(all);
    expect(
      await inNotesBy(
        outside,
        "repoId=601&after=" + encodeURIComponent(inNotes.tail ?? ""),
      ),
    ).toEqual([
      [A.member, 400],
      [A.member, 500],
    ]);
    expect(await inNotesBy(nobody, "repoId=" + String(REPOS.orgRepo))).toEqual(
      [],
    );
    expect(
      (
        await service(
          "GET",
          "/reads/events?repoId=x",
          await readsClaim("member"),
        )
      ).status,
    ).toBe(400);
  });

  const opened = (
    seq: number,
    at: number,
    repoId: number,
    actorId: number = A.person,
    kind: string = "issues.opened",
    payload: Readonly<Record<string, unknown>> = { n: seq },
  ): Ingest.StreamEvent => ({
    type: "feed/event",
    seq,
    at,
    repoId,
    actorId,
    actorHome: null,
    kind,
    payload,
    involved: [],
    subject: null,
    title: null,
  });
  const eventsOf = async (
    claim: string,
    q: string,
  ): Promise<Reads.EventsAnswer> => {
    const res = await service("GET", "/reads/events?" + q, claim);
    expect(res.status).toBe(200);
    return res.json<Reads.EventsAnswer>();
  };
  const ats = (a: Reads.EventsAnswer): number[] => a.events.map((e) => e.at);

  it("shows nothing from a repository the reader lost between two reads of one cursor", async () => {
    const start = (await eventsOf(await readsClaim("member"), "")).tail ?? "";
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      opened(2, 100, REPOS.orgRepo),
    ]);
    const after = "after=" + encodeURIComponent(start);
    const inRepo = after + "&repoId=" + String(REPOS.orgRepo);
    const claim = await readsClaim("member");
    expect(ats(await eventsOf(claim, after))).toEqual([100]);
    expect(ats(await eventsOf(claim, inRepo))).toEqual([100]);
    // Still a member, but members no longer read the org's private repositories.
    const person = await principalSeal("person");
    await tenant(A.org, "PUT", "/reach/base", person, { base: null });
    const lost = await eventsOf(claim, after);
    expect(ats(lost)).toEqual([]);
    expect(ats(await eventsOf(claim, inRepo))).toEqual([]);
    expect(ats(await eventsOf(claim, ""))).toEqual([]);
    // What happens there next isn't shown either, and the cursor still moves on.
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      opened(3, 200, REPOS.orgRepo),
    ]);
    const next = await eventsOf(
      claim,
      "after=" + encodeURIComponent(lost.tail ?? ""),
    );
    expect(ats(next)).toEqual([]);
    expect(next.tail).not.toBe(lost.tail);
  });

  it("follows an owner the reader gained since the cursor from its newest, and says so", async () => {
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      opened(2, 100, REPOS.orgRepo),
    ]);
    const claim = await readsClaim("member");
    // A cursor from before the org was one of the member's sources.
    const old = Merge.encodeCursor(new Map([[A.member, "0"]])) ?? "";
    const joined = await eventsOf(claim, "after=" + encodeURIComponent(old));
    expect([ats(joined), joined.joined]).toEqual([[], [A.org]]);
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      opened(3, 200, REPOS.orgRepo),
    ]);
    const next = await eventsOf(
      claim,
      "after=" + encodeURIComponent(joined.tail ?? ""),
    );
    expect([ats(next), next.joined]).toEqual([[200], undefined]);
  });

  it("gives a stranger a public repository's tail, and nothing of a private one's", async () => {
    await addRepo(A.member, 601, "notes", "public");
    const nobody = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "reads", anonymous: true },
    });
    const tailOf = async (repoId: number): Promise<string> =>
      "repoId=" +
      String(repoId) +
      "&after=" +
      encodeURIComponent(
        (await eventsOf(nobody, "repoId=" + String(repoId))).tail ?? "",
      );
    const [open, closed] = [await tailOf(601), await tailOf(REPOS.orgRepo)];
    await deliver(A.member, { kind: "repo", id: 601 }, [opened(2, 100, 601)]);
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      opened(2, 100, REPOS.orgRepo),
    ]);
    expect(ats(await eventsOf(nobody, open))).toEqual([100]);
    expect(ats(await eventsOf(nobody, closed))).toEqual([]);
    const all = await service(
      "GET",
      "/reads/events?after=" +
        encodeURIComponent(Merge.encodeCursor(new Map([[A.org, "0"]])) ?? ""),
      nobody,
    );
    expect(all.status).toBe(401);
  });

  it("shows a narrowed token only the events its permissions open, says what's left out, and a public repository's whole", async () => {
    await addRepo(A.member, 601, "notes", "public");
    const claimOf = async (
      scopes: Readonly<Record<string, "read" | "write">>,
      repos: readonly number[] | "all" = "all",
    ): Promise<string> =>
      testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: {
          kind: "service",
          purpose: "reads",
          on: await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: {
              ...user("member"),
              token: {
                id: "t1",
                scopes,
                repos,
                refs: null,
                paths: null,
                expiresAt: null,
                agentsOrg: null,
              },
            },
          }),
        },
      });
    const bare = await claimOf({ metadata: "read" });
    const start = (await eventsOf(bare, "")).tail ?? "";
    const of = (
      seq: number,
      repoId: number,
      kind: string,
      payload: Readonly<Record<string, unknown>>,
    ) => opened(seq, seq * 100, repoId, A.person, kind, payload);
    const kinds = [
      ["refs.pushed", {}],
      ["issues.opened", {}],
      ["issues.comment_created", { isPull: false }],
      ["issues.comment_created", { isPull: true }],
      ["pulls.review_submitted", {}],
      ["runs.completed", {}],
      ["statuses.created", {}],
      ["decisions.decided", {}],
    ] as const;
    await deliver(
      A.org,
      { kind: "repo", id: REPOS.orgRepo },
      kinds.map(([k, p], i) => of(i + 2, REPOS.orgRepo, k, p)),
    );
    await deliver(
      A.member,
      { kind: "repo", id: 601 },
      kinds.map(([k, p], i) => of(i + 2, 601, k, p)),
    );
    const inOrg = (a: Reads.EventsAnswer): string[] =>
      a.events.filter((e) => e.repoId === REPOS.orgRepo).map((e) => e.kind);
    // By a page, by the tail, and by the one repository: the same rule.
    for (const q of [
      "limit=100",
      "limit=100&after=" + encodeURIComponent(start),
    ]) {
      const none = await eventsOf(bare, q);
      expect(inOrg(none)).toEqual([]);
      // The public repository's are all there, as a visitor reads them.
      expect(none.events).toHaveLength(kinds.length);
      expect(none.withheld).toEqual([
        "actions",
        "administration",
        "checks",
        "contents",
        "issues",
        "pull_requests",
        "repository_hooks",
      ]);
    }
    const inRepo = "limit=100&repoId=" + String(REPOS.orgRepo);
    expect((await eventsOf(bare, inRepo)).events).toEqual([]);
    const issues = await eventsOf(await claimOf({ issues: "read" }), inRepo);
    expect(inOrg(issues).toSorted()).toEqual([
      "decisions.decided",
      "issues.comment_created",
      "issues.opened",
    ]);
    expect(issues.events.some((e) => e.payload["isPull"] === true)).toBe(false);
    expect(issues.withheld).not.toContain("issues");
    const files = await eventsOf(await claimOf({ contents: "read" }), inRepo);
    expect(inOrg(files).toSorted()).toEqual(["refs.pushed"]);
    const pulls = await eventsOf(
      await claimOf({ pull_requests: "write" }),
      inRepo,
    );
    expect(inOrg(pulls).toSorted()).toEqual([
      "issues.comment_created",
      "pulls.review_submitted",
    ]);
    const open = await eventsOf(bare, "limit=100&repoId=601");
    expect(open.events).toHaveLength(kinds.length);
    expect(open.withheld).toBeUndefined();
    // A signed-in person is narrowed by nothing.
    const whole = await eventsOf(await readsClaim("member"), inRepo);
    expect(whole.events).toHaveLength(kinds.length);
    expect(whole.withheld).toBeUndefined();
  });

  it("says once, in a search of issues and pull requests, what a narrowed token leaves out", async () => {
    const claim = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: {
        kind: "service",
        purpose: "reads",
        on: await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: {
            ...user("member"),
            token: {
              id: "t1",
              scopes: { metadata: "read" },
              repos: "all",
              refs: null,
              paths: null,
              expiresAt: null,
              agentsOrg: null,
            },
          },
        }),
      },
    });
    const search = async (q: string, by: string) =>
      (
        await service("GET", "/reads/reviews?filter=all&state=all&" + q, by)
      ).json<Reads.ReviewsAnswer>();
    const inRepo = "repoId=" + String(REPOS.orgRepo);
    // Across every source, and the one repository's: the same rule, said the same way.
    for (const q of ["q=login", "q=login&" + inRepo]) {
      expect((await search(q, claim)).withheld).toEqual([
        "issues",
        "pull_requests",
      ]);
      expect((await search(q + "&kind=pull", claim)).withheld).toEqual([
        "pull_requests",
      ]);
      expect(
        (await search(q, await readsClaim("member"))).withheld,
      ).toBeUndefined();
    }
  });

  it("moves a filtered tail on past events its filter leaves out", async () => {
    await addRepo(A.member, 601, "notes", "public");
    const claim = await readsClaim("member");
    const q = "actorId=" + String(A.member);
    const start = (await eventsOf(claim, q)).tail ?? "";
    await deliver(A.member, { kind: "repo", id: 601 }, [
      opened(2, 100, 601),
      opened(3, 200, 601),
    ]);
    const quiet = await eventsOf(
      claim,
      q + "&after=" + encodeURIComponent(start),
    );
    expect(ats(quiet)).toEqual([]);
    expect(
      Merge.tailSeq(Merge.decodeCursor(quiet.tail).get(A.member)) -
        Merge.tailSeq(Merge.decodeCursor(start).get(A.member)),
    ).toBe(2);
    await deliver(A.member, { kind: "repo", id: 601 }, [
      opened(4, 300, 601, A.member),
    ]);
    const next = await eventsOf(
      claim,
      q + "&after=" + encodeURIComponent(quiet.tail ?? ""),
    );
    expect(ats(next)).toEqual([300]);
  });

  it("names who the org's repository can be assigned to, and refuses one who can't see it", async () => {
    await applyDirectory(env.directory);
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await addAccount(env.directory, { id: A.member, login: "lisa" });
    try {
      await addDirectoryRepo(env.directory, {
        ownerId: A.org,
        owner: "kiosk-co",
        repoId: REPOS.orgRepo,
        name: "ledger",
      });
    } catch {
      // Already there from an earlier test: the directory outlives buildWorld.
    }
    const f = F.webAsksWhoCanBeAssigned;
    await expectFixtureAnswer(
      f,
      await service("GET", f.path, await readsClaim("member")),
    );
    const narrowed = await service(
      "GET",
      "/reads/assignable?owner=kiosk-co&name=ledger&q=MO",
      await readsClaim("member"),
    );
    expect(await narrowed.json()).toEqual({
      assignees: [{ id: A.person, login: "mona", type: "User" }],
      more: false,
    });
    // Not a member, and the repository is private: as if it weren't there.
    await addAccount(env.directory, { id: A.stranger, login: "hubot" });
    const stranger = await service(
      "GET",
      "/reads/assignable?owner=kiosk-co&name=ledger",
      await testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: {
          kind: "service",
          purpose: "reads",
          on: await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: { ...user("member"), id: A.stranger, login: "hubot" },
          }),
        },
      }),
    );
    expect(stranger.status).toBe(404);
  });

  it("tells which names and ids the reader reads, a hidden repository absent exactly as a missing one", async () => {
    for (const r of [
      {
        ownerId: A.org,
        owner: "kiosk-co",
        repoId: REPOS.orgRepo,
        name: "ledger",
      },
      {
        ownerId: A.person,
        owner: "mona",
        repoId: REPOS.personRepo,
        name: "kiosk",
      },
    ])
      try {
        await addDirectoryRepo(env.directory, r);
      } catch {
        // Already there from an earlier test: the directory outlives buildWorld.
      }
    const names = [
      { owner: "KIOSK-CO", name: "Ledger" },
      { owner: "mona", name: "kiosk" },
      { owner: "mona", name: "nothing-here" },
    ];
    const asked = async (
      token: string,
      body: Reads.ReadableBody = { names },
    ): Promise<Reads.ReadableAnswer> => {
      const res = await service("POST", "/reads/readable", token, body);
      expect(res.status).toBe(200);
      return res.json<Reads.ReadableAnswer>();
    };
    const member = await asked(await readsClaim("member"));
    expect(
      member.found.map((f) => [f.asked, f.repo.repoId, f.repo.name]),
    ).toEqual([
      ["KIOSK-CO/Ledger", REPOS.orgRepo, "ledger"],
      ["mona/kiosk", REPOS.personRepo, "kiosk"],
    ]);
    // Not a member: the private ledger is as absent as a name that isn't there.
    const strangerClaim = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: {
        kind: "service",
        purpose: "reads",
        on: await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: { ...user("member"), id: A.stranger, login: "hubot" },
        }),
      },
    });
    const stranger = await asked(strangerClaim);
    expect(stranger.found.map((f) => f.asked)).toEqual(["mona/kiosk"]);
    // Every owner answered, so a name left out is told from one that couldn't be read.
    expect(stranger.unread).toEqual({ names: [], ids: [] });
    // Nothing has been said of the branch yet: not known, never "no checks".
    expect(member.found[0]?.repo.checks).toBeNull();
    // By id, in the same read: each answered by its current name, and hidden alike.
    const ids = { names: [], ids: [REPOS.orgRepo, REPOS.personRepo, 999_999] };
    expect(
      (await asked(await readsClaim("member"), ids)).found.map((f) => [
        f.asked,
        f.repo.repoId,
      ]),
    ).toEqual([
      ["kiosk-co/ledger", REPOS.orgRepo],
      ["mona/kiosk", REPOS.personRepo],
    ]);
    expect((await asked(strangerClaim, ids)).found.map((f) => f.asked)).toEqual(
      ["mona/kiosk"],
    );
    // Signed out, and a CI job on its own token: what's public, never the private ledger, which the
    // job's own repository is no exception to (its own object answers for it).
    const front = async (sub: { anonymous: true } | { on: string }) =>
      testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose: "reads", ...sub },
      });
    for (const token of [
      await front({ anonymous: true }),
      await front({
        on: await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          aud: ["api", "repo"],
          sub: {
            kind: "job",
            repoId: REPOS.orgRepo,
            run: 1,
            job: 1,
            attempt: 1,
            perms: { contents: "read" },
          },
        }),
      }),
    ])
      for (const body of [{ names }, ids])
        expect((await asked(token, body)).found.map((f) => f.asked)).toEqual([
          "mona/kiosk",
        ]);
    const tooManyBoth = await service(
      "POST",
      "/reads/readable",
      await readsClaim("member"),
      {
        names: Array.from({ length: 60 }, () => names[0]),
        ids: Array.from({ length: 41 }, (_, i) => i + 1),
      },
    );
    expect(tooManyBoth.status).toBe(400);
    await tooManyBoth.text();
    const tooMany = await service(
      "POST",
      "/reads/readable",
      await readsClaim("member"),
      { names: Array.from({ length: 101 }, () => names[0]) },
    );
    expect(tooMany.status).toBe(400);
    await tooMany.text();
  });

  it("says what references point to, a hidden repository's and a missing issue's left out alike", async () => {
    const places = [
      {
        ownerId: A.org,
        owner: "kiosk-co",
        repoId: REPOS.orgRepo,
        name: "ledger",
        visibility: "private",
      },
      {
        ownerId: A.person,
        owner: "mona",
        repoId: REPOS.personRepo,
        name: "kiosk",
        visibility: "public",
      },
    ];
    for (const { visibility, ...r } of places) {
      try {
        await addDirectoryRepo(env.directory, r);
      } catch {
        // Already there from an earlier test: the directory outlives buildWorld.
      }
      const stub = env.RepoDomain.getByName("r" + String(r.repoId));
      const made = await stub.fetch("https://repo.local/", {
        method: "POST",
        headers: { Authorization: "Bearer " + (await repoClaim("construct")) },
        body: JSON.stringify({
          repoId: r.repoId,
          ownerId: r.ownerId,
          tenantId: r.ownerId,
          name: r.name,
          visibility,
        }),
      });
      expect(made.status).toBe(201);
      await runInDurableObject(
        stub,
        (_i: RepoDomain, state: DurableObjectState) => {
          for (const [number, isPull, title, at, merged] of [
            [1, 0, "Count the till in " + r.name, "open", null],
            [2, 1, "Round the totals", "closed", 5],
            [3, 1, "Drop the receipts", "closed", null],
          ]) {
            const { sql } = state.storage;
            sql.exec(
              "INSERT INTO issue_numbers (number, kind, at) VALUES (?, ?, 1)",
              number,
              isPull === 1 ? "pull" : "issue",
            );
            sql.exec(
              "INSERT INTO issues (number, is_pull, title, body, author_id, author_relation, state, merged_at, created_at, updated_at) VALUES (?, ?, ?, '', 1, 'none', ?, ?, 1, 1)",
              number,
              isPull,
              title,
              at,
              merged,
            );
          }
        },
      );
    }
    const refs: Reads.NamedRef[] = [
      { owner: "KIOSK-CO", name: "Ledger", number: 1 },
      { owner: "mona", name: "kiosk", number: 2 },
      { owner: "mona", name: "kiosk", number: 3 },
      { owner: "mona", name: "kiosk", number: 99 },
      { owner: "mona", name: "nothing-here", number: 1 },
    ];
    const asked = async (token: string): Promise<Reads.NamedAnswer> => {
      const res = await service("POST", "/reads/named", token, { refs });
      expect(res.status).toBe(200);
      return res.json<Reads.NamedAnswer>();
    };
    const open = [
      {
        ref: 1,
        repo: "mona/kiosk",
        title: "Round the totals",
        isPull: true,
        state: "merged",
      },
      {
        ref: 2,
        repo: "mona/kiosk",
        title: "Drop the receipts",
        isPull: true,
        state: "closed",
      },
    ];
    expect(await asked(await readsClaim("member"))).toEqual({
      found: [
        {
          ref: 0,
          repo: "kiosk-co/ledger",
          title: "Count the till in ledger",
          isPull: false,
          state: "open",
        },
        ...open,
      ],
      unread: [],
    });
    // Not a member: the private repository's issue is as absent as the one that isn't there.
    const stranger = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: {
        kind: "service",
        purpose: "reads",
        on: await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: { ...user("member"), id: A.stranger, login: "hubot" },
        }),
      },
    });
    expect(await asked(stranger)).toEqual({ found: open, unread: [] });
    // Nor is it there for someone who isn't signed in, who reads what a public repository's point to.
    const visitor = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "reads", anonymous: true },
    });
    expect(await asked(visitor)).toEqual({ found: open, unread: [] });
    for (const bad of [[], Array.from({ length: 101 }, () => refs[0])]) {
      const res = await service(
        "POST",
        "/reads/named",
        await readsClaim("member"),
        { refs: bad },
      );
      expect(res.status).toBe(400);
      await res.text();
    }
  });

  it("splits a readable part of more than four Tenants, and lists nothing from one that fails", async () => {
    const claim = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: {
        kind: "service",
        purpose: "readable",
        on: await principalSeal("member"),
      },
    });
    const res = await service("POST", "/reads/readable/part", claim, {
      groups: [
        { tenantId: A.org, names: ["ledger"] },
        { tenantId: A.person, names: ["kiosk"] },
        { tenantId: 9001, names: ["x"] },
        { tenantId: 9002, names: ["x"] },
        { tenantId: 9003, names: ["x"] },
        { tenantId: 9004, names: ["x"] },
      ],
    } satisfies Reads.ReadablePartBody);
    expect(res.status).toBe(200);
    const a = await res.json<Reads.ReadablePartAnswer>();
    expect(a.repos.map((r) => r.name)).toEqual(["ledger", "kiosk"]);
    // The Tenants that aren't there failed, and the answer says so.
    expect(a.failed).toBe(true);
  });

  it("searches across sources by repo id, a page at a time", async () => {
    const f = F.webSearchesAMembersRepositories;
    await expectFixtureAnswer(
      f,
      await service("GET", f.path, await readsClaim("member")),
    );
    await addRepo(A.member, 601, "ledger-notes", "public");
    await addRepo(A.org, 602, "old-ledger", "private");
    await addRepo(A.org, 603, "zeta", "private");
    const seen: number[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const res = await service(
        "GET",
        "/reads/search?q=LEDGER&limit=1" +
          (cursor === null ? "" : "&cursor=" + cursor),
        await readsClaim("member"),
      );
      const a = await res.json<Reads.SearchAnswer>();
      seen.push(...a.repos.map((r) => r.repoId));
      cursor = a.cursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual([REPOS.orgRepo, 601, 602]);
  });

  it("orders a search by how names meet the words, then pushed, across sources; narrows and counts", async () => {
    await addRepo(A.member, 611, "ledger-notes", "public");
    await addRepo(A.org, 612, "old-ledger", "private");
    await addRepo(A.org, 613, "ledgerly", "private");
    await addRepo(A.org, 614, "zeta", "private");
    const facts = (
      repoId: number,
      pushedAt: number,
      description: string | null,
    ): Ingest.StreamEvent => ({
      type: "repo/facts",
      seq: 2,
      at: pushedAt,
      repoId,
      description,
      defaultBranch: "main",
      parentId: null,
      updatedAt: pushedAt,
      pushedAt,
      lastPush: null,
      refs: 1,
      openPulls: 0,
    });
    // The newer push leads within a tier, whichever Tenant holds it.
    await deliver(A.member, { kind: "repo", id: 611 }, [facts(611, 100, null)]);
    await deliver(A.org, { kind: "repo", id: 613 }, [facts(613, 200, null)]);
    await deliver(A.org, { kind: "repo", id: 614 }, [
      facts(614, 300, "A ledger of zeta things"),
    ]);
    const search = async (
      query: string,
    ): Promise<{ ids: number[]; total: Reads.SearchAnswer["total"] }> => {
      const ids: number[] = [];
      let total: Reads.SearchAnswer["total"];
      let cursor: string | null = null;
      for (let i = 0; i < 10; i++) {
        const res = await service(
          "GET",
          "/reads/search?" +
            query +
            "&limit=2" +
            (cursor === null ? "" : "&cursor=" + cursor),
          await readsClaim("member"),
        );
        expect(res.status).toBe(200);
        const a = await res.json<Reads.SearchAnswer>();
        if (i === 0) total = a.total;
        ids.push(...a.repos.map((r) => r.repoId));
        cursor = a.cursor;
        if (cursor === null) break;
      }
      return { ids, total };
    };
    // Exact, then prefix (pushed newest first), then within, then the description only.
    expect(await search("q=Ledger&count=1")).toEqual({
      ids: [REPOS.orgRepo, 613, 611, 612, 614],
      total: { count: 5, capped: false },
    });
    expect((await search("q=ledger&in=name")).ids).toEqual([
      REPOS.orgRepo,
      613,
      611,
      612,
    ]);
    expect((await search("q=ledger&in=description")).ids).toEqual([614]);
    // Every word matches, in any order, each in the name or the description.
    expect((await search("q=ZETA%20%20ledger")).ids).toEqual([614]);
    expect((await search("q=ledger%20zeta&in=name")).ids).toEqual([]);
    expect((await search("q=50%25")).ids).toEqual([]);
    expect(
      (await search("q=ledger&owner=" + LOGINS.org.toUpperCase())).ids,
    ).toEqual([REPOS.orgRepo, 613, 612, 614]);
    expect((await search("q=ledger&pushed=150..250")).ids).toEqual([613]);
    expect((await search("q=&pushed=1..&count=1")).total).toEqual({
      count: 3,
      capped: false,
    });
    for (const bad of ["in=title", "pushed=..", "count=2", "cursor=9.1.1"])
      expect(
        (
          await service(
            "GET",
            "/reads/search?q=ledger&" + bad,
            await readsClaim("member"),
          )
        ).status,
      ).toBe(400);
  });

  it("reads for a connector as its person, and as far as the person reads", async () => {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...user("member"),
        kind: "connector",
        credential: { kind: "connector", app: "app" },
      },
    });
    const claim = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "reads", on: seal },
    });
    const res = await service("GET", "/reads/repos", claim);
    expect(res.status).toBe(200);
    const a = await res.json<Reads.ReposAnswer>();
    expect(a.repos.map((r) => r.name)).toEqual(
      (await readRepos("member", "")).names,
    );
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
      q: null,
      reviewKind: null,
      repoId: null,
      actorId: null,
      narrow: null,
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

describe("a search ranked by relevance (rank=bm25)", () => {
  beforeEach(buildWorld);

  // A stranger's public repositories, in the fact store only; the member reads neither's Tenant.
  const stranger = (
    id: number,
    name: string,
    description: string,
  ): RepoFacts => ({
    id,
    tenant: 9100,
    owner: "stranger",
    name,
    createdAt: 1,
    stateV: 1,
    visSeq: 1,
    public: true,
    description,
    entry: {
      ownerId: 9100,
      parentId: null,
      updatedAt: 1,
      lastPush: null,
      refs: 1,
      openPulls: 0,
    },
  });

  const search = async (query: string): Promise<Reads.SearchAnswer> => {
    const res = await service(
      "GET",
      "/reads/search?" + query,
      await readsClaim("member"),
    );
    expect(res.status).toBe(200);
    return res.json<Reads.SearchAnswer>();
  };

  it("ranks every public repository with the reader's own, the exact name first", async () => {
    await addRepo(A.org, 721, "quillwort", "private");
    await addRepo(A.member, 724, "quillwort-garden", "public");
    const w = { reads: reads(env.facts), expected: FACTS_MIGRATIONS.length };
    await indexFacts(w, [
      {
        ...stranger(722, "quillwort-tools", "quillwort quillwort"),
        pushedAt: 300,
      },
      {
        ...stranger(
          723,
          "notes",
          "about quillwort, among many other words in a long description",
        ),
        pushedAt: 500,
      },
      // The member's own public repository is in the store too: taken once, as theirs.
      { ...stranger(724, "quillwort-garden", "a garden"), tenant: A.member },
    ]);
    const a = await search("q=quillwort&rank=bm25&count=1");
    expect(a.repos.map((r) => r.repoId)).toEqual([721, 722, 724, 723]);
    const byId = new Map(a.repos.map((r) => [r.repoId, r]));
    expect(byId.get(721)).toMatchObject({ visibility: "private" });
    expect(byId.get(722)).toMatchObject({
      ownerLogin: "stranger",
      ownerId: 9100,
      visibility: "public",
      role: null,
    });
    expect(byId.get(724)?.role).not.toBeNull();
    expect(a.total).toEqual({ count: 4, capped: false });
    // Paged by offset, in the same order.
    const seen: number[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 6; i++) {
      const p: Reads.SearchAnswer = await search(
        "q=quillwort&rank=bm25&limit=1" +
          (cursor === null ? "" : "&cursor=" + cursor),
      );
      seen.push(...p.repos.map((r) => r.repoId));
      cursor = p.cursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual([721, 722, 724, 723]);
    // sort=updated: the newest push first, never pushed last.
    const updated = await search("q=quillwort&rank=bm25&sort=updated");
    expect(updated.repos.map((r) => r.repoId)).toEqual([723, 722, 721, 724]);
  });

  it("refuses another rank, a cursor it didn't give, and too many words", async () => {
    const claim = await readsClaim("member");
    for (const bad of [
      "q=a&rank=stars",
      "q=a&sort=updated",
      "q=a&rank=bm25&cursor=nope",
      "q=" +
        Array.from({ length: 17 }, (_, i) => "w" + String(i)).join("+") +
        "&rank=bm25",
    ])
      expect((await service("GET", "/reads/search?" + bad, claim)).status).toBe(
        400,
      );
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
    lastPush: null,
    refs: 0,
    openPulls: 0,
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

  it("merges events by each source's floor: every event once, in falling floors, at any page size", () => {
    let seed = 7;
    const rand = (n: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    for (let round = 0; round < 50; round++) {
      // Three sources, each a feed newest-first by seq, with `at` that wanders.
      const feeds = [1, 2, 3].map((tenantId) => {
        const n = rand(12);
        const items = Array.from({ length: n }, (_, i) => ({
          seq: n - i,
          at: rand(1000),
          repoId: 1,
          actorId: null,
          kind: "k",
          payload: {},
          subject: null,
          title: null,
        }));
        return { tenantId, items };
      });
      const pull = (tenantId: number, cursor: string | null, limit: number) => {
        const items = (feeds.find((f) => f.tenantId === tenantId)?.items ?? [])
          .filter((e) => cursor === null || e.seq < Number(cursor))
          .slice(0, limit);
        const more =
          items.length === limit &&
          (feeds.find((f) => f.tenantId === tenantId)?.items ?? []).some(
            (e) => e.seq < (items.at(-1)?.seq ?? 0),
          );
        return { items, cursor: more ? String(items.at(-1)?.seq) : null };
      };
      const limit = 1 + rand(4);
      const seen: Reads.MergedEvent[] = [];
      let positions: Merge.Positions = new Map();
      for (let i = 0; i < 200; i++) {
        const pages = feeds
          .filter((f) => positions.get(f.tenantId) !== Merge.END)
          .map((f) => ({
            tenantId: f.tenantId,
            ...pull(
              f.tenantId,
              Merge.eventsCursor(positions.get(f.tenantId) ?? null),
              limit,
            ),
          }));
        const m = Merge.mergeEvents(pages, positions, limit);
        seen.push(...m.items);
        const c = Merge.encodeCursor(m.positions);
        if (c === null) break;
        positions = Merge.decodeCursor(c);
      }
      const want = feeds
        .flatMap((f) => f.items.map((e) => f.tenantId + "." + String(e.seq)))
        .toSorted();
      expect(
        seen.map((e) => String(e.tenantId) + "." + String(e.seq)).toSorted(),
      ).toEqual(want);
      // Within a source, newest seq first.
      for (const f of feeds) {
        const seqs = seen
          .filter((e) => e.tenantId === f.tenantId)
          .map((e) => e.seq);
        expect(seqs).toEqual(seqs.toSorted((a, b) => b - a));
      }
    }
  });

  it("keeps a source it took nothing from on its first page", () => {
    const m = Merge.mergePages(
      Merge.REPOS,
      [
        { tenantId: 1, items: [entry("a", 1)], cursor: null },
        { tenantId: 2, items: [entry("b", 2)], cursor: null },
      ],
      new Map(),
      1,
    );
    expect(m.items.map((e) => e.name)).toEqual(["a"]);
    expect([...m.positions]).toEqual([
      [1, Merge.END],
      [2, null],
    ]);
    expect(Merge.encodeCursor(m.positions)).not.toBeNull();
  });

  it("tails events by each source's ceiling: every new event once, at any page size", () => {
    let seed = 11;
    const rand = (n: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    for (let round = 0; round < 50; round++) {
      // Three sources, each a feed oldest-first by seq, with `at` that wanders.
      const feeds = [1, 2, 3].map((tenantId) => ({
        tenantId,
        items: Array.from({ length: rand(12) }, (_, i) => ({
          seq: i + 1,
          at: rand(1000),
          repoId: 1,
          actorId: null,
          kind: "k",
          payload: {},
          subject: null,
          title: null,
        })),
      }));
      const pull = (tenantId: number, after: number, limit: number) => {
        const left = (
          feeds.find((f) => f.tenantId === tenantId)?.items ?? []
        ).filter((e) => e.seq > after);
        const items = left.slice(0, limit);
        const head = items.at(-1)?.seq ?? after;
        return {
          items,
          cursor: left.length > limit ? String(head) : null,
          head,
        };
      };
      const limit = 1 + rand(4);
      const seen: Reads.MergedEvent[] = [];
      let positions: Merge.Positions = new Map(
        feeds.map((f) => [f.tenantId, "0"]),
      );
      for (let i = 0; i < 200; i++) {
        const pages = feeds.map((f) => ({
          tenantId: f.tenantId,
          ...pull(f.tenantId, Merge.tailSeq(positions.get(f.tenantId)), limit),
        }));
        const m = Merge.mergeTail(pages, positions, limit);
        seen.push(...m.items);
        positions = Merge.decodeCursor(Merge.encodeCursor(m.positions));
        if (m.items.length === 0) break;
      }
      expect(
        seen.map((e) => String(e.tenantId) + "." + String(e.seq)).toSorted(),
      ).toEqual(
        feeds
          .flatMap((f) =>
            f.items.map((e) => String(f.tenantId) + "." + String(e.seq)),
          )
          .toSorted(),
      );
    }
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
