// rest's test world: the directory on node:sqlite with its migrations applied, and fakes of the
// Account, Tenant and Inbox namespaces, repo's merged reads and the Repo port, answering from
// fixtures.
// Every fake counts what it's asked, so each test holds a function to its declared bound.

import assert from "node:assert/strict";
import { join } from "node:path";
import { ACCOUNT_FIXTURES } from "@githost/auth/fixtures/account";
import { AGENTS_FIXTURES } from "@githost/auth/fixtures/agents";
import { ACCOUNTS } from "@githost/auth/fixtures/fixture";
import type { View as AccountView } from "@githost/auth/account";
import type { Key as AgentKey, Tree } from "@githost/auth/agents";
import { reads, type D1Like } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import type * as Refs from "@githost/repo/refs";
import type * as Removal from "@githost/repo/removal";
import type * as Repo from "@githost/repo/repo";
import type {
  Answer as TenantAnswer,
  Directory,
  Listing,
  Reach,
  Views,
} from "@githost/repo/tenant";
import type { ReadableAnswer, ReposAnswer } from "@githost/repo/reads";
import type * as Inbox from "@githost/repo/inbox";
import {
  INBOX_FIXTURES,
  OWNER_WATCH,
} from "../../../apps/repo/test/fixtures/inbox.ts";
import { COLLAB_FIXTURES } from "../../../apps/repo/test/fixtures/collab.ts";
import { RELEASES_FIXTURES } from "../../../apps/repo/test/fixtures/releases.ts";
import { REPOS as INBOX_REPOS } from "../../../apps/repo/test/fixtures/fixture.ts";
import { repo as repoFixture } from "../../../apps/repo/test/fixtures/repo-values.ts";
import { SqliteD1 } from "../../directory/test/sqlite-d1.ts";
import { codeHandler } from "./code-fake.ts";
import type { Deps, Viewer } from "../src/deps.ts";

export const ORIGIN = "https://githost.test";

/** A ready removal, as the Repo answers GET /refs/kept/removals/4. */
const REMOVAL_READY: Removal.State = {
  id: 4,
  state: "ready",
  commit: "9".repeat(40),
  look: {
    commit: "9".repeat(40),
    kind: "commit",
    stored: true,
    roots: 3,
    holding: [],
    holding_total: 0,
    broken: [],
    broken_total: 0,
    files_total: 1,
    files_checked: 1,
    files_unread: 0,
    copies_total: 1,
    copies_unread: 0,
    copies: [{ id: "b".repeat(40), path: "config/.env", root: "a".repeat(40) }],
  },
  count: {
    commit: "9".repeat(40),
    kind: "commit",
    stored: true,
    roots: 2,
    holding: ["c".repeat(40), "d".repeat(40)],
    holding_total: 2,
    broken: [],
    broken_total: 0,
    files_total: 0,
    files_checked: 0,
    files_unread: 0,
    copies_total: 0,
    copies_unread: 0,
    copies: [],
  },
  letsGo: [
    {
      kind: "kept",
      seq: 41,
      ref: "refs/heads/topic",
      oid: "c".repeat(40),
      at: Date.UTC(2026, 11, 14, 9, 30, 5),
    },
    { kind: "pull", number: 7, oid: "d".repeat(40) },
  ],
};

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
/** Another of Mona's agents, in the directory's agents index only: a link in a chain. */
export const SCOUT = ACCOUNTS.agent + 1;
export const HUBBER = repoFixture.ownerId;
/** A second org Mona belongs to, and a member of ORG besides her. */
export const ACME = 107;
export const HUBOT = 105;
/** Invited to ORG, not yet a member. */
export const INVITEE = 106;

export const WEB = repoFixture.repoId;
export const SECRET = 1003;
export const DOCS = 1004;
/** Hubber's repository with no ref yet. */
export const BLANK = 1005;
/** The Inbox fixtures' repository: Mona's, public. */
export const KIOSK = INBOX_REPOS.personRepo;
/** A repository the directory no longer has (a deletion in flight). */
export const GONE = 1999;
/** Repositories deleted within the window, by owner. */
export const DELETED = { monaSite: 1006, orgOld: 1007, orgWiki: 1008 } as const;

/** Subrequests each fake saw. */
export interface Counts {
  d1: number;
  auth: number;
  tenant: number;
  reads: number;
  repo: number;
  inbox: number;
  code: number;
}

export const total = (c: Counts): number =>
  c.d1 + c.auth + c.tenant + c.reads + c.repo + c.inbox + c.code;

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
      `(${String(DOCS)}, ${String(ORG)}, 'docs', 'docs', 1, 'ready', 1), ` +
      `(${String(KIOSK)}, ${String(MONA)}, 'kiosk', 'kiosk', 1, 'ready', 1), ` +
      `(${String(BLANK)}, ${String(HUBBER)}, 'blank', 'blank', 1, 'ready', 1), ` +
      // hubber/web's public fork in Mona's account (the forks list's 4001; 4002's owner is gone).
      "(4001, " +
      String(MONA) +
      ", 'web', 'web', 1, 'ready', 1), " +
      // Deleted within the window: listed only to their owner (deleted.ts).
      `(${String(DELETED.monaSite)}, ${String(MONA)}, 'site', 'site', 1, 'deleted', 1000), ` +
      `(${String(DELETED.orgOld)}, ${String(ORG)}, 'old', 'old', 1, 'deleted', 1500), ` +
      `(${String(DELETED.orgWiki)}, ${String(ORG)}, 'wiki', 'wiki', 1, 'deleted', 2000);` +
      // Mona's agents in the display index (auth's copy), so a page names them, and a retired one
      // of hers (display names only).
      "INSERT INTO agents (id, owner_id, name, name_lc, retired_at) VALUES " +
      `(${String(AGENT)}, ${String(MONA)}, 'helper', 'helper', NULL), ` +
      `(${String(SCOUT)}, ${String(MONA)}, 'scout', 'scout', NULL), ` +
      `(${String(AGENT + 2)}, ${String(MONA)}, 'old', 'old', ${String(RETIRED_AT)});` +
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
        // A streamed answer (a blob's bytes) as RepoService sends it, headers and all.
        if (value instanceof Response) return value;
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

/** Mona's retired agent, mona/old (the directory's display copy names it), and when it retired. */
export const RETIRED_AGENT = AGENT + 2;
export const RETIRED_AT = 1_700_000_000_000;

// auth: profiles from auth's fixtures, and the one agent Mona owns.
const personVal = ACCOUNT_FIXTURES.theAccountItselfSeesEverything.answer;
const profiles = new Map<number, AccountView>([
  [MONA, ACCOUNT_FIXTURES.anyoneSeesThePublicProfile.answer],
  [ORG, ACCOUNT_FIXTURES.constructAnOrganizationWithItsFirstOwner.answer],
  [AGENT, ACCOUNT_FIXTURES.constructAnAgentWithItsOwner.answer],
  // mona/old, retired: its profile stays, as auth keeps it.
  [
    RETIRED_AGENT,
    {
      ...ACCOUNT_FIXTURES.constructAnAgentWithItsOwner.answer,
      accountId: RETIRED_AGENT,
      login: "mona/old",
      retiredAt: RETIRED_AT,
    },
  ],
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

/**
 * The agent's tree as auth answers it: auth's near fixture to the agent and its person owner (auth
 * decides who's near; the fake knows only these), its far one to anyone else, `near` in place of
 * the near fixture when a test gives one.
 */
function treeFor(viewer: Viewer | undefined, near: Tree | undefined): Tree {
  const isNear =
    viewer !== undefined &&
    (viewer.accountId === AGENT || viewer.accountId === MONA);
  return isNear
    ? (near ?? AGENTS_FIXTURES.treeNear.answer)
    : AGENTS_FIXTURES.treeFar.answer;
}

function authHandler(viewer: Viewer | undefined, near: Tree | undefined) {
  return (object: string, method: string, url: URL, body: unknown): unknown => {
    const id = Number(object.slice(1));
    if (method === "GET" && url.pathname === "/") {
      const v = profiles.get(id);
      if (v === undefined) throw notFound();
      return v;
    }
    // A profile change and a site administrator's flag, as auth answers them (the account itself).
    if (method === "PATCH" && url.pathname === "/") {
      const v = profiles.get(id);
      if (v === undefined) throw notFound();
      return { ...v, ...(body as object) };
    }
    if (method === "PUT" && url.pathname === "/site-admin") {
      const v = profiles.get(id);
      if (v === undefined) throw notFound();
      return { ...v, ...(body as object) };
    }
    if (method === "GET" && url.pathname === "/agents/helper" && id === MONA)
      return AGENT_KEY;
    // auth's /tree takes an account's seal: a stranger's call is refused.
    if (method === "GET" && url.pathname === "/tree" && viewer === undefined)
      throw new HttpError({
        status: 401,
        type: "unauthenticated",
        message: "sign in",
      });
    // A Dev Tunnels call's check, on api's claim: its token is the whole credential.
    if (method === "POST" && url.pathname === "/codespace/tunnel") {
      const token: unknown = Reflect.get(Object(body), "token");
      if (id !== AGENT || token !== TUNNEL_PORTS) throw notFound();
      return { agentId: AGENT, by: MONA };
    }
    if (url.pathname.startsWith("/codespace") && id === AGENT) {
      if (viewer?.accountId !== MONA) throw notFound();
      if (method === "GET" && url.pathname === "/codespace")
        return url.searchParams.get("internal") === "1"
          ? {
              ...CODESPACE,
              tunnel: {
                connect: TUNNEL_CONNECT,
                ports: TUNNEL_PORTS,
                expiresAt: CODESPACE_NOW + 2 * 60_000,
              },
            }
          : CODESPACE;
      // Its start's answer: its goal since moved, by someone else, to a repository Mona can't read.
      if (method === "POST" && url.pathname === "/codespace/start")
        return {
          ...CODESPACE,
          machine: {
            ...CODESPACE.machine,
            repoId: SECRET,
            state: "Starting",
          },
        };
      if (method === "POST" && url.pathname === "/codespace/stop")
        return {
          ...CODESPACE,
          machine: { ...CODESPACE.machine, state: "ShuttingDown" },
        };
    }
    if (method === "GET" && url.pathname === "/tree" && id === AGENT)
      return treeFor(viewer, near);
    if (method === "GET" && url.pathname === "/tree" && id === RETIRED_AGENT)
      return {
        ...AGENTS_FIXTURES.treeFar.answer,
        accountId: RETIRED_AGENT,
        retired: { at: RETIRED_AT, by: "mona", returned: null },
      } satisfies Tree;
    throw notFound();
  };
}

/** The tunnel tokens Mona's agent's Account mints for her (tunnel-token.ts's form, not signed here). */
export const TUNNEL_CONNECT = "ght1.connect.sig";
export const TUNNEL_PORTS = "ght1.ports.sig";

/** When the codespace fixtures were read: a wake just before it says Starting. */
export const CODESPACE_NOW = 1_800_000_000_000;

/** Mona's agent's machine: up, woken for a visit while its agent sleeps. */
const CODESPACE_MACHINE = {
  size: "standard-2",
  loginOf: null,
  repoId: KIOSK,
  state: "Available",
  since: 1_700_000_150_000,
  idleMinutes: 10,
} as const;

/** A listing row with nothing said: what a test spreads its own fields over. */
const LISTED_ROW: Listing.Listed = {
  accountId: 0,
  login: "",
  name: "",
  createdAt: null,
  path: "",
  depth: 0,
  creatorId: MONA,
  headId: MONA,
  created: 0,
  revokedAt: null,
  retiredAt: null,
  run: { state: "none", since: null, session: null },
  goal: null,
  held: null,
  stop: null,
  incident: null,
  spend: null,
  choice: { model: null, effort: null, modelsAllowed: null, effortMax: null },
  machine: null,
  status: null,
  changedAt: 0,
  saidAt: 0,
  readyForYou: false,
  statusWithheld: false,
  goalWithheld: false,
  mayCall: false,
  creatorLeft: false,
};

/**
 * Mona's agents' machines, as her Tenant's listing pages them (sort=machine): her helper's, asleep on
 * mona/kiosk, and another's on someone else's Claude login, which she may not open.
 */
function machinesListed(url: URL): Listing.Page {
  const { loginOf: _, ...seen } = CODESPACE_MACHINE;
  const row = (accountId: number, login: string, mayOpen: boolean) =>
    ({
      ...LISTED_ROW,
      accountId,
      login,
      name: login === "helper" ? "Helper" : "",
      createdAt: 1_700_000_000_000,
      run: { state: "asleep", since: 1_700_000_100_000, session: "s1" },
      machine: { ...seen, mayOpen },
    }) satisfies Listing.Listed;
  const repo = url.searchParams.get("repo");
  const all = [row(AGENT, "helper", true), row(AGENT + 1, "kiosk-2", false)];
  return {
    agents: repo === null || Number(repo) === KIOSK ? all : [],
    next: null,
    total: null,
  };
}

/** The same, as its own Account reads it. */
export const CODESPACE = {
  agentId: AGENT,
  ownerId: MONA,
  displayName: "Helper",
  createdAt: 1_700_000_000_000,
  session: { state: "asleep", since: 1_700_000_100_000, session: "s1" },
  machine: CODESPACE_MACHINE,
} as const;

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
  role: Directory.RepoEntry["role"] = null,
): Directory.RepoEntry => ({
  repoId,
  name,
  ownerId,
  ownerLogin,
  visibility,
  createdAt: Date.UTC(2026, 0, (repoId % 28) + 1),
  description: null,
  defaultBranch: "main",
  parentId: null,
  updatedAt: Date.UTC(2026, 0, (repoId % 28) + 1),
  pushedAt: null,
  lastPush: null,
  refs: 0,
  openPulls: 0,
  role,
});

const tenantRepos = new Map<number, readonly Directory.RepoEntry[]>([
  [
    HUBBER,
    [
      entry(WEB, "web", HUBBER, "hubber", "public"),
      entry(SECRET, "secret", HUBBER, "hubber", "private"),
    ],
  ],
  // The Tenant ranks its reader: Mona owns the org, so she's admin on its repositories.
  [ORG, [entry(DOCS, "docs", ORG, "octo-org", "private", "admin")]],
]);
const orgMembers: readonly Reach.Member[] = [
  { accountId: MONA, role: "owner", state: "active" },
  { accountId: HUBOT, role: "member", state: "active" },
  { accountId: INVITEE, role: "member", state: "pending" },
];
const orgTeams: readonly Reach.Team[] = [
  { teamId: ORG * 1_000_000 + 1, slug: "core", name: "Core", members: 2 },
  { teamId: ORG * 1_000_000 + 2, slug: "docs", name: "Docs", members: 0 },
];
const sources = new Map<number, Views.SourcesAnswer>([
  [
    MONA,
    {
      sources: [
        { sourceId: ACME, sig: "s", epoch: 1, role: "member" },
        { sourceId: ORG, sig: "s", epoch: 1, role: "owner" },
        // A collaborator on one of its repositories, not its member: not listed.
        { sourceId: ORG + 1, sig: "s", epoch: 1, role: null },
      ],
      total: 3,
    },
  ],
]);

function tenantHandler(
  object: string,
  method: string,
  url: URL,
  body: unknown,
  viewer: Viewer | undefined,
  options: WorldOptions | undefined,
): unknown {
  const id = Number(object.slice(1));
  const path = method + " " + url.pathname;
  // A grant, and an invitation, as the owner's Tenant makes them: a person new to the repository
  // (stranger, who holds no grant on it) is to be invited, which the Tenant answers 422 invite-them.
  if (method === "PUT" && url.pathname.startsWith("/reach/access/")) {
    if (url.pathname.endsWith("/" + String(STRANGER)))
      throw new HttpError({
        status: 422,
        type: "invite-them",
        message: "invite them",
      });
    return { refs: null, paths: null, ...(body as object) };
  }
  if (path === "POST /reach/invitations")
    return {
      refs: null,
      paths: null,
      ...(body as object),
      inviteId: 12,
      invitedBy: MONA,
      createdAt: 1_700_000_000_000,
      expiresAt: 1_700_000_000_000 + 7 * 86_400_000,
    };
  // What stranger has received: Mona's invitation to kiosk (12, at her Tenant), and the org's
  // invitation to join it (not GitHub's repository list).
  if (path === "GET /views/invitations" && id === STRANGER)
    return {
      invitations: [
        {
          tenantId: MONA,
          inviteId: 12,
          kind: "repo",
          repoId: KIOSK,
          inviteeId: STRANGER,
          role: "read",
          refs: null,
          paths: null,
          invitedBy: MONA,
          createdAt: 1_700_000_000_000,
          expiresAt: 1_700_000_000_000 + 7 * 86_400_000,
        },
        {
          tenantId: ORG,
          inviteId: 3,
          kind: "org",
          repoId: null,
          inviteeId: STRANGER,
          role: "member",
          refs: null,
          paths: null,
          invitedBy: MONA,
          createdAt: 1_700_000_000_000,
          expiresAt: 1_700_000_000_000 + 7 * 86_400_000,
        },
      ],
      cursor: "next",
    } satisfies Views.ReceivedAnswer;
  // What Mona's home holds for her: an invitation to kiosk for her agent, which she answers for.
  if (path === "GET /views/invitations" && id === MONA)
    return {
      invitations: [
        {
          tenantId: MONA,
          inviteId: 15,
          kind: "repo",
          repoId: KIOSK,
          inviteeId: AGENT,
          role: "read",
          refs: null,
          paths: null,
          invitedBy: MONA,
          createdAt: 1_700_000_000_000,
          expiresAt: 1_700_000_000_000 + 7 * 86_400_000,
        },
      ],
      cursor: null,
    } satisfies Views.ReceivedAnswer;
  // Accepting or declining at the inviting Tenant: only Mona's invitation 12 is the caller's; her 14
  // refuses the caller's credential (an agent's own, or a fine-grained token), as the Tenant does.
  const invitation = /^\/reach\/invitations\/(\d+)(\/accept)?$/.exec(
    url.pathname,
  );
  if (
    invitation !== null &&
    (method === "DELETE" || invitation[2] !== undefined)
  ) {
    if (id === MONA && invitation[1] === "14")
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message:
          "An invitation is answered by a person signed in, not by an agent or a token",
      });
    if (id !== MONA || invitation[1] !== "12")
      throw new HttpError({
        status: 403,
        type: "not-the-invitee",
        message: "this invitation is someone else's",
      });
    return method === "DELETE"
      ? null
      : ({
          accountId: STRANGER,
          role: "member",
          state: "active",
        } satisfies Reach.Member);
  }
  // The org's Tenant, with a base role of read; a person's has none.
  if (path === "GET /")
    return {
      tenantId: id,
      kind: id === ORG ? "Organization" : "User",
      createdAt: 0,
      base: id === ORG ? "read" : null,
    } satisfies TenantAnswer;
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
      // rest's lists page by cursor; none reads the owner's count yet.
      count: null,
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
    // As the Tenant answers a principal: 404 to anyone outside, and how the caller stands to
    // anyone inside: a member by its row, an agent by the Tenant's judgment (insideAgent).
    const row = active.find((m) => m.accountId === viewer?.accountId);
    const caller =
      row !== undefined
        ? row.role
        : options?.insideAgent === true && id === ORG
          ? "member"
          : null;
    if (caller === null) throw notFound();
    return {
      members: active
        .filter((m) => asked.includes(m.accountId))
        .map((m) => m.accountId),
      owners: active
        .filter((m) => m.role === "owner" && asked.includes(m.accountId))
        .map((m) => m.accountId),
      caller,
    } satisfies Reach.WhichAnswer;
  }
  if (path === "GET /reach/members" && id === ORG) {
    // The role filter is the Tenant's, in its read, so a page stays full.
    const role = url.searchParams.get("role");
    const asked = orgMembers.filter((m) => role === null || m.role === role);
    const p = idPage(asked, (m) => m.accountId, url);
    return {
      members: p.items,
      next: p.next,
      // By id, as rest asks: the login cursor is null.
      cursor: null,
      total: asked.length,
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
  if (path === "GET /reach/people" && id === MONA) {
    // mona's kiosk: its owner, a direct grant to stranger, and a grantee the directory no longer
    // names; a page by login, as the Tenant answers it (its cursor is the Tenant's own).
    const all: Reach.Person[] = [
      {
        accountId: MONA,
        role: "admin",
        sources: [{ kind: "owner", role: "admin" }],
        refs: null,
        paths: null,
        limitedBy: null,
      },
      {
        accountId: GONE,
        role: "read",
        sources: [{ kind: "direct", role: "read" }],
        refs: null,
        paths: null,
        limitedBy: null,
      },
      {
        accountId: STRANGER,
        role: "write",
        sources: [{ kind: "direct", role: "write" }],
        refs: ["refs/heads/docs/*"],
        paths: ["docs/**"],
        limitedBy: null,
      },
      // Mona's agent helper, granted maintain, acts with at most what its owner holds: as if
      // she held write here (the Tenant ranks her; rest only names her).
      {
        accountId: AGENT,
        role: "maintain",
        sources: [{ kind: "direct", role: "maintain" }],
        refs: null,
        paths: null,
        limitedBy: { accountId: MONA, role: "write" },
      },
      // Two helper made, with no role of their own: its role. The second retired at its home.
      ...[AGENT + 1, AGENT + 2].map((accountId): Reach.Person => ({
        accountId,
        role: "write",
        sources: [{ kind: "maker", maker: AGENT, role: "write" }],
        refs: null,
        paths: null,
        limitedBy: null,
      })),
    ];
    const after = url.searchParams.get("after");
    const from = after === null ? 0 : Number(after);
    const limit = Number(url.searchParams.get("limit"));
    const page = all.slice(from, from + limit);
    return {
      people: page,
      shutOut: [],
      next: from + limit < all.length ? String(from + limit) : null,
      trimmed: url.searchParams.get("affiliation") === "direct",
    } satisfies Reach.PeopleAnswer;
  }
  if (path === "GET /agents/listing" && options?.listing !== undefined)
    return options.listing(id, url);
  if (
    path === "GET /agents/listing" &&
    url.searchParams.get("sort") === "machine" &&
    id === MONA
  ) {
    if (viewer?.accountId !== MONA) throw notFound();
    return machinesListed(url);
  }
  if (path === "GET /views/sources")
    return (
      sources.get(id) ??
      ({ sources: [], total: 0 } satisfies Views.SourcesAnswer)
    );
  throw notFound();
}

/** What `readable` answers by id: SECRET is left out, as a repository the reader can't see. */
const READABLE: ReadonlyMap<number, Directory.RepoEntry> = new Map([
  [KIOSK, entry(KIOSK, "kiosk", MONA, "mona", "public")],
  [WEB, entry(WEB, "web", HUBBER, "hubber", "public")],
  [DOCS, entry(DOCS, "docs", ORG, "octo-org", "private")],
  [BLANK, entry(BLANK, "blank", HUBBER, "hubber", "private")],
  [4001, entry(4001, "web", MONA, "mona", "public")],
]);

/** Each merged search read's URL, in order: what a test's search asked. */
export const READS_ASKED: URL[] = [];

/** An issue or pull request as repo's reviews read lists it (the fields search shapes). */
const review = (
  repoId: number,
  number: number,
  kind: "issue" | "pull",
  title: string,
  authorId: number,
  day: number,
  comments: number,
) => ({
  repoId,
  number,
  kind,
  state: kind === "pull" ? "merged" : "open",
  title,
  authorId,
  involved: [],
  labels: [{ name: "bug", color: "d73a4a" }],
  createdAt: Date.UTC(2026, 0, day),
  updatedAt: Date.UTC(2026, 0, day + 1),
  closedAt: kind === "pull" ? Date.UTC(2026, 0, day + 1) : null,
  mergedAt: kind === "pull" ? Date.UTC(2026, 0, day + 1) : null,
  comments,
  pull: kind === "pull" ? { draft: false } : null,
  queue: null,
  role: "read",
  waitingSince: null,
});

/** The reviews a search reads, newest update first: hubber/web's issue by Mona, its pull by her agent. */
export const REVIEWS = [
  review(WEB, 7, "pull", "Wrap the header", AGENT, 9, 1),
  review(WEB, 3, "issue", "The header overflows", MONA, 2, 4),
];

/**
 * repo's merged reads for Mona: her orgs' repositories and a public one, two pages; and which
 * repositories she reads, by id.
 */
function readsHandler(
  _object: string,
  method: string,
  url: URL,
  body: unknown,
): unknown {
  if (method === "POST" && url.pathname === "/reads/readable") {
    const ids: unknown =
      typeof body === "object" && body !== null && "ids" in body
        ? body.ids
        : [];
    const found = (Array.isArray(ids) ? ids : []).flatMap((id: unknown) => {
      const repo = typeof id === "number" ? READABLE.get(id) : undefined;
      return repo === undefined
        ? []
        : [{ asked: repo.ownerLogin + "/" + repo.name, repo }];
    });
    const names: unknown =
      typeof body === "object" && body !== null && "names" in body
        ? body.names
        : [];
    const named = (Array.isArray(names) ? names : []).flatMap((n: unknown) => {
      const asked =
        typeof n === "object" && n !== null && "owner" in n && "name" in n
          ? String(n.owner) + "/" + String(n.name)
          : "";
      const repo = [...READABLE.values()].find(
        (r) =>
          (r.ownerLogin + "/" + r.name).toLowerCase() === asked.toLowerCase(),
      );
      return repo === undefined ? [] : [{ asked, repo }];
    });
    return {
      asOf: 0,
      unread: { names: [], ids: [] },
      found: [...found, ...named],
    } satisfies ReadableAnswer;
  }
  if (method === "GET" && url.pathname === "/reads/search") {
    READS_ASKED.push(url);
    // Three matches: two of hubber's and octo-org's private docs; counted.
    return {
      repos: [
        entry(WEB, "web", HUBBER, "hubber", "public"),
        entry(DOCS, "docs", ORG, "octo-org", "private", "admin"),
        entry(BLANK, "blank", HUBBER, "hubber", "public"),
      ].slice(0, Number(url.searchParams.get("limit") ?? "30")),
      cursor: null,
      total: { count: 3, capped: false },
    };
  }
  if (method === "GET" && url.pathname === "/reads/reviews") {
    READS_ASKED.push(url);
    return {
      reviews: REVIEWS.slice(0, Number(url.searchParams.get("limit") ?? "30")),
      cursor: null,
      total: { count: REVIEWS.length, capped: false },
    };
  }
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
const repoViews = new Map<number, Repo.View>([
  [
    WEB,
    {
      repo: repoFixture,
      permission: "write",
      empty: false,
      protectedRefs: ["main", "release/*"],
      openPulls: 0,
      inside: true,
      record: false,
      issueFiles: false,
      usage: null,
    },
  ],
  [
    BLANK,
    {
      repo: { ...repoFixture, repoId: BLANK, name: "blank" },
      permission: "admin",
      empty: true,
      protectedRefs: [],
      openPulls: 0,
      inside: true,
      record: false,
      issueFiles: false,
      usage: null,
    },
  ],
  // Mona's kiosk, read to its owner (a refusal about a login reads it first).
  [
    KIOSK,
    {
      repo: { ...repoFixture, repoId: KIOSK, name: "kiosk" },
      permission: "admin",
      empty: true,
      protectedRefs: [],
      openPulls: 0,
      inside: true,
      record: false,
      issueFiles: false,
      usage: null,
    },
  ],
]);

// The Inbox: Mona's, from repo's Inbox fixtures, and threads besides them for what the fixtures
// don't show (an agent's thread from a watch in WEB, a thread in a repository that's gone).
const FIXTURE_THREAD =
  INBOX_FIXTURES.theOwnerListsUnreadThreads.answer.threads[0];
if (FIXTURE_THREAD === undefined)
  throw new Error("the Inbox fixtures lost their thread");
export const THREAD = FIXTURE_THREAD;
export const WATCH_THREAD: Inbox.Thread = {
  ...THREAD,
  threadId: 2,
  repo: {
    repoId: WEB,
    tenantId: HUBBER,
    visibility: "public",
  },
  subject: {
    type: "File",
    path: "src/a.ts",
    title: "src/a.ts",
    url: "/hubber/web/blob/main/src/a.ts",
  },
  reason: "watch",
  actor: { accountId: AGENT, kind: "Bot", ownerId: MONA },
  retiredMentionId: STRANGER,
  watch: {
    watchId: "w-1",
    ref: "refs/heads/main",
    before: "a",
    after: "b",
    paths: ["src/a.ts"],
    total: 1,
  },
  change: {
    by: [HUBBER],
    items: [{ kind: "head", from: "a", to: "b" }],
    text: "new commits",
  },
};
export const GONE_THREAD: Inbox.Thread = {
  ...THREAD,
  threadId: 3,
  repo: {
    repoId: GONE,
    tenantId: HUBBER,
    visibility: "public",
  },
};
/** A message to Mona from her agent: a thread with no repository (GET /user/notices). */
export const MESSAGE_THREAD: Inbox.Thread = {
  ...THREAD,
  threadId: 4,
  repo: null,
  subject: {
    type: "Message",
    title: "Done with the parser",
    url: "/notifications",
  },
  reason: "message",
  actor: { accountId: AGENT, kind: "Bot", ownerId: MONA },
  retiredMentionId: null,
  watch: null,
  change: null,
  text: "Done with the parser; the tests pass.",
};
const inboxThreads: readonly Inbox.Thread[] = [
  THREAD,
  WATCH_THREAD,
  GONE_THREAD,
  MESSAGE_THREAD,
];
/** The id of the delivery the fake Inbox gives: every thread it has. */
export const DELIVERY = "0123456789abcdef";
/** The next-page cursor the fake Inbox gives a full first page. */
export const INBOX_NEXT = "1700000000000.1";

export const REPO_MUTE = INBOX_FIXTURES.theOwnerMutesARepository.answer;
const inboxMutes: readonly Inbox.Mute[] = [
  REPO_MUTE,
  {
    kind: "subject",
    label: "Your plan",
    key: "0|AccountNotice|plan",
    target: "0|AccountNotice|plan",
    repoId: null,
    until: null,
    createdAt: 0,
  },
  { ...REPO_MUTE, key: String(GONE), repoId: GONE, label: "hubber/gone" },
];
/** Thread 2 is muted. */
const THREAD_MUTE: Inbox.Mute = {
  ...REPO_MUTE,
  kind: "thread",
  key: "2",
  label: "Muted",
  createdAt: 0,
};
export const WATCH = OWNER_WATCH;
const inboxWatches: readonly Inbox.Watch[] = [
  WATCH,
  { ...WATCH, watchId: "w-2", repoId: GONE },
];

/** One call the fake Inbox saw. */
export interface InboxCall {
  readonly object: string;
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

/** A page of `xs` as the Inbox gives one: the next cursor when the page is full, none after it. */
function inboxPage<T>(xs: readonly T[], url: URL, next: string) {
  if (url.searchParams.has("cursor")) return { items: [], next: null };
  const limit = Number(url.searchParams.get("limit") ?? "30");
  const items = xs.slice(0, limit);
  return { items, next: items.length === limit ? next : null };
}

function inboxHandler(calls: InboxCall[]): Handler {
  return (object, method, url, body) => {
    calls.push({ object, method, path: url.pathname + url.search, body });
    // Mona's, and her agent's for the agents' channel.
    if (object !== "i" + String(MONA) && object !== "i" + String(AGENT))
      throw notFound();
    const p = url.pathname.split("/").slice(1).map(decodeURIComponent);
    const thread = (id: string | undefined): Inbox.Thread =>
      inboxThreads.find((t) => String(t.threadId) === id) ?? throwNotFound();
    const key = method + " /" + (p[0] ?? "");
    if (key === "GET /threads" && p.length === 1) {
      const repoId = url.searchParams.get("repoId");
      const place = url.searchParams.get("place");
      const page = inboxPage(
        inboxThreads.filter(
          (t) =>
            (repoId === null || String(t.repo?.repoId) === repoId) &&
            (place === null || (place === "account") === (t.repo === null)),
        ),
        url,
        INBOX_NEXT,
      );
      return {
        threads: page.items,
        next: page.next,
      } satisfies Inbox.ThreadsAnswer;
    }
    if (key === "GET /threads" && p.length === 2) return thread(p[1]);
    if (key === "POST /threads" && p[1] === "read") return null;
    if (key === "POST /threads" && p.length === 3) {
      thread(p[1]);
      return null;
    }
    if (key === "POST /deliveries" && p[1] === "take")
      return {
        delivery: {
          deliveryId: DELIVERY,
          threads: inboxThreads,
          more: 3,
          leaseUntil: 0,
        },
      } satisfies Inbox.TakeAnswer;
    if (key === "POST /deliveries" && p[2] === "ack") return null;
    if (key === "GET /mutes" && p.length === 3)
      return (
        [...inboxMutes, THREAD_MUTE].find(
          (m) => m.kind === p[1] && m.key === p[2],
        ) ?? throwNotFound()
      );
    if (key === "GET /mutes") {
      const page = inboxPage(inboxMutes, url, "3");
      return { mutes: page.items, next: page.next } satisfies Inbox.MutesAnswer;
    }
    if (key === "PUT /mutes" && p[1] !== undefined && p[2] !== undefined) {
      const kind = p[1] === "repo" || p[1] === "thread" ? p[1] : "subject";
      if (kind === "thread") thread(p[2]);
      const put =
        typeof body === "object" &&
        body !== null &&
        "label" in body &&
        typeof body.label === "string"
          ? body.label
          : "";
      return {
        kind,
        key: p[2],
        // A thread's subject key, as the Inbox keeps it; a repository's id or a subject's key as is.
        target:
          kind === "thread"
            ? String(THREAD.repo?.repoId ?? 0) + "|Issue|" + p[2]
            : p[2],
        label: put,
        repoId:
          kind === "repo"
            ? Number(p[2])
            : kind === "thread"
              ? (THREAD.repo?.repoId ?? null)
              : null,
        until: null,
        createdAt: MUTED_AT,
      } satisfies Inbox.Mute;
    }
    if (key === "DELETE /mutes") return null;
    if (key === "GET /subscriptions")
      return {
        subscriptions: [{ repoId: WEB, at: MUTED_AT }],
        next: null,
      } satisfies Inbox.SubscriptionsAnswer;
    if (key === "GET /watches") {
      const page = inboxPage(inboxWatches, url, "w-2");
      return {
        watches: page.items,
        next: page.next,
      } satisfies Inbox.WatchesAnswer;
    }
    throw notFound();
  };
}

/** The caller's one watch in a repository, as Repo answers it. */
export const REPO_WATCH = {
  accountId: MONA,
  watchId: "agents",
  ref: null,
  paths: ["**/AGENTS.md"],
  createdAt: Date.UTC(2026, 0, 3),
  updatedAt: Date.UTC(2026, 0, 3),
};

/** When the fake Inbox says a mute was made. */
export const MUTED_AT = Date.UTC(2026, 0, 2);

const throwNotFound = (): never => {
  throw notFound();
};

/** One call to a Repo object's issues or pulls. */
export interface CollabCall {
  readonly object: string;
  readonly method: string;
  readonly path: string;
  /** The query string, `?…` or "". */
  readonly search: string;
  readonly body: unknown;
}

/** A Repo object's pulls: `POST /pulls` opens the collab fixture's pull, whatever it's asked. */
/** The Repo object's ci and protection routes, answered as Repo would, its writer Mona. */
function ci(
  method: string,
  path: string,
  asked: Record<string, unknown>,
): unknown {
  const creator = { accountId: MONA, ownerId: null };
  if (method === "POST" && path === "/ci/checks")
    return {
      repoId: KIOSK,
      checkId: 3,
      version: "1",
      kind: "check",
      runId: null,
      attempt: null,
      suiteId: 2,
      key: null,
      needs: [],
      headOid: asked["headOid"],
      headBranch: null,
      name: asked["name"],
      status: asked["status"] ?? "queued",
      conclusion: asked["conclusion"] ?? null,
      steps: [],
      startedAt: asked["startedAt"] ?? null,
      completedAt: asked["completedAt"] ?? null,
      creator,
      detailsUrl: asked["detailsUrl"] ?? null,
      externalId: null,
      output: {
        title: null,
        summary: null,
        text: null,
        annotations: 0,
        annotationsDropped: 0,
      },
      log: "none",
      annotationsExpiredAt: null,
      logExpiresAt: null,
      workflowName: null,
      runEvent: null,
      summaryBytes: null,
      createdAt: 0,
      updatedAt: 0,
    };
  // Check run 3's one annotation; any other check run isn't there.
  if (method === "GET" && path === "/ci/checks/3/annotations")
    return {
      items: [
        {
          repoId: KIOSK,
          checkId: 3,
          annotationId: 12,
          path: "src/main.ts",
          startLine: 2,
          endLine: 5,
          startColumn: null,
          endColumn: null,
          level: "failure",
          title: null,
          message: "Type error",
          rawDetails: "TS2322",
        },
      ],
      next: "12",
      headOid: "e".repeat(40),
      total: 2,
      dropped: 0,
    };
  if (method === "GET" && /^\/ci\/checks\/\d+\/annotations$/.test(path))
    throw notFound();
  if (method === "POST" && path.startsWith("/ci/statuses/"))
    return {
      repoId: KIOSK,
      statusId: 4,
      oid: path.slice("/ci/statuses/".length),
      context: asked["context"] ?? "default",
      state: asked["state"],
      description: null,
      targetUrl: asked["targetUrl"] ?? null,
      creator,
      createdAt: 0,
      updatedAt: 0,
    };
  // Every rule as a reader sees them: `release/*`, its reviews bypassed by team 7; actors when
  // asked (?actors=1 is the caller's; the fake's caller may change the rules).
  if (method === "GET" && path === "/rules")
    return {
      rules: [
        {
          pattern: "refs/heads/release/*",
          number: 3,
          rule: {
            reviews: {
              count: 1,
              dismissStale: false,
              lastPush: false,
              codeOwners: false,
            },
            checks: { strict: true, contexts: ["ci", "lint"], runner: ["ci"] },
            enforceAdmins: false,
            linearHistory: false,
            forcePushes: false,
            deletions: false,
            blockCreations: false,
            lock: false,
            conversationResolution: false,
            bypass: [MONA],
            bypassTeams: [{ id: 7, slug: "core" }],
            mergeQueue: null,
          },
          migrated: false,
          updatedBy: MONA,
          updatedAt: 0,
        },
      ],
      actors: asked["actors"] === "1",
    };
  // Branches: main, and release/1 (covered by release/*); `gone` isn't one.
  if (method === "GET" && path === "/refs/branches") {
    const all = [
      { name: "main", oid: "a".repeat(40), protected: false },
      { name: "release/1", oid: "b".repeat(40), protected: true },
    ];
    const name = asked["name"];
    if (typeof name === "string") {
      const one = all.find((b) => b.name === name);
      if (one === undefined) throw notFound();
      return one;
    }
    const page = Number(asked["page"] ?? 1);
    const per = Number(asked["per_page"] ?? 100);
    return {
      items: all.slice((page - 1) * per, page * per),
      total: all.length,
    };
  }
  if (path.startsWith("/protection/")) {
    const pattern = decodeURIComponent(path.slice("/protection/".length));
    if (pattern === "unprotected") throw notFound();
    if (method === "DELETE") return null;
    const rule =
      method === "PUT"
        ? { ...asked, bypassTeams: [] }
        : {
            reviews: null,
            checks: null,
            enforceAdmins: false,
            linearHistory: false,
            forcePushes: false,
            deletions: false,
            blockCreations: false,
            lock: false,
            conversationResolution: false,
            bypass: [],
            bypassTeams: [],
            mergeQueue: null,
          };
    return {
      pattern: "refs/heads/" + pattern,
      rule,
      migrated: false,
      updatedBy: MONA,
      updatedAt: 0,
    };
  }
  return undefined;
}

function collabHandler(calls: CollabCall[]): Handler {
  return (object, method, url, body) => {
    calls.push({
      object,
      method,
      path: url.pathname,
      search: url.search,
      body,
    });
    // SECRET is a repository the caller can't read: its object answers not-found, as the Repo does.
    if (object === "r" + String(SECRET)) throw SECRET_ERROR;
    const asked = (body ?? {}) as Record<string, unknown>;
    // The repository itself: an edit answers the row as edited; a delete, nothing.
    if (url.pathname === "/" && method === "PATCH")
      return { ...repoFixture, ...asked };
    if (url.pathname === "/" && method === "DELETE") return null;
    if (url.pathname === "/restore" && method === "POST") return repoFixture;
    if (url.pathname === "/purge" && method === "POST") return null;
    // A commit through the API (auto_init's first one): what the Repo answers.
    if (url.pathname === "/commits" && method === "POST")
      return {
        commit: "c".repeat(40),
        tree: "e".repeat(40),
        old: null,
        blobs: {},
      };
    // Watching the repository: the caller isn't until they ask, and mona is.
    if (url.pathname === "/subscription")
      return method === "PUT"
        ? { subscribed: true, at: MUTED_AT }
        : method === "GET"
          ? { subscribed: false, at: null }
          : null;
    if (url.pathname === "/subscribers" && method === "GET")
      return { subscribers: [{ accountId: MONA, at: MUTED_AT }], next: null };
    // The caller's watches: one, `agents`, on the default branch; `none` isn't one.
    if (url.pathname === "/watches" && method === "GET")
      return { watches: [REPO_WATCH] };
    if (url.pathname === "/watches/fix/once" && method === "PUT") {
      const ask = body as { thing: string; why: string };
      return ask.thing === "issue/1"
        ? { done: { what: "closed as completed", how: "", by: null } }
        : {
            watch: {
              ...REPO_WATCH,
              watchId: "fix",
              paths: [],
              once: { ...ask, expiresAt: 0 },
            },
            waitsFor: "build 41 to finish",
          };
    }
    const watch = /^\/watches\/([^/]+)$/.exec(url.pathname);
    if (watch !== null) {
      const id = decodeURIComponent(watch[1] ?? "");
      if (method === "PUT") {
        const def = body as { ref: string | null; paths: string[] };
        return {
          watch: { ...REPO_WATCH, watchId: id, ref: def.ref, paths: def.paths },
          created: id !== REPO_WATCH.watchId,
        };
      }
      if (id !== REPO_WATCH.watchId) throw notFound();
      if (method === "GET") return REPO_WATCH;
      if (method === "DELETE") return null;
    }
    // A parent's forks, newest first: Mona's public one, and one whose owner the directory hasn't
    // (named ghost); the first page says there's more, the page after it doesn't.
    // A fork's sync: `behind` is fast-forwarded from web's, `diverged` merged, any other is level.
    if (method === "POST" && url.pathname === "/forks/merge-upstream") {
      const b = asked.branch;
      const branch = typeof b === "string" ? b : "";
      return {
        mergeType:
          branch === "behind"
            ? "fast-forward"
            : branch === "diverged"
              ? "merge"
              : "none",
        branch,
        parentId: WEB,
      };
    }
    if (method === "GET" && url.pathname === "/forks")
      return url.searchParams.get("cursor") === null
        ? {
            forks: [
              {
                repoId: 4001,
                ownerId: MONA,
                name: "web",
                visibility: "public",
                createdAt: Date.UTC(2026, 11, 15, 8, 0, 0),
              },
              {
                repoId: 4002,
                ownerId: 9999,
                name: "web",
                visibility: "private",
                createdAt: Date.UTC(2026, 11, 14, 8, 0, 0),
              },
            ],
            next: "1797235200000.4002",
          }
        : { forks: [], next: null };
    // Releases, as repo's fixtures answer them: v1.0.0 (id 1) is the only one; 99 is none.
    const v1 = RELEASES_FIXTURES.theOwnerPublishesARelease.answer;
    if (method === "GET" && url.pathname === "/releases")
      return { items: [v1], next: null };
    if (method === "POST" && url.pathname === "/releases") return v1;
    if (
      method === "GET" &&
      (url.pathname === "/releases/latest" ||
        url.pathname === "/releases/1" ||
        url.pathname === "/releases/tags/" + v1.tag)
    )
      return v1;
    // An upload in parts: asset 7 of release 1, begun and completed.
    const parted = {
      repoId: v1.repoId,
      releaseId: 1,
      assetId: 7,
      name: "big.bin",
      label: null,
      contentType: "application/octet-stream",
      bytes: 9,
      state: "uploading",
      uploader: { accountId: MONA, ownerId: null },
      downloads: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    if (method === "POST" && url.pathname === "/releases/1/assets/uploads")
      return { asset: parted, partSize: 64 * 1024 ** 2 };
    if (
      method === "POST" &&
      url.pathname === "/releases/assets/7/parts/complete"
    )
      return { ...parted, state: "uploaded" };
    if (url.pathname.startsWith("/releases/")) throw notFound();
    // The ref log: Mona's agent makes a branch, then Mona merges into main; a page of 2 has more.
    if (method === "GET" && url.pathname === "/log")
      return {
        items: [
          {
            seq: 6,
            ref: "refs/heads/topic",
            old: "0".repeat(40),
            new: "a".repeat(40),
            by: { accountId: AGENT, ownerId: MONA },
            kind: "agent",
            reason: "push",
            session: null,
            chain: [MONA],
            at: Date.UTC(2026, 11, 14, 9, 0, 0),
            kept: false,
            replaced: false,
          },
          {
            seq: 7,
            ref: "refs/heads/main",
            old: "b".repeat(40),
            new: "c".repeat(40),
            by: { accountId: MONA, ownerId: null },
            kind: "user",
            reason: "merge",
            session: null,
            chain: [],
            at: Date.UTC(2026, 11, 14, 9, 5, 0),
            kept: false,
            replaced: false,
          },
        ],
        next: url.searchParams.get("limit") === "2" ? "7" : null,
      } satisfies Repo.Page<Repo.RefUpdate>;
    // Kept tips: one, replaced by Mona's force push, and its restore.
    if (method === "GET" && url.pathname === "/refs/kept")
      return {
        items: [
          {
            seq: 41,
            ref: "refs/heads/topic",
            oid: "c".repeat(40),
            peeled: null,
            at: Date.UTC(2026, 11, 14, 9, 30, 5),
            expiresAt: Date.UTC(2026, 11, 14, 9, 30, 5) + 90 * 86_400_000,
            reason:
              url.searchParams.get("deleted") === "1"
                ? "deletion"
                : "force_push",
            by: { accountId: MONA, ownerId: null },
            kind: "user",
          },
        ],
        next: url.searchParams.get("limit") === "1" ? 41 : null,
      };
    if (method === "GET" && url.pathname === "/refs/kept/removed")
      return {
        items: [
          {
            id: 3,
            ref: "refs/heads/topic",
            replacedAt: 0,
            removed: 1,
            by: { accountId: MONA, ownerId: null },
            at: 60_000,
          },
          { id: 2, ref: null, replacedAt: null, removed: 9, by: null, at: 0 },
        ],
        next: url.searchParams.get("limit") === "2" ? "2" : null,
      } satisfies Repo.Page<Refs.KeptRemoval>;
    if (method === "POST" && url.pathname === "/refs/kept/removals")
      return { id: 4, state: "looking" } satisfies Removal.State;
    if (method === "GET" && url.pathname === "/refs/kept/removals/4")
      return REMOVAL_READY;
    if (method === "POST" && url.pathname === "/refs/kept/removals/4/confirm")
      return {
        id: 4,
        state: "confirmed",
        commit: "9".repeat(40),
        confirmedBy: { accountId: MONA, ownerId: null },
        rounds: 0,
        letGo: 0,
      } satisfies Removal.State;
    if (url.pathname.startsWith("/refs/kept/removals/"))
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "No such removal",
      });
    if (method === "DELETE" && /^\/refs\/kept(\/\d+)?$/.test(url.pathname))
      return { removed: url.pathname === "/refs/kept" ? 3 : 1 };
    if (method === "POST" && /^\/refs\/kept\/\d+\/restore$/.test(url.pathname))
      return { ref: asked["ref"], oid: "c".repeat(40) };
    const ciAnswer = ci(method, url.pathname, {
      ...Object.fromEntries(url.searchParams),
      ...asked,
    });
    if (ciAnswer !== undefined) return ciAnswer;
    const pull = COLLAB_FIXTURES.anAgentOpensAPull.answer;
    // A repository's refs by prefix: every repository's `patch` branch is at f…f; no other branch.
    if (method === "GET" && url.pathname === "/refs") {
      const prefix = url.searchParams.get("prefix") ?? "";
      return prefix === "refs/heads/patch"
        ? { items: [{ name: prefix, oid: "f".repeat(40) }], next: null }
        : { items: [], next: null };
    }
    // The head as asked: a fork's repository and tip, or this repository's branch.
    if (method === "POST" && url.pathname === "/pulls") {
      const head: unknown =
        typeof body === "object" && body !== null && "head" in body
          ? body.head
          : null;
      const repoId: unknown =
        typeof head === "object" && head !== null && "repoId" in head
          ? head.repoId
          : null;
      return typeof repoId === "number"
        ? { ...pull, head: { ...pull.head, repoId } }
        : pull;
    }
    if (method === "GET" && url.pathname === "/pulls")
      return {
        items: [pull],
        next: url.searchParams.get("limit") === "1" ? "5" : null,
        counts: { open: 1, closed: 0 },
      };
    if (/^\/pulls\/\d+$/.test(url.pathname)) {
      if (method === "GET")
        return {
          ...pull,
          // Waiting on someone it names nowhere else, so their login comes from waitingOn alone.
          waitingOn: { kind: "merger", accounts: [HUBBER] },
          autoMerge: null,
          queue: null,
          queueEntry: null,
          queueRequired: false,
        };
      const patch = (body ?? {}) as Record<string, unknown>;
      return { ...pull, issue: { ...pull.issue, body: patch["body"] ?? "" } };
    }
    // The merge box: main's rule wants an approval, so it's blocked for everyone.
    if (method === "GET" && /^\/pulls\/\d+\/merge$/.test(url.pathname))
      return {
        gate: {
          mergeableState: "blocked",
          blockers: [
            {
              rule: "required_pull_request_reviews",
              reason: "approval required",
              hint: "someone with write access approves its head",
              scope: "pull",
            },
          ],
        },
      };
    // Pull 9 is refused as merge-http.ts mergeAnswer refuses one: its blockers and conflicts.
    if (method === "PUT" && url.pathname === "/pulls/9/merge")
      return new Response(
        JSON.stringify({
          type: "not-mergeable",
          message: "protected branch",
          blockers: [
            {
              rule: "required_pull_request_reviews",
              reason: "approval required",
              hint: "someone with write access approves its head",
              scope: "pull",
            },
          ],
          conflicts: ["src/a.ts"],
        }),
        { status: 405, headers: { "Content-Type": "application/json" } },
      );
    if (method === "PUT" && /^\/pulls\/\d+\/merge$/.test(url.pathname))
      return { ok: true, oid: "f".repeat(40), method: "rebase", merged: true };
    if (method === "POST" && /^\/pulls\/\d+\/reviews$/.test(url.pathname))
      return {
        ...COLLAB_FIXTURES.theOwnerApproves.answer,
        author: { accountId: MONA, ownerId: null },
      };
    if (/^\/pulls\/\d+\/comments$/.test(url.pathname)) {
      const line = {
        repoId: KIOSK,
        commentId: 7,
        pull: 5,
        reviewId: null,
        author: { accountId: MONA, ownerId: null },
        authorRelation: "owner",
        body: "Why?",
        path: "a.ts",
        line: 1,
        side: "RIGHT",
        startLine: null,
        startSide: null,
        commitOid: "e".repeat(40),
        originalCommitOid: "e".repeat(40),
        originalLine: 1,
        originalStartLine: null,
        diffHunk: "",
        inReplyTo: null,
        reactions: COLLAB_FIXTURES.anAgentComments.answer.reactions,
        createdAt: 0,
        updatedAt: null,
        version: "1",
      };
      if (method === "GET") return { items: [line], next: null };
      const asked = (body ?? {}) as Record<string, unknown>;
      return {
        ...line,
        commentId: 8,
        body: asked["body"],
        inReplyTo: asked["inReplyTo"] ?? null,
      };
    }
    const entry = {
      number: 5,
      base: "refs/heads/main",
      position: 1,
      state: "AWAITING_CHECKS",
      enqueuer: { accountId: MONA, ownerId: null },
      jump: false,
      enqueuedAt: 0,
      head: "e".repeat(40),
      group: {
        base: "a".repeat(40),
        head: "b".repeat(40),
        ref: "gh-readonly-queue/main/pr-5",
      },
      checks: null,
    };
    if (method === "PUT" && /^\/pulls\/\d+\/queue$/.test(url.pathname))
      return entry;
    if (method === "GET" && url.pathname === "/merge-queue")
      return { base: "refs/heads/main", configuration: null, entries: [entry] };
    const issue = COLLAB_FIXTURES.aPersonOpensAnIssue.answer;
    if (method === "POST" && url.pathname === "/issues") return issue;
    if (/^\/issues\/\d+$/.test(url.pathname)) {
      if (method === "GET") return issue;
      // A patch's state, assignees and milestone, as Repo would apply them.
      const patch = (body ?? {}) as Record<string, unknown>;
      return {
        ...issue,
        state: patch["state"] ?? issue.state,
        stateReason: patch["stateReason"] ?? issue.stateReason,
        assignees: patch["assignees"] ?? issue.assignees,
      };
    }
    // A comment by the repository's owner mentioning two of Mona's agents: one heard it in a
    // session, one hasn't yet (program#379).
    if (method === "GET" && url.pathname === "/issues/comments/5")
      return {
        repoId: KIOSK,
        commentId: 5,
        issue: 1,
        author: { accountId: HUBBER, ownerId: null },
        authorRelation: "owner",
        body: "@mona/helper and @mona/scout, look",
        reactions: { total: 0, counts: {} },
        createdAt: 1_700_000_000_000,
        updatedAt: null,
        version: "1",
        mentioned: [
          {
            accountId: AGENT,
            heard: { at: 1_700_000_060_000, session: "s-1" },
          },
          { accountId: SCOUT, heard: null },
        ],
      };
    if (method === "POST" && /^\/issues\/\d+\/comments$/.test(url.pathname))
      return COLLAB_FIXTURES.anAgentComments.answer;
    // A new reaction is 201; "+1" stands for one the caller had already made (200).
    if (method === "POST" && url.pathname.endsWith("/reactions")) {
      const content = (body as { content: string }).content;
      return new Response(
        JSON.stringify({
          subject: url.pathname.includes("/comments/")
            ? "issue-comment"
            : "issue",
          subjectId: 1,
          account: MONA,
          content,
          at: 1_700_000_000_000,
        }),
        {
          status: content === "+1" ? 200 : 201,
          headers: { "content-type": "application/json" },
        },
      );
    }
    if (method === "PUT" && url.pathname.startsWith("/labels/"))
      return {
        repoId: KIOSK,
        labelId: 9,
        name: decodeURIComponent(url.pathname.slice("/labels/".length)),
        color: (body as { color?: string }).color ?? "ededed",
        description: null,
        isDefault: false,
      };
    if (method === "POST" && url.pathname === "/milestones")
      return {
        repoId: KIOSK,
        number: 1,
        title: (body as { title: string }).title,
        description: null,
        dueOn: null,
        state: "open",
        creator: { accountId: MONA, ownerId: null },
        openIssues: 0,
        closedIssues: 0,
        createdAt: 0,
        updatedAt: 0,
        closedAt: null,
      };
    throw notFound();
  };
}

export interface World {
  readonly deps: Deps;
  readonly counts: Counts;
  /** What Tenants were sent, in order: each write's path and body. */
  readonly tenantCalls: readonly TenantCall[];
  /** What the Inbox was asked, in order. */
  readonly inboxCalls: readonly InboxCall[];
  /** What Repo objects were asked for issues and pulls, in order. */
  readonly collabCalls: readonly CollabCall[];
}

/** A write a Tenant was sent. */
export interface TenantCall {
  readonly path: string;
  readonly body: unknown;
}

/** What a test may change in its world. */
export interface WorldOptions {
  /** The agent's tree for those near it, in place of auth's near fixture. */
  readonly nearTree?: Tree | undefined;
  /**
   * The org's Tenant judges the agent viewer inside (isInside: its grant reads every repository and
   * the org or an active member owns it), so it reads as a member does.
   */
  readonly insideAgent?: boolean | undefined;
  /** What an owner's Tenant answers GET /agents/listing; a throw is its failure. */
  readonly listing?: ((owner: number, url: URL) => Listing.Page) | undefined;
}

/** A fresh world for one test, as `viewer` (undefined: anonymous). */
export function world(viewer?: Viewer, options?: WorldOptions): World {
  const counts: Counts = {
    d1: 0,
    auth: 0,
    tenant: 0,
    reads: 0,
    repo: 0,
    inbox: 0,
    code: 0,
  };
  const tenantCalls: TenantCall[] = [];
  const inboxCalls: InboxCall[] = [];
  const collabCalls: CollabCall[] = [];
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
          stub(name, authHandler(viewer, options?.nearTree), () => {
            counts.auth++;
          }),
      },
      token: "seal-auth",
    },
    tenant: {
      TenantDomain: {
        getByName: (name) =>
          stub(
            name,
            (object, method, url, body) => {
              if (method !== "GET")
                tenantCalls.push({ path: method + " " + url.pathname, body });
              return tenantHandler(object, method, url, body, viewer, options);
            },
            () => {
              counts.tenant++;
            },
          ),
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
    collab: {
      RepoDomain: {
        getByName: (name) =>
          stub(name, collabHandler(collabCalls), () => {
            counts.repo++;
          }),
      },
      token: "seal-repo",
    },
    inbox: {
      InboxDomain: {
        getByName: (name) =>
          stub(name, inboxHandler(inboxCalls), () => {
            counts.inbox++;
          }),
      },
      token: "seal-repo",
    },
    code: () =>
      Promise.resolve({
        RepoService: stub("code", codeHandler, () => {
          counts.code++;
        }),
        claim: "claims-code",
      }),
    viewer,
  };
  return { deps, counts, tenantCalls, inboxCalls, collabCalls };
}

export const mona: Viewer = { accountId: MONA };
export const stranger: Viewer = { accountId: STRANGER };
export const admin: Viewer = { accountId: ADMIN };
