// Fakes of what mcp calls, for its unit suite: auth's `POST /service/credentials/verify`, repo's
// Inbox namespace and its service (the merged reads), and the two limiters. Each records the calls
// it receives, so a test counts subrequests and reads what was sent. SessionDomain is the real one,
// from the pool's env. auth's fake checks the caller's service claim and signs real seals with lib's
// committed test keys, so the claims mcp opens and nests are the ones production would carry.
import { env } from "cloudflare:workers";
import type { Verified } from "@githost/auth/credential";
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
    answer.body === null ? null : JSON.stringify(answer.body),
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
      principal: { ...PERSON, kind: "connector" },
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
    rid: "test",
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

/** A world of fakes, and the bindings mcp's service is handed. */
interface FakeWorld {
  readonly bindings: Bindings;
  readonly accounts: Readonly<Record<AccountName, FakeAccount>>;
  readonly sent: Sent[];
  readonly anon: FakeLimiter;
  readonly credentials: FakeLimiter;
  /** Calls to repo (Inbox and reads), in order. */
  repoCalls(): readonly Sent[];
  authCalls(): readonly Sent[];
}

interface FakeOptions {
  readonly inbox?: Responder | undefined;
  readonly reads?: Responder | undefined;
  readonly anonAllow?: number | undefined;
  readonly credentialAllow?: number | undefined;
}

const NO_CONTENT: Answer = { status: 204, body: null };

function fakeWorld(options: FakeOptions = {}): FakeWorld {
  const sent: Sent[] = [];
  const anon = new FakeLimiter(options.anonAllow);
  const credentials = new FakeLimiter(options.credentialAllow);
  const inbox = options.inbox ?? (() => NO_CONTENT);
  const reads =
    options.reads ??
    (() => ({ status: 200, body: { repos: [], cursor: null } }));
  const accounts = newAccounts();
  const known = Object.values(accounts);
  return {
    accounts,
    bindings: {
      SessionDomain: env.SessionDomain,
      AuthService: fakeStub("auth", "", sent, (s) => fakeVerify(s, known)),
      InboxDomain: {
        getByName: (name: string) => fakeStub("inbox", name, sent, inbox),
      },
      RepoService: fakeStub("reads", "", sent, reads),
      AnonLimiter: anon,
      CredentialLimiter: credentials,
      SERVICE_KEYS: env.SERVICE_KEYS,
      PRINCIPAL_PUBLIC_KEYS: env.PRINCIPAL_PUBLIC_KEYS,
      SERVICE_PUBLIC_KEYS: env.SERVICE_PUBLIC_KEYS,
      PUBLIC_ORIGIN: env.PUBLIC_ORIGIN,
      MCP_ORIGIN: env.MCP_ORIGIN,
    },
    sent,
    anon,
    credentials,
    repoCalls: () => sent.filter((s) => s.to === "inbox" || s.to === "reads"),
    authCalls: () => sent.filter((s) => s.to === "auth"),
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
    acting.claims.kind === "runner" ||
    acting.claims.kind === "job"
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
  FakeLimiter,
  NO_CONTENT,
  PERSON,
  claimAt,
  fakeWorld,
  sealFor,
  sealOpensAt,
};
