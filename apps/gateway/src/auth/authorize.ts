// authenticate() and authorize(): load the Subject (and, for a repository, its RepoPolicy) for
// one request. MODEL.md §2: at most 3 Durable Object calls, made in parallel: the caller's
// Account DO (verify the credential), the Repo DO (its access table), and the owner's Account
// DO (org membership and base role, or a Bot's owner). The directory is never involved.
import {
  clientKey,
  withinAnonLimit,
  withinGitLimit,
  withinGitStartLimit,
} from "./client";
import { homeOf } from "../events/tenant-reads";
import type { AccountInfo, OwnerView, Verified } from "../accounts/account";
import type { RepoPolicyPart } from "../repo/access";
import type { AccessAlso, AccessAnswer } from "../repo";
import { ACCEPTANCE_ORG, loginShaped, type RepoName } from "../accounts/names";
import { parseToken } from "../accounts/tokens";
import { type Env, repoStub, sha256Hex, accountStubByLogin } from "../env";
import type { Kind, Principal } from "../directory/directory";
import type { Action, Role } from "./actions";
import type { Reader } from "../events/feed";
import {
  can,
  type CanOpts,
  type ChainLink,
  type Decision,
  type PathGate,
  pathGate,
  type RepoPolicy,
  roleOf,
  type Subject,
  tokenHandles,
} from "./can";
import { type Credential, credential } from "./credentials";
import { JOB_ACTOR, type JobClaims, verifyJobToken } from "./jobtoken";
import { anonymous, exempt, limitsOf, type Meter } from "../accounts/ratelimit";
import {
  currentMeter,
  enforce,
  GitLimited,
  type MeterCtx,
  takeMeter,
} from "./meter";
import { connectorScope } from "../oauth/scope";

export { ACCEPTANCE_ORG };

export const ANONYMOUS: Subject = {
  id: null,
  login: "",
  type: "Anonymous",
  siteAdmin: false,
  owner: null,
  orgs: {},
  chain: [],
  token: null,
};
export const SITE_ADMIN: Subject = {
  id: null,
  login: "admin",
  type: "User",
  siteAdmin: true,
  owner: null,
  orgs: {},
  chain: [],
  token: null,
};

/** The Index's reader for a caller: a fine-grained token's repository list narrows every list. */
export const readerOf = (p: Principal, s: Subject): Reader => ({
  name: p.name,
  admin: p.admin,
  repos: tokenHandles(s.token),
  grant: grantIds(s),
  home: homeOf(s),
});
/** An agent's grant's repository ids, for listings (V2: what it lists is what it may reach); "all" without a grant. */
export const grantIds = (s: Subject): number[] | "all" =>
  s.grant !== undefined ? s.grant.repositories : "all";

export interface Authenticated {
  /** Anonymous when no credential verified (see badCredentials). */
  subject: Subject;
  account: AccountInfo | null;
  /** Credentials were presented and refused (answer 401). */
  badCredentials: boolean;
  viaCookie: boolean;
  /** The session token, when the credential is one (to end it). */
  session: string | null;
  /** Attribution: the name and kind events and the ref log record. */
  actor: {
    name: string;
    kind: Kind;
    id?: number;
    owner?: string | null;
    ownerId?: number | null;
    ownerType?: "User" | "Bot" | "Organization" | null;
    /** [] for a root and for a person. */
    chain: ChainLink[];
    /** An agent acting with a session token (gha_): the session it acts in. */
    session?: string;
  };
  /** The old principal shape, for the cross-repository index. */
  principal: Principal | null;
}

export interface Authorized extends Authenticated {
  /** null when the repository doesn't exist. */
  policy: RepoPolicy | null;
  can(action: Action, ref?: string, opts?: CanOpts): Decision;
  role(): Role | null;
  /** What `want.also` asked for, when the Repo DO answered it (refused or job callers: absent). */
  also?: Pick<AccessAnswer, "push" | "advertisement">;
}

/** Today's roles as the old `/api/*` fields show them. */
export function legacyRole(
  r: Role | null,
): "reader" | "writer" | "admin" | null {
  if (r === null) return null;
  if (r === "admin") return "admin";
  return r === "read" || r === "triage" ? "reader" : "writer";
}

export const kindOf = (type: string): Kind =>
  type === "Bot" ? "agent" : "user";

export function decide(
  subject: Subject,
  policy: RepoPolicy | null,
  action: Action,
  ref?: string,
  opts?: CanOpts,
): Decision {
  if (policy === null)
    return subject.type === "Anonymous"
      ? { ok: false, status: 401, reason: "authentication required" }
      : { ok: false, status: 404, reason: "repository not found" };
  return can(subject, policy, action, ref, opts);
}

/** The login a credential claims, before it is verified (routes it to its Account DO). */
function claim(
  c: Credential,
): { login: string; token: string; connector: boolean } | undefined {
  if (c.kind === "admin") return undefined;
  const t = parseToken(c.token);
  // A login no account could have names no Account DO: refused here, with no call (H4 4b).
  if (t === null || !loginShaped(t.login)) return undefined;
  if (c.kind === "basic" && c.login.toLowerCase() !== t.login.toLowerCase())
    return undefined;
  if (c.kind === "cookie" && t.kind !== "s") return undefined;
  // Refresh tokens and codes are for the token endpoint only; a connector's access token is a
  // bearer credential only inside /mcp (oauth/scope.ts), checked when it's verified.
  if (t.kind === "r" || t.kind === "c") return undefined;
  if (t.kind === "u" && c.kind !== "bearer") return undefined;
  return { login: t.login, token: c.token, connector: t.kind === "u" };
}

interface Pending {
  cred: Credential | undefined | "invalid";
  claimed: { login: string; token: string } | undefined;
  verified: Promise<Verified | null> | undefined;
  /** A job token's claims (checked here, no call), or undefined if it doesn't verify. */
  job: Promise<JobClaims | undefined> | undefined;
  /** The request's rate-limit meter (api/v3, api/graphql), if this check is the one that charges. */
  meter: MeterCtx | undefined;
  /** Anonymous with a meter: the AnonLimiter binding's answer (one call). */
  anon: Promise<boolean> | undefined;
  /** The caller's IP (CF-Connecting-IP), for charging credentials that don't verify; undefined: none or empty. */
  ip: string | undefined;
}

function start(env: Env, req: Request): Pending {
  const cred = credential(req, env);
  const claimed =
    cred !== undefined && cred !== "invalid" ? claim(cred) : undefined;
  const meter = takeMeter();
  const scope = connectorScope();
  const verified =
    claimed === undefined
      ? undefined
      : claimed.connector
        ? // Outside /mcp's scope a connector token verifies as nothing, with no call.
          scope === undefined
          ? Promise.resolve(null)
          : sha256Hex(claimed.token).then((h) =>
              accountStubByLogin(env, claimed.login)
                .verifyConnector(h, scope.resource, meter?.meter)
                .then((v) => {
                  if (v?.connector !== undefined) {
                    scope.client = v.connector.clientName;
                    scope.grant = v.connector.grantId;
                  }
                  return v;
                }),
            )
        : sha256Hex(claimed.token).then((h) =>
            accountStubByLogin(env, claimed.login).verify(h, meter?.meter),
          );
  const job =
    cred !== undefined && cred !== "invalid" && cred.kind === "job"
      ? verifyJobToken(env, cred.token)
      : undefined;
  // Anonymous callers are limited per IP by the Workers rate-limiting binding (one call). Cloudflare
  // sets CF-Connecting-IP on every request from outside; a request without it came from inside
  // (the web UI's server side, through its service binding) and isn't an API client.
  const ipHeader = req.headers.get("cf-connecting-ip");
  const ip = ipHeader === null || ipHeader === "" ? undefined : ipHeader;
  // A credential that can't name an account (malformed, or a login no account could have) counts
  // against the IP at once, as no credential does (H4 4a).
  const unnamed =
    cred === undefined ||
    cred === "invalid" ||
    (cred.kind !== "admin" && cred.kind !== "job" && claimed === undefined);
  const anon =
    meter !== undefined &&
    unnamed &&
    ip !== undefined &&
    !(meter.deferAnon === true && cred === undefined)
      ? limitIp(env, ip)
      : undefined;
  return { cred, claimed, verified, job, meter, anon, ip };
}

/** The IP's anonymous limit (the AnonLimiter binding, one call): true if within it. An IPv6 client is its /64 (auth/client.ts). */
export function limitIp(env: Env, ip: string): Promise<boolean> {
  return withinAnonLimit(env, `ip:${clientKey(ip)}`);
}

/** Record what the charge said in the request's meter, and refuse (RateLimited) when it said so. */
async function settle(env: Env, p: Pending, v: Verified | null): Promise<void> {
  const m = p.meter;
  if (m === undefined) return;
  const { cred } = p;
  if (cred !== undefined && cred !== "invalid" && cred.kind === "admin") {
    m.rate = exempt(limitsOf(env), m.meter.resource);
    m.who = { kind: "admin" };
  } else if (v?.rate !== undefined) {
    m.rate = v.rate;
    m.who = { kind: "account", login: v.account.login, tokenId: v.tokenId };
    m.userId = v.account.id;
  } else {
    // Anonymous, or credentials that didn't verify (answered 401): the IP's limit. A well-formed
    // token that didn't verify is charged to the IP now (one call, on this path only; H4 4a).
    if (p.cred === undefined && m.deferAnon === true) {
      // Git with no credential: charged once served (chargeDeferred) to anonymous git's own
      // limit, not for the challenge, and never the API's: no rate state, so no API headers.
      m.who = { kind: "anonymous" };
      m.anonIp = p.ip;
      return;
    }
    const job =
      p.cred !== undefined && p.cred !== "invalid" && p.cred.kind === "job";
    // Only a credential that didn't verify: an account that verified without a rate (exempt) isn't charged.
    const ok =
      p.anon !== undefined
        ? await p.anon
        : v === null && !job && p.cred !== undefined && p.ip !== undefined
          ? await limitIp(env, p.ip)
          : true;
    m.rate = anonymous(limitsOf(env), m.meter.resource, ok);
    m.who = { kind: "anonymous" };
  }
  enforce(m);
}

/**
 * A git request with no credential, before anything else is asked: charge its IP to anonymous
 * git's own limit (one call) and refuse (GitLimited) past it, so a refused request never reaches
 * the repository's Durable Object. Under a burst from one address the refusals cost the object
 * nothing (they had cost it an authorize and a cancelled advertisement each). As the system's git
 * Worker does (apps/git serve.ts identify): git probes anonymously before it sends credentials, so
 * an authenticated client behind an address that has spent the bucket waits too; at 100
 * conversations in 10 s that's a runaway, not a CI box. Returns whether it charged.
 */
export async function chargeAnonymousGit(
  env: Env,
  req: Request,
  start: boolean,
): Promise<boolean> {
  if (req.headers.get("authorization") !== null) return false;
  const ip = req.headers.get("cf-connecting-ip");
  if (ip === null || ip === "") return false;
  const key = `git:${clientKey(ip)}`;
  const within = start
    ? await withinGitStartLimit(env, key)
    : await withinGitLimit(env, key);
  if (!within) throw new GitLimited(start);
  return true;
}

/**
 * A git request with no credential that is about to be served: charge its IP to anonymous git's
 * own limit now (one call), and refuse (GitLimited) past it; or, when chargeAnonymousGit charged
 * it already (`charged`), only settle the meter. `start` is a GET info/refs, the
 * request that begins a conversation, charged to GitStartLimiter, where a refusal's words reach
 * the person (git prints a refused GET's body and not a refused POST's); the POSTs that follow are
 * charged to GitLimiter. Not the API's limit: a clone or a CI box's fetches never spend what the
 * address's API calls have, nor the reverse. Nothing to do for any other request.
 */
export async function chargeDeferred(
  env: Env,
  start: boolean,
  charged = false,
): Promise<void> {
  const m = currentMeter();
  if (m?.anonIp === undefined) return;
  const ip = m.anonIp;
  m.anonIp = undefined;
  // Not the API's meter: no X-RateLimit-* headers on anonymous git.
  m.rate = undefined;
  if (charged) return;
  const key = `git:${clientKey(ip)}`;
  const within = start
    ? await withinGitStartLimit(env, key)
    : await withinGitLimit(env, key);
  if (!within) throw new GitLimited(start);
}

/** A live job token on its repository: github-actions, write capped by the token's permissions. */
function jobAuth(c: JobClaims): Authenticated {
  return {
    subject: {
      id: null,
      login: JOB_ACTOR,
      type: "Bot",
      siteAdmin: false,
      owner: null,
      orgs: {},
      chain: [],
      token: {
        id: `job:${c.run}:${c.job}:${c.att}`,
        permissions: c.perms,
        repositories: "all",
        expiresAt: c.exp,
      },
      job: { repoKey: c.r },
    },
    account: null,
    badCredentials: false,
    viaCookie: false,
    session: null,
    actor: { name: JOB_ACTOR, kind: "agent", chain: [] },
    principal: { name: JOB_ACTOR, kind: "agent", admin: false },
  };
}

function finish(p: Pending, v: Verified | null): Authenticated {
  const { cred } = p;
  const admin =
    cred !== undefined && cred !== "invalid" && cred.kind === "admin";
  const presented = cred !== undefined && !admin;
  const viaCookie =
    cred !== undefined && cred !== "invalid" && cred.kind === "cookie";
  if (admin)
    return {
      subject: SITE_ADMIN,
      account: null,
      badCredentials: false,
      viaCookie: false,
      session: null,
      actor: { name: "admin", kind: "admin", chain: [] },
      principal: { name: "admin", kind: "admin", admin: true },
    };
  if (v === null)
    return {
      subject: ANONYMOUS,
      account: null,
      badCredentials: presented,
      viaCookie,
      session: null,
      actor: { name: "", kind: "agent", chain: [] },
      principal: null,
    };
  const a = v.account;
  const kind = kindOf(a.type);
  return {
    subject: {
      id: a.id,
      login: a.login,
      type: a.type === "Bot" ? "Bot" : "User",
      // An administrator's authority goes only with a full credential: a fine-grained token of
      // theirs is as narrow as it says (rev-authority A1b).
      siteAdmin: a.siteAdmin && v.token === null,
      owner: a.owner,
      ownerId: a.ownerId ?? undefined,
      ownerType: a.ownerType ?? null,
      orgs: {},
      token: v.token,
      // V2: every credential of an agent carries its grant; its chain caps its roles (can.ts).
      ...(a.type === "Bot"
        ? { grant: a.grant ?? undefined, stopped: a.stopped }
        : {}),
      chain: a.type === "Bot" ? a.chain : [],
    },
    account: a,
    badCredentials: false,
    viaCookie,
    session: v.kind === "s" && p.claimed !== undefined ? p.claimed.token : null,
    actor: {
      name: a.login,
      kind,
      id: a.id,
      owner: a.owner,
      ownerId: a.ownerId ?? null,
      ownerType: a.ownerType ?? null,
      chain: a.type === "Bot" ? a.chain : [],
      ...(v.session !== undefined ? { session: v.session } : {}),
    },
    principal: { name: a.login, kind, admin: a.siteAdmin },
  };
}

/**
 * Who is asking: one Account DO call (none for the admin token or anonymous). Job tokens are
 * refused here (401): they act only on their repository, through authorize(), which checks
 * that the job is still running.
 */
export async function authenticate(
  env: Env,
  req: Request,
): Promise<Authenticated> {
  const p = start(env, req);
  const v = p.verified !== undefined ? await p.verified : null;
  await settle(env, p, v);
  return finish(p, v);
}

/** The most repositories one authorizeAll() may check: 1 + 5 + 5 Durable Object calls at most (5 re-asks on refusals). */
export const MAX_AUTHORIZE_REPOS = 5;

/**
 * What a caller is about to check (`can(action, ref)`): if the owner facts the repository had
 * cached refuse it, authorize() asks the owner once more, fresh, before the caller refuses.
 */
export interface Want {
  action: Action;
  ref?: string;
  /**
   * The request writes, with checks the caller makes later (/api's handlers): on cached facts it
   * asks fresh unless they already make the caller an admin, so a role given within the minute
   * isn't refused by a later can(). One more call, on writes only.
   */
  write?: boolean;
  /**
   * The answer reports the caller's role (GET of the repository itself: `permission`,
   * `permissions`): ask the owner fresh, so a grant, a team or a base role given or taken within the
   * minute is reported as it is. Decisions elsewhere keep the cache (a refusal re-asks).
   */
  fresh?: boolean;
  /**
   * What the request needs next from the same Repo DO, answered in the same call (repo.ts
   * access()): git's receive-pack takes pushStart(), info/refs the advertisement. Ignored for
   * job tokens, whose call is policy(); callers fall back to asking separately.
   */
  also?: AccessAlso;
}

/** Who is asking about `repo`, and what they may do there. */
export async function authorize(
  env: Env,
  req: Request,
  repo: RepoName,
  want?: Want,
): Promise<Authorized> {
  const [a] = await authorizeAll(env, req, [repo], want);
  if (a === undefined)
    throw new Error("authorizeAll answers once per repository");
  return a;
}

/**
 * The same for a few repositories at once (search's `repo:` qualifiers): the credential is
 * verified once, and each Repo DO answers with its access table and the owner's view of the
 * caller, which it caches for up to OWNER_FACTS_MS (repo.ts access()). 1 + repos calls in
 * parallel, and with `want`, one more per repository whose cached view refused it. Callers keep
 * `repos` small.
 */
export async function authorizeAll(
  env: Env,
  req: Request,
  repos: RepoName[],
  want?: Want,
): Promise<Authorized[]> {
  // By construction, not by caller discipline: a list that could grow with the data would make
  // the request's subrequests grow with it (charter). Search's `repo:` qualifiers stay within it.
  if (repos.length > MAX_AUTHORIZE_REPOS)
    throw new Error(
      `authorizeAll: at most ${MAX_AUTHORIZE_REPOS} repositories per request, got ${repos.length}`,
    );
  const p = start(env, req);
  if (p.job !== undefined) return authorizeJob(env, p, repos);
  const login = p.claimed?.login ?? null;
  const verified = p.verified ?? Promise.resolve(null);
  const ask = (chain: string[], fresh: boolean, also?: AccessAlso) =>
    Promise.all(
      repos.map((r) => repoStub(env, r.full).access(login, fresh, also, chain)),
    );
  // The claimed login loads the caller's rows in parallel with verifying it; if the credential
  // doesn't verify, they're discarded. An agent's chain (V2) goes with it: known from this
  // isolate's memo, else verify first (latency, never another call).
  const known = login !== null ? chainMemo(login) : [];
  let v: Verified | null;
  let answers: Access[];
  let chain: string[];
  if (known === undefined) {
    v = await verified;
    chain = chainOf(v);
    if (v !== null) rememberChain(login!, chain);
    answers = await ask(chain, want?.fresh === true, want?.also);
  } else {
    [v, answers] = await Promise.all([
      verified,
      ask(known, want?.fresh === true, want?.also),
    ]);
    chain = chainOf(v);
    if (v !== null && chain.join() !== known.join()) {
      // Re-stored since (V2-2's adoption): ask again with it, once, as a refusal's re-ask does.
      rememberChain(login!, chain);
      for (const a of answers) void a.advertisement?.cancel().catch(() => {});
      answers = await ask(chain, true, want?.also);
    }
  }
  await settle(env, p, v);
  const build = (a: Access): Authorized => {
    const auth = finish(p, v);
    const { policy, orgs } = withOwner(a.part, a.owner, chain);
    if (v !== null && orgs !== null) auth.subject.orgs = orgs;
    const subject = auth.subject;
    return {
      ...auth,
      policy,
      can: (action, ref, opts) => decide(subject, policy, action, ref, opts),
      role: () => (policy !== null ? roleOf(subject, policy) : null),
    };
  };
  // The extras come from the first answer: they don't depend on the owner's view, so a fresh re-ask needn't repeat them.
  const alsoOf = ({
    push,
    advertisement,
  }: Access): NonNullable<Authorized["also"]> => ({
    ...(push !== undefined ? { push } : {}),
    ...(advertisement !== undefined ? { advertisement } : {}),
  });
  const out = answers.map((a) => ({ ...build(a), also: alsoOf(a) }));
  if (want === undefined || v === null || login === null) return out;
  // A refusal on cached owner facts is asked again, fresh, once: a member added within the
  // cache's minute isn't refused. Only refusals pay for it.
  const again = answers.map((a, i) => {
    const o = out[i];
    if (o === undefined)
      throw new Error("authorizeAll: one answer per repository");
    return (
      a.cached === true &&
      (!o.can(want.action, want.ref).ok ||
        (want.write === true && o.role() !== "admin"))
    );
  });
  if (!again.some(Boolean)) return out;
  const fresh = await Promise.all(
    repos.map(async (r, i) =>
      again[i] === true
        ? await repoStub(env, r.full).access(login, true, {}, chain)
        : undefined,
    ),
  );
  return out.map((a, i) => {
    const f = fresh[i];
    return f !== undefined ? { ...build(f), also: a.also } : a;
  });
}

type Access = AccessAnswer;

/** How long an isolate trusts an account's chain (V2; fixed at creation, re-stored only by adoption). */
const CHAIN_MEMO_MS = 60_000;
const CHAIN_MEMO_MAX = 1000;
const chains = new Map<string, { chain: string[]; at: number }>();
/** An account's chain's logins from this isolate's memo ([] for none), or undefined: not known here. */
function chainMemo(login: string): string[] | undefined {
  const hit = chains.get(login.toLowerCase());
  return hit !== undefined && Date.now() - hit.at < CHAIN_MEMO_MS
    ? hit.chain
    : undefined;
}
function rememberChain(login: string, chain: string[]): void {
  const k = login.toLowerCase();
  chains.delete(k);
  if (chains.size >= CHAIN_MEMO_MAX) chains.delete(chains.keys().next().value!);
  chains.set(k, { chain, at: Date.now() });
}
const chainOf = (v: Verified | null): string[] =>
  v?.account.type === "Bot" ? v.account.chain.map((c) => c.login) : [];

/**
 * The teams the owner's view puts the caller in, and asked with a chain, each ancestor: the ids
 * whose grants the repository's policy needs (repo/access.ts teamGrants).
 */
export function viewTeams(view: OwnerView | null): string[] {
  const ids = new Set(view?.membership?.teams);
  for (const m of Object.values(view?.chain ?? {}))
    for (const t of m?.teams ?? []) ids.add(t);
  return [...ids];
}

/** The repository's policy with the owner's view folded in, and the subject's org membership there (and, asked with a chain, its ancestors'). */
export function withOwner(
  part: RepoPolicyPart | null,
  owner: OwnerView | null,
  chain: string[] = [],
): { policy: RepoPolicy | null; orgs: Subject["orgs"] | null } {
  const policy: RepoPolicy | null =
    part !== null
      ? {
          ...part,
          baseRole:
            part.ownerType === "Organization"
              ? (owner?.baseRole ?? null)
              : null,
          botOwner: owner?.botOwner ?? undefined,
          ...(chain.length > 0 ? { chainOrgs: owner?.chain ?? {} } : {}),
        }
      : null;
  return {
    policy,
    orgs:
      owner !== null && owner.membership !== null
        ? { [owner.login]: owner.membership }
        : null,
  };
}

/**
 * A job token: its claims are checked with no call; then one Repo DO call per repository (the
 * policy, and whether the job is running there). No Account DO calls: a job's role comes from
 * the token, not from accounts. On its own repository a finished job's token is refused (401);
 * on any other repository it has no role (404, or 401 where the caller would be anonymous).
 */
async function authorizeJob(
  env: Env,
  p: Pending,
  repos: RepoName[],
): Promise<Authorized[]> {
  const c = await p.job;
  // With a meter, each Repo DO charges the job only where it is running (its own repository).
  const meter = p.meter?.meter ?? null;
  const parts =
    c !== undefined
      ? await Promise.all(
          repos.map((r) =>
            repoStub(env, r.full).policy(
              JOB_ACTOR,
              { run: c.run, job: c.job, att: c.att },
              meter,
            ),
          ),
        )
      : repos.map(() => null);
  const charged = parts.find((x) => x?.rate !== undefined);
  if (p.meter !== undefined && c !== undefined && charged?.rate !== undefined) {
    p.meter.rate = charged.rate;
    p.meter.who = {
      kind: "job",
      repo: `${charged.owner}/${charged.name}`,
      job: { run: c.run, job: c.job, att: c.att },
    };
    enforce(p.meter);
  }
  return repos.map((_, i) => {
    const part = parts[i] ?? null;
    const own = c !== undefined && part !== null && `r${part.id}` === c.r;
    const auth =
      c !== undefined && (!own || part.jobLive === true)
        ? jobAuth(c)
        : finish(p, null);
    const policy: RepoPolicy | null =
      part !== null ? { ...part, baseRole: null } : null;
    const subject = auth.subject;
    return {
      ...auth,
      policy,
      can: (action, ref) => decide(subject, policy, action, ref),
      role: () => (policy !== null ? roleOf(subject, policy) : null),
    };
  });
}

/**
 * What the account `who` may do in `repo` now, with no request (auto-merge acting for whoever
 * enabled it, pulls/consumer.ts): their account, the repository's access table and the owner's
 * view of them, 3 Durable Object calls in parallel, as authorizeAll makes for a request. No token
 * limits apply: the account's own grants. `who.id` is the account id recorded when it acted: an
 * account under that login with another id (the login re-registered), or a revoked one, is ANONYMOUS. The acceptance
 * administrator (`admin`) is SITE_ADMIN: safe only because `admin` is in accounts/names.ts RESERVED,
 * so no account can hold it (keep it reserved). An organization never acts: ANONYMOUS.
 */
export async function authorizeAs(
  env: Env,
  who: { login: string; id: number | null },
  repo: RepoName,
): Promise<{
  can(action: Action, ref?: string): Decision;
  role(): Role | null;
  /** Their teams in the repository owner's org, by id, as read now. */
  teams(): string[];
  /** Their path check on a merge's or a landing's paths (pathGate). */
  paths(): PathGate;
}> {
  const { login } = who;
  // The account first: an agent's chain (V2) goes with the Repo DO call. Rare, so the order costs nothing that matters.
  const a =
    login === "admin" ? null : await accountStubByLogin(env, login).profile();
  const chain = a?.type === "Bot" ? a.chain.map((c) => c.login) : [];
  // Fresh: this acts for someone without a request, rarely; it needn't trust the cache.
  const { part, owner } = await repoStub(env, repo.full).access(
    login === "admin" ? null : login,
    true,
    {},
    chain,
  );
  const subject: Subject =
    login === "admin"
      ? SITE_ADMIN
      : a !== null &&
          a.id === who.id &&
          a.revokedAt == null &&
          a.type !== "Organization"
        ? {
            id: a.id,
            login: a.login,
            type: a.type === "Bot" ? "Bot" : "User",
            siteAdmin: a.siteAdmin,
            owner: a.owner,
            ownerId: a.ownerId ?? undefined,
            ownerType: a.ownerType ?? null,
            orgs:
              owner !== null && owner.membership !== null
                ? { [owner.login]: owner.membership }
                : {},
            token: null,
            ...(a.type === "Bot" ? { grant: a.grant ?? undefined } : {}),
            chain: a.type === "Bot" ? a.chain : [],
          }
        : ANONYMOUS;
  const { policy } = withOwner(part, owner, chain);
  return {
    can: (action, ref) => decide(subject, policy, action, ref),
    role: () => (policy !== null ? roleOf(subject, policy) : null),
    paths: () =>
      pathGate(
        subject,
        policy,
        policy !== null ? roleOf(subject, policy) : null,
      ),
    teams: () =>
      Object.entries(subject.orgs).find(
        ([o]) => o.toLowerCase() === repo.owner.toLowerCase(),
      )?.[1].teams ?? [],
  };
}

/**
 * Who is asking, for a check made inside the Repo DO itself (search: each `repo:` is one call,
 * which checks access and answers in the same call). A verified subject, or a job token's claims
 * (checked here, no call), and the request's meter for a job's charge.
 */
export interface Asker {
  subject: Subject;
  job: JobClaims | null;
  meter: Meter | null;
}

/**
 * authenticate() for callers that pass an Asker to Repo DOs: one Account DO call (none for a job
 * token, the admin token or anonymous). `charged` records a job's rate-limit state that a Repo DO
 * returned, and refuses (RateLimited) as authorizeJob does.
 */
export async function askerOf(
  env: Env,
  req: Request,
): Promise<{
  auth: Authenticated;
  asker: Asker;
  charged(rate: RepoPolicyPart["rate"] | undefined, repo: string): void;
}> {
  const p = start(env, req);
  if (p.job !== undefined) {
    const c = await p.job;
    const auth = c !== undefined ? jobAuth(c) : finish(p, null);
    return {
      auth: { ...auth, subject: c !== undefined ? auth.subject : ANONYMOUS },
      asker: {
        subject: ANONYMOUS,
        job: c ?? null,
        meter: p.meter?.meter ?? null,
      },
      charged(rate, repo) {
        if (p.meter === undefined || c === undefined || rate === undefined)
          return;
        p.meter.rate = rate;
        p.meter.who = {
          kind: "job",
          repo,
          job: { run: c.run, job: c.job, att: c.att },
        };
        enforce(p.meter);
      },
    };
  }
  const v = p.verified !== undefined ? await p.verified : null;
  await settle(env, p, v);
  const auth = finish(p, v);
  return {
    auth,
    asker: { subject: auth.subject, job: null, meter: null },
    charged() {},
  };
}

/**
 * Inside a Repo DO: the subject and policy for `a`, from this repository's access table (`part`,
 * the Repo DO's own policy(), asked with the job if there is one) and, for an account, the owner's
 * view of it (`facts`: the Repo DO's ownerFacts(), cached up to OWNER_FACTS_MS, as access() is),
 * with the grants of the teams that view names (`teams`: repo/access.ts teamGrants on this DO).
 * Then decide() as anywhere else. `cached`: the view came from the cache (a refusal may re-ask).
 */
export async function subjectHere(
  facts: (
    owner: string,
    login: string,
  ) => Promise<{ view: OwnerView | null; cached: boolean }>,
  teams: (ids: readonly string[]) => Record<string, Role>,
  part: RepoPolicyPart | null,
  a: Asker,
): Promise<{ subject: Subject; policy: RepoPolicy | null; cached: boolean }> {
  if (a.job !== null) {
    const own = part !== null && `r${part.id}` === a.job.r;
    const subject =
      own && part.jobLive === true ? jobAuth(a.job).subject : ANONYMOUS;
    return {
      subject,
      policy: part !== null ? { ...part, baseRole: null } : null,
      cached: false,
    };
  }
  const s = a.subject;
  const login =
    s.type === "Anonymous" || (s.siteAdmin && s.id === null) ? null : s.login;
  const got =
    part !== null && login !== null
      ? await facts(part.owner, login)
      : { view: null, cached: false };
  const owner = got.view;
  const { policy } = withOwner(
    part !== null && owner !== null
      ? { ...part, teams: teams(viewTeams(owner)) }
      : part,
    owner,
    s.chain.map((c) => c.login),
  );
  const subject =
    owner !== null && owner.membership !== null
      ? { ...s, orgs: { ...s.orgs, [owner.login]: owner.membership } }
      : s;
  return { subject, policy, cached: got.cached };
}
