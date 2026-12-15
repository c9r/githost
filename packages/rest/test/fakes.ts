// rest's test world: the directory on node:sqlite with its migrations applied, and fakes of the
// Account and Tenant namespaces, repo's merged reads and the Repo port, answering from fixtures.
// Every fake counts what it's asked, so each test holds a function to its declared bound.

import assert from "node:assert/strict";
import { join } from "node:path";
import { ACCOUNT_FIXTURES } from "@githost/auth/fixtures/account";
import { ACCOUNTS } from "@githost/auth/fixtures/fixture";
import type { View as AccountView } from "@githost/auth/account";
import type { Key as AgentKey } from "@githost/auth/agents";
import { reads, type D1Like } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import type { View as RepoView } from "@githost/repo/repo";
import type { Directory, Reach, Views } from "@githost/repo/tenant";
import type { ReposAnswer } from "@githost/repo/reads";
import { repo as repoFixture } from "../../../apps/repo/test/fixtures/repo-values.ts";
import { SqliteD1 } from "../../directory/test/sqlite-d1.ts";
import type { Deps, Viewer } from "../src/deps.ts";

export const ORIGIN = "https://githost.test";

const MIGRATIONS = join(
  import.meta.dirname,
  "..",
  "..",
  "directory",
  "migrations",
  "directory",
);

// Accounts: auth's fixture people, org and agent, and the owner of repo's fixture repository.
export const MONA = ACCOUNTS.person;
export const STRANGER = ACCOUNTS.stranger;
export const ADMIN = ACCOUNTS.admin;
export const ORG = ACCOUNTS.org;
export const AGENT = ACCOUNTS.agent;
export const HUBBER = repoFixture.ownerId;
/** A second org Mona belongs to, and a member of ORG besides her. */
export const ACME = 107;
export const HUBOT = 105;
/** Invited to ORG, not yet a member. */
export const INVITEE = 106;

export const WEB = repoFixture.repoId;
export const SECRET = 1003;
export const DOCS = 1004;

/** Subrequests each fake saw. */
export interface Counts {
  d1: number;
  auth: number;
  tenant: number;
  reads: number;
  repo: number;
}

export const total = (c: Counts): number =>
  c.d1 + c.auth + c.tenant + c.reads + c.repo;

/** Within the function's declared bound, and exactly the calls this case makes. */
export function within(c: Counts, bound: number, made: number): void {
  assert.ok(total(c) <= bound, "made " + String(total(c)) + " calls");
  assert.equal(total(c), made);
}

type Session = ReturnType<D1Like["withSession"]>;
type Statement = ReturnType<Session["prepare"]>;

/** A statement that counts its run; the batch hands the real one to SQLite. */
class CountedStatement implements Statement {
  readonly inner: Statement;
  readonly count: () => void;
  constructor(inner: Statement, count: () => void) {
    this.inner = inner;
    this.count = count;
  }
  bind(...values: unknown[]): Statement {
    return new CountedStatement(this.inner.bind(...values), this.count);
  }
  all<T>(): Promise<{ results: T[] }> {
    this.count();
    return this.inner.all<T>();
  }
}

/** The directory D1, counting each query and each batch as the one subrequest it is. */
function countedD1(inner: D1Like, count: () => void): D1Like {
  return {
    withSession(bookmark?: string): Session {
      const s = inner.withSession(bookmark);
      return {
        prepare: (sql) => new CountedStatement(s.prepare(sql), count),
        batch: (statements) => {
          count();
          return s.batch(
            statements.map((x) =>
              x instanceof CountedStatement ? x.inner : x,
            ),
          );
        },
        getBookmark: () => s.getBookmark(),
      };
    },
  };
}

function seedDirectory(d1: SqliteD1): void {
  d1.db.exec(
    "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES " +
      `(${String(MONA)}, 'mona', 'mona', 'User', 1), ` +
      `(${String(STRANGER)}, 'stranger', 'stranger', 'User', 1), ` +
      `(${String(ADMIN)}, 'admin', 'admin', 'User', 1), ` +
      `(${String(ORG)}, 'octo-org', 'octo-org', 'Organization', 1), ` +
      `(${String(HUBOT)}, 'hubot', 'hubot', 'User', 1), ` +
      `(${String(INVITEE)}, 'invitee', 'invitee', 'User', 1), ` +
      `(${String(ACME)}, 'acme', 'acme', 'Organization', 1), ` +
      `(${String(HUBBER)}, 'hubber', 'hubber', 'User', 1);` +
      "INSERT INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES " +
      `(${String(WEB)}, ${String(HUBBER)}, 'web', 'web', 1, 'ready', 1), ` +
      `(${String(SECRET)}, ${String(HUBBER)}, 'secret', 'secret', 1, 'ready', 1), ` +
      `(${String(DOCS)}, ${String(ORG)}, 'docs', 'docs', 1, 'ready', 1);` +
      "INSERT INTO repo_redirects (owner_id, name_lc, repo_id, at) VALUES " +
      `(${String(HUBBER)}, 'website', ${String(WEB)}, 1);`,
  );
}

/** What a fake Domain answers a call with: a JSON value, or an HttpError it throws. */
type Handler = (
  object: string,
  method: string,
  url: URL,
  body: unknown,
) => unknown;

/** A stub whose fetch runs `handler` as the Domain would, errors as their responses. */
function stub(object: string, handler: Handler, count: () => void) {
  return {
    async fetch(input: string, init?: RequestInit): Promise<Response> {
      count();
      const text = init?.body;
      const body: unknown =
        typeof text === "string" ? JSON.parse(text) : undefined;
      try {
        const value = await Promise.resolve(
          handler(object, init?.method ?? "GET", new URL(input), body),
        );
        return new Response(JSON.stringify(value), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (error) {
        return toHttpErrorResponse(error);
      }
    },
  };
}

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

// auth: profiles from auth's fixtures, and the one agent Mona owns.
const personVal = ACCOUNT_FIXTURES.theAccountItselfSeesEverything.answer;
const profiles = new Map<number, AccountView>([
  [MONA, ACCOUNT_FIXTURES.anyoneSeesThePublicProfile.answer],
  [ORG, ACCOUNT_FIXTURES.constructAnOrganizationWithItsFirstOwner.answer],
  [AGENT, ACCOUNT_FIXTURES.constructAnAgentWithItsOwner.answer],
  [
    STRANGER,
    { ...personVal, accountId: STRANGER, login: "stranger", name: "" },
  ],
]);
export const AGENT_KEY: AgentKey = {
  accountId: AGENT,
  ownerId: MONA,
  name: "helper",
  login: "mona/helper",
  revoked: false,
};

function authHandler(object: string, method: string, url: URL): unknown {
  const id = Number(object.slice(1));
  if (method === "GET" && url.pathname === "/") {
    const v = profiles.get(id);
    if (v === undefined) throw notFound();
    return v;
  }
  if (method === "GET" && url.pathname === "/agents/helper" && id === MONA)
    return AGENT_KEY;
  throw notFound();
}

/** A page after `after` of `xs` by `id`, `limit` long, with the last id when there are more. */
function idPage<T>(
  xs: readonly T[],
  id: (x: T) => number,
  url: URL,
): { items: T[]; next: number | null } {
  const after = Number(url.searchParams.get("after") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? "30");
  const rest = xs.filter((x) => id(x) > after);
  const items = rest.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    next: rest.length > limit && last !== undefined ? id(last) : null,
  };
}

const entry = (
  repoId: number,
  name: string,
  ownerId: number,
  ownerLogin: string,
  visibility: Directory.Visibility,
): Directory.RepoEntry => ({
  repoId,
  name,
  ownerId,
  ownerLogin,
  visibility,
  createdAt: 0,
  role: null,
});

const tenantRepos = new Map<number, readonly Directory.RepoEntry[]>([
  [
    HUBBER,
    [
      entry(WEB, "web", HUBBER, "hubber", "public"),
      entry(SECRET, "secret", HUBBER, "hubber", "private"),
    ],
  ],
  [ORG, [entry(DOCS, "docs", ORG, "octo-org", "private")]],
]);
const orgMembers: readonly Reach.Member[] = [
  { accountId: MONA, role: "owner", state: "active" },
  { accountId: HUBOT, role: "member", state: "active" },
  { accountId: INVITEE, role: "member", state: "pending" },
];
const orgTeams: readonly Reach.Team[] = [
  { teamId: 1, slug: "core", name: "Core", members: 2 },
  { teamId: 2, slug: "docs", name: "Docs", members: 0 },
];
const sources = new Map<number, Views.SourcesAnswer>([
  [
    MONA,
    {
      sources: [
        { sourceId: ACME, sig: "s", epoch: 1, role: "member" },
        { sourceId: ORG, sig: "s", epoch: 1, role: "owner" },
      ],
    },
  ],
]);

function tenantHandler(
  object: string,
  method: string,
  url: URL,
  body: unknown,
): unknown {
  const id = Number(object.slice(1));
  const path = method + " " + url.pathname;
  if (path === "GET /directory/repos") {
    // The Tenant's order by name, case-insensitive; the fake's cursor is the last name.
    const owner = url.searchParams.get("ownerId");
    const after = url.searchParams.get("cursor") ?? "";
    const limit = Number(url.searchParams.get("limit") ?? "30");
    const rest = (tenantRepos.get(id) ?? [])
      .filter((r) => owner === null || r.ownerId === Number(owner))
      .filter((r) => r.name.toLowerCase() > after)
      .toSorted((a, b) =>
        a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
      );
    const repos = rest.slice(0, limit);
    const last = repos.at(-1);
    return {
      repos,
      next:
        rest.length > limit && last !== undefined
          ? last.name.toLowerCase()
          : null,
    } satisfies Directory.ListReposAnswer;
  }
  if (path === "POST /reach/members/which") {
    const asked =
      typeof body === "object" &&
      body !== null &&
      "ids" in body &&
      Array.isArray(body.ids)
        ? body.ids
        : [];
    const active =
      id === ORG ? orgMembers.filter((m) => m.state === "active") : [];
    return {
      members: active
        .filter((m) => asked.includes(m.accountId))
        .map((m) => m.accountId),
      owners: active
        .filter((m) => m.role === "owner" && asked.includes(m.accountId))
        .map((m) => m.accountId),
    } satisfies Reach.WhichAnswer;
  }
  if (path === "GET /reach/members" && id === ORG) {
    const p = idPage(orgMembers, (m) => m.accountId, url);
    return {
      members: p.items,
      next: p.next,
      total: orgMembers.length,
    } satisfies Reach.MembersAnswer;
  }
  if (path === "GET /reach/teams" && id === ORG) {
    const p = idPage(orgTeams, (t) => t.teamId, url);
    return {
      teams: p.items,
      next: p.next,
      total: orgTeams.length,
    } satisfies Reach.TeamsAnswer;
  }
  if (path === "GET /views/sources")
    return sources.get(id) ?? ({ sources: [] } satisfies Views.SourcesAnswer);
  throw notFound();
}

/** repo's merged reads for Mona: her orgs' repositories and a public one, two pages. */
function readsHandler(_object: string, method: string, url: URL): unknown {
  if (method !== "GET" || url.pathname !== "/reads/repos") throw notFound();
  const cursor = url.searchParams.get("cursor");
  return (
    cursor === null
      ? {
          repos: [
            entry(DOCS, "docs", ORG, "octo-org", "private"),
            entry(WEB, "web", HUBBER, "hubber", "public"),
          ],
          cursor: "c2",
        }
      : { repos: [], cursor: null }
  ) satisfies ReposAnswer;
}

/** The Repo objects: the fixture repository; SECRET answers not-found, as to one who can't read it. */
export const SECRET_ERROR = new HttpError({
  status: 404,
  type: "not-found",
  message: "Not Found",
});
const repoViews = new Map<number, RepoView>([
  [WEB, { repo: repoFixture, permission: "write" }],
]);

export interface World {
  readonly deps: Deps;
  readonly counts: Counts;
}

/** A fresh world for one test, as `viewer` (undefined: anonymous). */
export function world(viewer?: Viewer): World {
  const counts: Counts = { d1: 0, auth: 0, tenant: 0, reads: 0, repo: 0 };
  const d1 = new SqliteD1();
  d1.migrate(MIGRATIONS);
  seedDirectory(d1);
  const deps: Deps = {
    origin: ORIGIN,
    directory: reads(
      countedD1(d1, () => {
        counts.d1++;
      }),
    ),
    auth: {
      AccountDomain: {
        getByName: (name) =>
          stub(name, authHandler, () => {
            counts.auth++;
          }),
      },
      token: "seal-auth",
    },
    tenant: {
      TenantDomain: {
        getByName: (name) =>
          stub(name, tenantHandler, () => {
            counts.tenant++;
          }),
      },
      token: "seal-repo",
    },
    reads: {
      RepoService: stub("reads", readsHandler, () => {
        counts.reads++;
      }),
      token: "claims-reads",
    },
    repo: {
      get: (ref) => {
        counts.repo++;
        if (ref.repoId === SECRET) return Promise.reject(SECRET_ERROR);
        const v = repoViews.get(ref.repoId);
        return v === undefined
          ? Promise.reject(notFound())
          : Promise.resolve(v);
      },
    },
    viewer,
  };
  return { deps, counts };
}

export const mona: Viewer = { accountId: MONA };
export const stranger: Viewer = { accountId: STRANGER };
export const admin: Viewer = { accountId: ADMIN };
