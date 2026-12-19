// Fakes of what api calls, for its unit suite: auth's service routes (verify, acceptance agents,
// sign-in links), repo's `POST /repos`, a Tenant's bulk grants, a Repo's ref log, the directory's
// D1 and the two limiters. Each records the calls it receives, so a test counts subrequests and reads
// what was sent. Every fake callee opens the claim it was sent with lib's committed test keys and
// refuses one its real route wouldn't take, so the claims api signs are the ones production carries.
import { env } from "cloudflare:workers";
import type * as Account from "@githost/auth/account";
import type * as Agents from "@githost/auth/agents";
import type * as Caps from "@githost/auth/caps";
import {
  CAP_NAMES,
  DEFAULTS as CAP_DEFAULTS,
  isCapName,
} from "@githost/auth/caps";
import type { Verified } from "@githost/auth/credential";
import type * as Plan from "@githost/auth/plan";
import type * as Service from "@githost/auth/service";
import { CREDENTIAL_FIXTURES } from "@githost/auth/fixtures/credential";
import { SESSION_FIXTURES } from "@githost/auth/fixtures/session";
import type * as Credential from "@githost/auth/credential";
import type { PitrAnswer } from "@githost/lib/pitr";
import type * as Rate from "@githost/lib/ratelimit";
import type { State as RateState } from "@githost/lib/ratelimit";
import type {
  D1Like,
  Query,
  accountsByIdsQuery,
  accountsByLoginsQuery,
  agentsByIdsQuery,
  agentsByLoginsQuery,
  inOwnTreeQuery,
  repoByNameQuery,
  repoTenantQuery,
  reposByIdsQuery,
} from "@githost/directory/read";
import {
  listedAnswer,
  type ListedRow,
} from "../../../packages/directory/test/fixtures/listed-fake.ts";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
  type Accept,
  type IssuerName,
  type OpenedClaims,
  type Principal,
} from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { HttpError } from "@githost/lib/http-error";
import type { read as codeRead } from "@githost/repo/code-client";
import type {
  CheckStarted,
  CheckState,
  CodeFailed,
  CodeReadRequest,
  ReclaimState,
  Refused,
} from "@githost/repo/packs";
import type * as Refs from "@githost/repo/refs";
import { COLLAB_FIXTURES } from "../../repo/test/fixtures/collab.ts";
import type * as Repo from "@githost/repo/repo";
import type * as Ci from "@githost/repo/ci";
import type { CheckPage, listArtifacts } from "@githost/repo/ci-client";
import type * as Protection from "@githost/repo/protection";
import type * as ExportClient from "@githost/repo/export-client";
import type * as Forks from "@githost/repo/forks";
import type * as ImportsClient from "@githost/repo/imports-client";
import type * as Reads from "@githost/repo/reads";
import type * as Commits from "@githost/repo/commits";
import type * as RecordPage from "@githost/repo/record";
import type * as Said from "@githost/repo/said";
import type * as Subscriptions from "@githost/repo/subscriptions";
import type * as Webhooks from "@githost/repo/webhooks";
import { REACTIONS } from "@githost/repo/issues";
import type * as Issues from "@githost/repo/issues";
import type * as Wiki from "@githost/repo/wiki";
import type * as Merge from "@githost/repo/merge";
import type * as MergeQueue from "@githost/repo/merge-queue";
import type * as Pulls from "@githost/repo/pulls";
import type * as PullsClient from "@githost/repo/pulls-client";
import type {
  Feed,
  Listing,
  Places,
  Reach,
  Status,
  Timeline,
  Views,
  teamGrantBySlug,
} from "@githost/repo/tenant";
import type * as Session from "@githost/auth/session";
import {
  TEST_PRINCIPAL_KEYS,
  TEST_PRINCIPAL_PUBLIC_KEYS,
  TEST_SERVICE_PUBLIC_KEYS,
  testServiceKeys,
} from "../../../packages/lib/test/fixtures/keys.ts";
import type { Bindings, Limiter } from "../src/cloudflare.ts";

/** One call a fake received. */
interface Sent {
  /** Which fake: "auth", "repo-service", "tenant", "repo", "directory". */
  readonly to: string;
  /** The object's name ("" for a service binding or D1). */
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
  /** A raw text answer in place of JSON, with its Content-Length (a streamed read's). */
  readonly text?: string | undefined;
  /** Headers besides the body's own (a redirect's Location, a Retry-After). */
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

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

function respond(answer: Answer): Response {
  if (answer.text !== undefined)
    return new Response(answer.text, {
      status: answer.status,
      headers: {
        "Content-Type": "text/plain",
        "Content-Length": String(new TextEncoder().encode(answer.text).length),
        ...answer.headers,
      },
    });
  return new Response(
    answer.body === null ? null : JSON.stringify(answer.body),
    {
      status: answer.status,
      headers: { "Content-Type": "application/json", ...answer.headers },
    },
  );
}

/** A stub answering through `responder`, recording into `sent`. */
function fakeStub(
  to: string,
  name: string,
  sent: Sent[],
  responder: (s: Sent) => Answer | Promise<Answer>,
): { fetch(input: string, init?: FakeInit): Promise<Response> } {
  return {
    async fetch(input: string, init?: FakeInit): Promise<Response> {
      const url = new URL(input);
      const text = typeof init?.body === "string" ? init.body : null;
      const s: Sent = {
        to,
        name,
        method: init?.method ?? "GET",
        path: url.pathname + url.search,
        authorization: headerOf(init?.headers, "Authorization"),
        body: text === null ? null : JSON.parse(text),
      };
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

async function issuerKeys() {
  return await importIssuerKeys(
    TEST_PRINCIPAL_PUBLIC_KEYS,
    TEST_SERVICE_PUBLIC_KEYS,
  );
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

/** The call's claims, when they're `accept` at `self`; else the refusal its route would answer. */
async function claimsOr(
  s: Sent,
  self: IssuerName,
  accept: Accept,
): Promise<OpenedClaims | Answer> {
  try {
    const opened = await openAt(s.authorization, self);
    requireService(opened, accept);
    if (opened === undefined) throw new Error("unreachable: required");
    return opened;
  } catch (error) {
    if (error instanceof HttpError)
      return {
        status: error.status,
        body: { type: error.type, message: error.message },
      };
    throw error;
  }
}

const isAnswer = (v: OpenedClaims | Answer): v is Answer => "status" in v;

/** Whether a service claim acts for no one. */
function actsAnonymously(opened: OpenedClaims): boolean {
  return (
    opened.claims.kind === "service" &&
    opened.claims.acting.kind === "anonymous"
  );
}

const ACCEPTANCE: Accept = { iss: ["api"], purpose: "acceptance" };
const CREATE: Accept = { iss: ["api"], purpose: "create" };
const IMPORTS: Accept = { iss: ["api"], purpose: "imports" };
const EXPORT: Accept = { iss: ["api"], purpose: "export" };
/** A site administrator's export and restore, as RepoService takes it beside EXPORT. */
const EXPORT_ADMIN: Accept = { iss: ["api"], purpose: "admin" };

/** RepoService's export claims: S(api, export) on a seal, or S(api, admin) for an administrator. */
async function exportClaimsOr(s: Sent): Promise<OpenedClaims | Answer> {
  const asAdmin = await claimsOr(s, "repo", EXPORT_ADMIN);
  return isAnswer(asAdmin) ? await claimsOr(s, "repo", EXPORT) : asAdmin;
}

// ---- the accounts ----

/** A site administrator (101), a person who isn't one (102), and an agent of the administrator. */
const ADMIN: Principal = {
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
const PERSON: Principal = { ...ADMIN, id: 102, login: "hubot" };
const AGENT: Principal = {
  kind: "agent",
  id: 2 ** 40 + 1025,
  login: "mona/scout",
  owner: 101,
  chain: [101],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: 0,
};

/** A backup job's token (program#375), as a seal carries it. */
const BACKUP_TOKEN = {
  token: {
    id: "t-backup",
    scopes: { instance_export: "read" },
    repos: [],
    refs: null,
    paths: null,
    expiresAt: Date.now() + 86_400_000,
    agentsOrg: null,
  },
  credential: {
    kind: "token",
    id: "t-backup",
    expiresAt: Date.now() + 86_400_000,
    madeSignedIn: true,
  },
} as const satisfies Pick<Principal, "token" | "credential">;

/** The site administrators auth's fake knows. */
const SITE_ADMINS: ReadonlySet<number> = new Set([101]);

/** A token in auth's format: kind letter, 43 random characters, version, account id. */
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

interface FakeAccount {
  readonly token: string;
  readonly principal: Principal;
  readonly kind: Verified["kind"];
}

type AccountName =
  | "admin"
  | "person"
  | "agent"
  | "connector"
  | "narrow"
  | "wide"
  | "manager"
  | "backup"
  | "lapsed";

/** Each world's accounts, with fresh tokens: the seal cache is per isolate, shared by tests. */
function newAccounts(): Readonly<Record<AccountName, FakeAccount>> {
  return {
    admin: { token: newToken("p", 101), principal: ADMIN, kind: "p" },
    person: { token: newToken("p", 102), principal: PERSON, kind: "p" },
    agent: { token: newToken("a", AGENT.id), principal: AGENT, kind: "a" },
    connector: {
      token: newToken("u", 101),
      principal: { ...ADMIN, kind: "connector" },
      kind: "u",
    },
    // hubot's fine-grained tokens: one repository and issues, and every repository with
    // administration: write.
    narrow: {
      token: newToken("p", 102) + "n",
      principal: {
        ...PERSON,
        token: {
          id: "t-narrow",
          scopes: { issues: "write" },
          repos: [501],
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
      kind: "p",
    },
    wide: {
      token: newToken("p", 102) + "w",
      principal: {
        ...PERSON,
        token: {
          id: "t-wide",
          scopes: { administration: "write", contents: "write" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
      kind: "p",
    },
    // mona's backup token (program#375): instance_export alone, no repositories, made signed in.
    backup: {
      token: newToken("p", 101) + "b",
      principal: { ...ADMIN, ...BACKUP_TOKEN },
      kind: "p",
    },
    // The same made by hubot, who isn't a site administrator: auth's maker check would refuse it.
    lapsed: {
      token: newToken("p", 102) + "b",
      principal: { ...PERSON, ...BACKUP_TOKEN },
      kind: "p",
    },
    // hubot's that manages an organization's agents; auth says whose (the fakes don't).
    manager: {
      token: newToken("p", 102) + "m",
      principal: {
        ...PERSON,
        token: {
          id: "t-manager",
          scopes: { issues: "write" },
          repos: [501],
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: 1,
        },
      },
      kind: "p",
    },
  };
}

let sealsSigned = 0;

/** A job's token, as repo mints it: job 2 of run 1 of repository 501. */
async function jobSeal(): Promise<string> {
  const key = await importSigningKey(testServiceKeys("repo"), {
    iss: "repo",
    ring: "service",
  });
  return await signClaims(key, {
    sub: {
      kind: "job",
      repoId: 501,
      run: 1,
      job: 2,
      attempt: 1,
      perms: { issues: "write", contents: "write" },
    },
    aud: ["api", "repo"],
    exp: Date.now() + 60_000,
    rid: "test-" + String(++sealsSigned),
  });
}

/** A running job's report claims, as the engine mints them for its machine's calls. */
async function reportSeal(repoId: number, job: number): Promise<string> {
  const key = await importSigningKey(testServiceKeys("engine"), {
    iss: "engine",
    ring: "service",
  });
  return await signClaims(key, {
    sub: { kind: "report", repoId, job },
    aud: ["api", "repo"],
    exp: Date.now() + 60_000,
    rid: "test-" + String(++sealsSigned),
  });
}

/** The engine's claim for one of its containers' agents, or another issuer's or purpose's like it. */
async function keyUseSeal(
  agentId: number,
  {
    iss = "engine",
    purpose = "key",
  }: { iss?: IssuerName; purpose?: string } = {},
): Promise<string> {
  const key = await importSigningKey(testServiceKeys(iss), {
    iss,
    ring: "service",
  });
  return await signClaims(key, {
    sub: { kind: "service", purpose, for: agentId },
    aud: ["api", "repo"],
    exp: Date.now() + 60_000,
    rid: "test-" + String(++sealsSigned),
  });
}

/** The engine's claim for a CI job's container, which names no agent. */
async function jobKeySeal(): Promise<string> {
  const key = await importSigningKey(testServiceKeys("engine"), {
    iss: "engine",
    ring: "service",
  });
  return await signClaims(key, {
    sub: { kind: "service", purpose: "job-key", anonymous: true },
    aud: ["api", "repo"],
    exp: Date.now() + 60_000,
    rid: "test-" + String(++sealsSigned),
  });
}

/**
 * The engine's claim for the instance's scheduled backup, as its egress puts it on each of the
 * backup Container's requests (api's admin/instance-export.ts); or another issuer's, purpose's or
 * acting's like it, or one already expired.
 */
async function instanceExportSeal({
  iss = "engine",
  purpose = "instance-export",
  forId,
  exp = Date.now() + 60_000,
}: {
  iss?: IssuerName;
  purpose?: string;
  forId?: number;
  exp?: number;
} = {}): Promise<string> {
  const key = await importSigningKey(testServiceKeys(iss), {
    iss,
    ring: "service",
  });
  return await signClaims(key, {
    sub:
      forId === undefined
        ? { kind: "service", purpose, anonymous: true }
        : { kind: "service", purpose, for: forId },
    aud: ["api"],
    exp,
    rid: "test-" + String(++sealsSigned),
  });
}

/** The engine's claim for a repository's mirror's key door, which names nobody. */
async function mirrorKeySeal(): Promise<string> {
  const key = await importSigningKey(testServiceKeys("engine"), {
    iss: "engine",
    ring: "service",
  });
  return await signClaims(key, {
    sub: { kind: "service", purpose: "mirror-key", anonymous: true },
    aud: ["api", "repo"],
    exp: Date.now() + 60_000,
    rid: "test-" + String(++sealsSigned),
  });
}

/** A principal seal as auth signs it, for `aud`. */
async function sealFor(
  principal: Principal,
  aud: readonly IssuerName[],
): Promise<string> {
  const key = await importSigningKey(TEST_PRINCIPAL_KEYS, {
    iss: "auth",
    ring: "principal",
  });
  return await signClaims(key, {
    sub: principal,
    aud,
    exp: Date.now() + 60_000,
    rid: "test-" + String(++sealsSigned),
  });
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

/** A body's string field, or "" for anything else. */
const textOf = (v: unknown): string => (typeof v === "string" ? v : "");

const field = (body: unknown, name: string): unknown =>
  typeof body === "object" && body !== null
    ? Reflect.get(body, name)
    : undefined;

/** A token of an agent since revoked, and what auth says to it. */
export const REVOKED_TOKEN = "ghp_of-a-revoked-agent";
export const REVOKED_MESSAGE = "This agent was revoked at 2026-12-15T22:40:04Z";

/** auth's `POST /service/credentials/verify`: S(api, verify), the credential in the body. */
async function fakeVerify(
  s: Sent,
  accounts: readonly FakeAccount[],
): Promise<Answer> {
  const opened = await claimsOr(s, "auth", { iss: ["api"], purpose: "verify" });
  if (isAnswer(opened)) return opened;
  const credential = field(s.body, "credential");
  const aud = field(s.body, "aud");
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
    rate: rateState(null, resourceOf(s.body)),
    viewer: null,
  };
  return { status: 200, body: verified };
}

/** The bucket a verify or charge was asked to charge (its meter's resource). */
function resourceOf(body: unknown): RateState["resource"] {
  const r = field(field(body, "meter"), "resource");
  return r === "graphql" || r === "web" ? r : "core";
}

/** PUT /rate's caps, as auth sets them: each a number or null, the whole null to clear. */
function rateCaps(caps: unknown): Rate.Caps | null {
  if (typeof caps !== "object" || caps === null) return null;
  const cap = (name: string): number | null => {
    const v = field(caps, name);
    return typeof v === "number" ? v : null;
  };
  return {
    core: cap("core"),
    graphql: cap("graphql"),
    writesPerMinute: cap("writesPerMinute"),
    writesPerHour: cap("writesPerHour"),
  };
}

/** An account's buckets after a charge: 4,999 of 5,000 left, or refused as `refused` says. */
function rateState(
  refused: RateState["refused"],
  resource: RateState["resource"] = "core",
  cost = 1,
): RateState {
  const reset = 1_700_003_600;
  const used = refused === "primary" ? 5000 : cost;
  const bucket = { limit: 5000, used, remaining: 5000 - used, reset };
  return {
    core: bucket,
    graphql: { limit: 5000, used: 0, remaining: 5000, reset },
    web: { limit: 2000, used: 0, remaining: 2000, reset },
    resource,
    refused,
    retryAfter: refused === null ? 0 : 30,
  };
}

/** auth's Account `POST /rate/charge`: S(api, rate) on the account's seal, its state as `refused` says. */
async function fakeRateCharge(
  s: Sent,
  refused: RateState["refused"],
  revoked = false,
): Promise<Answer> {
  const opened = await claimsOr(s, "auth", { iss: ["api"], purpose: "rate" });
  if (isAnswer(opened)) return opened;
  if (field(field(s.body, "meter"), "resource") === undefined)
    return { status: 400, body: { message: "no meter" } };
  const credential = field(s.body, "credential");
  if (typeof credential !== "string" || !/^[0-9a-f]{64}$/.test(credential))
    return { status: 422, body: { message: "credential" } };
  if (revoked)
    return {
      status: 401,
      body: { type: "bad_credentials", message: "Bad credentials" },
    };
  const cost = field(field(s.body, "meter"), "cost");
  return {
    status: 200,
    body: rateState(
      refused,
      resourceOf(s.body),
      typeof cost === "number" ? cost : 1,
    ),
  };
}

/** auth's Account `POST /rate/late`: S(api, rate) for this account, who and what it charges. */
async function fakeRateLate(s: Sent): Promise<Answer> {
  const opened = await claimsOr(s, "auth", { iss: ["api"], purpose: "rate" });
  if (isAnswer(opened)) return opened;
  const acting = opened.claims.kind === "service" ? opened.claims.acting : null;
  if (acting?.kind !== "for" || "a" + String(acting.id) !== s.name)
    return { status: 403, body: { type: "forbidden", message: "not for" } };
  return { status: 204, body: undefined };
}

/** Acceptance agents auth's fake has made, by name, lowercased: a taken name is 409. */
const TAKEN_AGENT = "taken";

/** auth's `POST /service/acceptance/agents`: S(api, acceptance), acting for no one. */
async function fakeAcceptanceAgent(s: Sent): Promise<Answer> {
  const opened = await claimsOr(s, "auth", ACCEPTANCE);
  if (isAnswer(opened)) return opened;
  if (!actsAnonymously(opened))
    return { status: 403, body: { message: "not anonymous" } };
  const name = field(s.body, "name");
  if (typeof name !== "string")
    return { status: 422, body: { type: "invalid", message: "name" } };
  if (name.toLowerCase() === TAKEN_AGENT)
    return {
      status: 409,
      body: { type: "already_exists", message: "agent exists" },
    };
  return {
    status: 201,
    body: {
      name,
      accountId: 2 ** 40 + 7,
      token: newToken("a", 2 ** 40 + 7),
    } satisfies Service.AcceptanceAgent,
  };
}

/** auth's `/service/signin/links`: S(api, admin): a link is made `on` the administrator's seal, revoked `for` them. */
async function fakeSignInLinks(s: Sent): Promise<Answer> {
  const opened = await claimsOr(s, "auth", { iss: ["api"], purpose: "admin" });
  if (isAnswer(opened)) return opened;
  const acting = opened.claims.kind === "service" ? opened.claims.acting : null;
  const by =
    acting?.kind === "on" && s.method === "POST" && "id" in acting.claims
      ? acting.claims.id
      : acting?.kind === "for" && s.method !== "POST"
        ? acting.id
        : undefined;
  if (by === undefined) return { status: 403, body: { message: "Forbidden" } };
  if (!SITE_ADMINS.has(by))
    return {
      status: 403,
      body: { message: "Must be a site administrator" },
    };
  if (s.method === "POST") {
    const login = field(s.body, "login");
    if (login === "nobody")
      return {
        status: 404,
        body: {
          type: "not-found",
          message: "No person signs in here as nobody",
        },
      };
    return {
      status: 201,
      body: {
        login: String(login),
        url: "http://localhost:7800/signin/link?code=c0de",
        expiresAt: "2026-12-15T00:00:00.000Z",
      } satisfies Service.SignInLink,
    };
  }
  if (s.path === "/service/signin/links/nobody")
    return {
      status: 404,
      body: { type: "not-found", message: "No sign-in link for nobody" },
    };
  return { status: 204, body: null };
}

/** auth's `/service/signin/{settings,instance,invites}`: an administrator's, as auth answers them. */
async function fakeSignInSettings(s: Sent): Promise<Answer> {
  const opened = await claimsOr(s, "auth", { iss: ["api"], purpose: "admin" });
  if (isAnswer(opened)) return opened;
  const acting = opened.claims.kind === "service" ? opened.claims.acting : null;
  if (acting?.kind !== "for" || !SITE_ADMINS.has(acting.id))
    return { status: 403, body: { message: "Must be a site administrator" } };
  if (s.method === "GET")
    return {
      status: 200,
      body: {
        name: "githost",
        join: "invite",
        domains: [],
        verifiedEmail: true,
        claimed: null,
        invites: [
          {
            email: "used@example.com",
            invitedBy: acting.id,
            createdAt: 1,
            usedBy: 999_999,
            usedAt: 2,
          },
        ],
        providers: [],
      } satisfies Service.SignInSettings,
    };
  if (s.path === "/service/signin/invites") {
    const restored = field(s.body, "restored");
    return {
      status: 201,
      body: {
        email: field(s.body, "email"),
        ...(typeof restored === "object" && restored !== null
          ? restored
          : { invitedBy: acting.id, createdAt: 3, usedBy: null, usedAt: null }),
      },
    };
  }
  return { status: 200, body: s.body };
}

/**
 * auth's `POST /service/signin/accounts/:login/identities`: an administrator's; `nobody` is no
 * person (404), subject `taken` another account's (409), subject `again` already theirs (200).
 */
async function fakeIdentityRestore(s: Sent): Promise<Answer> {
  const opened = await claimsOr(s, "auth", { iss: ["api"], purpose: "admin" });
  if (isAnswer(opened)) return opened;
  const acting = opened.claims.kind === "service" ? opened.claims.acting : null;
  if (acting?.kind !== "for" || !SITE_ADMINS.has(acting.id))
    return { status: 403, body: { message: "Must be a site administrator" } };
  if (s.path === "/service/signin/accounts/nobody/identities")
    return {
      status: 404,
      body: { type: "not-found", message: "No person signs in here as nobody" },
    };
  const subject = field(s.body, "subject");
  if (subject === "taken")
    return {
      status: 409,
      body: {
        type: "linked_other",
        message: "That identity signs in as another account here",
      },
    };
  const again = subject === "again";
  const provider = field(s.body, "provider");
  return {
    status: again ? 200 : 201,
    body: {
      provider:
        provider === "google" || provider === "oidc" ? provider : "github",
      subject: String(subject),
      status: again ? "already" : "linked",
    } satisfies Service.IdentityRestored,
  };
}

/** auth's `/service/site-admin`: S(api, admin) acting `for` the caller; 204 for a site administrator. */
async function fakeSiteAdmin(s: Sent): Promise<Answer> {
  const opened = await claimsOr(s, "auth", { iss: ["api"], purpose: "admin" });
  if (isAnswer(opened)) return opened;
  const acting = opened.claims.kind === "service" ? opened.claims.acting : null;
  if (acting?.kind !== "for" || !SITE_ADMINS.has(acting.id))
    return { status: 403, body: { message: "Must be a site administrator" } };
  return { status: 204, body: null };
}

/** auth's service routes api calls. */
async function fakeAuth(
  s: Sent,
  accounts: readonly FakeAccount[],
): Promise<Answer> {
  if (s.method === "POST" && s.path === "/service/credentials/verify")
    return await fakeVerify(s, accounts);
  if (s.method === "POST" && s.path === "/service/acceptance/agents")
    return await fakeAcceptanceAgent(s);
  if (s.path.startsWith("/service/signin/links"))
    return await fakeSignInLinks(s);
  if (
    s.method === "GET" &&
    s.path === "/service/signin/accounts/mona/identities"
  )
    return {
      status: 200,
      body: {
        identities: [
          {
            provider: "github",
            issuer: "https://github.com",
            subject: "583231",
            email: null,
            createdAt: 1,
            lastUsedAt: 2,
          },
        ],
      } satisfies Service.IdentityList,
    };
  if (s.method === "GET" && s.path === "/service/signin/info") {
    const opened = await claimsOr(s, "auth", {
      iss: ["web", "api"],
      purpose: "sign-in",
    });
    if (isAnswer(opened)) return opened;
    return { status: 200, body: SIGN_IN_INFO };
  }
  if (
    s.path === "/service/signin/settings" ||
    s.path === "/service/signin/instance" ||
    s.path === "/service/signin/invites"
  )
    return await fakeSignInSettings(s);
  if (s.method === "GET" && s.path === "/service/site-admin")
    return await fakeSiteAdmin(s);
  if (
    s.method === "POST" &&
    /^\/service\/signin\/accounts\/[^/]+\/identities$/.test(s.path)
  )
    return await fakeIdentityRestore(s);
  if (s.method === "POST" && s.path === "/service/accounts") {
    const opened = await claimsOr(s, "auth", {
      iss: ["api"],
      purpose: "create",
    });
    if (isAnswer(opened)) return opened;
    if (field(s.body, "login") === "taken")
      return {
        status: 422,
        body: { type: "already_exists", message: "Login is taken" },
      };
    return {
      status: 201,
      body: {
        accountId: MADE_ACCOUNT_ID,
        login: String(field(s.body, "login")),
      } satisfies Service.AccountCreated,
    };
  }
  return { status: 404, body: { message: "Not Found" } };
}

/** What auth's fake answers for GET /service/signin/info: the instance as anyone sees it. */
const SIGN_IN_INFO = {
  name: "Acme",
  join: "invite",
  providers: [{ id: "github", name: "GitHub" }],
  claimOpen: false,
  plans: null,
  billing: false,
} satisfies Service.SignInInfo;

/** The account auth's fake makes. */
const MADE_ACCOUNT_ID = 701;

/** An agent as the Account fake knows it: `name` under `owner`. */
const agentKey = (
  owner: string,
  ownerId: number,
  name: string,
): Agents.Key => ({
  accountId: 2 ** 40 + 77,
  ownerId,
  name,
  login: owner + "/" + name,
  revoked: false,
});

/**
 * An Account object, on whatever seal it's given: `POST /agents` makes the agent, `GET
 * /agents/:name` names it, and the agent's own `POST /revoke` and `POST /restore`.
 */
/**
 * A Domain's point-in-time recovery: `POST /pitr` answers a bookmark and its undo, or 422 for a
 * moment the storage refuses (the bookmark "gone"); `POST /pitr/restart` always fails, as the
 * object's session ends. Undefined for any other route.
 */
function fakePitr(s: Sent): Answer | undefined {
  if (s.method !== "POST") return undefined;
  if (s.path === "/pitr/restart")
    return { status: 500, body: { message: "the session ended" } };
  if (s.path !== "/pitr") return undefined;
  if (field(s.body, "bookmark") === "gone")
    return {
      status: 422,
      body: {
        type: "pitr-refused",
        message: "point-in-time recovery refused: no such bookmark",
      },
    };
  const at = field(s.body, "at");
  return {
    status: 200,
    body: {
      bookmark: typeof at === "number" ? "at-" + String(at) : "b",
      undo: "undo-b",
    } satisfies PitrAnswer,
  };
}

/** An administrator's reads of an account (B-17..B-20): mona (101) and her agent scout. */
function fakeAdminAccount(s: Sent): Answer | undefined {
  const id = Number(s.name.replace(/^\D+/, ""));
  const agent = id === SCOUT_ID;
  const account: Account.Val = agent
    ? {
        accountId: id,
        login: "mona/scout",
        type: "Bot",
        ownerId: 101,
        name: "Scout",
        bio: "",
        siteAdmin: false,
        createdAt: 5,
        revokedAt: null,
        retiredAt: null,
        placeholder: false,
      }
    : {
        accountId: 101,
        login: "mona",
        type: "User",
        ownerId: null,
        name: "Mona",
        bio: "octo",
        siteAdmin: true,
        createdAt: 1,
        revokedAt: null,
        retiredAt: null,
        placeholder: false,
      };
  // GET /whoami: the account as GET / gives it, and an agent's current session (s-1).
  if (s.method === "GET" && s.path === "/whoami")
    return {
      status: 200,
      body: {
        account,
        session: agent ? { ...SESSION_FIXTURES.start.answer, id: "s-1" } : null,
        budget: null,
        grant: null,
      } satisfies Account.WhoAmI,
    };
  if (s.method === "GET" && s.path === "/")
    return { status: 200, body: account satisfies Account.View };
  if (s.method === "GET" && s.path === "/rate")
    return {
      status: 200,
      body: {
        caps: {
          core: 9000,
          graphql: null,
          writesPerMinute: null,
          writesPerHour: null,
        },
        state: rateState(null),
      } satisfies Rate.View,
    };
  if (s.method === "PUT" && s.path === "/rate")
    return {
      status: 200,
      body: { caps: rateCaps(field(s.body, "caps")), state: rateState(null) },
    };
  if (s.method === "GET" && s.path === "/caps")
    return { status: 200, body: capsView({}) };
  if (s.method === "PUT" && s.path === "/caps") {
    const caps = field(s.body, "caps");
    const set: Partial<Record<Caps.Name, number | null>> = {};
    const given: [string, unknown][] =
      typeof caps === "object" && caps !== null ? Object.entries(caps) : [];
    for (const [k, v] of given)
      if (isCapName(k) && (typeof v === "number" || v === null)) set[k] = v;
    const reason = field(s.body, "reason");
    return {
      status: 200,
      body: capsView(set, typeof reason === "string" ? reason : null),
    };
  }
  if (s.method === "GET" && s.path === "/tree")
    return {
      status: 200,
      body: {
        accountId: id,
        creatorId: 101,
        chain: [101],
        ownerId: 101,
        retired: null,
        cascade: null,
        stopped: null,
      } satisfies Agents.Tree,
    };
  if (s.method === "GET" && s.path === "/grant")
    return {
      status: 200,
      body: {
        grant: {
          scopes: { contents: "write" },
          repos: [501, 777],
          refs: null,
          paths: null,
          expiresAt: null,
          makesRepos: false,
        },
        version: 3,
        covers: {
          scopes: { contents: "write" },
          repos: [501, 777],
          refs: null,
          paths: null,
          expiresAt: null,
          makesRepos: false,
        },
        // mona (101) chose it narrower than it holds, on one repository and a time limit.
        chosen: {
          by: 101,
          at: Date.UTC(2026, 11, 16, 9),
          grant: {
            scopes: { contents: "read" },
            repos: [501],
            refs: null,
            paths: null,
            expiresAt: Date.UTC(2027, 0, 1),
            makesRepos: false,
          },
        },
      } satisfies Agents.GrantAnswer,
    };
  if (s.method === "GET" && s.path === "/plan/usage")
    return {
      status: 200,
      body: {
        // mona's (101): an agent's usage is its payer's, so it answers as hers.
        accountId: 101,
        plan: { name: "team", label: "Team", description: null, price: null },
        period: "2026-12",
        periodStart: Date.UTC(2026, 11, 1),
        periodEnd: Date.UTC(2027, 0, 1),
        ciMinutes: { used: 12, included: 3000, refusedAt: null },
        storage: { bytes: 1024, included: null, refusedAt: null },
        repositories: { included: null },
        agents: { count: 1, included: 10 },
        warnings: [],
        engineMinutes: null,
        assignment: {
          plan: "team",
          source: "stripe",
          reason: "bought",
          changedAt: 0,
        },
      } satisfies Plan.Usage,
    };
  if (s.method === "PUT" && s.path === "/plan")
    return { status: 200, body: { plan: field(s.body, "plan") } };
  return undefined;
}

/** auth's GET /caps answer, the caps in `set` changed by the world's administrator. */
function capsView(
  set: Partial<Readonly<Record<Caps.Name, number | null>>>,
  reason: string | null = null,
): Caps.View {
  const changes: Caps.Change[] = CAP_NAMES.flatMap((name) => {
    const cap = set[name];
    return cap === undefined
      ? []
      : [
          {
            name,
            cap,
            byId: 103,
            byLogin: "ada",
            reason,
            at: Date.UTC(2026, 11, 15),
          },
        ];
  });
  const entry = (name: Caps.Name): Caps.Entry => ({
    cap: set[name] ?? CAP_DEFAULTS[name],
    default: CAP_DEFAULTS[name],
    changed: changes.find((c) => c.name === name) ?? null,
  });
  return {
    caps: {
      organizations: entry("organizations"),
      agents: entry("agents"),
      tokens: entry("tokens"),
      runners: entry("runners"),
      repositories: entry("repositories"),
      requests: entry("requests"),
    },
    changes,
  };
}

/**
 * auth's refusal of a full token asked at another account's object (credential-domain.ts
 * postTokens): only the account itself makes one, whoever else may make its fine-grained ones.
 */
async function fullTokenRefused(s: Sent): Promise<Answer | undefined> {
  if (s.method !== "POST" || s.path !== "/tokens") return undefined;
  if (field(s.body, "full") !== true) return undefined;
  const claims = (await openAt(s.authorization, "auth"))?.claims;
  if (
    claims !== undefined &&
    "id" in claims &&
    s.name === "a" + String(claims.id)
  )
    return undefined;
  return {
    status: 403,
    body: {
      type: "forbidden",
      message:
        "Only the account itself makes or rotates a full-access token: make a fine-grained one",
    },
  };
}

function fakeAccount(s: Sent): Answer {
  const pitr = fakePitr(s);
  if (pitr !== undefined) return pitr;
  const admin = fakeAdminAccount(s);
  if (admin !== undefined) return admin;
  // A backup token's export, recorded (credential-domain.ts postTokenExported).
  if (s.method === "POST" && /^\/tokens\/[^/]+\/exported$/.test(s.path))
    return { status: 204, body: undefined };
  const token: Credential.TokenCreated = {
    token: "ghp_agentnew",
    view: { ...TOKEN_VIEW, expiresAt: 2_000_000_000_000 },
  };
  if (s.method === "POST" && s.path === "/agents")
    return {
      status: 201,
      body: {
        agent: agentKey("owner", 0, String(field(s.body, "name"))),
        chain: [101],
        token,
      } satisfies Agents.Created,
    };
  // The owner's agents, a page by name: scout, made by its owner (an agent asks by creator).
  if (s.method === "GET" && s.path.startsWith("/agents?"))
    return {
      status: 200,
      body: {
        agents: [
          {
            key: agentKey("mona", 101, "scout"),
            displayName: "Scout",
            createdAt: Date.UTC(2026, 11, 1),
            creatorId: 101,
            creatorLeft: false,
            session: { state: "none", since: null, session: null },
            usage: null,
            budget: null,
            goal: null,
            stop: null,
            changedAt: 0,
            readyForYou: false,
            path: "",
            depth: 0,
            created: 0,
          },
        ],
        next: null,
        total: 1,
      } satisfies Agents.Page,
    };
  const m = /^\/agents\/([^/]+)$/.exec(s.path);
  if (s.method === "GET" && m?.[1] !== undefined)
    return { status: 200, body: agentKey("acceptance", 1, m[1]) };
  // The account itself, changed: a profile, and a site administrator's flag.
  if ((s.method === "PATCH" && s.path === "/") || s.path === "/site-admin")
    return {
      status: 200,
      body: {
        accountId: 101,
        login: "mona",
        type: "User",
        ownerId: null,
        name: textOf(field(s.body, "name")),
        bio: textOf(field(s.body, "bio")),
        siteAdmin: field(s.body, "siteAdmin") === true,
        createdAt: 0,
        revokedAt: null,
        retiredAt: null,
        placeholder: false,
      } satisfies Account.Val,
    };
  if (s.method === "POST" && s.path === "/tokens/full")
    return {
      status: 201,
      body: {
        token: "ghp_impersonated1",
        view: {
          ...TOKEN_VIEW,
          accountId: 0,
          tokenId: "t1",
          name: String(field(s.body, "name")),
          full: true,
          createdAt: 1_700_000_000_000,
          expiresAt: 1_707_776_000_000,
        },
      } satisfies Credential.TokenCreated,
    };
  if (s.method === "POST" && s.path === "/tokens")
    return {
      status: 201,
      body: {
        token: "ghp_impersonated1",
        view: {
          ...TOKEN_VIEW,
          accountId: 0,
          tokenId: "t1",
          name: String(field(s.body, "name")),
          full: true,
          createdAt: 1_700_000_000_000,
        },
      } satisfies Credential.TokenCreated,
    };
  // A restored agent's grant, set once by a site administrator: agent 2^40+2 has one set already.
  if (s.method === "PUT" && s.path === "/grant") {
    if (s.name === "a" + String(2 ** 40 + 2))
      return {
        status: 409,
        body: {
          type: "grant-set",
          message: "This agent's grant is set; its owner changes it",
        },
      };
    return {
      status: 200,
      body: { version: 1, grant: grantOf(field(s.body, "grant")) },
    };
  }
  // A site administrator's agent rebuilt from a backup, at its owner (S(api, admin) in tests'
  // claims): `taken` is a name held; the report says what the body asked.
  if (s.method === "POST" && s.path === "/agents/restore") {
    const name = String(field(s.body, "name"));
    if (name === "taken")
      return {
        status: 422,
        body: { type: "already_exists", message: "taken already exists" },
      };
    const grant = field(s.body, "grant");
    return {
      status: 201,
      body: {
        agent: agentKey("mona", 101, name),
        token: field(s.body, "token") === true ? token : null,
        report: {
          creator: field(s.body, "creator") === null ? "none" : "ok",
          grant: grant === "pending" || grant === "empty" ? grant : "none",
        },
      } satisfies Agents.Rebuilt,
    };
  }
  if (s.method === "POST" && s.path === "/revoke")
    return {
      status: 200,
      body: {
        accountId: Number(s.name.replace(/^\D+/, "")),
        revokedAt: 1_700_000_000_000,
        withoutOwner: null,
      } satisfies Agents.Revoked,
    };
  if (s.method === "POST" && s.path === "/retire")
    return { status: 204, body: null };
  if (s.method === "POST" && s.path === "/tokens/replace")
    return {
      status: 201,
      body: {
        agent: agentKey("acceptance", 1, "w"),
        token,
      } satisfies Agents.Replaced,
    };
  if (s.method === "POST" && s.path === "/restore")
    return {
      status: 200,
      body: {
        agent: agentKey("acceptance", 1, "w"),
        token,
      } satisfies Agents.Restored,
    };
  return NOT_FOUND;
}

/** A fine-grained token's view, as auth's contract fixture gives it; each answer changes what it shows. */
const TOKEN_VIEW: Credential.View =
  CREDENTIAL_FIXTURES.makeAFineGrainedToken.answer.view;

/** PUT /grant's grant, as auth stores it: null is none; anything else is read field by field. */
function grantOf(v: unknown): Agents.Grant | null {
  if (typeof v !== "object" || v === null) return null;
  const list = <T>(x: unknown, each: (e: unknown) => e is T): T[] | null =>
    Array.isArray(x) && x.every(each) ? x : null;
  const isNumber = (e: unknown): e is number => typeof e === "number";
  const isString = (e: unknown): e is string => typeof e === "string";
  const scopes = field(v, "scopes");
  const expiresAt = field(v, "expiresAt");
  return {
    scopes:
      typeof scopes === "object" && scopes !== null
        ? Object.fromEntries(
            Object.entries(scopes).filter(
              (e): e is [string, "read" | "write"] =>
                e[1] === "read" || e[1] === "write",
            ),
          )
        : {},
    repos:
      field(v, "repos") === "all"
        ? "all"
        : (list(field(v, "repos"), isNumber) ?? []),
    refs: list(field(v, "refs"), isString),
    paths: list(field(v, "paths"), isString),
    expiresAt: typeof expiresAt === "number" ? expiresAt : null,
    makesRepos: field(v, "makesRepos") === true,
  };
}

/** A body's `owner` as repo's create routes take it, `{id}`: its id, or 0 for anything else. */
function ownerIdOf(owner: unknown): number {
  const id = field(owner, "id");
  return typeof id === "number" ? id : 0;
}

/** A member's role as asked: an owner, or a member for anything else. */
const memberRoleOf = (v: unknown): Reach.MemberRole =>
  v === "owner" ? "owner" : "member";

/** A repository role as asked, or read for anything else. */
function repoRoleOf(v: unknown): Reach.Role {
  return v === "triage" || v === "write" || v === "maintain" || v === "admin"
    ? v
    : "read";
}

/** A grant's limit (refs or paths) as asked: `kept` when left out, null lifting it. */
function limitOf(
  v: unknown,
  kept: readonly string[] | null,
): readonly string[] | null {
  if (v === undefined) return kept;
  return Array.isArray(v) ? v.filter((e) => typeof e === "string") : null;
}

/** POST /reach/invitations's answer to `asked`: invitation 12, made by mona. */
function invitationOf(asked: unknown): Reach.Invitation {
  const repoId = field(asked, "repoId");
  const inviteeId = field(asked, "inviteeId");
  const role = field(asked, "role");
  return {
    kind: field(asked, "kind") === "org" ? "org" : "repo",
    repoId: typeof repoId === "number" ? repoId : null,
    inviteeId: typeof inviteeId === "number" ? inviteeId : 0,
    role: role === "owner" || role === "member" ? role : repoRoleOf(role),
    refs: limitOf(field(asked, "refs"), null),
    paths: limitOf(field(asked, "paths"), null),
    inviteId: 12,
    invitedBy: 101,
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_000_000 + 7 * 86_400_000,
  };
}

/** What a fake answers for a route it doesn't have. */
const NOT_FOUND: Answer = { status: 404, body: { message: "Not Found" } };

// ---- repo ----

/** RepoService's answer to POST /code/:action for action `A`, as repo's code client reads it. */
type CodeAnswer<A extends CodeReadRequest["action"]> = Extract<
  Awaited<ReturnType<typeof codeRead<A>>>,
  { ok: true }
>;

/** The repository repo's fake makes. */
const NEW_REPO_ID = 601;

/** repo's `POST /repos`: S(api, acceptance) for the acceptance org; `taken` 422, `deleted` 409. */
/** A commit of the fake's log: the i-th, its id made of i, as repo's /code lists one. */
function listedCommit(i: number) {
  const who = { name: "Mona", email: "101+mona@noreply.githost.test", at: 0 };
  return {
    oid: i.toString(16).padStart(40, "0"),
    tree: "d".repeat(40),
    parents: [],
    author: who,
    committer: who,
    message: "m\n",
    pushedBy: null,
    provenance: {
      pushed_by: null,
      on_behalf_of: null,
      chain: [],
      chain_ids: [],
      sessions: [],
    },
  };
}

/**
 * RepoService's code reads (/code/:action): a log of five commits, `after` resuming past one; a
 * README; a blob's bytes by its id (`x-githost-oid` says they're bytes), raw or base64.
 */
function fakeCode(s: Sent): Answer | undefined {
  if (!s.path.startsWith("/code/")) return undefined;
  const action = s.path.slice("/code/".length);
  const params = field(s.body, "params");
  // An annotated tag object: "a"×40 is one, by mona; any other id isn't a tag (404).
  if (action === "gitTag")
    return field(params, "sha") === "a".repeat(40)
      ? {
          status: 200,
          body: {
            ok: true,
            value: {
              sha: "a".repeat(40),
              tag: "v1",
              message: "first\n",
              tagger: { name: "Mona", email: "mona@example.com", at: 0 },
              object: { sha: "c".repeat(40), type: "commit" },
              signature: null,
            },
          } satisfies CodeAnswer<"gitTag">,
        }
      : {
          status: 200,
          body: {
            ok: false,
            status: 404,
            value: { error: "Not Found" },
          } satisfies CodeFailed,
        };
  if (action === "log") {
    const after = field(params, "after");
    const limit = Number(field(params, "limit") ?? 50);
    const all = [1, 2, 3, 4, 5].map(listedCommit);
    const from =
      typeof after === "string" ? all.findIndex((c) => c.oid === after) + 1 : 0;
    return {
      status: 200,
      body: {
        ok: true,
        value: all.slice(from, from + limit),
      } satisfies CodeAnswer<"log">,
    };
  }
  if (action === "contents")
    return {
      status: 200,
      body: {
        ok: true,
        value: {
          type: "file",
          name: "README.md",
          path: "README.md",
          oid: "a".repeat(40),
          mode: "100644",
          size: 8,
          content: btoa("# Kiosk\n"),
          ref: "refs/heads/main",
          commit: "c".repeat(40),
        },
      } satisfies CodeAnswer<"contents">,
    };
  if (action === "readme")
    return {
      status: 200,
      body: {
        ok: true,
        value: {
          html: "<h1>Kiosk</h1>",
          truncated: false,
          path: "README.md",
          name: "README.md",
          oid: "a".repeat(40),
          size: 8,
          markup: "markdown",
          ref: "refs/heads/main",
          commit: "c".repeat(40),
        },
      } satisfies CodeAnswer<"readme">,
    };
  if (action === "archive")
    return {
      status: 200,
      body: null,
      text: "tgz",
      headers: {
        "Content-Type": "application/gzip",
        "x-githost-oid": "c".repeat(40),
        "x-githost-size": "3",
        "x-githost-ref": "refs/heads/feature/x",
      },
    };
  if (action === "blob") {
    const base64 = field(params, "encoding") === "base64";
    return {
      status: 200,
      body: null,
      text: base64 ? btoa("# Kiosk\n") : "# Kiosk\n",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-githost-oid": "a".repeat(40),
        "x-githost-size": "8",
      },
    };
  }
  return {
    status: 200,
    body: {
      ok: false,
      status: 404,
      value: { error: "not found" },
    } satisfies CodeFailed,
  };
}

/** What RepoService answers a running job's call `rest` about itself; undefined for none it knows. */
function runningAnswer(s: Sent, job: number, rest: string): Answer | undefined {
  switch (s.method + " " + rest) {
    case "POST ":
      return { status: 200, body: { asked: s.method + " " + s.path } };
    case "POST /log":
      return {
        status: 200,
        body: {
          ...checkRun("a".repeat(40), "test"),
          checkId: job,
          kind: "job",
          log: "stored",
        } satisfies Ci.CheckVal,
      };
    case "POST /log/parts/0":
      return { status: 204, body: null };
    case "PUT /summary":
      return { status: 201, body: null };
    case "POST /caches":
      return {
        status: 201,
        body: {
          cacheId: 3,
          scope: "refs/heads/main",
          uploadId: "u",
          partSize: 64 * 2 ** 20,
        },
      };
    case "POST /caches/lookup":
      return { status: 200, body: { hit: null } };
    case "GET /caches/3":
      return { status: 200, body: null, text: "data" };
    case "PUT /caches/3/parts/1":
      return { status: 200, body: { partNumber: 1, etag: "e" } };
    case "POST /caches/3/complete":
      return { status: 200, body: { id: 3, size: 4 } };
    case "POST /caches/3/abort":
    case "POST /artifacts/12/abort":
      return { status: 204, body: null };
    case "POST /artifacts":
      return {
        status: 201,
        body: {
          artifactId: 12,
          uploadId: "u-12",
          partSize: 64 * 2 ** 20,
          url: "",
          expiresAt: "",
        },
      };
    case "PUT /artifacts/12/parts/1":
      return { status: 200, body: { partNumber: 1, etag: "e1" } };
    case "POST /artifacts/12/complete":
      return { status: 200, body: { id: 12, size: 4 } };
    case "GET /artifacts/12/zip":
      return { status: 200, body: null, text: "PK artifact" };
    case "GET /runs/8/artifacts":
      return {
        status: 200,
        body: { artifacts: [{ id: 12, name: "dist", size: 4, digest: "" }] },
      };
    default:
      return undefined;
  }
}

async function fakeRepoService(s: Sent): Promise<Answer> {
  // The merged reads' events for acceptance/pin (501), newest first: a push, a branch made, a pull
  // request opened, a thread resolved (no GitHub event), and one past GitHub's 90 days.
  if (s.method === "GET" && s.path.startsWith("/reads/events?")) {
    const day = 24 * 60 * 60 * 1000;
    const at = Date.now();
    const event = (
      seq: number,
      ago: number,
      kind: string,
      payload: Record<string, unknown>,
      subject: { kind: string; id: string } | null = null,
      title: string | null = null,
    ) => ({
      tenantId: 1,
      seq,
      at: at - ago * day,
      repoId: 501,
      actorId: 101,
      kind,
      payload,
      subject,
      title,
    });
    return {
      status: 200,
      body: {
        events: [
          event(5, 1, "refs.pushed", {
            ref: "refs/heads/main",
            old: "a".repeat(40),
            new: "b".repeat(40),
          }),
          event(4, 2, "refs.pushed", {
            ref: "refs/heads/topic",
            old: "0".repeat(40),
            new: "c".repeat(40),
          }),
          // As the feed answers one whose commits were taken back, to who can't write.
          event(4, 2, "refs.pushed", {
            ref: "refs/heads/main",
            old: null,
            new: null,
          }),
          event(3, 3, "pulls.opened", {}, { kind: "pull", id: "5" }, "Pins"),
          event(2, 4, "pulls.thread_resolved", { pull: 5 }),
          event(1, 100, "issues.opened", {}, { kind: "issue", id: "1" }, "Old"),
        ],
        cursor: "older",
        tail: null,
      } satisfies Reads.EventsAnswer,
    };
  }
  // A pull request's files and commits (POST /code/diff and /code/compare with `pull`): 31 files
  // in all, and 2 commits, each page as asked.
  if (
    s.method === "POST" &&
    s.path === "/code/diff" &&
    field(s.body, "pull") !== undefined
  ) {
    const params = field(s.body, "params");
    const page = Number(field(params, "page") ?? 1);
    const perPage = Number(field(params, "perPage") ?? 100);
    const all = Array.from(
      { length: 31 },
      (_, i): CodeAnswer<"diff">["value"]["files"][number] => ({
        path: "f" + String(i).padStart(2, "0"),
        oldPath: null,
        status: "modified",
        additions: 1,
        deletions: 1,
        changes: 2,
        binary: false,
        patch: "@@ -1 +1 @@\n-x\n+y",
        sha: "d".repeat(40),
      }),
    );
    return {
      status: 200,
      body: {
        ok: true,
        value: {
          mergeBase: "a".repeat(40),
          files: all.slice((page - 1) * perPage, page * perPage),
          totalFiles: all.length,
        },
      } satisfies CodeAnswer<"diff">,
    };
  }
  if (
    s.method === "POST" &&
    s.path === "/code/compare" &&
    (field(s.body, "pull") !== undefined ||
      field(field(s.body, "params"), "head") === "topic")
  ) {
    const sig = { name: "Mona", email: "mona@example.com", at: 1_700_000_000 };
    const commit = (oid: string, parents: string[], body = "") => ({
      oid,
      tree: "d".repeat(40),
      parents,
      author: sig,
      committer: sig,
      message: "Pins " + oid.slice(0, 1) + "\n" + body,
      pushedBy: null,
      provenance: { pushed_by: null, chain: [], chain_ids: [], sessions: [] },
    });
    return {
      status: 200,
      body: {
        ok: true,
        value: {
          base: "a".repeat(40),
          head: "c".repeat(40),
          baseRef: "main",
          headRef: "topic",
          mergeBase: "a".repeat(40),
          status: "ahead",
          aheadBy: 2,
          behindBy: 0,
          countsCapped: false,
          totalCommits: 2,
          page: 1,
          perPage: 30,
          commits: [
            commit("b".repeat(40), ["a".repeat(40)]),
            // A body and a co-author, for GraphQL's messageBody and authors.
            commit(
              "c".repeat(40),
              ["b".repeat(40)],
              "\nSo the version holds.\n\nCo-authored-by: Hubot <hubot@example.com>\n",
            ),
          ],
          files: null,
          filesTruncated: false,
          totalFiles: null,
        },
      } satisfies CodeAnswer<"compare">,
    };
  }
  // A pull request as text (POST /code/rawdiff with `pull`): pull 5's diff, streamed with its head's
  // oid; pull 6 past GitHub's 300 files, the engine's 406 with its counts.
  if (s.method === "POST" && s.path === "/code/rawdiff") {
    const pull = field(s.body, "pull");
    if (pull === 6)
      return {
        status: 200,
        body: {
          ok: false,
          status: 406,
          value: { error: "too_large", files: 301, maxFiles: 300 },
        } satisfies CodeFailed,
      };
    return {
      status: 200,
      body: null,
      text: "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n",
      headers: { "x-githost-oid": "e".repeat(40) },
    };
  }
  // A code search: each repository's index read, found empty at its indexed commit.
  // The merged search reads: nothing matches.
  if (s.method === "GET" && s.path.startsWith("/reads/search?"))
    return {
      status: 200,
      body: {
        repos: [],
        cursor: null,
        total: { count: 0, capped: false },
      } satisfies Reads.SearchAnswer,
    };
  if (s.method === "GET" && s.path.startsWith("/reads/reviews?"))
    return {
      status: 200,
      body: {
        reviews: [],
        cursor: null,
        total: { count: 0, capped: false },
      } satisfies Reads.ReviewsAnswer,
    };
  if (s.method === "POST" && s.path === "/code/searchCommits")
    return {
      status: 200,
      body: {
        ok: true,
        value: {
          total_count: 0,
          incomplete_results: false,
          items: [],
          indexed: "c".repeat(40),
        },
      } satisfies CodeAnswer<"searchCommits">,
    };
  // The code index's status: acceptance/hidden is one the caller can't read.
  if (s.method === "POST" && s.path === "/code/searchIndex")
    return JSON.stringify(s.body).includes('"name":"hidden"')
      ? {
          status: 200,
          body: {
            refused: "not-found",
            message: "not found",
          } satisfies Refused,
        }
      : {
          status: 200,
          body: {
            ok: true,
            value: {
              indexed: "c".repeat(40),
              updatedAt: Date.UTC(2026, 11, 15, 12, 0, 0),
              segments: 2,
              documents: 5,
              bytes: 150,
              stats: null,
            },
          } satisfies CodeAnswer<"searchIndex">,
        };
  if (s.method === "POST" && s.path === "/code/search")
    return {
      status: 200,
      body: {
        ok: true,
        value: {
          total_count: 0,
          incomplete_results: false,
          items: [],
          indexed: "c".repeat(40),
          behind: false,
        },
      } satisfies CodeAnswer<"search">,
    };
  const code = fakeCode(s);
  if (code !== undefined) return code;
  // The merged reads' `readable`, by id or by name: acceptance/pin (501) is public, and every reader
  // reads it.
  if (s.method === "POST" && s.path === "/reads/readable") {
    const ids = field(s.body, "ids");
    const pin: Reads.ReadableAnswer["found"][number]["repo"] = {
      repoId: 501,
      name: "pin",
      ownerId: 1,
      ownerLogin: "acceptance",
      visibility: "public",
      createdAt: 1,
      description: "The pin",
      defaultBranch: "main",
      parentId: null,
      updatedAt: 2,
      pushedAt: null,
      lastPush: null,
      refs: 1,
      openPulls: 0,
      role: "write",
    };
    return {
      status: 200,
      body: {
        asOf: 0,
        unread: { names: [], ids: [] },
        found:
          (Array.isArray(ids) && ids.includes(501)) ||
          JSON.stringify(field(s.body, "names") ?? []).includes(
            '{"owner":"acceptance","name":"pin"}',
          )
            ? [{ asked: "acceptance/pin", repo: pin }]
            : [],
      } satisfies Reads.ReadableAnswer,
    };
  }
  // A running job's calls about itself, on its report claims: answered once they are that job's.
  const running = /^\/ci\/(?:(\d+)\/)?running\/(\d+)(\/.*)?$/.exec(s.path);
  if (running !== null) {
    const [, repoId, job, rest = ""] = running;
    const claims = (await openAt(s.authorization, "repo"))?.claims;
    if (
      claims?.kind !== "report" ||
      claims.job !== Number(job) ||
      (repoId !== undefined && claims.repoId !== Number(repoId))
    )
      return { status: 403, body: { message: "not this job" } };
    const answer = runningAnswer(s, Number(job), rest);
    if (answer !== undefined) return answer;
  }
  if (s.method === "GET" && /^\/ci\/\d+\/artifacts\/\d+\/zip$/.test(s.path))
    return { status: 200, body: null, text: "PK artifact" };
  // A job's whole log, read on the caller's seal (the fake's every job has one).
  const read = /^\/ci\/(\d+)\/jobs\/(\d+)\/log$/.exec(s.path);
  // A run's logs ZIP: run 8 is presigned (a redirect), run 10 is building, any other streams.
  const zip = /^\/ci\/\d+\/runs\/(\d+)(?:\/attempts\/\d+)?\/logs$/.exec(s.path);
  if (s.method === "GET" && zip !== null) {
    if (zip[1] === "8")
      return {
        status: 302,
        body: null,
        headers: { Location: "https://r2.example/packs/ci/r501/logs-zip/8/1" },
      };
    if (zip[1] === "10")
      return {
        status: 202,
        body: { message: "building" },
        headers: { "Retry-After": "5" },
      };
    return { status: 200, body: null, text: "PK zip of run " + String(zip[1]) };
  }
  // Job 9 is still running: no whole log yet.
  if (s.method === "GET" && read !== null && read[2] === "9")
    return { status: 404, body: { type: "not-found", message: "Not Found" } };
  if (s.method === "GET" && read !== null)
    return { status: 200, body: null, text: "job " + String(read[2]) + "\n" };
  // Imports, on S(api, imports) on the caller's seal: a start, no direct parts, a part, a complete.
  if (s.path.startsWith("/imports/")) {
    const importing = await claimsOr(s, "repo", IMPORTS);
    if (isAnswer(importing)) return importing;
    const id = "00000000-0000-4000-8000-000000000001";
    if (s.method === "POST" && /^\/imports\/[^/]+\/[^/]+$/.test(s.path))
      return {
        status: 201,
        body: {
          id,
          size: 4,
          partSize: 64 << 20,
          parts: 1,
          direct: false,
        } satisfies Awaited<ReturnType<typeof ImportsClient.start>>,
      };
    if (s.method === "GET" && s.path.endsWith("/parts/1"))
      return {
        status: 404,
        body: {
          type: "not-found",
          message: "this host takes parts through PUT on this path",
        },
      };
    if (s.method === "PUT" && s.path.endsWith("/parts/1"))
      return {
        status: 200,
        body: { partNumber: 1, etag: "e1" } satisfies Awaited<
          ReturnType<typeof ImportsClient.putPart>
        >,
      };
    if (s.method === "POST" && s.path.endsWith("/complete"))
      return {
        status: 409,
        body: { results: [{ ref: "refs/heads/main", error: "x" }] },
      };
  }
  // Export, on S(api, export) on the caller's seal (or S(api, admin)): a start, a manifest, a page,
  // objects, an end.
  if (s.path.startsWith("/export/")) {
    const exporting = await exportClaimsOr(s);
    if (isAnswer(exporting)) return exporting;
    // The pin's snapshot: one table, one pack, nothing removed.
    const manifest: Awaited<ReturnType<typeof ExportClient.start>> = {
      format: 2,
      id: "00000000-0000-4000-8000-000000000002",
      repo: {
        id: 501,
        full_name: "acceptance/pin",
        visibility: "public",
        default_branch: "main",
      },
      exported_at: "2026-12-15T00:00:00.000Z",
      migrations: [],
      tables: [{ name: "refs", columns: ["name"], rows: 1, ids: {} }],
      packs: [{ key: "{key}/p.pack", r2: "r501/p.pack", bytes: 4, objects: 1 }],
      prefixes: [],
      unlisted: {},
      not_exported: {},
    };
    if (s.method === "POST") return { status: 201, body: manifest };
    if (s.method === "DELETE") return { status: 200, body: {} };
    if (s.path.includes("/tables/"))
      return {
        status: 200,
        body: {
          columns: ["name"],
          rows: [["main"]],
          next: null,
        } satisfies Awaited<ReturnType<typeof ExportClient.page>>,
      };
    if (/\/objects(\?|$)/.test(s.path))
      return {
        status: 200,
        body: { objects: [], cursor: null } satisfies Awaited<
          ReturnType<typeof ExportClient.objects>
        >,
      };
    if (/\/object(\?|$)/.test(s.path))
      return { status: 200, body: null, text: "PACK" };
    return { status: 200, body: manifest };
  }
  // Restore, on S(api, export) on the caller's seal (or S(api, admin)): each answer as RepoService's.
  if (s.path.startsWith("/restore/")) {
    const restoring = await exportClaimsOr(s);
    if (isAnswer(restoring)) return restoring;
    if (s.method === "DELETE") return { status: 204, body: null };
    return {
      status: 200,
      body: { id: "00000000-0000-4000-8000-000000000003" },
    };
  }
  // A fork, on S(api, create) on the caller's seal: the new repository (the fake's pin).
  if (s.method === "POST" && s.path === "/forks") {
    const creating = await claimsOr(s, "repo", CREATE);
    if (isAnswer(creating)) return creating;
    return {
      status: 202,
      body: {
        repoId: 501,
        name: textOf(field(s.body, "name")),
        owner: { id: ownerIdOf(field(s.body, "owner")) },
        parentId: 501,
        networkId: 501,
      } satisfies Forks.Created,
    };
  }
  if (s.method !== "POST" || s.path !== "/repos")
    return { status: 404, body: { message: "Not Found" } };
  // A front's S(api, create) on its caller's seal makes one under the caller (the fake's pin).
  const creating = await claimsOr(s, "repo", CREATE);
  if (!isAnswer(creating))
    return {
      status: 201,
      body: {
        repoId: 501,
        name: textOf(field(s.body, "name")),
        owner: { id: 1 },
      } satisfies Repo.Created,
    };
  // The acceptance administrator's, or a site administrator's for a restore.
  const restoring = await claimsOr(s, "repo", EXPORT_ADMIN);
  const opened = isAnswer(restoring)
    ? await claimsOr(s, "repo", ACCEPTANCE)
    : restoring;
  if (isAnswer(opened)) return opened;
  const name = field(s.body, "name");
  if (name === "taken")
    return {
      status: 422,
      body: { type: "validation", message: "name already exists" },
    };
  if (name === "deleted")
    return { status: 409, body: { type: "restorable", message: "restore it" } };
  return {
    status: 201,
    body: {
      repoId: NEW_REPO_ID,
      name: textOf(name),
      owner: { id: ownerIdOf(field(s.body, "owner")) },
    } satisfies Repo.Created,
  };
}

/**
 * An org's people and teams (rest/org-people-ops.ts): hubot (102) is the org's member, mona (101,
 * the site administrator) outside it, so membersWhich answers 404 for her as the Tenant does; the
 * org has one team, `core` (7), whose member is mona, and which may be granted the org's repository
 * pin (501). Undefined for any other route.
 */
function fakeOrgPeople(s: Sent): Answer | undefined {
  if (s.method === "POST" && s.path === "/reach/members/which") {
    const ids = field(s.body, "ids");
    return Array.isArray(ids) && ids.includes(102)
      ? {
          status: 200,
          body: {
            members: [102],
            owners: [],
            caller: "member",
          } satisfies Reach.WhichAnswer,
        }
      : NOT_FOUND;
  }
  if (s.method === "GET" && s.path.startsWith("/reach/members?"))
    return {
      status: 200,
      body: {
        members: [{ accountId: 101, role: "owner", state: "active" }],
        next: null,
        cursor: null,
        total: 1,
      } satisfies Reach.MembersAnswer,
    };
  const restored = /^\/reach\/members\/(\d+)\/restore$/.exec(s.path);
  if (s.method === "PUT" && restored !== null)
    return {
      status: 200,
      body: {
        accountId: Number(restored[1]),
        role: memberRoleOf(field(s.body, "role")),
        state: "active",
      } satisfies Reach.Member,
    };
  // The events the Tenant refused: one, and its replay applies.
  if (s.method === "GET" && s.path.startsWith("/ingest/refused"))
    return {
      status: 200,
      body: {
        refused: [
          {
            stream: { kind: "account", id: 9 },
            seq: 3,
            type: "account/grant",
            refused_at: "2026-12-17T10:00:00.000Z",
            event: { type: "account/grant", seq: 3 },
          },
        ],
        next: null,
      },
    };
  if (s.method === "POST" && s.path === "/ingest/replay")
    return {
      status: 200,
      body: {
        applied: true,
        stream: field(s.body, "stream"),
        seq: field(s.body, "seq"),
      },
    };
  // The org's audit log: one repository made by mona, and more before it.
  if (
    s.method === "GET" &&
    (s.path === "/audit" || s.path.startsWith("/audit?"))
  )
    return {
      status: 200,
      body: {
        entries: [
          {
            seq: 9,
            origin: "r501",
            entry: {
              v: 1,
              act: "act-1",
              at: 1_700_000_000_000,
              by: { kind: "user", id: 101, owner: null, chain: [] },
              admin: false,
              through: { kind: "signed-in", id: null, session: null },
              from: { act: null, why: "repository-made" },
              what: "role",
              who: { kind: "account", id: 101 },
              on: { kind: "repository", id: 501 },
              before: null,
              after: { role: "admin" },
            },
            names: [{ id: 101, name: "mona" }],
            teams: [],
            repository: "pin",
          },
        ],
        next: 9,
      },
    };
  if (s.method === "GET" && s.path.startsWith("/reach/teams?"))
    return {
      status: 200,
      body: {
        teams: [{ teamId: 7, slug: "core", name: "Core", members: 1 }],
        next: null,
        total: 1,
      } satisfies Reach.TeamsAnswer,
    };
  if (s.method === "POST" && s.path === "/reach/teams/which") {
    const slugs = field(s.body, "slugs");
    const ids = field(s.body, "ids");
    return {
      status: 200,
      body: {
        teams:
          (Array.isArray(slugs) && slugs.includes("core")) ||
          (Array.isArray(ids) && ids.includes(7))
            ? [{ slug: "core", teamId: 7, name: "Core" }]
            : [],
      } satisfies Reach.TeamsWhichAnswer,
    };
  }
  if (s.method === "POST" && s.path === "/reach/teams")
    return {
      status: 201,
      body: {
        teamId: 8,
        slug: textOf(field(s.body, "slug")),
        name: textOf(field(s.body, "name")),
        members: 0,
      } satisfies Reach.Team,
    };
  // An owner named by a site administrator, where none can act.
  const namedOwner = /^\/reach\/owners\/(\d+)$/.exec(s.path);
  if (s.method === "PUT" && namedOwner !== null)
    return {
      status: 200,
      body: {
        accountId: Number(namedOwner[1]),
        role: "owner",
        state: "active",
      } satisfies Reach.Member,
    };
  if (s.method === "POST" && s.path === "/reach/owners/tell")
    return { status: 204, body: null };
  // GitHub's PUT /orgs/:org/memberships/:username: an invitation for someone not yet a member.
  const put = /^\/reach\/members\/(\d+)$/.exec(s.path);
  if (s.method === "PUT" && put !== null)
    return {
      status: 200,
      body: {
        accountId: Number(put[1]),
        role: memberRoleOf(field(s.body, "role")),
        state: "pending",
      } satisfies Reach.Member,
    };
  if (s.method === "GET" && s.path.startsWith("/reach/team-slugs/core/repos"))
    return {
      status: 200,
      body: {
        repos: [
          {
            repoId: 501,
            name: "pin",
            visibility: "private",
            description: null,
            defaultBranch: "main",
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
            pushedAt: null,
            role: "write",
          },
        ],
        next: 501,
      } satisfies Reach.TeamReposAnswer,
    };
  if (s.method === "GET" && s.path.startsWith("/reach/teams/7/members")) {
    // Its one member, 101, a member: ?role= keeps it or leaves none.
    const role = new URL("https://t" + s.path).searchParams.get("role");
    const members: Reach.TeamMember[] =
      role === "maintainer" ? [] : [{ accountId: 101, role: "member" }];
    return {
      status: 200,
      body: {
        accountIds: members.map((m) => m.accountId),
        members,
        next: null,
      } satisfies Reach.TeamMembersAnswer,
    };
  }
  if (s.method === "PUT" && s.path === "/reach/teams/7")
    return field(s.body, "slug") === "scout"
      ? {
          status: 409,
          body: {
            type: "slug-taken",
            message: "One of the organization's agents has that name",
          },
        }
      : {
          status: 200,
          body: {
            teamId: 7,
            slug: textOf(field(s.body, "slug")),
            name: textOf(field(s.body, "name")),
            members: 1,
          } satisfies Reach.Team,
        };
  if (s.method === "DELETE" && s.path === "/reach/teams/7")
    return { status: 204, body: null };
  // A team's grant on the org's repository pin (501): B-13.
  if (s.method === "PUT" && s.path === "/reach/teams/7/grants/501")
    return { status: 204, body: null };
  if (s.method === "DELETE" && s.path === "/reach/teams/7")
    return { status: 204, body: null };
  if (s.method === "DELETE" && /^\/reach\/members\/\d+$/.test(s.path))
    return { status: 204, body: null };
  const member = /^\/reach\/teams\/7\/members\/(\d+)$/.exec(s.path);
  if (s.method === "DELETE" && member !== null)
    return { status: 204, body: null };
  // An agent is never made a maintainer (reach-ops putTeamMember).
  if (
    s.method === "PUT" &&
    member !== null &&
    Number(member[1]) === 2 ** 40 + 1025 &&
    field(s.body, "role") === "maintainer"
  )
    return {
      status: 422,
      body: {
        type: "validation",
        message: "An agent can't be a team's maintainer",
      },
    };
  if (s.method === "PUT" && member !== null)
    return Number(member[1]) === 101 || Number(member[1]) === 2 ** 40 + 1025
      ? {
          status: 200,
          body: {
            role:
              field(s.body, "role") === "maintainer" ? "maintainer" : "member",
          } satisfies Reach.TeamMemberPut,
        }
      : {
          status: 422,
          body: {
            type: "not-a-member",
            message: "A team member must be the organization's member",
          },
        };
  return undefined;
}

/** A Tenant's `POST /reach/access/:repoId`: S(api, acceptance). */
async function fakeTenant(
  s: Sent,
  failures: { left: number },
  granted: readonly number[] = [],
): Promise<Answer> {
  // What the owner's agents spent (Home, read 2): $3 today, $1 the day before; scout leads.
  if (s.method === "GET" && s.path.startsWith("/agents/spend?at="))
    return {
      status: 200,
      body: {
        days: [0, 0, 0, 0, 0, 0, 1_000_000, 3_000_000],
        lastHour: 500_000,
        left: 2_000_000,
        unlimited: 1,
        since: Date.UTC(2026, 11, 10),
        leads: [
          {
            accountId: 2 ** 40 + 77,
            login: "scout",
            days: [0, 0, 0, 0, 0, 0, 0, 2_500_000],
            left: null,
          },
        ],
        filling: false,
      },
    };
  // What stopped the owner's agents (Home, read 1): 40 on one spent budget, a machine of one.
  if (s.method === "GET" && s.path === "/agents/incidents")
    return {
      status: 200,
      body: {
        incidents: [
          {
            cause: "budget",
            about: "account:" + String(2 ** 40 + 77),
            since: Date.UTC(2026, 11, 17, 9),
            until: null,
            agents: 40,
            login: "mona/scout",
          },
          {
            cause: "limit",
            about: "runner:r1",
            since: Date.UTC(2026, 11, 17, 10),
            until: Date.UTC(2026, 11, 17, 14),
            agents: 1,
            login: null,
          },
        ],
        total: { incidents: 2, agents: 41 },
        filling: false,
      },
    };
  // The owner's listing rows (MECHANISMS.md §1): scout, made by mona, nothing known of its run yet.
  if (s.method === "GET" && s.path.startsWith("/agents/listing?"))
    return {
      status: 200,
      body: {
        agents: [
          {
            accountId: 2 ** 40 + 77,
            login: "scout",
            name: "Scout",
            createdAt: Date.UTC(2026, 11, 1),
            path:
              (101).toString(16).padStart(16, "0") +
              (2 ** 40 + 77).toString(16).padStart(16, "0"),
            depth: 0,
            creatorId: 101,
            headId: 101,
            created: 0,
            revokedAt: null,
            retiredAt: null,
            run: { state: "none", since: null, session: null },
            goal: null,
            held: null,
            stop: null,
            incident: null,
            spend: null,
            choice: {
              model: null,
              effort: null,
              modelsAllowed: null,
              effortMax: null,
            },
            machine: null,
            status: null,
            changedAt: 0,
            saidAt: 0,
            readyForYou: false,
            statusWithheld: true,
            goalWithheld: false,
            mayCall: false,
            creatorLeft: false,
          },
        ],
        next: null,
        total: null,
      } satisfies Listing.Page,
    };
  // What each of an owner's agents reaches and did (its feed): each asked for, 2 repositories.
  if (s.method === "GET" && s.path.startsWith("/feed/agents?ids="))
    return {
      status: 200,
      body: {
        agents: s.path
          .slice("/feed/agents?ids=".length)
          .split(",")
          .map((id) => ({
            agentId: Number(id),
            events: 3,
            lastAt: Date.UTC(2026, 11, 3),
            lastPushAt: Date.UTC(2026, 11, 2),
            repos: 2,
            shared: [],
            sharedMore: false,
            // Asleep after a failed turn, with Claude Code's words.
            now: {
              session: "s-1",
              moment: "failed",
              why: "turn",
              until: null,
              detail: "API Error: 529 overloaded",
              by: null,
              at: Date.UTC(2026, 11, 3),
            },
          })),
      } satisfies Feed.AgentsAnswer,
    };
  // What an agent said, was told, pushed and had done to it (timeline-ops.ts): mona/scout's, one of each.
  if (s.path.startsWith("/timeline")) {
    const agentId = 2 ** 40 + 1025;
    const at = Date.UTC(2026, 11, 3);
    return {
      status: 200,
      body: {
        events: [
          {
            id: "m7",
            at: at + 2,
            agentId,
            kind: "message",
            direction: "received",
            fromId: 1,
            fromKind: "user",
            toId: agentId,
            toKind: "agent",
            text: "Move the carriers first.",
            via: "agent-programs",
            session: null,
            steering: true,
            heard: { at: at + 3, session: "s-1" },
          },
          {
            id: "p501.9",
            at: at + 1,
            agentId,
            kind: "push",
            repoId: 501,
            ref: "refs/heads/carriers",
            before: null,
            after: "a".repeat(40),
          },
          // A repository the caller doesn't read: left out.
          {
            id: "p999.1",
            at,
            agentId,
            kind: "push",
            repoId: 999999,
            ref: "refs/heads/secret",
            before: null,
            after: "b".repeat(40),
          },
          {
            id: "a3",
            at: at - 1,
            agentId,
            kind: "act",
            act: "act-1",
            what: "stop",
            by: { kind: "user", id: 1, owner: null, chain: [] },
            admin: false,
            session: null,
            why: null,
            before: null,
            after: { at: at - 1, by: 1, rank: 0 },
          },
          // The session that stop ended, and who stopped it.
          {
            id: "n4",
            at: at - 2,
            agentId,
            kind: "session",
            session: "s-1",
            moment: "ended",
            why: "stopped",
            until: null,
            detail: null,
            by: 1,
          },
        ],
        next: null,
        retainedSince: 0,
        // One agent's whole read counts its unheard notes (timeline-ops.ts).
        unheard:
          s.path.includes("accountId=") && !s.path.includes("with=") ? 1 : null,
        latest: null,
        made: [],
      } satisfies Timeline.Page,
    };
  }
  // The newest a caller may read (statuses-ops.ts getNewestStatus): asked as someone who doesn't read
  // mona/scout's, so the repositories to ask, each at the bound.
  if (s.path.startsWith("/statuses/newest"))
    return {
      status: 200,
      body: {
        reads: false,
        named: [501, 502, 503, 504].map((repoId) => ({ repoId, statusId: 4 })),
      } satisfies Status.Newest,
    };
  // What agents said they were on (statuses-ops.ts): mona/scout's one status.
  if (s.path.startsWith("/statuses")) {
    const said = {
      id: 4,
      at: Date.UTC(2026, 11, 3),
      agentId: 2 ** 40 + 1025,
      session: null,
      text: "Moving the carriers",
      issue: { repoId: 501, repo: "acceptance/pin", number: 7 },
      removed: null,
      sessionNow: {
        moment: "waiting",
        why: "limit",
        until: Date.UTC(2026, 11, 3, 1),
        at: Date.UTC(2026, 11, 3),
      },
      agentNow: null,
    };
    if (s.method === "DELETE") return { status: 204, body: null };
    if (s.method === "POST") return { status: 201, body: said };
    return {
      status: 200,
      body: s.path.startsWith("/statuses/latest")
        ? {
            agents: [
              {
                agentId: said.agentId,
                status: said,
                actedAt: null,
              },
            ],
            next: null,
          }
        : { statuses: [said], next: 4 },
    };
  }
  // A grant and an invitation on the caller's seal, as the owner's Tenant makes them: a person
  // who holds no grant yet is invited instead (422 invite-them), as the Tenant answers.
  // A team's grant by slug: core has the repository (write); any other team is the Tenant's 404.
  const bySlug = /^\/reach\/team-slugs\/([^/]+)\/grants\/\d+$/.exec(s.path);
  if (bySlug !== null) {
    // repo's guard on these routes: a principal's own seal, never a service claim.
    const opened = await openAt(s.authorization, "repo");
    if (opened === undefined || opened.claims.kind === "service")
      return {
        status: 401,
        body: {
          type: "unauthenticated",
          message: "This route takes other claims",
        },
      };
    if (bySlug[1] !== "core")
      return {
        status: 404,
        body: { type: "not-found", message: "No such team" },
      };
    if (s.method === "GET")
      return {
        status: 200,
        body: {
          team: { teamId: 3, slug: "core", name: "Core", members: 2 },
          role: "write",
        } satisfies Awaited<ReturnType<typeof teamGrantBySlug>>,
      };
    return { status: 204, body: null };
  }
  // The agents shut out of a repository, for its export: scout and one the directory doesn't name.
  if (
    s.method === "GET" &&
    /^\/reach\/repos\/\d+\/shut-out(\?.*)?$/.test(s.path)
  )
    return {
      status: 200,
      body: {
        accountIds: [SCOUT_ID, 2 ** 40 + 999_999],
        next: null,
      } satisfies Reach.ShutOutAnswer,
    };
  // A repository's direct grants for its export: scout and one the directory doesn't name, then mona.
  const direct = /^\/reach\/repos\/\d+\/grants(\?.*)?$/.exec(s.path);
  if (s.method === "GET" && direct !== null)
    return new URLSearchParams(direct[1] ?? "").get("after") === "9999"
      ? {
          status: 200,
          body: {
            grants: [
              {
                accountId: 101,
                role: "admin",
                refs: null,
                paths: null,
                giverRoot: null,
              },
            ],
            next: null,
          } satisfies Reach.GrantsAnswer,
        }
      : {
          status: 200,
          body: {
            grants: [
              {
                accountId: SCOUT_ID,
                role: "write",
                refs: ["refs/heads/bot/**"],
                paths: ["docs"],
                // Given by its own tree's first agent: itself.
                giverRoot: SCOUT_ID,
              },
              {
                accountId: 9999,
                role: "read",
                refs: null,
                paths: null,
                giverRoot: null,
              },
            ],
            next: 9999,
          } satisfies Reach.GrantsAnswer,
        };
  // A repository's teams, two to the page: core (write), then docs (read).
  const teams = /^\/reach\/repos\/\d+\/teams(\?.*)?$/.exec(s.path);
  if (s.method === "GET" && teams !== null) {
    const after = new URLSearchParams(teams[1] ?? "").get("after");
    return after === "3"
      ? {
          status: 200,
          body: {
            teams: [
              {
                teamId: 4,
                slug: "docs",
                name: "Docs",
                members: 1,
                role: "read",
              },
            ],
            next: null,
          } satisfies Reach.RepoTeamsAnswer,
        }
      : {
          status: 200,
          body: {
            teams: [
              {
                teamId: 3,
                slug: "core",
                name: "Core",
                members: 2,
                role: "write",
              },
            ],
            next: 3,
          } satisfies Reach.RepoTeamsAnswer,
        };
  }
  const grant = /^\/reach\/access\/\d+\/(\d+)$/.exec(s.path);
  if (s.method === "PUT" && grant !== null) {
    const id = Number(grant[1]);
    return id < 2 ** 40 && !granted.includes(id)
      ? {
          status: 422,
          body: {
            type: "invite-them",
            message:
              "A person gains access to a repository by accepting an invitation: invite them",
          },
        }
      : {
          status: 200,
          // One already granted holds a limit on refs, which a change leaving it out keeps.
          body: {
            role: repoRoleOf(field(s.body, "role")),
            refs: limitOf(
              field(s.body, "refs"),
              granted.includes(id) ? ["refs/heads/bot/**"] : null,
            ),
            paths: limitOf(field(s.body, "paths"), null),
          } satisfies Reach.GrantPut,
        };
  }
  if (s.method === "DELETE" && grant !== null)
    return { status: 204, body: null };
  // A site administrator's restored grant (S(api, admin)).
  if (s.method === "PUT" && s.path.startsWith("/reach/restore/"))
    return { status: 204, body: null };
  // An org owner's base role, on their seal.
  if (s.method === "PUT" && s.path === "/reach/base")
    return { status: 204, body: null };
  const people = fakeOrgPeople(s);
  if (people !== undefined) return people;
  if (s.method === "POST" && s.path === "/reach/invitations")
    return {
      status: 201,
      body: invitationOf(s.body) satisfies Reach.Invitation,
    };
  // The person's received invitations at their home, and the inviting Tenant's accept and decline.
  if (s.method === "GET" && s.path.startsWith("/views/invitations"))
    return {
      status: 200,
      body: {
        invitations: [
          {
            tenantId: 1,
            inviteId: 12,
            kind: "repo",
            repoId: 501,
            inviteeId: 102,
            role: "read",
            refs: null,
            paths: null,
            invitedBy: 101,
            createdAt: 1_700_000_000_000,
            expiresAt: 1_700_000_000_000 + 7 * 86_400_000,
          },
          // An invitation to join the acceptance org (1).
          {
            tenantId: 1,
            inviteId: 13,
            kind: "org",
            repoId: null,
            inviteeId: 102,
            role: "owner",
            refs: null,
            paths: null,
            invitedBy: 101,
            createdAt: 1_700_000_000_000,
            expiresAt: 1_700_000_000_000 + 7 * 86_400_000,
          },
        ],
        cursor: null,
      } satisfies Views.ReceivedAnswer,
    };
  // The orgs the person's home reads from: acceptance, as a member, and octo-org, only as a
  // collaborator on one of its repositories (no member role), which no list of their orgs names.
  if (s.method === "GET" && s.path === "/views/sources")
    return {
      status: 200,
      body: {
        sources: [
          { sourceId: 1, sig: null, epoch: 0, role: "member" },
          { sourceId: 3, sig: null, epoch: 0, role: null },
        ],
        total: 2,
      } satisfies Views.SourcesAnswer,
    };
  // A Tenant's open invitations: the org's to hubot, and pin's (501) to hubot.
  if (s.method === "GET" && s.path.startsWith("/reach/invitations?")) {
    const all: Reach.InvitationListed[] = [
      {
        inviteId: 13,
        kind: "org",
        repoId: null,
        inviteeId: 102,
        role: "owner",
        refs: null,
        paths: null,
        invitedBy: 101,
        createdAt: 1_700_000_000_000,
        expiresAt: 1_700_000_000_000 + 7 * 86_400_000,
        answerable: false,
      },
      {
        inviteId: 12,
        kind: "repo",
        repoId: 501,
        inviteeId: 102,
        role: "read",
        refs: null,
        paths: null,
        invitedBy: 101,
        createdAt: 1_700_000_000_000,
        expiresAt: 1_700_000_000_000 + 7 * 86_400_000,
        answerable: false,
      },
    ];
    const kind = new URL("https://t" + s.path).searchParams.get("kind");
    return {
      status: 200,
      body: {
        invitations: all.filter((i) => kind === null || i.kind === kind),
        more: false,
        omitted: false,
        administers: true,
      } satisfies Reach.InvitationsAnswer,
    };
  }
  if (s.method === "POST" && s.path === "/reach/invitations/13/accept")
    return {
      status: 200,
      body: {
        accountId: 102,
        role: "owner",
        state: "active",
      } satisfies Reach.Member,
    };
  if (s.method === "DELETE" && s.path === "/reach/invitations/13")
    return { status: 204, body: null };
  // A repository invitation accepted: the grant is made, and there is no membership to answer.
  if (s.method === "POST" && s.path === "/reach/invitations/12/accept")
    return { status: 204, body: null };
  if (s.method === "DELETE" && s.path === "/reach/invitations/12")
    return { status: 204, body: null };
  const opened = await claimsOr(s, "repo", ACCEPTANCE);
  if (isAnswer(opened)) return opened;
  if (failures.left > 0) {
    failures.left -= 1;
    return { status: 503, body: { type: "unavailable", message: "try again" } };
  }
  return { status: 204, body: null };
}

/** The repository every fake Repo object is, as its `GET /` answers (the version is its ETag's). */
const REPO_VIEW: Repo.View = {
  repo: {
    repoId: 501,
    ownerId: 1,
    tenantId: 1,
    name: "pin",
    visibility: "public",
    version: "v7",
    description: null,
    homepage: null,
    defaultBranch: "main",
    state: "live",
    generation: 0,
    parentId: null,
    wikiOf: null,
    wikiId: null,
    settings: {
      hasIssues: true,
      hasProjects: false,
      hasWiki: false,
      archived: false,
      secretScanningPushProtection: true,
      allowMergeCommit: true,
      allowSquashMerge: true,
      allowRebaseMerge: true,
      allowAutoMerge: false,
      deleteBranchOnMerge: false,
      publicStatuses: false,
    },
    createdAt: 1,
    updatedAt: 2,
    pushedAt: null,
  },
  permission: null,
  empty: false,
  protectedRefs: [],
  openPulls: 0,
  inside: false,
  record: false,
  issueFiles: false,
  usage: null,
};

/** PATCH /'s answer: REPO_VIEW's repository with what `asked` changes, as the Repo edits it. */
function editedRepo(asked: unknown): Repo.Val {
  const was = REPO_VIEW.repo;
  const text = (name: string, kept: string): string => {
    const v = field(asked, name);
    return typeof v === "string" ? v : kept;
  };
  const textOrNull = (name: string, kept: string | null): string | null => {
    const v = field(asked, name);
    return typeof v === "string" || v === null ? v : kept;
  };
  const visibility = field(asked, "visibility");
  const settings = field(asked, "settings");
  const flag = (name: keyof Repo.Settings): boolean => {
    const v = field(settings, name);
    return typeof v === "boolean" ? v : was.settings[name];
  };
  return {
    ...was,
    name: text("name", was.name),
    description: textOrNull("description", was.description),
    homepage: textOrNull("homepage", was.homepage),
    defaultBranch: text("defaultBranch", was.defaultBranch),
    visibility:
      visibility === "public" ||
      visibility === "private" ||
      visibility === "internal"
        ? visibility
        : was.visibility,
    settings: {
      hasIssues: flag("hasIssues"),
      hasProjects: flag("hasProjects"),
      hasWiki: flag("hasWiki"),
      archived: flag("archived"),
      secretScanningPushProtection: flag("secretScanningPushProtection"),
      allowMergeCommit: flag("allowMergeCommit"),
      allowSquashMerge: flag("allowSquashMerge"),
      allowRebaseMerge: flag("allowRebaseMerge"),
      allowAutoMerge: flag("allowAutoMerge"),
      deleteBranchOnMerge: flag("deleteBranchOnMerge"),
      publicStatuses: flag("publicStatuses"),
    },
  };
}

/** A record page as the Repo object answers it: one branch listed of two, one project. */
const RECORD_COMMIT: RecordPage.Commit = {
  sha: "a".repeat(40),
  subject: "Plan the header",
  at: Date.UTC(2026, 11, 3),
  author: { accountId: 101, name: "Mona" },
};
const RECORD_SUMMARY: RecordPage.Summary = {
  pending: false,
  computedAt: Date.UTC(2026, 11, 3),
  config: {
    status: ["STATUS.md"],
    plan: ["PLAN.md"],
    include: [],
    exclude: [],
    branch: "project/{name}",
    issues: "issues",
  },
  ref: "refs/heads/main",
  builtFrom: "a".repeat(40),
  configError: null,
  configWarnings: [],
  status: null,
  plan: null,
  projectsTruncated: false,
  notes: [],
  branches: [
    {
      name: "refs/heads/wrap",
      sha: "a".repeat(40),
      ahead: 1,
      behind: 0,
      capped: false,
      aheadCapped: false,
      behindCapped: false,
      last: RECORD_COMMIT,
    },
  ],
  branchesTotal: 2,
  branchesTruncated: true,
  activity: [{ ...RECORD_COMMIT, branch: "refs/heads/main", project: "" }],
  project: null,
  projects: [],
  projectsTotal: 0,
  projectActivity: [],
  activityMore: false,
  workers: [],
  issues: null,
};

/** The Repo's projects list: the root and one project below it, a page with more past it. */
/** A check's answer as repo's GET /packs/check/:id gives it once the check has ended. */
const CHECKED: Omit<Extract<CheckState, { objects: number }>, "id"> = {
  objects: 7,
  roots: 1,
  missing_total: 1,
  complete: true,
  missing: [{ id: "9".repeat(40), root: "1".repeat(40), is_root: false }],
  set_apart_total: 0,
  set_apart: [],
};

/** Reclaim's state as repo's GET /packs/reclaim answers it (Packs.ReclaimState). */
/** A payer's places as its Tenant answers them. */
const PLACES_STATE: Places.State = {
  job: { places: 20, taken: 3, waiting: 1 },
  session: { places: 20, taken: 0, waiting: 0 },
};
const RECLAIM_STATE: ReclaimState = {
  packs: [
    {
      key: "r7/1700000000000-a.pack",
      bytes: 1000,
      duplicates: 0,
      hidden: false,
      marked: false,
      live: 900,
      unreachable: 100,
    },
  ],
  packs_total: 1,
  bytes_total: 1000,
  live_total: 900,
  scanned_at: "2026-12-15T00:00:00.000Z",
  due_at: null,
  job: null,
  collect: null,
  cap: 4 * 2 ** 30,
  error: null,
  why: "next rewrites r7/1700000000000-a.pack: it holds unreachable bytes",
  guard: null,
};

const RECORD_PROJECTS: RecordPage.ProjectList = {
  projects: [
    {
      path: "",
      name: "pin",
      title: null,
      parent: null,
      statusPath: "STATUS.md",
      statusLine: null,
      plan: null,
      last: RECORD_COMMIT,
      authors: [],
      branch: null,
      below: 1,
    },
    {
      path: "web",
      name: "web",
      title: null,
      parent: "",
      statusPath: "web/STATUS.md",
      statusLine: "Shipping the header.",
      plan: null,
      last: null,
      authors: [{ accountId: 101, name: "Mona" }],
      branch: null,
      below: 0,
    },
  ],
  next: "web",
  truncated: false,
  workers: [],
  pending: false,
};

/** A Repo object: `GET /` (anyone; the seal's as it came) and the acceptance log. */
async function fakeRepo(
  s: Sent,
  log: readonly Refs.AcceptanceLogEntry[],
  hidden = false,
): Promise<Answer> {
  const pitr = fakePitr(s);
  if (pitr !== undefined) return pitr;
  if (s.method === "GET" && s.path === "/")
    return hidden ? NOT_FOUND : { status: 200, body: REPO_VIEW };
  // The repository edited (the row as edited) or deleted, as the Repo answers them.
  if (s.method === "PATCH" && s.path === "/")
    return { status: 200, body: editedRepo(s.body) };
  if (s.method === "DELETE" && s.path === "/")
    return { status: 204, body: null };
  // Watching it: nobody does until they ask to.
  if (s.path === "/subscription") {
    if (s.method === "DELETE") return { status: 204, body: null };
    const subscribed = s.method === "PUT";
    return {
      status: 200,
      body: {
        subscribed,
        at: subscribed ? Date.UTC(2026, 11, 3) : null,
      } satisfies Subscriptions.Val,
    };
  }
  if (s.method === "GET" && s.path.startsWith("/subscribers"))
    return {
      status: 200,
      body: {
        subscribers: [{ accountId: 101, at: Date.UTC(2026, 11, 3) }],
        next: null,
      } satisfies Subscriptions.Page,
    };
  // What its agents are doing (repo-agents-ops.ts).
  if (s.method === "GET" && s.path === "/agents/now")
    return {
      status: 200,
      body: {
        statuses: [
          {
            homeId: 101,
            statusId: 4,
            agentId: 2 ** 40 + 1025,
            at: Date.UTC(2026, 11, 3),
            text: "On the carriers",
            issue: { number: 7 },
            first: null,
            removed: null,
          },
        ],
      } satisfies Said.Now,
    };
  // What agents said about its issues (statuses-ops.ts).
  if (s.path.startsWith("/statuses")) {
    if (s.method === "GET" && /^\/statuses\/\d+\/\d+$/.test(s.path))
      return {
        status: 200,
        body: {
          homeId: 101,
          statusId: 4,
          agentId: 2 ** 40 + 1025,
          at: Date.UTC(2026, 11, 3),
          text: "On the carriers",
          issue: { number: 7 },
          first: null,
          removed: null,
        } satisfies Said.Val,
      };
    if (s.method === "POST")
      return {
        status: 201,
        body: {
          visibility: "public",
          open: true,
          shown: true,
        } satisfies Said.Readers,
      };
    if (s.method === "DELETE") return { status: 204, body: null };
    return {
      status: 200,
      body: {
        statuses: [
          {
            homeId: 101,
            statusId: 4,
            agentId: 2 ** 40 + 1025,
            at: Date.UTC(2026, 11, 3),
            text: "",
            issue: { number: 7 },
            first: null,
            removed: { by: 101, at: Date.UTC(2026, 11, 4) },
          },
        ],
        next: 4,
      } satisfies Said.List,
    };
  }
  if (s.method === "GET" && s.path === "/issues/7")
    return {
      status: 200,
      body: {
        ...COLLAB_FIXTURES.aPersonOpensAnIssue.answer,
        number: 7,
        title: "Write the plan",
      } satisfies Issues.Val,
    };
  if (
    s.method === "GET" &&
    (s.path === "/record" || s.path.startsWith("/record?"))
  )
    return { status: 200, body: RECORD_SUMMARY };
  if (
    s.method === "GET" &&
    (s.path === "/record/projects" || s.path.startsWith("/record/projects?"))
  )
    return { status: 200, body: RECORD_PROJECTS };
  // A project's schema and counts, as the Repo answers them; an unknown project's 404.
  if (s.method === "GET" && s.path.startsWith("/record/schema"))
    return s.path.includes("project=nowhere")
      ? NOT_FOUND
      : {
          status: 200,
          body: {
            project: "",
            source: "issues/schema.yaml",
            text: "",
            writeTo: "issues",
            state: {
              key: "state",
              values: ["open", "closed"],
              closed: "closed",
            },
            rank: "rank",
            parent: "parent",
            due: "due",
            start: "start",
            sums: [],
            warnings: [],
          } satisfies RecordPage.Schema,
        };
  if (s.method === "GET" && s.path.startsWith("/record/counts"))
    return {
      status: 200,
      body: {
        project: "web",
        issues: 1,
        keys: [],
        keys_complete: true,
        issues_complete: true,
        pending: false,
      } satisfies RecordPage.ValueCounts,
    };
  if (s.method === "POST" && s.path === "/pulls")
    return { status: 201, body: COLLAB_FIXTURES.anAgentOpensAPull.answer };
  // An administrator's read of reclaim's state: what repo's route answers.
  if (s.method === "GET" && s.path === "/packs/reclaim")
    return { status: 200, body: RECLAIM_STATE };
  // An administrator's ask for reclaim's next scan: its state as it then stands.
  if (s.method === "POST" && s.path === "/packs/reclaim")
    return { status: 202, body: RECLAIM_STATE };
  // An administrator's word to the update's guard: its state as it then stands.
  if (s.method === "POST" && s.path === "/packs/guard")
    return { status: 200, body: RECLAIM_STATE };
  // An administrator's connectivity check: started, then read by id (`done` has ended).
  if (s.method === "POST" && s.path === "/packs/check")
    return {
      status: 202,
      body: { id: "c-1", running: true } satisfies CheckStarted,
    };
  if (s.method === "GET" && s.path === "/packs/check/c-1")
    return {
      status: 202,
      body: { id: "c-1", running: true } satisfies CheckState,
    };
  if (s.method === "GET" && s.path === "/packs/check/done")
    return {
      status: 200,
      body: { id: "done", ...CHECKED } satisfies CheckState,
    };
  // A repository's wiki, made in it (an administrator's restore).
  if (s.method === "POST" && s.path === "/wiki")
    return {
      status: 200,
      body: {
        wikiId: 7777,
        name: "pin.wiki",
        created: true,
      } satisfies Wiki.Made,
    };
  // An administrator's expiry: what repo's route answers, the cutoff echoed.
  if (s.method === "POST" && s.path === "/refs/kept/expire") {
    const before = field(s.body, "before");
    return {
      status: 202,
      body: {
        before: new Date(typeof before === "number" ? before : 0).toISOString(),
        kept: 2,
      } satisfies Refs.KeptExpired,
    };
  }
  const pulls = fakePulls(s);
  if (pulls !== undefined) return pulls;
  const ci = fakeCi(s);
  if (ci !== undefined) return ci;
  const hooks = fakeWebhooks(s);
  if (hooks !== undefined) return hooks;
  const path = s.path.split("?")[0] ?? "";
  // A fork's sync: the pin is level with its parent (itself, for the fake).
  if (s.method === "POST" && path === "/forks/merge-upstream")
    return {
      status: 200,
      body: {
        mergeType: "none",
        branch: textOf(field(s.body, "branch")),
        parentId: 501,
      } satisfies Forks.MergedUpstream,
    };
  // A parent's forks, as its rows were written when each was made (under the pin's org): one public
  // fork of the caller's, and four since
  // transferred, made private or renamed (where a test's directory and readable have them now).
  if (s.method === "GET" && path === "/forks")
    return {
      status: 200,
      body: {
        forks: [
          {
            repoId: 501,
            ownerId: 1,
            name: "pin",
            visibility: "public",
            createdAt: 1_797_235_200_000,
          },
          {
            repoId: 502,
            ownerId: 1,
            name: "pin-private",
            visibility: "private",
            createdAt: 1_797_235_100_000,
          },
          {
            repoId: 503,
            ownerId: 1,
            name: "pin-public",
            visibility: "public",
            createdAt: 1_797_235_000_000,
          },
          {
            repoId: 504,
            ownerId: 1,
            name: "pin-hidden",
            visibility: "public",
            createdAt: 1_796_235_000_000,
          },
          {
            repoId: 505,
            ownerId: 1,
            name: "pin-made",
            visibility: "private",
            createdAt: 1_796_135_000_000,
          },
        ],
        next: null,
      } satisfies Forks.List,
    };
  // The ref log's pages (acceptance's whole-log format is answered elsewhere).
  if (
    s.method === "GET" &&
    path === "/log" &&
    !s.path.includes("format=acceptance")
  )
    return {
      status: 200,
      body: {
        items: [
          {
            seq: 6,
            ref: "refs/heads/main",
            old: "0".repeat(40),
            new: "a".repeat(40),
            by: { accountId: 101, ownerId: null },
            kind: "user",
            reason: "push",
            session: null,
            chain: [],
            at: 0,
            kept: false,
            replaced: false,
          },
        ],
        next: "6",
      } satisfies Repo.Page<Repo.RefUpdate>,
    };
  if (s.method === "GET" && path === "/refs/kept/removed")
    return {
      status: 200,
      body: {
        items: [
          {
            id: 3,
            ref: "refs/heads/topic",
            replacedAt: 0,
            removed: 1,
            by: { accountId: 101, ownerId: null },
            at: 60_000,
          },
        ],
        next: null,
      } satisfies Repo.Page<Refs.KeptRemoval>,
    };
  if (s.method === "DELETE" && /^\/refs\/kept(\/\d+)?$/.test(path))
    return { status: 202, body: { removed: 1 } satisfies Refs.KeptRemoved };
  if (s.method === "GET" && path === "/refs/kept")
    return {
      status: 200,
      body: {
        items: [
          {
            seq: 41,
            ref: "refs/heads/topic",
            oid: "c".repeat(40),
            peeled: null,
            at: 0,
            expiresAt: 90 * 86_400_000,
            reason: "force_push",
            by: { accountId: 101, ownerId: null },
            kind: "user",
          },
        ],
        next: null,
      } satisfies Repo.Page<Refs.KeptVal>,
    };
  // DELETE /refs?ref=: refs/heads/topic exists; any other ref doesn't.
  if (s.method === "DELETE" && path === "/refs") {
    const ref = new URL("https://repo" + s.path).searchParams.get("ref");
    return ref === "refs/heads/topic"
      ? {
          status: 200,
          body: { ref, oid: "c".repeat(40), kept: 42 } satisfies Refs.Deleted,
        }
      : {
          status: 422,
          body: { type: "validation", message: "Reference does not exist" },
        };
  }
  if (s.method === "POST" && /^\/refs\/kept\/\d+\/restore$/.test(path))
    return {
      status: 200,
      body: {
        ref: textOf(field(s.body, "ref")),
        oid: "c".repeat(40),
      } satisfies Refs.KeptRestored,
    };
  // A commit (commits-http.ts): a path named gone.md isn't there; changed.md changed since its base;
  // already.md is there as asked.
  if (s.method === "POST" && s.path === "/commits") {
    const edits = field(s.body, "edits");
    const paths = Array.isArray(edits)
      ? edits.map((e: unknown) => String(field(e, "path")))
      : [];
    if (paths.includes("gone.md"))
      return {
        status: 409,
        body: { type: "gone", message: "no file there now: gone.md" },
      };
    if (paths.includes("changed.md"))
      return {
        status: 409,
        body: {
          type: "changed",
          message: "changed since you read it: changed.md",
        },
      };
    // already.md is already as asked (a retry whose first try landed): the tip, nothing written.
    const already = paths.includes("already.md");
    return {
      status: 201,
      body: {
        commit: already ? "a".repeat(40) : "c".repeat(40),
        tree: "d".repeat(40),
        old: "a".repeat(40),
        blobs: Object.fromEntries(paths.map((p) => [p, "b".repeat(40)])),
        ...(already ? { already: true } : {}),
      } satisfies Commits.Committed,
    };
  }
  const issues = fakeIssues(s);
  if (issues !== undefined) return issues;
  return await fakeLog(s, log);
}

/**
 * A Repo's webhook 1 and its delivery 1, as the Repo answers its admin; any other hook is Not Found,
 * and so is every hook route to a caller who sends no seal (the repository isn't public).
 */
function fakeWebhooks(s: Sent): Answer | undefined {
  const path = s.path.split("?")[0] ?? "";
  if (!path.startsWith("/webhooks")) return undefined;
  if (s.authorization === null) return NOT_FOUND;
  const asked: unknown = s.body;
  const url = field(asked, "url");
  const hook: Webhooks.Val = {
    repoId: 501,
    webhookId: 1,
    name: "web",
    active: field(asked, "active") !== false,
    events: ["push"],
    config: {
      url: typeof url === "string" ? url : "https://hooks.example.com/",
      contentType: field(asked, "contentType") === "form" ? "form" : "json",
      insecureSsl: false,
      hasSecret: typeof field(asked, "secret") === "string",
    },
    lastResponse: { code: null, status: "unused", message: null },
    createdAt: 0,
    updatedAt: 0,
    version: "1",
  };
  const summary: Webhooks.DeliverySummary = {
    repoId: 501,
    deliveryId: 1,
    guid: "0b1c2d3e-0000-4000-8000-000000000001",
    webhookId: 1,
    event: "push",
    action: null,
    eventSeq: 6,
    redelivery: false,
    statusCode: 200,
    status: "OK",
    durationMs: 87,
    deliveredAt: 0,
    attempt: 1,
  };
  if (path === "/webhooks")
    return s.method === "POST"
      ? { status: 201, body: hook }
      : { status: 200, body: [hook] };
  if (!path.startsWith("/webhooks/1") || /^\/webhooks\/1\d/.test(path))
    return NOT_FOUND;
  if (path === "/webhooks/1")
    return s.method === "DELETE"
      ? { status: 204, body: null }
      : { status: 200, body: hook };
  if (path === "/webhooks/1/pings") return { status: 204, body: null };
  if (path === "/webhooks/1/deliveries")
    return {
      status: 200,
      body: {
        items: [summary],
        next: "1",
      } satisfies Repo.Page<Webhooks.DeliverySummary>,
    };
  if (path === "/webhooks/1/deliveries/1")
    return {
      status: 200,
      body: {
        ...summary,
        request: {
          headers: { "x-github-event": "push" },
          payload: '{"ref":"refs/heads/main"}',
          cut: null,
        },
        response: { headers: {}, payload: "ok", cut: null },
        redeliverable: true,
      } satisfies Webhooks.DeliveryVal,
    };
  if (path === "/webhooks/1/deliveries/1/attempts")
    return { status: 202, body: {} };
  return NOT_FOUND;
}

/** Who writes the fake's CI: the person. */
const CI_CREATOR = { accountId: 101, ownerId: null };

/** Check run 3 at `headOid`, named `name`, as the Repo answers it: completed, passing. */
function checkRun(headOid: string, name: string): Ci.CheckVal {
  return {
    repoId: 501,
    checkId: 3,
    version: "1",
    kind: "check",
    runId: null,
    attempt: null,
    suiteId: 2,
    key: null,
    needs: [],
    headOid,
    headBranch: null,
    name,
    status: "completed",
    conclusion: "success",
    steps: [],
    startedAt: null,
    completedAt: null,
    creator: CI_CREATOR,
    detailsUrl: null,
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
    logParts: 0,
    workflowName: null,
    runEvent: null,
    summaryBytes: null,
    cause: null,
    waitsFor: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

/** A status's state as asked, or pending for anything else. */
function statusState(v: unknown): Ci.StatusVal["state"] {
  return v === "error" || v === "failure" || v === "success" ? v : "pending";
}

/** A Repo's check runs, statuses, protection rules and CI log retention, its writer the person. */
function fakeCi(s: Sent): Answer | undefined {
  const creator = CI_CREATOR;
  const listed = /^\/ci\/commits\/([0-9a-f]+)\/checks(\?|$)/.exec(s.path);
  if (s.method === "GET" && listed !== null)
    return {
      status: 200,
      body: {
        items: [checkRun(listed[1] ?? "", "test")],
        next: "3",
        total: 2,
      } satisfies CheckPage,
    };
  if (s.method === "POST" && s.path === "/ci/checks")
    return {
      status: 201,
      body: checkRun(
        textOf(field(s.body, "headOid")),
        textOf(field(s.body, "name")),
      ),
    };
  // Suite 5 at commit a…a, by the person: one failing check of two.
  const suite: Ci.SuiteVal = {
    repoId: 501,
    suiteId: 5,
    headOid: "a".repeat(40),
    headBranch: "main",
    creator,
    runId: null,
    status: "completed",
    conclusion: "failure",
    checks: 2,
    createdAt: 1000,
    updatedAt: 2000,
  };
  if (s.method === "GET" && s.path === "/ci/suites/5")
    return { status: 200, body: suite };
  if (
    s.method === "GET" &&
    /^\/ci\/commits\/[0-9a-f]{40}\/suites$/.test(s.path)
  )
    return {
      status: 200,
      body: s.path.includes("a".repeat(40)) ? [suite] : [],
    };
  // Workflow 3 (ci.yml) and its run 8, attempt 1.
  const workflow: Ci.WorkflowVal = {
    repoId: 501,
    workflowId: 3,
    path: ".github/workflows/ci.yml",
    name: "CI",
    state: "active",
    canStart: true,
    unsupportedEvents: [],
    createdAt: 1000,
    updatedAt: 2000,
  };
  const run: Ci.RunVal = {
    repoId: 501,
    runId: 8,
    version: "1",
    workflowId: 3,
    workflowPath: ".github/workflows/ci.yml",
    workflowName: "CI",
    workflowState: "active",
    runNumber: 1,
    attempt: 1,
    title: "a change",
    event: "push",
    headOid: "a".repeat(40),
    headBranch: "refs/heads/main",
    actor: creator,
    triggeringActor: creator,
    status: "completed",
    conclusion: "success",
    suiteId: 2,
    cancelRequested: false,
    noSecrets: null,
    canceled: null,
    approved: null,
    dispatch: null,
    pulls: [],
    createdAt: 1000,
    updatedAt: 2000,
    startedAt: 1000,
  };
  if (s.method === "GET" && s.path.startsWith("/ci/workflows")) {
    if (/^\/ci\/workflows\/3\/runs/.test(s.path))
      return {
        status: 200,
        body: { items: [run], next: null, total: 1 } satisfies Ci.RunsPage,
      };
    if (s.path.startsWith("/ci/workflows/3"))
      return { status: 200, body: workflow };
    if (/^\/ci\/workflows(\?|$)/.test(s.path))
      return {
        status: 200,
        body: {
          items: [workflow],
          next: null,
          total: 1,
        } satisfies Ci.WorkflowsPage,
      };
  }
  if (s.method === "GET" && /^\/ci\/runs(\?|$)/.test(s.path))
    return {
      status: 200,
      body: { items: [run], next: null, total: 1 } satisfies Ci.RunsPage,
    };
  if (s.method === "GET" && s.path === "/ci/runs/8")
    return { status: 200, body: run };
  if (
    s.method === "GET" &&
    /^\/ci\/runs\/8(\/attempts\/\d+)?\/jobs/.test(s.path)
  )
    return {
      status: 200,
      body: {
        items: [],
        next: null,
        total: 0,
        states: { failed: 0, canceled: 0, running: 0, waiting: 0 },
        failing: [],
      } satisfies Ci.JobsPage,
    };
  if (
    s.method === "POST" &&
    (/^\/ci\/runs\/8\/(rerun|rerun-failed-jobs|approve)$/.test(s.path) ||
      s.path === "/ci/jobs/7/rerun")
  )
    return {
      status: 200,
      body: { runId: 8, attempt: 2, dispatchId: "d-8" } satisfies Ci.Rerun,
    };
  if (s.method === "POST" && s.path === "/ci/runs/8/cancel")
    return { status: 202, body: run };
  // Job 7, running, its log live in three parts; any other id is a check run, not a job.
  if (s.method === "GET" && /^\/ci\/jobs\/\d+$/.test(s.path))
    return {
      status: 200,
      body: {
        repoId: 501,
        checkId: Number(s.path.slice("/ci/jobs/".length)),
        version: "1",
        kind: s.path === "/ci/jobs/7" ? "job" : "check",
        runId: 8,
        attempt: 1,
        suiteId: 2,
        key: "test",
        needs: [],
        headOid: "a".repeat(40),
        headBranch: "main",
        name: "test",
        status: "in_progress",
        conclusion: null,
        steps: [],
        startedAt: 1000,
        completedAt: null,
        creator,
        detailsUrl: null,
        externalId: null,
        output: {
          title: null,
          summary: null,
          text: null,
          annotations: 0,
          annotationsDropped: 0,
        },
        log: "live",
        annotationsExpiredAt: null,
        logExpiresAt: null,
        logParts: 3,
        workflowName: "CI",
        runEvent: "push",
        summaryBytes: null,
        cause: null,
        waitsFor: null,
        createdAt: 1000,
        updatedAt: 1000,
      } satisfies Ci.CheckVal,
    };
  const live = /^\/ci\/jobs\/(7|9)\/log\/live/.exec(s.path);
  if (s.method === "GET" && live !== null) {
    const after = Number(
      new URL("https://repo" + s.path).searchParams.get("after") ?? "0",
    );
    return {
      status: 200,
      body: {
        jobId: Number(live[1]),
        status: "in_progress",
        complete: false,
        parts: 3,
        next: 3,
        text: ["one\n", "two\n", "three\n"].slice(after).join(""),
      } satisfies Ci.LiveLog,
    };
  }
  // A check run's annotations: check run 3 has one, past which it's the last page.
  if (s.method === "GET" && s.path.startsWith("/ci/checks/3/annotations"))
    return {
      status: 200,
      body: {
        items: s.path.includes("cursor=")
          ? []
          : [
              {
                repoId: 501,
                checkId: 3,
                annotationId: 9,
                path: "src/a b.ts",
                startLine: 4,
                endLine: 4,
                startColumn: 2,
                endColumn: 7,
                level: "warning",
                title: "Unused",
                message: "x is never read",
                rawDetails: null,
              },
            ],
        next: s.path.includes("limit=1") ? "9" : null,
        headOid: "e".repeat(40),
        total: 1,
        dropped: 0,
      } satisfies Ci.CheckAnnotations,
    };
  if (s.method === "GET" && /^\/ci\/checks\/\d+\/annotations/.test(s.path))
    return {
      status: 404,
      body: { type: "not-found", message: "check run 4 not found" },
    };
  if (s.method === "POST" && s.path.startsWith("/ci/statuses/"))
    return {
      status: 201,
      body: {
        repoId: 501,
        statusId: 4,
        oid: s.path.slice("/ci/statuses/".length),
        context: textOf(field(s.body, "context") ?? "default"),
        state: statusState(field(s.body, "state")),
        description: null,
        targetUrl: null,
        creator,
        createdAt: 0,
        updatedAt: 0,
      } satisfies Ci.StatusVal,
    };
  // Check run 3 at commit a…a, read or moved on; suite 5's check runs are it.
  const check = (): Ci.CheckVal => checkRun("a".repeat(40), "test");
  if ((s.method === "GET" || s.method === "PATCH") && s.path === "/ci/checks/3")
    return { status: 200, body: check() };
  if (s.method === "GET" && s.path.startsWith("/ci/suites/5/checks"))
    return {
      status: 200,
      body: {
        items: [check()],
        next: null,
        total: 1,
      } satisfies Ci.SuiteChecks,
    };
  // A commit's statuses: one, `ci`, passing.
  const commit =
    /^\/ci\/commits\/([0-9a-f]{40})\/(annotations|status|statuses|rollup)(\?|$)/.exec(
      s.path,
    );
  if (s.method === "GET" && commit !== null) {
    const oid = commit[1] ?? "";
    const status: Ci.StatusVal = {
      repoId: 501,
      statusId: 4,
      oid,
      context: "ci",
      state: "success",
      description: null,
      targetUrl: null,
      creator,
      createdAt: 0,
      updatedAt: 0,
    };
    switch (commit[2]) {
      case "annotations":
        return {
          status: 200,
          body: {
            oid,
            items: [],
            total: 0,
            dropped: 0,
          } satisfies Ci.CommitAnnotations,
        };
      case "status":
        return {
          status: 200,
          body: {
            oid,
            version: "1",
            state: "success",
            statuses: [status],
            totalCount: 1,
          } satisfies Ci.CombinedStatus,
        };
      case "statuses":
        return {
          status: 200,
          body: {
            items: [status],
            next: null,
          } satisfies Repo.Page<Ci.StatusVal>,
        };
      default:
        return {
          status: 200,
          body: {
            oid,
            checkRunsTotal: 1,
            statusesTotal: 1,
            checkCounts: [],
            statusCounts: [],
            checks: [check()],
            statuses: [status],
            next: null,
          } satisfies Ci.Rollup,
        };
    }
  }
  if (s.method === "GET" && s.path.startsWith("/ci/states?"))
    return {
      status: 200,
      body: [
        {
          oid: "a".repeat(40),
          state: "success",
          total: 1,
          failing: 0,
          pending: 0,
          canceled: 0,
        },
      ] satisfies Ci.CommitState[],
    };
  // Actions caches, as the Repo answers them: one entry, 3, keyed npm-linux.
  if (s.path.startsWith("/ci/caches")) {
    const entry: Ci.CacheEntry = {
      id: 3,
      ref: "refs/heads/main",
      key: "npm-linux",
      version: "v1",
      sizeInBytes: 4,
      createdAt: 0,
      lastAccessedAt: 1000,
    };
    if (s.path === "/ci/caches/usage")
      return {
        status: 200,
        body: {
          activeCachesSizeInBytes: 4,
          activeCachesCount: 1,
        } satisfies Ci.CacheUsage,
      };
    if (s.path === "/ci/caches/policy")
      return {
        status: 200,
        body: {
          maxBytes: s.method === "PUT" ? 5 * 1024 ** 3 : 10 * 1024 ** 3,
        } satisfies Ci.CachePolicy,
      };
    if (s.method === "DELETE")
      return {
        status: 200,
        body: { deleted: [entry], remaining: 0 } satisfies Ci.CachesDeleted,
      };
    return {
      status: 200,
      body: { totalCount: 1, caches: [entry] } satisfies Ci.Caches,
    };
  }
  // Actions secrets and variables, as the Repo answers them: TOKEN exists, a PUT of NEW makes one.
  if (s.path.startsWith("/ci/secrets")) {
    if (s.path === "/ci/secrets/public-key")
      return {
        status: 200,
        body: { keyId: "1234", key: "a2V5" } satisfies Ci.SecretsKey,
      };
    if (s.path.startsWith("/ci/secrets?"))
      return {
        status: 200,
        body: {
          totalCount: 1,
          secrets: [{ name: "TOKEN", createdAt: 0, updatedAt: 1000 }],
        } satisfies Ci.Secrets,
      };
    if (s.method === "PUT")
      return s.path.endsWith("/NEW")
        ? { status: 201, body: {} }
        : { status: 204, body: null };
    if (s.method === "DELETE") return { status: 204, body: null };
    return {
      status: 200,
      body: {
        name: "TOKEN",
        createdAt: 0,
        updatedAt: 1000,
      } satisfies Ci.SecretVal,
    };
  }
  if (s.path.startsWith("/ci/variables")) {
    if (s.path.startsWith("/ci/variables?"))
      return {
        status: 200,
        body: {
          totalCount: 1,
          variables: [
            { name: "REGION", value: "eu", createdAt: 0, updatedAt: 0 },
          ],
        } satisfies Ci.Variables,
      };
    if (s.method === "GET")
      return {
        status: 200,
        body: {
          name: "REGION",
          value: "eu",
          createdAt: 0,
          updatedAt: 0,
        } satisfies Ci.VariableVal,
      };
    return s.method === "POST"
      ? { status: 201, body: {} }
      : { status: 204, body: null };
  }
  // A running job's report of itself: echoed.
  if (s.path.startsWith("/ci/running/"))
    return { status: 200, body: { asked: s.method + " " + s.path } };
  // A workflow_dispatch: taken, at the branch asked.
  if (s.path === "/ci/workflows/dispatches" && s.method === "POST")
    return {
      status: 201,
      body: {
        dispatchId: "d-wd",
        workflow: ".github/workflows/ci.yml",
        ref: "refs/heads/main",
        sha: "a".repeat(40),
      } satisfies Ci.WorkflowDispatched,
    };
  // A workflow turned on or off: the workflow as it now is.
  if (s.path === "/ci/workflows/enabled" && s.method === "PUT")
    return { status: 200, body: workflow };
  // Artifacts: one ready artifact, 12, of run 8.
  if (s.path.startsWith("/ci/artifacts")) {
    const one: Ci.ArtifactVal = {
      repoId: 501,
      artifactId: 12,
      runId: 8,
      attempt: 1,
      jobId: 7,
      name: "dist",
      bytes: 4,
      digest: null,
      state: "ready",
      createdAt: 0,
      updatedAt: 0,
      expiresAt: 0,
      headOid: "a".repeat(40),
      headBranch: "main",
    };
    if (s.method === "DELETE") return { status: 204, body: null };
    if (s.path === "/ci/artifacts/12") return { status: 200, body: one };
    return {
      status: 200,
      body: { total: 1, artifacts: [one] } satisfies Awaited<
        ReturnType<typeof listArtifacts>
      >,
    };
  }
  // The CI log retention: 30 days set; a PUT answers the days asked, as the Repo would.
  if (s.path === "/ci/retention")
    return {
      status: 200,
      body: {
        days: s.method === "PUT" ? Number(field(s.body, "days")) : 30,
        maxDays: 90,
      } satisfies Ci.LogRetention,
    };
  if (s.path.startsWith("/protection/")) {
    if (s.method === "DELETE") return { status: 200, body: {} };
    return {
      status: 200,
      body: {
        pattern:
          "refs/heads/" +
          decodeURIComponent(s.path.slice("/protection/".length)),
        rule: {
          reviews: null,
          checks: null,
          enforceAdmins: true,
          linearHistory: false,
          forcePushes: false,
          deletions: false,
          lock: false,
          conversationResolution: false,
          bypass: [],
          bypassTeams: [],
          mergeQueue: null,
        },
        number: 1,
        migrated: false,
        updatedBy: 101,
        updatedAt: 0,
      } satisfies Protection.Val,
    };
  }
  return undefined;
}

/** A Repo's pulls, reviews, line comments and merge queue, as the collab fixtures answer. */
function fakePulls(s: Sent): Answer | undefined {
  const pull = COLLAB_FIXTURES.anAgentOpensAPull.answer;
  const path = s.path.split("?")[0] ?? "";
  const person = { accountId: 101, ownerId: null };
  if (s.method === "GET" && /^\/commits\/[0-9a-f]{40}\/pulls$/.test(path))
    return {
      status: 200,
      body: { items: [pull] } satisfies Awaited<
        ReturnType<typeof PullsClient.commitPulls>
      >,
    };
  if (s.method === "GET" && path === "/pulls")
    return {
      status: 200,
      body: {
        items: [{ ...pull, queue: null, checks: null }],
        next: null,
        counts: { open: 1, closed: 0 },
      } satisfies Issues.List<Pulls.Listed>,
    };
  if (s.method === "GET" && /^\/pulls\/\d+$/.test(path))
    return {
      status: 200,
      body: {
        ...pull,
        autoMerge: null,
        queue: null,
        queueEntry: null,
        queueRequired: false,
      } satisfies Pulls.Val,
    };
  // A pull edited: the pull as stored.
  if (/^\/pulls\/\d+$/.test(path))
    return { status: 200, body: pull satisfies Pulls.Stored };
  // The merge box: an unprotected base, nothing in the way.
  if (s.method === "GET" && /^\/pulls\/\d+\/merge$/.test(path))
    return {
      status: 200,
      body: {
        ...COLLAB_FIXTURES.anyoneReadsTheMergeBox.answer,
        gate: {
          ...COLLAB_FIXTURES.anyoneReadsTheMergeBox.answer.gate,
          mergeableState: "clean",
          blockers: [],
          bypassed: [],
        },
        allowed: ["merge", "squash", "rebase"],
        autoMerge: null,
        canMerge: true,
        canAutoMerge: true,
        codeOwners: null,
      } satisfies Merge.MergeBox,
    };
  if (s.method === "PUT" && /^\/pulls\/\d+\/merge$/.test(path))
    return {
      status: 200,
      body: {
        ok: true,
        oid: "f".repeat(40),
        method: "squash",
        merged: true,
        bypass: null,
      } satisfies Merge.Done,
    };
  if (s.method === "PUT" && /^\/pulls\/\d+\/update-branch$/.test(path))
    return {
      status: 200,
      body: {
        oid: "f".repeat(40),
        method: "merge",
      } satisfies Merge.UpdatedBranch,
    };
  if (s.method === "GET" && /^\/pulls\/\d+\/reviews(\?|$)/.test(path))
    return {
      status: 200,
      body: {
        items: [{ ...COLLAB_FIXTURES.theOwnerApproves.answer, author: person }],
        next: null,
      } satisfies Repo.Page<Pulls.ReviewVal>,
    };
  if (s.method === "POST" && /^\/pulls\/\d+\/reviews$/.test(path))
    return {
      status: 201,
      body: {
        ...COLLAB_FIXTURES.theOwnerApproves.answer,
        author: person,
      } satisfies Pulls.ReviewVal,
    };
  const line: Pulls.ReviewCommentVal = {
    repoId: 501,
    commentId: 7,
    pull: 5,
    threadResolved: false,
    reviewId: null,
    author: person,
    authorRelation: "owner",
    body: "Why?",
    path: "a",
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
  if (/^\/pulls\/\d+\/comments$/.test(path))
    return s.method === "GET"
      ? {
          status: 200,
          body: {
            items: [line],
            next: null,
          } satisfies Repo.Page<Pulls.ReviewCommentVal>,
        }
      : {
          status: 201,
          body: { ...line, commentId: 8 } satisfies Pulls.ReviewCommentVal,
        };
  // A review by id (3 is the owner's), its comments, the repository's comments, one comment (7),
  // and a thread (7, line 7 its only comment); any other id is the Repo's 404.
  const review: Pulls.ReviewVal = {
    ...COLLAB_FIXTURES.theOwnerApproves.answer,
    author: person,
  };
  const missing = {
    status: 404,
    body: { type: "not-found", message: "not found" },
  };
  // The caller's own pending review, 4, with draft 7.
  const pending: Pulls.ReviewVal = {
    ...review,
    reviewId: 4,
    state: "PENDING",
    body: "So far.",
    submittedAt: null,
  };
  // The draft names a team, which shares the review's one limit of teams with its summary.
  const drafts: Pulls.PendingReviewVal = {
    review: pending,
    comments: [
      {
        commentId: 7,
        path: "a",
        body: "Why? @acceptance/drafted",
        line: 1,
        side: "RIGHT",
        diffHunk: "",
        commitOid: "e".repeat(40),
      },
    ],
  };
  const ok = (body: unknown): Answer => ({ status: 200, body });
  const thread: Pulls.ReviewThreadVal = {
    threadId: 7,
    pull: 5,
    path: "a",
    resolved: null,
    outdated: false,
    comments: [line],
    more: false,
    replies: 0,
  };
  if (/^\/pulls\/\d+\/reviews\/pending$/.test(path))
    return s.method === "GET" ? ok(drafts) : { status: 204, body: null };
  if (/^\/pulls\/\d+\/reviews\/pending\/comments$/.test(path))
    return { status: 201, body: drafts };
  if (/^\/pulls\/\d+\/reviews\/pending\/events$/.test(path))
    return ok({
      ...review,
      reviewId: 4,
      body: textOf(field(s.body, "body")),
    } satisfies Pulls.ReviewVal);
  if (/^\/pulls\/\d+\/reviews\/3\/dismissals$/.test(path))
    return ok({
      ...review,
      reviewId: 3,
      state: "DISMISSED",
    } satisfies Pulls.ReviewVal);
  if (/^\/pulls\/\d+\/reviews\/\d+$/.test(path)) {
    if (path.endsWith("/reviews/4")) return ok(pending);
    if (!path.endsWith("/reviews/3")) return missing;
    return ok({
      ...review,
      reviewId: 3,
      body: s.method === "PUT" ? textOf(field(s.body, "body")) : review.body,
    } satisfies Pulls.ReviewVal);
  }
  if (/^\/pulls\/\d+\/suggestions$/.test(path))
    return {
      status: 201,
      body: {
        sha: "f".repeat(40),
        applied: numbersOf(field(s.body, "comments")),
        revision: 2,
      } satisfies Awaited<ReturnType<typeof PullsClient.applySuggestions>>,
    };
  if (/^\/pulls\/\d+\/auto-merge$/.test(path))
    return s.method === "PUT"
      ? ok(autoMergeOf(s.body, person) satisfies Pulls.AutoMerge)
      : { status: 204, body: null };
  const reaction: Issues.ReactionVal = {
    subject: "review-comment",
    subjectId: 7,
    account: 101,
    content: reactionOf(field(s.body, "content")),
    at: 1_700_000_000_000,
  };
  if (path === "/pulls/comments/7/reactions")
    return s.method === "GET"
      ? ok({
          items: ofContent(s.path, [reaction]),
          next: null,
        } satisfies Repo.Page<Issues.ReactionVal>)
      : { status: 201, body: reaction };
  if (/^\/pulls\/comments\/7\/(reactions\/[^/]+|resolution)$/.test(path))
    return { status: 204, body: null };
  if (s.method === "PATCH" && path === "/pulls/comments/7")
    return ok({
      ...line,
      body: textOf(field(s.body, "body")),
    } satisfies Pulls.ReviewCommentVal);
  if (s.method === "DELETE" && path === "/pulls/comments/7")
    return { status: 204, body: null };
  if (s.method === "GET" && /^\/pulls\/\d+\/reviews\/\d+\/comments$/.test(path))
    return {
      status: 200,
      body: {
        items: [{ ...line, reviewId: 3 }],
        next: "7",
      } satisfies Repo.Page<Pulls.ReviewCommentVal>,
    };
  if (s.method === "GET" && path === "/pulls/comments")
    return {
      status: 200,
      body: {
        items: [line],
        next: null,
      } satisfies Repo.Page<Pulls.ReviewCommentVal>,
    };
  if (s.method === "GET" && /^\/pulls\/comments\/\d+$/.test(path))
    return path === "/pulls/comments/7" ? { status: 200, body: line } : missing;
  if (s.method === "GET" && /^\/pulls\/\d+\/threads$/.test(path))
    return ok({
      items: [thread],
      next: null,
    } satisfies Repo.Page<Pulls.ReviewThreadVal>);
  if (s.method === "GET" && /^\/pulls\/\d+\/threads\/\d+$/.test(path))
    return path.endsWith("/threads/7") ? ok(thread) : missing;
  const entry: MergeQueue.EntryVal = {
    number: 5,
    title: pull.issue.title,
    author: pull.issue.author,
    base: "refs/heads/main",
    position: 1,
    state: "QUEUED",
    checks: null,
    enqueuer: person,
    jump: false,
    enqueuedAt: 0,
    head: "e".repeat(40),
    group: null,
    waitingAhead: false,
  };
  if (s.method === "PUT" && /^\/pulls\/\d+\/queue$/.test(path))
    return { status: 201, body: entry };
  if (s.method === "DELETE" && /^\/pulls\/\d+\/queue$/.test(path))
    return { status: 204, body: null };
  if (s.method === "GET" && path === "/merge-queue")
    return {
      status: 200,
      body: {
        base: "refs/heads/main",
        configuration: null,
        entries: [entry],
      } satisfies MergeQueue.QueueVal,
    };
  return undefined;
}

/** A reaction's content as asked, or a heart for anything else. */
function reactionOf(v: unknown): Issues.Reaction {
  return REACTIONS.find((r) => r === v) ?? "heart";
}

/** A body's list of numbers (suggestions' comment ids), the numbers among it. */
function numbersOf(v: unknown): number[] {
  return Array.isArray(v) ? v.filter((e) => typeof e === "number") : [];
}

/** PUT /pulls/:n/auto-merge's answer to `asked`: enabled by `by`, its method and message as asked. */
function autoMergeOf(asked: unknown, by: Repo.Actor): Pulls.AutoMerge {
  const method = field(asked, "method");
  const title = field(asked, "commitTitle");
  const message = field(asked, "commitMessage");
  return {
    enabledBy: by,
    method: method === "squash" || method === "rebase" ? method : "merge",
    commitTitle: typeof title === "string" ? title : null,
    commitMessage: typeof message === "string" ? message : null,
  };
}

/** The Repo's own filter: the reactions of `?content=`, or all of them. */
function ofContent<T extends { readonly content: unknown }>(
  path: string,
  reactions: readonly T[],
): readonly T[] {
  const only = new URLSearchParams(path.split("?")[1] ?? "").get("content");
  return only === null
    ? reactions
    : reactions.filter((r) => r.content === only);
}

/** A Repo's issues, comments, reactions, labels and milestones, as the collab fixtures answer. */
function fakeIssues(s: Sent): Answer | undefined {
  const issue: Issues.Val = COLLAB_FIXTURES.aPersonOpensAnIssue.answer;
  const state = field(s.body, "state");
  if (s.method === "POST" && s.path === "/issues")
    return {
      status: 201,
      body: {
        ...issue,
        kept: "no-files",
        refused: null,
      } satisfies Issues.Opened,
    };
  if (/^\/issues\/\d+$/.test(s.path))
    return {
      status: 200,
      body: {
        ...issue,
        state: state === "open" || state === "closed" ? state : issue.state,
      } satisfies Issues.Val,
    };
  if (s.method === "GET" && /^\/issues\/\d+\/comments(\?|$)/.test(s.path))
    return {
      status: 200,
      body: {
        items: [COLLAB_FIXTURES.anAgentComments.answer],
        next: null,
      } satisfies Repo.Page<Issues.CommentVal>,
    };
  if (s.method === "POST" && /^\/issues\/\d+\/comments$/.test(s.path))
    return { status: 201, body: COLLAB_FIXTURES.anAgentComments.answer };
  const comment: Issues.CommentVal = COLLAB_FIXTURES.anAgentComments.answer;
  const label: Issues.LabelVal = {
    repoId: 501,
    labelId: 9,
    name: "bug",
    color: "d73a4a",
    description: null,
    isDefault: true,
  };
  const milestone: Issues.MilestoneVal = {
    repoId: 501,
    number: 1,
    title: "v1",
    description: null,
    dueOn: null,
    state: "open",
    creator: { accountId: 101, ownerId: null },
    openIssues: 0,
    closedIssues: 0,
    createdAt: 0,
    updatedAt: 0,
    closedAt: null,
  };
  const event: Issues.EventVal = {
    eventId: 4,
    issue: 1,
    actor: { accountId: 101, ownerId: null },
    at: 1_700_000_000_000,
    data: { event: "labeled", label: { name: "bug", color: "d73a4a" } },
    source: null,
  };
  if (s.method === "GET" && /^\/issues(\?|$)/.test(s.path))
    return {
      status: 200,
      body: {
        items: [issue],
        next: null,
        counts: { open: 1, closed: 0 },
      } satisfies Issues.List<Issues.Val>,
    };
  if (s.method === "GET" && /^\/issues\/comments(\?|$)/.test(s.path))
    return {
      status: 200,
      body: {
        items: [comment],
        next: "1",
      } satisfies Repo.Page<Issues.CommentVal>,
    };
  if (/^\/issues\/comments\/\d+$/.test(s.path))
    return s.method === "DELETE"
      ? { status: 204, body: null }
      : {
          status: 200,
          body: {
            ...comment,
            body:
              s.method === "PATCH"
                ? textOf(field(s.body, "body"))
                : comment.body,
          } satisfies Issues.CommentVal,
        };
  // An issue's or a comment's reactions: a heart and a rocket, by mona.
  const subject = s.path.includes("/comments/") ? "issue-comment" : "issue";
  if (s.method === "GET" && /\/reactions(\?|$)/.test(s.path))
    return {
      status: 200,
      body: {
        items: ofContent(s.path, [
          {
            subject,
            subjectId: 1,
            account: 101,
            content: "heart",
            at: 1_700_000_000_000,
          },
          {
            subject,
            subjectId: 1,
            account: 101,
            content: "rocket",
            at: 1_700_000_000_001,
          },
        ]),
        next: null,
      } satisfies Repo.Page<Issues.ReactionVal>,
    };
  if (s.method === "DELETE" && /\/reactions\/[^/]+$/.test(s.path))
    return { status: 204, body: null };
  if (/^\/issues\/\d+\/labels(\/[^/]+)?$/.test(s.path))
    return {
      status: 200,
      body: { ...issue, labels: [label] } satisfies Issues.Val,
    };
  if (/^\/issues\/\d+\/assignees$/.test(s.path))
    return { status: 200, body: issue };
  if (s.method === "GET" && /^\/issues\/\d+\/sub_issues(\?|$)/.test(s.path))
    return {
      status: 200,
      body: {
        items: [{ ...issue, number: 2, parent: 1 }],
        order: [{ repoId: null, number: 2 }],
        next: null,
      } satisfies Issues.SubIssuePage,
    };
  if (
    /^\/issues\/\d+\/(sub_issues(\/priority)?|sub_issue|parent)$/.test(s.path)
  )
    return {
      status: 200,
      body: {
        ...issue,
        subIssues: { total: 1, completed: 0 },
      } satisfies Issues.Val,
    };
  if (
    s.method === "GET" &&
    /^\/issues\/\d+\/dependencies\/(blocked_by|blocking)(\?|$)/.test(s.path)
  )
    return {
      status: 200,
      body: {
        items: [{ ...issue, number: 2 }],
        next: null,
        elsewhere: [],
      } satisfies Issues.DependencyPage,
    };
  if (
    /^\/issues\/\d+\/dependencies(\/blocked_by(\/\d+)?|-elsewhere)$/.test(
      s.path,
    )
  )
    return {
      status: s.method === "POST" ? 201 : 200,
      body: {
        ...issue,
        dependencies: {
          blockedBy: 1,
          blocking: 0,
          totalBlockedBy: 2,
          totalBlocking: 0,
        },
      } satisfies Issues.Val,
    };
  if (/^\/issues\/\d+\/lock$/.test(s.path)) return { status: 204, body: null };
  if (s.method === "GET" && /^\/issues\/\d+\/events(\?|$)/.test(s.path))
    return {
      status: 200,
      body: {
        items: [
          event,
          // Linked to an issue in a repository the caller can't open (777), then to #2 here.
          {
            ...event,
            eventId: 20,
            data: { event: "blocked_by_added", issue: 5, repoId: 777 },
          },
          {
            ...event,
            eventId: 21,
            data: { event: "blocked_by_added", issue: 2 },
          },
        ],
        next: null,
      } satisfies Repo.Page<Issues.EventVal>,
    };
  if (s.method === "GET" && /^\/issues\/\d+\/timeline(\?|$)/.test(s.path))
    return {
      status: 200,
      body: {
        items: [
          { kind: "comment", comment },
          { kind: "event", event },
          // Mentioned by a pull request here, then by an issue in another repository.
          ...[501, 900].map((repoId, i): Issues.TimelineItem => ({
            kind: "event",
            event: {
              ...event,
              eventId: 8 + i,
              data: {
                event: "cross-referenced",
                sourceRepoId: repoId,
                sourceNumber: 4,
              },
              source: {
                repoId,
                number: 4,
                title: "Fix it",
                isPull: i === 0,
                state: i === 0 ? "closed" : null,
                draft: null,
                mergedAt: i === 0 ? 1_700_000_000_000 : null,
                closedAt: null,
                sentence: null,
              },
            },
          })),
          {
            kind: "event",
            event: {
              ...event,
              eventId: 10,
              data: {
                event: "closed",
                stateReason: "completed",
                commitOid: "c".repeat(40),
                pull: 4,
              },
            },
          },
        ],
        next: null,
      } satisfies Repo.Page<Issues.TimelineItem>,
    };
  // A picker's labels and milestones (?q=) answer with their total; a list's, a page.
  const picking = new URLSearchParams(s.path.split("?")[1] ?? "").has("q");
  if (s.method === "GET" && /^\/labels(\?|$)/.test(s.path))
    return {
      status: 200,
      body: picking
        ? ({
            items: [label],
            total: 1,
          } satisfies Issues.Picker<Issues.LabelVal>)
        : ({
            items: [label],
            next: "bug",
          } satisfies Repo.Page<Issues.LabelVal>),
    };
  if (s.method === "GET" && s.path.startsWith("/labels/"))
    return s.path === "/labels/bug"
      ? { status: 200, body: label }
      : { status: 404, body: { message: "label not found" } };
  if (s.method === "DELETE" && s.path.startsWith("/labels/"))
    return { status: 204, body: null };
  if (s.method === "GET" && /^\/milestones(\?|$)/.test(s.path))
    return {
      status: 200,
      body: picking
        ? ({
            items: [milestone],
            total: 1,
          } satisfies Issues.Picker<Issues.MilestoneVal>)
        : ({
            items: [milestone],
            next: null,
          } satisfies Repo.Page<Issues.MilestoneVal>),
    };
  if (/^\/milestones\/\d+$/.test(s.path))
    return s.method === "DELETE"
      ? { status: 204, body: null }
      : {
          status: 200,
          body: {
            ...milestone,
            state:
              state === "open" || state === "closed" ? state : milestone.state,
          } satisfies Issues.MilestoneVal,
        };
  if (s.method === "POST" && s.path.endsWith("/reactions"))
    return {
      status: 201,
      body: {
        subject,
        subjectId: 1,
        account: 101,
        content: reactionOf(field(s.body, "content")),
        at: 1_700_000_000_000,
      } satisfies Issues.ReactionVal,
    };
  if (s.method === "PUT" && s.path.startsWith("/labels/"))
    return {
      status: 200,
      body: {
        repoId: 501,
        labelId: 9,
        name: decodeURIComponent(s.path.slice("/labels/".length)),
        color: "ededed",
        description: null,
        isDefault: false,
      } satisfies Issues.LabelVal,
    };
  if (s.method === "POST" && s.path === "/milestones")
    return {
      status: 201,
      body: {
        repoId: 501,
        number: 1,
        title: textOf(field(s.body, "title")),
        description: null,
        dueOn: null,
        state: "open",
        creator: { accountId: 101, ownerId: null },
        openIssues: 0,
        closedIssues: 0,
        createdAt: 0,
        updatedAt: 0,
        closedAt: null,
      } satisfies Issues.MilestoneVal,
    };
  return undefined;
}

/** A Repo's `GET /log?format=acceptance` over `log`, already named: S(api, acceptance). */
async function fakeLog(
  s: Sent,
  log: readonly Refs.AcceptanceLogEntry[],
): Promise<Answer> {
  const opened = await claimsOr(s, "repo", ACCEPTANCE);
  if (isAnswer(opened)) return opened;
  if (s.path !== "/log?format=acceptance")
    return { status: 404, body: { message: "Not Found" } };
  return { status: 200, body: log };
}

// ---- the directory ----

/**
 * The acceptance org (1), the acceptance agents' holder (2), a person, the acceptance agents,
 * another owner's agent, a repository.
 */
const DIRECTORY = {
  accounts: [
    { id: 1, login: "acceptance", type: "Organization" },
    { id: 2, login: "acceptance-agents", type: "User" },
    { id: 101, login: "mona", type: "User" },
    // An org with an agent list (acceptance has none).
    { id: 3, login: "octo-org", type: "Organization" },
  ],
  agents: [
    { id: 2 ** 40 + 1, owner_id: 2, name: "w" },
    { id: 2 ** 40 + 2, owner_id: 2, name: "r" },
    { id: 2 ** 40 + 1025, owner_id: 101, name: "scout" },
    // The acceptance org's own agent: its owners set its caps.
    { id: 2 ** 40 + 2049, owner_id: 1, name: "deployer" },
    // An agent of the person's that was retired: read as it was left, written to never.
    { id: 2 ** 40 + 1026, owner_id: 101, name: "gone", retired_at: 7 },
  ],
  repos: [{ id: 501, owner_id: 1, name: "pin" }],
} as const;

/** mona's one Project, as the directory's projects row joined to its owner reads it. */
const FAKE_PROJECT_ROW = {
  id: 7,
  owner_id: 101,
  login: "mona",
  type: "User",
  number: 1,
  title: "Board",
  public: 1,
  closed: 0,
  template: 0,
  folder: null,
  short_description: null,
  readme: null,
  items: 2,
  fields: 3,
  created_at: 1,
  updated_at: 1,
} as const;

/** acceptance's one Project: an organization's. */
const FAKE_ORG_PROJECT_ROW = {
  ...FAKE_PROJECT_ROW,
  id: 8,
  owner_id: 1,
  login: "acceptance",
  type: "Organization",
} as const;
const FAKE_PROJECT_ROWS = [FAKE_PROJECT_ROW, FAKE_ORG_PROJECT_ROW];

/**
 * What the lists of Projects read (listedProjects): the two above, and three more of mona's: one
 * private and linked to acceptance/pin (501), one closed, one titled to sort first. Only the lists
 * read these, so the rest of the suite sees the two.
 */
const FAKE_LISTED_ROWS: readonly ListedRow[] = [
  { ...FAKE_PROJECT_ROW, repos: [] },
  { ...FAKE_ORG_PROJECT_ROW, repos: [501] },
  {
    ...FAKE_PROJECT_ROW,
    id: 9,
    number: 2,
    title: "Secret plans",
    public: 0,
    created_at: 2,
    updated_at: 9,
    repos: [501],
  },
  {
    ...FAKE_PROJECT_ROW,
    id: 10,
    number: 3,
    title: "Old road",
    closed: 1,
    created_at: 3,
    updated_at: 3,
    repos: [],
  },
  {
    ...FAKE_PROJECT_ROW,
    id: 11,
    number: 4,
    title: "Alpha",
    created_at: 4,
    updated_at: 4,
    repos: [],
  },
];

const WRITER_ID = DIRECTORY.agents[0].id;
const READER_ID = DIRECTORY.agents[1].id;
const SCOUT_ID = DIRECTORY.agents[2].id;

type D1SessionLike = ReturnType<D1Like["withSession"]>;
type D1StatementLike = ReturnType<D1SessionLike["prepare"]>;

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
    retired_at: "retired_at" in g ? g.retired_at : null,
    revoked: 0,
    created_at: 1,
    placeholder: 0,
  };
}

/** A repository's row as the directory's reads by id and by name answer it. */
function repoRow(
  r: FakeRepoRow,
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

/** The directory's reads, answered from DIRECTORY by which of read.ts's statements is asked. */
/** A repository row the fake directory answers: DIRECTORY's, and a test's own. */
interface FakeRepoRow {
  readonly id: number;
  readonly owner_id: number;
  readonly name: string;
  /** Its parent's id, for a repository's wiki. */
  readonly wiki_of?: number | undefined;
}

function directoryRows(
  sql: string,
  params: readonly unknown[],
  extra: readonly FakeRepoRow[] = [],
  siteAdmins: readonly number[] = [...SITE_ADMINS],
): unknown[] {
  const repos: readonly FakeRepoRow[] = [...DIRECTORY.repos, ...extra];
  const lc = (x: unknown) => (typeof x === "string" ? x.toLowerCase() : "");
  // Every agent's block is the acceptance owner's (501).
  if (sql.includes("FROM id_blocks WHERE b IN"))
    return (JSON.parse(String(params[0])) as number[]).map((b) => ({
      b,
      owner_id: 501,
    }));
  if (sql.includes("FROM repo_tenants WHERE id = ?"))
    return repos
      .filter((r) => r.id === params[0])
      .map((r): RowOf<typeof repoTenantQuery> => ({ tenant: r.owner_id }));
  if (sql.includes("repo_redirects")) {
    const [owner, , , name] = params;
    // isWikiNamed: only whose wiki the repository of that name is.
    if (sql.startsWith("SELECT w.wiki_of"))
      return repos
        .filter(
          (r) =>
            r.name === lc(name) &&
            DIRECTORY.accounts.some(
              (o) => o.id === r.owner_id && o.login === lc(owner),
            ),
        )
        .map((r) => ({ wiki_of: r.wiki_of ?? null }));
    return repos.flatMap((r) => {
      const o = DIRECTORY.accounts.find((a) => a.id === r.owner_id);
      return o !== undefined && o.login === lc(owner) && r.name === lc(name)
        ? [repoRow(r, o) satisfies RowOf<typeof repoByNameQuery>]
        : [];
    });
  }
  if (
    sql.includes("FROM repos r JOIN accounts a") &&
    sql.includes("json_each")
  ) {
    const ids = jsonParam(params);
    return repos.flatMap((r) => {
      const o = DIRECTORY.accounts.find((a) => a.id === r.owner_id);
      return o !== undefined && ids.includes(r.id) ? [repoRow(r, o)] : [];
    });
  }
  // inOwnTreeQuery: no agent here was made by an agent, so an agent's own tree above it is itself.
  if (sql.startsWith("WITH RECURSIVE p (agent, root)"))
    return jsonParam(params).flatMap((pair: unknown) => {
      if (!Array.isArray(pair)) return [];
      const agent: unknown = pair[0];
      const root: unknown = pair[1];
      return typeof agent === "number" && agent === root
        ? [{ agent, root } satisfies RowOf<typeof inOwnTreeQuery>]
        : [];
    });
  if (sql.includes("FROM json_each(?) p"))
    return jsonParam(params).flatMap((pair) => {
      if (!Array.isArray(pair)) return [];
      const owner: unknown = pair[0];
      const name: unknown = pair[1];
      return DIRECTORY.agents.flatMap((g) => {
        const row = agentRow(g);
        const live = !sql.includes("g.retired_at IS NULL");
        return row.owner === owner &&
          g.name === name &&
          (live || row.retired_at === null)
          ? [
              {
                ...row,
                asked: row.owner + "/" + g.name,
              } satisfies RowOf<typeof agentsByLoginsQuery>,
            ]
          : [];
      });
    });
  if (sql.startsWith("WITH asked (lc)")) {
    const asked = jsonParam(params).map(lc);
    return DIRECTORY.accounts
      .filter((a) => asked.includes(a.login))
      .map((a): RowOf<typeof accountsByLoginsQuery> => ({
        ...accountRow(a),
        asked: a.login,
      }));
  }
  // GitHub's Projects (project-reads.ts): mona's Project 7 and acceptance's 8, each number 1, by number and as a page.
  if (sql.includes("JOIN projects p ON p.owner_id = a.id WHERE a.login_lc = ?"))
    return FAKE_PROJECT_ROWS.filter((p) => p.login === lc(params[0]));
  const listed = listedAnswer(sql, params, FAKE_LISTED_ROWS);
  if (listed !== undefined) return listed;
  // REST's list of an owner's Projects finds the owner first (projects-ops getProjects).
  if (sql === "SELECT id, type FROM accounts WHERE login_lc = ?")
    return DIRECTORY.accounts
      .filter((a) => a.login === lc(params[0]))
      .map((a) => ({ id: a.id, type: a.type }));
  if (
    sql.includes(
      "FROM projects p JOIN accounts a ON a.id = p.owner_id WHERE p.id IN (",
    )
  )
    return FAKE_PROJECT_ROWS.filter((p) => params.includes(p.id));
  // Every Project on the instance, for its backup (instanceProjects).
  if (sql.includes("WHERE p.id > ? ORDER BY p.id LIMIT ?"))
    return FAKE_PROJECT_ROWS.filter((p) => p.id > Number(params[0])).map(
      (p) => ({ id: p.id, owner: p.login, number: p.number }),
    );
  if (sql.includes("FROM accounts a WHERE a.id IN")) {
    const ids = jsonParam(params);
    return DIRECTORY.accounts.filter((a) => ids.includes(a.id)).map(accountRow);
  }
  // The accounts export (exportAccounts): accounts and live owned agents ("owner/name") by login
  // after the first param, up to the second. Before the agents' lookup by id, which it also matches.
  if (sql.includes("FROM accounts WHERE login_lc > ?1 UNION ALL")) {
    const [after, n] = params;
    const agents = DIRECTORY.agents.map((g) => {
      const owner = DIRECTORY.accounts.find((a) => a.id === g.owner_id);
      const login = `${owner?.login ?? ""}/${g.name}`;
      return {
        id: g.id,
        login,
        type: "Bot",
        created_at: 1,
        creator_id: null,
        revoked: 0,
        retired_at: null,
        login_v: 0,
        login_lc: login,
      };
    });
    return [
      ...DIRECTORY.accounts.map((a) => ({
        ...accountRow(a),
        login_lc: a.login,
      })),
      ...agents,
    ]
      .sort((a, b) => (a.login < b.login ? -1 : 1))
      .filter((a) => a.login > String(after))
      .slice(0, Number(n));
  }
  if (sql.includes("FROM agents g JOIN accounts a ON a.id = g.owner_id")) {
    const ids = jsonParam(params);
    return DIRECTORY.agents.filter((g) => ids.includes(g.id)).map(agentRow);
  }
  // The instance's repositories (instanceRepos), by id after the first param, up to the second.
  if (
    sql.includes(
      "FROM repos r JOIN accounts a ON a.id = r.owner_id WHERE r.id > ?",
    )
  ) {
    const [after, n] = params;
    return repos
      .filter((r) => r.id > Number(after))
      .slice(0, Number(n))
      .map((r) => ({
        id: r.id,
        owner: DIRECTORY.accounts.find((a) => a.id === r.owner_id)?.login ?? "",
        name: r.name,
        created_at: 1,
      }));
  }
  // Organizations with no owner who can act (org-owners.ts): one, while another hasn't told its owners.
  if (sql.includes("EXISTS (SELECT 1 FROM org_owners x"))
    return [{ id: 501, login: "acceptance" }];
  if (sql.includes("org_owners_told WHERE at IS NULL) AS complete"))
    return [{ complete: 0 }];
  if (sql.includes("FROM org_owners_told WHERE at IS NULL ORDER BY random()"))
    return [{ id: 501 }];
  // The site administrators by login (siteAdminsBetween), from the start: `siteAdmins`' accounts.
  if (sql.includes("WHERE a.site_admin = 1 AND a.login_lc > ?")) {
    const n = Number(params.at(-1));
    return [...DIRECTORY.accounts]
      .filter((a) => siteAdmins.includes(a.id))
      .sort((a, b) => (a.login < b.login ? -1 : 1))
      .slice(0, n)
      .map(accountRow);
  }
  throw new Error("the fake directory doesn't answer: " + sql);
}

/** A D1 over directoryRows; each query or batch is one call in `sent`, to "directory". */
function fakeDirectory(
  sent: Sent[],
  extra: readonly FakeRepoRow[] = [],
  siteAdmins?: readonly number[],
): D1Like {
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
        return Promise.resolve({
          results: directoryRows(sql, params, extra, siteAdmins) as T[],
        });
      },
    };
    rowsOf.set(st, () => directoryRows(sql, params, extra, siteAdmins));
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

// ---- a world ----

/** A world of fakes, and the bindings api's service is handed. */
interface FakeWorld {
  readonly bindings: Bindings;
  readonly accounts: Readonly<Record<AccountName, FakeAccount>>;
  readonly sent: Sent[];
  readonly anon: FakeLimiter;
  readonly verify: FakeLimiter;
  /** Signed-out reads of Agents pages. */
  readonly now: FakeLimiter;
  readonly credentials: FakeLimiter;
  /** Every subrequest made: the calls the fakes received and the limiters' charges. */
  subrequests(): number;
  /** The calls that make or change something: an agent, a repository, grants. */
  writes(): readonly Sent[];
}

interface FakeOptions {
  /** The VAPID public key api answers GET /user/push with; "" (push off) unless given. */
  readonly vapidPublicKey?: string | undefined;
  /** The repository's acceptance log, as repo names it, for its `GET /log?format=acceptance`. */
  readonly log?: readonly Refs.AcceptanceLogEntry[] | undefined;
  /** ACCEPTANCE_TOKEN; the pool's by default. */
  readonly acceptanceToken?: string | undefined;
  readonly anonAllow?: number | undefined;
  /** What VerifyLimiter allows each key: credentials checked from one address. */
  readonly verifyAllow?: number | undefined;
  /** People who already hold a direct grant on the repository (the Tenant changes theirs at once). */
  readonly granted?: readonly number[] | undefined;
  /** Whether the Repo hides the repository from the caller (its GET / answers 404). */
  readonly hidden?: boolean | undefined;
  /** How many grant calls the Tenant fails (503) before it answers. */
  readonly grantFailures?: number | undefined;
  /** Whether the credential was revoked since its seal was cached: POST /rate/charge answers 401. */
  readonly revoked?: boolean | undefined;
  /** What an Account's POST /rate/charge says: refused, by which limit, or not (null, the default). */
  readonly rateRefused?: RateState["refused"] | undefined;
  /** What mona/scout's Account and the repository's Tenant say for the reach read. */
  readonly reach?: FakeReach | undefined;
  /** More repositories the directory has, beside DIRECTORY's. */
  readonly repos?: readonly FakeRepoRow[] | undefined;
  /** Whom the directory flags a site administrator (auth's are SITE_ADMINS whatever this says). */
  readonly siteAdmins?: readonly number[] | undefined;
  /** A test's own Repo answers, asked before the shared ones (undefined: not this test's). */
  readonly repo?: ((s: Sent) => Answer | undefined) | undefined;
  /** The acceptance org's one-member and one-team reads (fakeOrgReach) answer first (org-reads.test). */
  readonly orgReads?: boolean | undefined;
  /** A test's own RepoService answers, asked before the shared ones (undefined: not this test's). */
  readonly service?: ((s: Sent) => Answer | undefined) | undefined;
  /** A test's own Inbox answers (undefined: the Inbox answers 404, as one never made). */
  readonly inbox?: ((s: Sent) => Answer | undefined) | undefined;
  /** A test's own Account answers, asked before the shared ones (undefined: not this test's). */
  readonly account?: ((s: Sent) => Answer | undefined) | undefined;
  /** A RunnerQueue's answers (undefined: 404). */
  readonly runnerQueue?: ((s: Sent) => Answer | undefined) | undefined;
  /** A Project's answers (undefined: 404, as one never made). */
  readonly project?: ((s: Sent) => Answer | undefined) | undefined;
  /** A repository's keys object's answers (undefined: 404). */
  readonly keys?: ((s: Sent) => Answer | undefined) | undefined;
  /** The engine's EngineService (the scheduled backup's /backup); 404 unless given. */
  readonly engine?: ((s: Sent) => Answer | undefined) | undefined;
  /** A test's own Tenant answers, asked before the shared ones (undefined: not this test's). */
  readonly tenant?: ((s: Sent) => Answer | undefined) | undefined;
  /** The VERSION binding a deploy gives api (undefined: none, as in the Vitest pool). */
  readonly version?: { readonly id: string; readonly tag: string } | undefined;
}

/** The reach read's answers: scout's live session, whether it's spent, and roles on acceptance/pin. */
interface FakeReach {
  readonly session: {
    readonly state: "starting" | "running" | "asleep" | "stopping";
    readonly goal:
      | { readonly repo: string; readonly number: number }
      | { readonly repo: string; readonly path: string }
      | null;
    readonly machine: boolean;
  } | null;
  readonly exhausted: boolean;
  /** Each account's role on acceptance/pin; one not named has none. */
  readonly roles: Readonly<Record<number, Reach.Role>>;
  /** Who may read scout's sessions besides mona, its person. */
  readonly sees?: readonly number[] | undefined;
  /** acceptance/pin is public: anyone reads it. */
  readonly open?: boolean | undefined;
  /** The branches a direct grant keeps an account's writes to; one not named has no limit. */
  readonly refs?: Readonly<Record<number, readonly string[]>> | undefined;
  /** What scout's own grant limits it to; undefined: nothing. */
  readonly grant?:
    | {
        readonly repos: readonly number[] | "all";
        readonly refs: readonly string[] | null;
        readonly paths: readonly string[] | null;
      }
    | undefined;
}

const REACH_DEFAULT: FakeReach = {
  session: {
    state: "running",
    goal: { repo: "acceptance/pin", number: 7 },
    machine: false,
  },
  exhausted: false,
  roles: {},
};

const REACH: Accept = { iss: ["api"], purpose: "reach" };

/** scout's Account `GET /session/reach`: S(api, reach) on the viewer's seal. */
async function fakeAccountReach(s: Sent, reach: FakeReach): Promise<Answer> {
  if (s.method !== "GET" || s.path !== "/session/reach") return NOT_FOUND;
  const opened = await claimsOr(s, "auth", REACH);
  if (isAnswer(opened)) return opened;
  const acting = opened.claims.kind === "service" ? opened.claims.acting : null;
  const viewer =
    acting !== null && acting.kind === "on" && "id" in acting.claims
      ? acting.claims.id
      : null;
  return {
    status: 200,
    body: {
      ownerId: 101,
      creatorId: 101,
      chain: [101],
      grant: reach.grant ?? null,
      session: reach.session,
      exhausted: reach.exhausted,
      manage: viewer === 101,
      sees: viewer === 101 || reach.sees?.includes(viewer ?? 0) === true,
    } satisfies Session.Reach,
  };
}

/**
 * The acceptance org's people and teams, as its Tenant's reach reads answer a principal's seal:
 * mona (101) is its only member, an owner, and on its one team, core (3); anyone else is outside
 * and gets the 404 requireInside answers. undefined for any other call.
 */
const ORG_TEAM: Reach.Team = {
  teamId: 3,
  slug: "core",
  name: "Core",
  members: 1,
};

async function fakeOrgReach(s: Sent): Promise<Answer | undefined> {
  const [path, search] = s.path.split("?");
  const bySlug = /^\/reach\/teams\/by-slug\/([^/]+)$/.exec(path ?? "");
  const teamMembers = /^\/reach\/teams\/(\d+)\/members$/.exec(path ?? "");
  const which = s.method === "POST" && path === "/reach/members/which";
  if (
    !which &&
    !(s.method === "GET" && (bySlug !== null || teamMembers !== null))
  )
    return undefined;
  const opened = await openAt(s.authorization, "repo");
  const id =
    opened !== undefined && "id" in opened.claims ? opened.claims.id : null;
  if (id === null)
    return { status: 401, body: { type: "unauthenticated", message: "No" } };
  if (id !== 101) return NOT_FOUND;
  if (which) {
    const ids = field(s.body, "ids");
    const asked = Array.isArray(ids) ? ids : [];
    return {
      status: 200,
      body: {
        members: [],
        owners: asked.filter((x) => x === 101),
        // Only 101 gets this far: the org's owner.
        caller: "owner",
      } satisfies Reach.WhichAnswer,
    };
  }
  if (bySlug !== null) {
    if (bySlug[1] !== ORG_TEAM.slug) return NOT_FOUND;
    const account = new URLSearchParams(search ?? "").get("account");
    return {
      status: 200,
      body: {
        team: ORG_TEAM,
        // mona maintains it; her agent mona/scout is a member.
        onTeam:
          account === null
            ? null
            : account === "101" || account === String(2 ** 40 + 1025),
        role:
          account === "101"
            ? "maintainer"
            : account === String(2 ** 40 + 1025)
              ? "member"
              : null,
      } satisfies Reach.TeamNamedAnswer,
    };
  }
  if (teamMembers?.[1] !== String(ORG_TEAM.teamId)) return NOT_FOUND;
  // Its one member, mona, its maintainer: ?role=member leaves none.
  const members: Reach.TeamMember[] =
    new URLSearchParams(search ?? "").get("role") === "member"
      ? []
      : [{ accountId: 101, role: "maintainer" }];
  return {
    status: 200,
    body: {
      accountIds: members.map((m) => m.accountId),
      members,
      next: null,
    } satisfies Reach.TeamMembersAnswer,
  };
}

/** A Tenant's `POST /reach/roles` for the reach read: S(api, reach). */
async function fakeTenantRoles(s: Sent, reach: FakeReach): Promise<Answer> {
  const opened = await claimsOr(s, "repo", REACH);
  if (isAnswer(opened)) return opened;
  const repos = field(s.body, "repos");
  const accounts = field(s.body, "accounts");
  if (!Array.isArray(repos) || !Array.isArray(accounts))
    return { status: 400, body: { message: "repos and accounts" } };
  const roles = accounts.flatMap((id: unknown) => {
    const role = typeof id === "number" ? reach.roles[id] : undefined;
    return role === undefined || typeof id !== "number"
      ? []
      : [
          {
            repoId: 501,
            accountId: id,
            role,
            refs: reach.refs?.[id] ?? null,
            paths: null,
          },
        ];
  });
  return { status: 200, body: { roles } satisfies Reach.RolesAnswer };
}

/** A Tenant's `GET /reach/mentioned` for a comment box: S(api, reach) on the viewer's seal. */
async function fakeTenantMentioned(s: Sent, reach: FakeReach): Promise<Answer> {
  const opened = await claimsOr(s, "repo", REACH);
  if (isAnswer(opened)) return opened;
  const acting = opened.claims.kind === "service" ? opened.claims.acting : null;
  const viewer =
    acting !== null && acting.kind === "on" && "id" in acting.claims
      ? acting.claims.id
      : 0;
  const agentId = Number(
    new URL("https://t" + s.path).searchParams.get("agentId"),
  );
  const reads = reach.open === true || reach.roles[viewer] !== undefined;
  return {
    status: 200,
    body: {
      reads,
      works: reads && reach.roles[agentId] !== undefined,
      writes: ["write", "maintain", "admin"].includes(
        reach.roles[viewer] ?? "",
      ),
    } satisfies Reach.MentionedAnswer,
  };
}

function fakeWorld(options: FakeOptions = {}): FakeWorld {
  const sent: Sent[] = [];
  const anon = new FakeLimiter(options.anonAllow);
  const verify = new FakeLimiter(options.verifyAllow);
  const credentials = new FakeLimiter();
  const now = new FakeLimiter();
  const accounts = newAccounts();
  const known = Object.values(accounts);
  const log = options.log ?? [];
  const grantFailures = { left: options.grantFailures ?? 0 };
  return {
    accounts,
    bindings: {
      AuthService: fakeStub("auth", "", sent, (s) => fakeAuth(s, known)),
      RepoService: fakeStub(
        "repo-service",
        "",
        sent,
        async (s) => options.service?.(s) ?? (await fakeRepoService(s)),
      ),
      AccountDomain: {
        getByName: (name: string) =>
          fakeStub(
            "account",
            name,
            sent,
            (st) =>
              options.account?.(st) ??
              (st.path === "/session/reach"
                ? fakeAccountReach(st, options.reach ?? REACH_DEFAULT)
                : st.method === "POST" && st.path === "/rate/late"
                  ? fakeRateLate(st)
                  : st.method === "POST" && st.path === "/rate/charge"
                    ? fakeRateCharge(
                        st,
                        options.rateRefused ?? null,
                        options.revoked ?? false,
                      )
                    : fullTokenRefused(st).then((no) => no ?? fakeAccount(st))),
          ),
      },
      RunnerQueueDomain: {
        getByName: (name: string) =>
          fakeStub(
            "runner-queue",
            name,
            sent,
            (st) => options.runnerQueue?.(st) ?? NOT_FOUND,
          ),
      },
      KeysDomain: {
        getByName: (name: string) =>
          fakeStub("keys", name, sent, (st) => options.keys?.(st) ?? NOT_FOUND),
      },
      EngineService: fakeStub(
        "engine",
        "",
        sent,
        (st) => options.engine?.(st) ?? NOT_FOUND,
      ),
      ProjectDomain: {
        getByName: (name: string) =>
          fakeStub(
            "project",
            name,
            sent,
            (st) => options.project?.(st) ?? NOT_FOUND,
          ),
      },
      InboxDomain: {
        getByName: (name: string) =>
          fakeStub(
            "inbox",
            name,
            sent,
            (st) => options.inbox?.(st) ?? NOT_FOUND,
          ),
      },
      TenantDomain: {
        getByName: (name: string) =>
          fakeStub(
            "tenant",
            name,
            sent,
            async (s) =>
              options.tenant?.(s) ??
              (s.path === "/places"
                ? { status: 200, body: PLACES_STATE }
                : s.path === "/reach/roles"
                  ? await fakeTenantRoles(s, options.reach ?? REACH_DEFAULT)
                  : s.path.startsWith("/reach/mentioned?")
                    ? await fakeTenantMentioned(
                        s,
                        options.reach ?? REACH_DEFAULT,
                      )
                    : ((options.orgReads === true
                        ? await fakeOrgReach(s)
                        : undefined) ??
                      (await fakeTenant(s, grantFailures, options.granted)))),
          ),
      },
      RepoDomain: {
        getByName: (name: string) =>
          fakeStub(
            "repo",
            name,
            sent,
            async (s) =>
              options.repo?.(s) ??
              (await fakeRepo(s, log, options.hidden ?? false)),
          ),
      },
      directory: fakeDirectory(sent, options.repos ?? [], options.siteAdmins),
      AnonLimiter: anon,
      CredentialLimiter: credentials,
      VerifyLimiter: verify,
      NowLimiter: now,
      SERVICE_KEYS: env.SERVICE_KEYS,
      ACCEPTANCE_TOKEN: options.acceptanceToken ?? env.ACCEPTANCE_TOKEN,
      PRINCIPAL_PUBLIC_KEYS: env.PRINCIPAL_PUBLIC_KEYS,
      SERVICE_PUBLIC_KEYS: env.SERVICE_PUBLIC_KEYS,
      PUBLIC_ORIGIN: env.PUBLIC_ORIGIN,
      MCP_ORIGIN: env.MCP_ORIGIN,
      VAPID_PUBLIC_KEY: options.vapidPublicKey ?? "",
      VERSION: options.version,
    },
    sent,
    anon,
    verify,
    now,
    credentials,
    subrequests: () =>
      sent.length +
      anon.keys.length +
      verify.keys.length +
      now.keys.length +
      credentials.keys.length,
    writes: () =>
      sent.filter(
        (s) =>
          (s.to === "auth" && s.path === "/service/acceptance/agents") ||
          s.to === "repo-service" ||
          s.to === "tenant",
      ),
  };
}

/** The n-th update of an acceptance log, made by `agent` ("" for no one). */
function update(n: number, agent: string): Refs.AcceptanceLogEntry {
  return {
    agent,
    ref: "refs/heads/main",
    old: n === 1 ? "0".repeat(40) : String(n - 1).padStart(40, "a"),
    new: String(n).padStart(40, "a"),
  };
}

/** The service claim a fake callee received, opened at `self`: its issuer, purpose and acting. */
async function claimAt(
  s: Sent,
  self: IssuerName,
): Promise<{
  readonly iss: IssuerName;
  readonly purpose: string;
  readonly acting: string;
}> {
  const opened = await openAt(s.authorization, self);
  if (opened === undefined || opened.claims.kind !== "service")
    throw new Error("not a service claim");
  return {
    iss: opened.iss,
    purpose: opened.claims.purpose,
    acting: opened.claims.acting.kind,
  };
}

export type { AccountName, Answer, FakeReach, FakeWorld, Sent };
export {
  ADMIN,
  DIRECTORY,
  MADE_ACCOUNT_ID,
  NEW_REPO_ID,
  REPO_VIEW,
  READER_ID,
  CHECKED,
  RECLAIM_STATE,
  SCOUT_ID,
  TAKEN_AGENT,
  WRITER_ID,
  claimAt,
  instanceExportSeal,
  jobSeal,
  openAt,
  reportSeal,
  fakeWorld,
  field,
  jobKeySeal,
  keyUseSeal,
  mirrorKeySeal,
  newToken,
  update,
};
