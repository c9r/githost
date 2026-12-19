// Fakes of what mcp calls, for its unit suite: auth's `POST /service/credentials/verify`, repo's
// Inbox namespace and its service (the merged reads), and the two limiters. Each records the calls
// it receives, so a test counts subrequests and reads what was sent. SessionDomain is the real one,
// from the pool's env. auth's fake checks the caller's service claim and signs real seals with lib's
// committed test keys, so the claims mcp opens and nests are the ones production would carry.
import { env } from "cloudflare:workers";
import type { Verified } from "@githost/auth/credential";
import type { State as RateState } from "@githost/lib/ratelimit";
import type {
  D1Like,
  Query,
  accountsByIdsQuery,
  accountsByLoginsQuery,
  agentsByIdsQuery,
  agentsByLoginsQuery,
  repoByNameQuery,
  reposByIdsQuery,
} from "@githost/directory/read";
import type * as Reads from "@githost/repo/reads";
import {
  getAuthClaims,
  importIssuerKeys,
  openClaims,
  requireService,
  type IssuerName,
  type OpenedClaims,
  type Principal,
} from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import type { DomainStreamStub } from "@githost/lib/domain-fetch-stream";
import { HttpError } from "@githost/lib/http-error";
import {
  TEST_PRINCIPAL_KEYS,
  TEST_PRINCIPAL_PUBLIC_KEYS,
  TEST_SERVICE_PUBLIC_KEYS,
} from "../../../packages/lib/test/fixtures/keys.ts";
import {
  listedAnswer,
  type ListedRow,
} from "../../../packages/directory/test/fixtures/listed-fake.ts";
import type { Bindings, Limiter } from "../src/cloudflare.ts";

/** One call a fake received. */
interface Sent {
  /** Which fake: "auth", "inbox", "reads". */
  readonly to: string;
  /** The object's name ("" for a service binding). */
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

/** What a fake answers a call with. */
interface Answer {
  readonly status: number;
  readonly body: unknown;
  /** Response headers beyond Content-Type (a refusal's Retry-After). */
  readonly headers?: Readonly<Record<string, string>>;
}

type Responder = (sent: Sent) => Answer;

/** What fake init a client sends: a method, headers and a string body. */
interface FakeInit {
  readonly method?: string | undefined;
  readonly headers?: unknown;
  readonly body?: unknown;
}

function headerOf(headers: unknown, name: string): string | null {
  if (typeof headers !== "object" || headers === null) return null;
  for (const [k, v] of Object.entries(headers))
    if (k.toLowerCase() === name.toLowerCase() && typeof v === "string")
      return v;
  return null;
}

function sentOf(
  to: string,
  name: string,
  input: string,
  init?: FakeInit,
): Sent {
  const url = new URL(input);
  const text = typeof init?.body === "string" ? init.body : null;
  const body: unknown = text === null ? null : JSON.parse(text);
  return {
    to,
    name,
    method: init?.method ?? "GET",
    path: url.pathname + url.search,
    authorization: headerOf(init?.headers, "Authorization"),
    body,
  };
}

function respond(answer: Answer): Response {
  return new Response(
    // Bytes are sent as they are (a blob's text); anything else as JSON.
    answer.body === null
      ? null
      : answer.body instanceof Uint8Array
        ? answer.body
        : JSON.stringify(answer.body),
    {
      status: answer.status,
      headers: { "Content-Type": "application/json", ...answer.headers },
    },
  );
}

/**
 * A stub answering through `responder`, recording into `sent`. Typed as Workers types a binding, so
 * it stands for auth's (a DomainStreamStub) as for repo's (a DomainStub).
 */
function fakeStub(
  to: string,
  name: string,
  sent: Sent[],
  responder: (s: Sent) => Answer | Promise<Answer>,
): DomainStreamStub {
  return {
    async fetch(input: string, init?: RequestInit): Promise<Response> {
      const s = sentOf(to, name, input, init);
      sent.push(s);
      return respond(await responder(s));
    },
  };
}

/** A limiter that says yes `allow` times per key, then no; it records every key it's asked. */
class FakeLimiter implements Limiter {
  readonly keys: string[] = [];
  constructor(readonly allow: number = Number.MAX_SAFE_INTEGER) {}
  limit(options: {
    readonly key: string;
  }): Promise<{ readonly success: boolean }> {
    this.keys.push(options.key);
    const n = this.keys.filter((k) => k === options.key).length;
    return Promise.resolve({ success: n <= this.allow });
  }
}

/** An account the fake auth knows: its token, its principal claims and its token kind letter. */
interface FakeAccount {
  readonly token: string;
  readonly principal: Principal;
  readonly kind: Verified["kind"];
}

/** A person (101), their connector (101, through mcp's OAuth client) and their agent (2^40 + 1). */
const PERSON: Principal = {
  kind: "user",
  id: 101,
  login: "mona",
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
};
const AGENT: Principal = {
  kind: "agent",
  id: 2 ** 40 + 1,
  login: "mona-bot",
  owner: 101,
  chain: [101],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: 0,
};

/** A token in auth's format (credential.ts): kind letter, 43 random characters, version, account id. */
function newToken(letter: string, id: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  const secret = btoa(text)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return "gh" + letter + "_" + secret + ".1." + String(id);
}

type AccountName = "person" | "connector" | "agent";

/** The accounts of one world, each with a fresh token: the seal cache is per isolate, shared by tests. */
function newAccounts(): Readonly<Record<AccountName, FakeAccount>> {
  return {
    person: { token: newToken("p", 101), principal: PERSON, kind: "p" },
    connector: {
      token: newToken("u", 101),
      principal: {
        ...PERSON,
        kind: "connector",
        credential: { kind: "connector", app: "Claude (claude.ai)" },
      },
      kind: "u",
    },
    agent: { token: newToken("a", AGENT.id), principal: AGENT, kind: "a" },
  };
}

async function issuerKeys() {
  return await importIssuerKeys(
    TEST_PRINCIPAL_PUBLIC_KEYS,
    TEST_SERVICE_PUBLIC_KEYS,
  );
}

/** Seals signed so far: each carries its own rid, so two signed in one millisecond still differ. */
let sealsSigned = 0;

/** A principal seal as auth signs it, for `aud`. */
async function sealFor(
  principal: Principal,
  aud: readonly IssuerName[],
  now = Date.now(),
): Promise<string> {
  const key = await importSigningKey(TEST_PRINCIPAL_KEYS, {
    iss: "auth",
    ring: "principal",
  });
  return await signClaims(key, {
    sub: principal,
    aud,
    exp: now + 60_000,
    rid: "test-" + String(++sealsSigned),
  });
}

/** The claims a fake callee receives, opened as `self` would open them. */
async function openAt(
  authorization: string | null,
  self: IssuerName,
): Promise<OpenedClaims | undefined> {
  return await getAuthClaims(
    new Request("https://callee.local/", {
      headers: authorization === null ? {} : { Authorization: authorization },
    }),
    { keys: await issuerKeys(), self },
  );
}

function isIssuers(v: unknown): v is IssuerName[] {
  return (
    Array.isArray(v) &&
    v.every(
      (x) =>
        x === "auth" ||
        x === "repo" ||
        x === "api" ||
        x === "mcp" ||
        x === "web" ||
        x === "git" ||
        x === "engine",
    )
  );
}

/** A token of an agent since revoked, and what auth says to it. */
export const REVOKED_TOKEN = "ghp_of-a-revoked-agent";
export const REVOKED_MESSAGE = "This agent was revoked at 2026-12-15T22:40:04Z";

/** The fake auth's verify: S(mcp, verify) as the caller, the credential in the body. */
async function fakeVerify(
  s: Sent,
  accounts: readonly FakeAccount[],
): Promise<Answer> {
  if (s.method !== "POST" || s.path !== "/service/credentials/verify")
    return { status: 404, body: { message: "Not Found" } };
  try {
    requireService(await openAt(s.authorization, "auth"), {
      iss: ["mcp"],
      purpose: "verify",
    });
  } catch (error) {
    if (error instanceof HttpError)
      return {
        status: error.status,
        body: { type: error.type, message: error.message },
      };
    throw error;
  }
  const body = s.body;
  if (typeof body !== "object" || body === null)
    return { status: 400, body: { message: "no body" } };
  const credential: unknown = Reflect.get(body, "credential");
  const aud: unknown = Reflect.get(body, "aud");
  if (credential === REVOKED_TOKEN)
    return {
      status: 401,
      body: { type: "agent-revoked", message: REVOKED_MESSAGE },
    };
  const account = accounts.find((a) => a.token === credential);
  if (account === undefined || !isIssuers(aud))
    return {
      status: 401,
      body: { type: "bad_credentials", message: "Bad credentials" },
    };
  const verified: Verified = {
    seal: await sealFor(account.principal, aud),
    principal: {
      accountId: account.principal.id,
      login: account.principal.login,
      type: account.principal.kind === "agent" ? "Bot" : "User",
      ownerId: account.principal.owner,
    },
    kind: account.kind,
    limits: null,
    scopes: account.kind === "u" ? ["mcp"] : null,
    expiresAt: null,
    rate: null,
    viewer: null,
  };
  return { status: 200, body: verified };
}

/** The D1 session and statement shapes read.ts uses, from the one type fronts may import. */
type D1SessionLike = ReturnType<D1Like["withSession"]>;
type D1StatementLike = ReturnType<D1SessionLike["prepare"]>;

/** The fake directory's people, owned agents and repositories. */
const DIRECTORY = {
  accounts: [
    { id: 101, login: "mona", type: "User" },
    { id: 102, login: "hubot", type: "User" },
    { id: 103, login: "acme", type: "Organization" },
  ],
  agents: [
    { id: 2 ** 40 + 1, owner_id: 101, name: "scout" },
    { id: 2 ** 40 + 2, owner_id: 101, name: "lookout" },
  ],
  repos: [
    { id: 501, owner_id: 101, name: "kiosk" },
    { id: 502, owner_id: 102, name: "kiosk" },
  ] as { id: number; owner_id: number; name: string }[],
  // mona's private Project 1, linked to mona/kiosk; her closed 2 and her 3, public; hubot's private
  // 1, linked to hubot/kiosk.
  projects: [
    {
      id: 7,
      owner_id: 101,
      number: 1,
      title: "Launch",
      repo_id: 501,
      public: 0,
      closed: 0,
    },
    {
      id: 12,
      owner_id: 101,
      number: 2,
      title: "Zebra",
      repo_id: 501,
      public: 1,
      closed: 1,
    },
    {
      id: 13,
      owner_id: 101,
      number: 3,
      title: "Beta",
      repo_id: 501,
      public: 1,
      closed: 0,
    },
    {
      id: 14,
      owner_id: 102,
      number: 1,
      title: "Hubot's plans",
      repo_id: 502,
      public: 0,
      closed: 0,
    },
  ],
} as const;

/** A directory Project row, as project-reads.ts selects it. */
function projectRow(p: (typeof DIRECTORY.projects)[number]) {
  const o = DIRECTORY.accounts.find((a) => a.id === p.owner_id);
  return {
    id: p.id,
    owner_id: p.owner_id,
    login: o?.login ?? "",
    type: o?.type ?? "User",
    number: p.number,
    title: p.title,
    public: p.public,
    closed: p.closed,
    template: 0,
    folder: null,
    short_description: null,
    readme: null,
    items: 1,
    fields: 4,
    created_at: 1,
    updated_at: 1,
  };
}

/** The Projects as the lists read them (listedProjects). */
const LISTED_ROWS: readonly ListedRow[] = DIRECTORY.projects.map((p) => ({
  ...projectRow(p),
  repos: [p.repo_id],
}));

/** The row a directory query's statement answers, as its typed query says. */
type RowOf<F extends (...args: never[]) => Query<unknown[]>> =
  ReturnType<F> extends Query<(infer R)[]> ? R : never;

function accountRow(
  a: (typeof DIRECTORY.accounts)[number],
): RowOf<typeof accountsByIdsQuery> {
  return {
    id: a.id,
    login: a.login,
    type: a.type,
    created_at: 1,
    creator_id: null,
    revoked: 0,
    retired_at: null,
    login_v: 0,
  };
}

function agentRow(
  g: (typeof DIRECTORY.agents)[number],
): RowOf<typeof agentsByIdsQuery> {
  const owner = DIRECTORY.accounts.find((a) => a.id === g.owner_id);
  return {
    id: g.id,
    owner_id: g.owner_id,
    owner: owner?.login ?? "",
    owner_type: owner?.type ?? "User",
    name: g.name,
    retired_at: null,
    revoked: 0,
    created_at: 1,
    placeholder: 0,
  };
}

/** A repository's row as the directory's reads by id and by name answer it. */
function repoRow(
  r: (typeof DIRECTORY.repos)[number],
  owner: (typeof DIRECTORY.accounts)[number],
): RowOf<typeof reposByIdsQuery> {
  return {
    id: r.id,
    owner_id: r.owner_id,
    owner: owner.login,
    owner_type: owner.type,
    name: r.name,
    created_at: 1,
    login_v: 0,
    redirected: 0,
  };
}

function jsonParam(params: readonly unknown[]): unknown[] {
  const p = params[0];
  const v: unknown = typeof p === "string" ? JSON.parse(p) : [];
  return Array.isArray(v) ? v : [];
}

/**
 * The directory's reads, answered from DIRECTORY by which of read.ts's statements is asked: the
 * repository by name and by id, accounts and agents by login and by id. Anything else is a test's mistake.
 */
function directoryRows(
  sql: string,
  params: readonly unknown[],
  more: readonly (typeof DIRECTORY.repos)[number][] = [],
): unknown[] {
  const repos = [...DIRECTORY.repos, ...more];
  const lc = (x: unknown) => (typeof x === "string" ? x.toLowerCase() : "");
  if (sql.includes("repo_redirects")) {
    const [owner, , , name] = params;
    return repos.flatMap((r) => {
      const o = DIRECTORY.accounts.find((a) => a.id === r.owner_id);
      return o !== undefined && o.login === lc(owner) && r.name === lc(name)
        ? [repoRow(r, o) satisfies RowOf<typeof repoByNameQuery>]
        : [];
    });
  }
  if (sql.startsWith("WITH asked (lc)")) {
    const asked = jsonParam(params).map(lc);
    return DIRECTORY.accounts.flatMap((a) =>
      asked.includes(a.login)
        ? [
            {
              asked: a.login,
              ...accountRow(a),
            } satisfies RowOf<typeof accountsByLoginsQuery>,
          ]
        : [],
    );
  }
  if (sql.includes("FROM json_each(?) p")) {
    return jsonParam(params).flatMap((pair) => {
      if (!Array.isArray(pair)) return [];
      const owner: unknown = pair[0];
      const name: unknown = pair[1];
      return DIRECTORY.agents.flatMap((g) => {
        const row = agentRow(g);
        return row.owner === owner && g.name === name
          ? [
              {
                ...row,
                asked: row.owner + "/" + g.name,
              } satisfies RowOf<typeof agentsByLoginsQuery>,
            ]
          : [];
      });
    });
  }
  if (sql.includes("WHERE r.id IN (SELECT value FROM json_each(?))")) {
    const ids = jsonParam(params);
    return repos.flatMap((r) => {
      const o = DIRECTORY.accounts.find((a) => a.id === r.owner_id);
      return o !== undefined && ids.includes(r.id) ? [repoRow(r, o)] : [];
    });
  }
  if (sql.includes("FROM accounts a WHERE a.id IN")) {
    const ids = jsonParam(params);
    return DIRECTORY.accounts.filter((a) => ids.includes(a.id)).map(accountRow);
  }
  if (sql.includes("FROM agents g JOIN accounts a ON a.id = g.owner_id")) {
    const ids = jsonParam(params);
    return DIRECTORY.agents.filter((g) => ids.includes(g.id)).map(agentRow);
  }
  if (
    sql.includes("JOIN projects p ON p.owner_id = a.id WHERE a.login_lc = ?")
  ) {
    const [owner, number] = params;
    return DIRECTORY.projects.flatMap((p) => {
      const row = projectRow(p);
      return row.login === lc(owner) && p.number === number ? [row] : [];
    });
  }
  const listed = listedAnswer(sql, params, LISTED_ROWS);
  if (listed !== undefined) return listed;
  if (sql.includes("FROM projects p")) {
    const [key] = params;
    return DIRECTORY.projects.flatMap((p) =>
      (sql.includes("project_links") ? p.repo_id : p.owner_id) === key
        ? [projectRow(p)]
        : [],
    );
  }
  throw new Error("the fake directory doesn't answer: " + sql);
}

/** A D1 over directoryRows; each query or batch is one call in `sent`, to "directory". */
function fakeDirectory(
  sent: Sent[],
  more: readonly (typeof DIRECTORY.repos)[number][] = [],
): D1Like {
  // Each statement's rows, unrecorded, so a batch records itself once.
  const rowsOf = new Map<D1StatementLike, () => unknown[]>();
  const statement = (
    sql: string,
    params: readonly unknown[],
  ): D1StatementLike => {
    const st: D1StatementLike = {
      bind: (...values: unknown[]) => statement(sql, values),
      all<T>() {
        sent.push({
          to: "directory",
          name: "",
          method: "QUERY",
          path: sql,
          authorization: null,
          body: params,
        });
        // Rows are the statement's own shapes (read.ts types them by its Query<T>).
        return Promise.resolve({
          results: directoryRows(sql, params, more) as T[],
        });
      },
    };
    rowsOf.set(st, () => directoryRows(sql, params, more));
    return st;
  };
  const session: D1SessionLike = {
    prepare: (sql: string) => statement(sql, []),
    batch(statements: D1StatementLike[]) {
      sent.push({
        to: "directory",
        name: "",
        method: "BATCH",
        path: String(statements.length),
        authorization: null,
        body: null,
      });
      return Promise.resolve(
        statements.map((st) => ({
          results: rowsOf.get(st)?.() ?? [],
          meta: {},
        })),
      );
    },
    getBookmark: () => null,
  };
  return { withSession: () => session };
}

/** A world of fakes, and the bindings mcp's service is handed. */
interface FakeWorld {
  readonly bindings: Bindings;
  readonly accounts: Readonly<Record<AccountName, FakeAccount>>;
  readonly sent: Sent[];
  readonly anon: FakeLimiter;
  readonly credentials: FakeLimiter;
  /** Subrequests a tool makes: calls to auth's Account, to repo (the Repo, Inbox and reads), and directory reads, in order. */
  repoCalls(): readonly Sent[];
  /** The caller's calls to auth: verify, and a cached seal's rate charge at its Account. */
  authCalls(): readonly Sent[];
}

interface FakeOptions {
  /** Repositories the directory knows besides DIRECTORY's, such as a wiki. */
  readonly repos?: readonly (typeof DIRECTORY.repos)[number][] | undefined;
  /** The upload's tag and time, as a deploy binds them; unset as in tests and a local serve. */
  readonly version?:
    | { readonly tag: string; readonly timestamp: string }
    | undefined;
  /** What an Account's POST /rate/charge says: refused, by which limit, or not (null, the default). */
  readonly rateRefused?: RateState["refused"] | undefined;
  /** Whether the agent's grant changed since its seal was cached: the charge answers 401 grant-stale. */
  readonly grantMoved?: boolean | undefined;
  readonly inbox?: Responder | undefined;
  readonly reads?: Responder | undefined;
  readonly repo?: Responder | undefined;
  readonly tenant?: Responder | undefined;
  readonly project?: Responder | undefined;
  readonly account?: Responder | undefined;
  readonly anonAllow?: number | undefined;
  readonly credentialAllow?: number | undefined;
}

const NO_CONTENT: Answer = { status: 204, body: null };

/** The caller's rate charge at an Account, not a tool's call. */
const isCharge = (s: Sent): boolean =>
  s.to === "account" && s.method === "POST" && s.path === "/rate/charge";

/** An Account's POST /rate/charge answer: 4,999 of 5,000 left, or refused as `refused` says. */
function rateState(refused: RateState["refused"]): RateState {
  const reset = 1_700_003_600;
  const used = refused === "primary" ? 5000 : 1;
  const bucket = { limit: 5000, used, remaining: 5000 - used, reset };
  return {
    core: bucket,
    graphql: { limit: 5000, used: 0, remaining: 5000, reset },
    web: { limit: 2000, used: 0, remaining: 2000, reset },
    resource: "core",
    refused,
    retryAfter: refused === null ? 0 : 30,
  };
}

function fakeWorld(options: FakeOptions = {}): FakeWorld {
  const sent: Sent[] = [];
  const anon = new FakeLimiter(options.anonAllow);
  const credentials = new FakeLimiter(options.credentialAllow);
  const inbox = options.inbox ?? (() => NO_CONTENT);
  const reads =
    options.reads ??
    (() => ({
      status: 200,
      body: { repos: [], cursor: null } satisfies Reads.ReposAnswer,
    }));
  const repo = options.repo ?? (() => NO_CONTENT);
  const tenant = options.tenant ?? (() => NO_CONTENT);
  const project = options.project ?? (() => NO_CONTENT);
  const account = options.account ?? (() => NO_CONTENT);
  const accounts = newAccounts();
  const known = Object.values(accounts);
  return {
    accounts,
    bindings: {
      SessionDomain: env.SessionDomain,
      AuthService: fakeStub("auth", "", sent, (s) => fakeVerify(s, known)),
      AccountDomain: {
        getByName: (name: string) =>
          fakeStub("account", name, sent, (s) =>
            s.method === "POST" && s.path === "/rate/charge"
              ? options.grantMoved === true
                ? {
                    status: 401,
                    body: { type: "grant-stale", message: "stale" },
                  }
                : { status: 200, body: rateState(options.rateRefused ?? null) }
              : account(s),
          ),
      },
      RepoDomain: {
        getByName: (name: string) => fakeStub("repo", name, sent, repo),
      },
      TenantDomain: {
        getByName: (name: string) => fakeStub("tenant", name, sent, tenant),
      },
      InboxDomain: {
        getByName: (name: string) => fakeStub("inbox", name, sent, inbox),
      },
      ProjectDomain: {
        getByName: (name: string) => fakeStub("project", name, sent, project),
      },
      RepoService: fakeStub("reads", "", sent, reads),
      directory: fakeDirectory(sent, options.repos),
      AnonLimiter: anon,
      CredentialLimiter: credentials,
      // The fakes' one address limiter answers for both, as AnonLimiter alone did before.
      VerifyLimiter: anon,
      SERVICE_KEYS: env.SERVICE_KEYS,
      PRINCIPAL_PUBLIC_KEYS: env.PRINCIPAL_PUBLIC_KEYS,
      SERVICE_PUBLIC_KEYS: env.SERVICE_PUBLIC_KEYS,
      PUBLIC_ORIGIN: env.PUBLIC_ORIGIN,
      MCP_ORIGIN: env.MCP_ORIGIN,
      ...(options.version === undefined ? {} : { VERSION: options.version }),
    },
    sent,
    anon,
    credentials,
    repoCalls: () =>
      sent.filter(
        (s) =>
          (s.to === "account" && !isCharge(s)) ||
          s.to === "repo" ||
          s.to === "tenant" ||
          s.to === "inbox" ||
          s.to === "project" ||
          s.to === "reads" ||
          s.to === "directory",
      ),
    authCalls: () => sent.filter((s) => s.to === "auth" || isCharge(s)),
  };
}

/** The service claim a fake callee received, opened at `self`; its purpose and who it acts on. */
async function claimAt(
  s: Sent,
  self: IssuerName,
): Promise<{
  readonly iss: IssuerName;
  readonly purpose: string;
  readonly on: Principal;
}> {
  const opened = await openAt(s.authorization, self);
  if (opened === undefined || opened.claims.kind !== "service")
    throw new Error("not a service claim");
  const { acting } = opened.claims;
  if (
    acting.kind !== "on" ||
    !(
      acting.claims.kind === "user" ||
      acting.claims.kind === "agent" ||
      acting.claims.kind === "connector"
    )
  )
    throw new Error("not on a principal's seal");
  return { iss: opened.iss, purpose: opened.claims.purpose, on: acting.claims };
}

/** A seal's aud, opened at `self`; throws when it doesn't open there. */
async function sealOpensAt(seal: string, self: IssuerName): Promise<boolean> {
  try {
    await openClaims(seal, { keys: await issuerKeys(), self, now: Date.now() });
    return true;
  } catch {
    return false;
  }
}

export type { AccountName, Answer, FakeWorld, Responder, Sent };
export { newToken };
export {
  AGENT,
  DIRECTORY,
  FakeLimiter,
  NO_CONTENT,
  PERSON,
  claimAt,
  fakeWorld,
  sealFor,
  sealOpensAt,
};
