// The credential aspect's ops: verify (the one place a seal is minted, account-domain.md §2), tokens
// and web sessions. A raw credential is hashed and found by its hash; its text is never stored.

import type { Meter, RateState } from "../accounts/ratelimit";
import type * as Account from "../account/account";
import * as AccountOps from "../account/account-ops";
import type { PrincipalClaims, TokenClaims } from "../account/claims-shim";
import { mintClaims } from "../account/claims-shim";
import { sha256Hex } from "../env";
import * as RateLimitOps from "../ratelimit/ratelimit-ops";
import * as Queue from "../queue/queue";
import * as QueueSql from "../queue/queue-sql";
import { HttpError } from "../util/http-error";
import * as Credential from "./credential";
import * as CredentialSql from "./credential-sql";

/** Any credential that doesn't verify: one answer, so none says more than another (plat-d1, point 3). */
const BAD_CREDENTIALS = (): HttpError =>
  new HttpError({
    status: 401,
    type: "bad_credentials",
    message: "Bad credentials",
  });

/** A seal's audience: 1–5 object names, each a kind letter and an id. */
const AUD_ENTRY = /^[airtq][1-9][0-9]{0,15}$/;
const MAX_AUD = 5;

/** What verify is asked: the raw credential (from the bearer), who the seal is for, and the request's id and meter. */
interface CredentialVerifyParams {
  readonly credential: string;
  readonly aud: readonly string[];
  readonly rid: string;
  readonly meter: Meter | null;
  readonly now: number;
}

/** What verify answers: the seal (null when the rate limit refused), the account, and the charge. */
interface CredentialVerified {
  readonly seal: string | null;
  readonly account: Account.Val;
  readonly kind: Credential.StoredKind;
  readonly tokenId: string;
  readonly rate: RateState | null;
}

/** The live Token row a raw credential names in this account, or 401. */
async function liveToken(
  access: Account.ContextAccess,
  credential: string,
  now: number,
): Promise<Credential.Val> {
  const { entity } = access.context;
  const parsed = Credential.parse(credential);
  if (
    parsed === undefined ||
    parsed.version !== Credential.VERSION ||
    parsed.accountId !== entity.accountId ||
    (parsed.kind !== "p" && parsed.kind !== "s")
  )
    throw BAD_CREDENTIALS();
  if (entity.type === "Organization" || entity.revokedAt !== null)
    throw BAD_CREDENTIALS();
  const hash = await sha256Hex(credential);
  // Re-read after the await: the row decides, as it stands now (do-convention.md §3).
  const current = access.context.entity;
  if (current.revokedAt !== null) throw BAD_CREDENTIALS();
  const token = CredentialSql.selectByHash(access.context.sql, hash);
  if (
    token === undefined ||
    token.accountId !== current.accountId ||
    token.kind !== parsed.kind ||
    !Credential.isLive(token, now)
  )
    throw BAD_CREDENTIALS();
  return token;
}

/** The principal a token's seal names (siteAdmin: only a person's session or full token, plat-d1). */
function principalOf(
  entity: Account.Val,
  token: Credential.Val,
): PrincipalClaims {
  const limits: TokenClaims | null =
    token.kind === "s" || token.full
      ? null
      : {
          id: token.tokenId,
          scopes: token.permissions,
          repos: token.repositories,
          refs: token.refs,
          paths: token.paths,
        };
  return {
    kind: entity.type === "Bot" ? "agent" : "user",
    id: entity.accountId,
    login: entity.login,
    siteAdmin: entity.siteAdmin && entity.type === "User" && limits === null,
    owner: entity.ownerId,
    // The chain is the tree aspect's (step 2); until then an agent names none beyond its owner.
    chain: [],
    token: limits,
  };
}

/** Check a seal's requested audience; 400 when it isn't 1–5 well-formed object names. */
function checkAud(aud: readonly string[]): void {
  if (
    aud.length < 1 ||
    aud.length > MAX_AUD ||
    !aud.every((a) => AUD_ENTRY.test(a))
  )
    throw new HttpError({
      status: 400,
      type: "bad_aud",
      message: "aud: 1 to " + MAX_AUD + " object names",
    });
}

/**
 * Verify a raw credential and mint its seal. Charges the rate limit when there's a meter; a refused
 * charge answers with no seal and the state to report. Expiry is this object's own clock + 60 s
 * (inside mintClaims): no caller supplies a time that reaches the seal.
 */
async function verify(
  access: Account.ContextAccess,
  params: CredentialVerifyParams,
): Promise<CredentialVerified> {
  checkAud(params.aud);
  const token = await liveToken(access, params.credential, params.now);
  const { context } = access;
  if (
    token.lastUsedAt === null ||
    params.now - token.lastUsedAt > Credential.TOUCH_MS
  )
    CredentialSql.touch(context.sql, token, params.now);
  const rate =
    params.meter === null
      ? null
      : RateLimitOps.charge(access, {
          meter: params.meter,
          tokenId: token.kind === "s" ? null : token.tokenId,
          now: params.now,
        });
  const entity = context.entity;
  if (rate !== null && rate.refused !== undefined)
    return {
      seal: null,
      account: entity,
      kind: token.kind,
      tokenId: token.tokenId,
      rate,
    };
  const seal = await mintClaims(context.env, {
    sub: principalOf(entity, token),
    aud: params.aud,
    rid: params.rid,
  });
  return {
    seal,
    account: entity,
    kind: token.kind,
    tokenId: token.tokenId,
    rate,
  };
}

/** A new token's definition, as a route parses it. */
interface CredentialTokenParams {
  readonly kind: Credential.StoredKind;
  readonly name: string;
  readonly full: boolean;
  readonly permissions: Readonly<Record<string, "read" | "write">>;
  readonly repositories: "all" | readonly number[];
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  readonly expiresAt: number | null;
}

/** A token as minted: its text, shown once, and its row. */
interface CredentialMinted {
  readonly token: string;
  readonly val: Credential.Val;
}

/** Mint a token. A revoked account or an organization gets none (409 and 422). */
async function createToken(
  access: Account.ContextAccess,
  params: CredentialTokenParams,
  now: number,
): Promise<CredentialMinted> {
  const { entity } = access.context;
  if (entity.type === "Organization")
    throw new HttpError({
      status: 422,
      type: "organization",
      message: "An organization holds no tokens",
    });
  if (entity.revokedAt !== null)
    throw new HttpError({
      status: 409,
      type: "revoked",
      message: "The account is revoked",
    });
  const token = Credential.mint(params.kind, entity.accountId);
  const hash = await sha256Hex(token);
  // Re-check after the await: a revocation meanwhile mints nothing.
  const current = access.context.entity;
  if (current.revokedAt !== null)
    throw new HttpError({
      status: 409,
      type: "revoked",
      message: "The account is revoked",
    });
  const { sql } = access.context;
  if (params.kind === "s")
    CredentialSql.deleteExpiredSessions(sql, current.accountId, now);
  const val = CredentialSql.insert(sql, {
    accountId: current.accountId,
    tokenId: crypto.randomUUID(),
    kind: params.kind,
    name: params.name,
    hash,
    full: params.full,
    permissions: params.permissions,
    repositories: params.repositories,
    refs: params.refs,
    paths: params.paths,
    expiresAt: params.expiresAt,
    createdAt: now,
  });
  if (params.kind === "p" && params.expiresAt !== null)
    scheduleRetentionAfterChange(access);
  return { token, val };
}

/** A personal token the owner asked for: refused (422) once the account holds MAX_LIVE_TOKENS live ones. */
async function createPersonalToken(
  access: Account.ContextAccess,
  params: CredentialTokenParams,
  now: number,
): Promise<CredentialMinted> {
  const live = CredentialSql.countLive(
    access.context.sql,
    access.context.entity.accountId,
    now,
  );
  if (live >= CredentialSql.MAX_LIVE_TOKENS)
    throw new HttpError({
      status: 422,
      type: "too_many_tokens",
      message:
        "the account already holds " +
        CredentialSql.MAX_LIVE_TOKENS +
        " live tokens; revoke one first",
    });
  return await createToken(access, { ...params, kind: "p" }, now);
}

/** A web session made by sign-in: its text and when it expires. */
interface CredentialSession {
  readonly session: string;
  readonly expiresAt: number;
  readonly account: Account.PublicView;
}

/** Sign in with a full personal token: a web session. Anything else is 401. */
async function signIn(
  access: Account.ContextAccess,
  credential: string,
  now: number,
): Promise<CredentialSession> {
  const token = await liveToken(access, credential, now);
  if (token.kind !== "p" || !token.full) throw BAD_CREDENTIALS();
  return await openSessionFor(access, now);
}

async function openSessionFor(
  access: Account.ContextAccess,
  now: number,
): Promise<CredentialSession> {
  const expiresAt = now + Credential.SESSION_MS;
  const minted = await createToken(
    access,
    {
      kind: "s",
      name: "",
      full: true,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      expiresAt,
    },
    now,
  );
  return {
    session: minted.token,
    expiresAt,
    account: AccountOps.publicView(access.context.entity),
  };
}

/** End the web session the caller holds (its own raw token is the authority). */
async function endSession(
  access: Account.ContextAccess,
  credential: string,
): Promise<void> {
  const parsed = Credential.parse(credential);
  if (
    parsed?.kind !== "s" ||
    parsed.accountId !== access.context.entity.accountId
  )
    return;
  const hash = await sha256Hex(credential);
  CredentialSql.deleteSession(
    access.context.sql,
    access.context.entity.accountId,
    hash,
  );
}

/**
 * Say ended tokens are due to go at `dueAt`: set the wake mark and enqueue, unless it's already due
 * as soon. An earlier time takes a new generation, so the message queued for the later one finds
 * itself stale and does nothing.
 */
function scheduleRetention(access: Account.ContextAccess, dueAt: number): void {
  const { sql, entity } = access.context;
  const mark = CredentialSql.selectRetention(sql, entity.accountId);
  if (mark !== undefined && mark.dueAt <= dueAt) return;
  const generation = (mark?.generation ?? 0) + 1;
  CredentialSql.upsertRetention(sql, {
    accountId: entity.accountId,
    dueAt,
    generation,
  });
  QueueSql.enqueue(
    sql,
    { type: "credential/retention", generation },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: dueAt },
  );
}

/** Schedule retention for the account's ended tokens as they now stand (after a revoke or a new expiring token). */
function scheduleRetentionAfterChange(access: Account.ContextAccess): void {
  const due = CredentialSql.nextEndedDue(
    access.context.sql,
    access.context.entity.accountId,
  );
  if (due !== null) scheduleRetention(access, due);
}

/**
 * The retention message: stale (its generation isn't the mark's) does nothing. Otherwise the mark is
 * cleared first, so a drop leaves it unset (architect's rule for may-be-dropped handlers), then a
 * page of ended tokens goes and the mark is set for the next.
 */
function retain(
  access: Account.ContextAccess,
  generation: number,
  now: number,
): void {
  const { sql, entity } = access.context;
  const mark = CredentialSql.selectRetention(sql, entity.accountId);
  if (mark?.generation !== generation) return;
  CredentialSql.deleteRetention(sql, entity.accountId);
  const deleted = CredentialSql.pruneEnded(sql, now);
  if (deleted >= CredentialSql.RETENTION_PAGE) scheduleRetention(access, now);
  else scheduleRetentionAfterChange(access);
}

export type {
  CredentialVerifyParams as VerifyParams,
  CredentialVerified as Verified,
  CredentialTokenParams as TokenParams,
  CredentialMinted as Minted,
  CredentialSession as Session,
};
export {
  verify,
  createToken,
  createPersonalToken,
  signIn,
  openSessionFor as openSession,
  endSession,
  retain,
  scheduleRetentionAfterChange,
};
