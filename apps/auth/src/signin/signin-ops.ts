// The signin aspect's rules, over auth's D1 `signin` (signin-d1.ts): the instance's settings and
// who may join (its policy over the provider's verified emails), linking and unlinking identities
// (never a person's last working one), the first-administrator claim, and invitations.
import {
  Conflict,
  Refused,
  batch,
  query,
  type Reads,
} from "@githost/directory/d1";
import { HttpError } from "@githost/lib/http-error";
import { isUpgrading } from "../error-response.ts";
import type * as Service from "../service/service.ts";
import { PROVIDERS } from "./providers.ts";
import * as SignInD1 from "./signin-d1.ts";

/** A fresh instance lets nobody join until its administrator says otherwise (the claim aside). */
const DEFAULT_JOIN: Service.JoinMode = "invite";
const MAX_DOMAINS = 50;
const DEFAULT_NAME = "githost";
const MAX_INSTANCE_NAME = 60;

/** The instance's sign-in settings, as stored. */
interface Settings extends Service.SignInPolicy {
  readonly name: string;
  readonly claimed: { readonly accountId: number; readonly at: number } | null;
}

/** Who the provider says signed in. `emails` are the verified ones, lowercased. */
interface External extends SignInD1.IdentityRef {
  /** The verified email to show and record (primary if verified), or null. */
  readonly email: string | null;
  readonly emails: readonly string[];
  readonly name: string;
  /** A login to suggest: GitHub's login, preferred_username, or the email's local part. */
  readonly suggest: string;
}

/** Why a new person may not join. */
type Refusal = Service.JoinRefusal;

/**
 * Whether a new person may join, and with what: the email to record, and the invitation that let
 * them in (null when the policy did). `linked`: the account the identity is someone's already,
 * which a join finishes rather than repeats.
 */
type Admission =
  | {
      readonly ok: true;
      readonly email: string | null;
      readonly invite: string | null;
      readonly linked: number | undefined;
    }
  | {
      readonly ok: false;
      readonly reason: Refusal;
      readonly linked: number | undefined;
    };

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

function parseStored(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    return undefined;
  }
}

function isClaim(
  value: unknown,
): value is { readonly accountId: number; readonly at: number } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "accountId") === "number" &&
    typeof Reflect.get(value, "at") === "number"
  );
}

/** The settings from their stored rows; a missing or unreadable one is its default. */
function settingsFrom(
  rows: readonly { readonly key: string; readonly value: string }[],
): Settings {
  const stored = new Map(rows.map((r) => [r.key, parseStored(r.value)]));
  const join = stored.get("join");
  const domains = stored.get("domains");
  const name = stored.get("name");
  const claimed = stored.get("claimed");
  const list: readonly unknown[] = Array.isArray(domains) ? domains : [];
  return {
    join:
      join === "open" || join === "domains" || join === "invite"
        ? join
        : DEFAULT_JOIN,
    domains: list.filter((d): d is string => typeof d === "string"),
    verifiedEmail: stored.get("verifiedEmail") === true,
    name: typeof name === "string" ? name : DEFAULT_NAME,
    claimed: isClaim(claimed) ? claimed : null,
  };
}

/** The settings. One subrequest. */
async function readSettings(reads: Reads): Promise<Settings> {
  return settingsFrom(await query(reads, SignInD1.settingsQuery()));
}

/** An instance name: trimmed, 1 to 60 characters, none that would make it read as something else. */
function normalizeName(name: string): string | undefined {
  const s = name.trim().replace(/\s+/g, " ");
  return s.length >= 1 &&
    s.length <= MAX_INSTANCE_NAME &&
    !/[\p{Cc}​-‏‪-‮⁠-⁩﻿]/u.test(s)
    ? s
    : undefined;
}

/** A domain as an administrator lists it: `example.com`, lowercased; undefined when it isn't one. */
function normalizeDomain(domain: string): string | undefined {
  const s = domain.trim().toLowerCase().replace(/^@/, "");
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(
    s,
  )
    ? s
    : undefined;
}

/** An email: trimmed, lowercased, ASCII, at a valid domain; undefined when it isn't one. */
function normalizeEmail(email: string): string | undefined {
  const s = email.trim().toLowerCase();
  const at = s.lastIndexOf("@");
  // ASCII only: Unicode lookalikes (U+212A lowercases to "k") must not match a domain or an invite.
  return at > 0 &&
    s.length <= 254 &&
    /^[\x21-\x7e]+$/.test(s) &&
    normalizeDomain(s.slice(at + 1)) !== undefined
    ? s
    : undefined;
}

/** PUT /service/signin/settings' body. */
function parsePolicy(body: unknown): Service.SignInPolicyChange {
  if (typeof body !== "object" || body === null)
    throw invalid("Expected an object");
  const join: unknown = Reflect.get(body, "join");
  const domains: unknown = Reflect.get(body, "domains");
  const verifiedEmail: unknown = Reflect.get(body, "verifiedEmail");
  if (join !== "open" && join !== "domains" && join !== "invite")
    throw invalid("join: open, domains or invite");
  const given: readonly unknown[] = Array.isArray(domains) ? domains : [];
  const normalized = given.map((d) =>
    typeof d === "string" ? normalizeDomain(d) : undefined,
  );
  const valid = normalized.filter((d): d is string => d !== undefined);
  if (
    !Array.isArray(domains) ||
    valid.length !== given.length ||
    valid.length > MAX_DOMAINS
  )
    throw invalid("domains: at most " + MAX_DOMAINS + " domains");
  if (join === "domains" && valid.length === 0)
    throw invalid("domains: at least one, to join by domain");
  const domainSet = [...new Set(valid)];
  if (verifiedEmail === undefined) return { join, domains: domainSet };
  if (typeof verifiedEmail !== "boolean") throw invalid("verifiedEmail");
  return { join, domains: domainSet, verifiedEmail };
}

/**
 * Set the join policy; an omitted verifiedEmail keeps the stored one. Returns the policy as it now
 * stands, read in the same batch. One subrequest.
 */
async function setPolicy(
  reads: Reads,
  change: Service.SignInPolicyChange,
): Promise<Service.SignInPolicy> {
  const w = SignInD1.writer(reads);
  const join = SignInD1.upsertSettingQuery("join", change.join);
  const domains = SignInD1.upsertSettingQuery("domains", change.domains);
  const [, , stored] =
    change.verifiedEmail === undefined
      ? await SignInD1.write(w, [join, domains, SignInD1.settingsQuery()])
      : await SignInD1.write(w, [
          join,
          domains,
          SignInD1.settingsQuery(),
          SignInD1.upsertSettingQuery("verifiedEmail", change.verifiedEmail),
        ]);
  const now = settingsFrom(stored);
  return {
    join: now.join,
    domains: now.domains,
    verifiedEmail: change.verifiedEmail ?? now.verifiedEmail,
  };
}

/** PUT /service/signin/instance's body: the name, normalized. */
function parseInstanceName(body: unknown): Service.InstanceName {
  const name: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "name")
      : undefined;
  const normalized = typeof name === "string" ? normalizeName(name) : undefined;
  if (normalized === undefined)
    throw invalid("name: 1 to " + MAX_INSTANCE_NAME + " characters");
  return { name: normalized };
}

/** Name the instance. One subrequest. */
async function setInstanceName(reads: Reads, name: string): Promise<void> {
  await SignInD1.write(SignInD1.writer(reads), [
    SignInD1.upsertSettingQuery("name", name),
  ]);
}

/** POST /service/signin/invites' body: the email, normalized. */
function parseInviteBody(body: unknown): Service.InviteBody {
  const field = (k: string): unknown =>
    typeof body === "object" && body !== null
      ? Reflect.get(body, k)
      : undefined;
  const email = field("email");
  const normalized =
    typeof email === "string" ? normalizeEmail(email) : undefined;
  if (normalized === undefined) throw invalid("email: an email address");
  const restored = field("restored");
  if (restored === undefined) return { email: normalized };
  const r = (k: string): unknown =>
    typeof restored === "object" && restored !== null
      ? Reflect.get(restored, k)
      : undefined;
  const id = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const invitedBy = r("invitedBy");
  const createdAt = r("createdAt");
  const usedBy = r("usedBy");
  const usedAt = r("usedAt");
  if (!id(invitedBy) || !id(createdAt))
    throw invalid(
      "restored: {invitedBy, createdAt, usedBy, usedAt}, account ids and milliseconds since 1970",
    );
  if (usedBy !== null && !id(usedBy))
    throw invalid("restored.usedBy: an account id, or null");
  if (usedAt !== null && !id(usedAt))
    throw invalid("restored.usedAt: milliseconds since 1970, or null");
  // Used or not, both or neither.
  if ((usedBy === null) !== (usedAt === null))
    throw invalid("restored: usedBy and usedAt are both set or both null");
  return {
    email: normalized,
    restored: { invitedBy, createdAt, usedBy, usedAt },
  };
}

/** Invite an email, or restore an invitation (again: the first stands). One subrequest. */
async function invite(
  reads: Reads,
  body: Service.InviteBody,
  admin: number,
  now: number,
): Promise<Service.Invite> {
  const r = body.restored;
  const [[row]] = await SignInD1.write(SignInD1.writer(reads), [
    SignInD1.insertInviteQuery(
      body.email,
      r?.invitedBy ?? admin,
      r?.createdAt ?? now,
      r?.usedBy ?? null,
      r?.usedAt ?? null,
    ),
  ]);
  if (row === undefined)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message:
        "The invite list holds " +
        SignInD1.MAX_INVITES +
        ": withdraw unused invitations first",
    });
  return SignInD1.fromInviteRow(row);
}

/** Withdraw an unused invitation: 404 when there's none. One subrequest. */
async function withdrawInvite(reads: Reads, email: string): Promise<void> {
  const [rows] = await SignInD1.write(SignInD1.writer(reads), [
    SignInD1.deleteInviteQuery(email),
  ]);
  if (rows.length === 0)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No unused invitation for that email",
    });
}

/** The settings and the invitations, for the settings page. One subrequest. */
async function readSettingsAndInvites(
  reads: Reads,
): Promise<{ settings: Settings; invites: Service.Invite[] }> {
  const [settings, invites] = await batch(reads, [
    SignInD1.settingsQuery(),
    SignInD1.invitesQuery(),
  ]);
  return {
    settings: settingsFrom(settings),
    invites: invites.map(SignInD1.fromInviteRow),
  };
}

/**
 * May this new person join? Never with a verified email another person already signs in with (they
 * sign in as before and link instead); then the claim, or the instance's policy. One subrequest.
 */
async function admit(
  reads: Reads,
  external: External,
  claim: boolean,
): Promise<Admission> {
  const [identity, inUse, settingRows, open] = await batch(reads, [
    SignInD1.identityQuery(external),
    SignInD1.emailInUseQuery(external.emails),
    SignInD1.settingsQuery(),
    SignInD1.openInviteQuery(external.emails),
  ]);
  return decide(external, claim, identity, inUse, settingRows, open);
}

/**
 * A join's first batch: the admission, as admit, and this identity's join key (the one it has from
 * a join that stopped, else `fresh`, kept), which its directory claim carries. One subrequest.
 */
async function beginJoin(
  reads: Reads,
  external: External,
  claim: boolean,
  fresh: string,
  now: number,
): Promise<{ readonly admission: Admission; readonly joinKey: string }> {
  const [identity, inUse, settingRows, open, [kept]] = await SignInD1.write(
    SignInD1.writer(reads),
    [
      SignInD1.identityQuery(external),
      SignInD1.emailInUseQuery(external.emails),
      SignInD1.settingsQuery(),
      SignInD1.openInviteQuery(external.emails),
      SignInD1.joinKeyQuery(external, fresh, now),
    ],
  );
  return {
    admission: decide(external, claim, identity, inUse, settingRows, open),
    joinKey: kept?.join_key ?? fresh,
  };
}

/** Admission from the rows read: the identity, addresses in use, the settings, an open invitation. */
function decide(
  external: External,
  claim: boolean,
  identity: readonly { readonly account_id: number }[],
  inUse: readonly unknown[],
  settingRows: readonly { readonly key: string; readonly value: string }[],
  open: readonly { readonly email: string }[],
): Admission {
  const linked = identity[0]?.account_id;
  const yes = (email: string | null, invite: string | null): Admission => ({
    ok: true,
    email,
    invite,
    linked,
  });
  const no = (reason: Refusal): Admission => ({ ok: false, reason, linked });
  if (external.emails.length > 0 && inUse.length > 0) return no("email_in_use");
  const s = settingsFrom(settingRows);
  // The claim lets its person past the policy while the instance is still unclaimed.
  if (claim && s.claimed === null) return yes(external.email, null);
  if (s.join === "open" && !s.verifiedEmail) return yes(external.email, null);
  if (external.emails.length === 0) return no("email_unverified");
  if (s.join === "open") return yes(external.email, null);
  if (s.join === "domains") {
    const hit = external.emails.find((e) =>
      s.domains.includes(e.slice(e.lastIndexOf("@") + 1)),
    );
    return hit !== undefined ? yes(hit, null) : no("domain");
  }
  const [invitation] = open;
  return invitation !== undefined
    ? yes(invitation.email, invitation.email)
    : no("invite");
}

/** The person an identity signs in as, recording the sign-in; undefined when it's nobody's. One subrequest. */
async function lookup(
  reads: Reads,
  external: External,
  now: number,
): Promise<number | undefined> {
  const [[row]] = await SignInD1.write(SignInD1.writer(reads), [
    SignInD1.touchIdentityQuery(external, external.email, now),
  ]);
  return row?.account_id;
}

/** Why an identity wasn't linked. */
type LinkRefusal = "linked" | "linked_other" | "linked_full";

/** Link an identity to a signed-in person. One subrequest. */
async function link(
  reads: Reads,
  accountId: number,
  external: External,
  now: number,
): Promise<LinkRefusal | null> {
  return await linkAs(reads, identityOf(external, accountId, now));
}

/**
 * Link an identity as given, its times included: a signed-in person's (link), or a backup's
 * restored by a site administrator. One subrequest.
 */
async function linkAs(
  reads: Reads,
  identity: SignInD1.IdentityVal,
): Promise<LinkRefusal | null> {
  try {
    const [, inserted, [owner]] = await SignInD1.write(
      SignInD1.writer(reads),
      SignInD1.linkIdentityQuery(identity),
    );
    if (inserted.length > 0) return null;
    return owner?.account_id === identity.accountId ? "linked" : "linked_other";
  } catch (error) {
    if (isUpgrading(error)) throw error;
    if (error instanceof Refused) return "linked_full";
    throw error;
  }
}

/**
 * A new person's first identity, and the invitation that let them in used, in one batch. "linked"
 * when the identity became someone's meanwhile. One subrequest.
 */
async function joinIdentity(
  reads: Reads,
  accountId: number,
  external: External,
  invited: string | null,
  now: number,
): Promise<"linked" | null> {
  try {
    await SignInD1.write(SignInD1.writer(reads), [
      ...SignInD1.insertIdentityQuery(identityOf(external, accountId, now)),
      SignInD1.deleteJoinQuery(external),
      ...(invited === null
        ? []
        : [SignInD1.useInviteQuery(invited, accountId, now)]),
    ]);
    return null;
  } catch (error) {
    if (error instanceof Conflict) return "linked";
    throw error;
  }
}

function identityOf(
  external: External,
  accountId: number,
  now: number,
): SignInD1.IdentityVal {
  return {
    provider: external.provider,
    issuer: external.issuer,
    subject: external.subject,
    accountId,
    email: external.email,
    createdAt: now,
    lastUsedAt: now,
  };
}

// ---- sign-in links

/** How long a sign-in link lasts unless the administrator says: a day; at most a week. */
const LINK_HOURS = 24;
const MAX_LINK_HOURS = 7 * 24;

function parseLinkBody(body: unknown): Service.SignInLinkBody {
  if (typeof body !== "object" || body === null)
    throw invalid("Expected an object");
  const login: unknown = Reflect.get(body, "login");
  const hours: unknown = Reflect.get(body, "hours");
  if (typeof login !== "string" || login === "" || login.length > 100)
    throw invalid("login: the person's login");
  if (hours === undefined) return { login, hours: LINK_HOURS };
  if (
    typeof hours !== "number" ||
    !Number.isInteger(hours) ||
    hours < 1 ||
    hours > MAX_LINK_HOURS
  )
    throw invalid("hours: a whole number from 1 to " + String(MAX_LINK_HOURS));
  return { login, hours };
}

/** A backup's time: milliseconds since 1970, or undefined when absent. */
function backupTime(v: unknown, what: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
    throw invalid(what + ": milliseconds since 1970");
  return v;
}

/** A string field within `max` characters, never empty. */
function boundedText(v: unknown, what: string, max: number): string {
  if (typeof v !== "string" || v === "" || v.length > max)
    throw invalid(what + ": a string of at most " + String(max));
  return v;
}

/** POST /service/signin/accounts/:login/identities' body (main's limits: api.ts, its identities route). */
function parseIdentityRestoreBody(body: unknown): Service.IdentityRestoreBody {
  if (typeof body !== "object" || body === null)
    throw invalid("Expected an object");
  const provider: unknown = Reflect.get(body, "provider");
  const found = PROVIDERS.find((p) => p === provider);
  if (found === undefined) throw invalid("provider: github, google or oidc");
  const email: unknown = Reflect.get(body, "email");
  let normalized: string | null = null;
  if (email !== undefined && email !== null) {
    normalized =
      typeof email === "string" && email.length <= 254
        ? (normalizeEmail(email) ?? null)
        : null;
    if (normalized === null) throw invalid("email: not an email address");
  }
  return {
    provider: found,
    issuer: boundedText(Reflect.get(body, "issuer"), "issuer", 500),
    subject: boundedText(Reflect.get(body, "subject"), "subject", 255),
    email: normalized,
    createdAt: backupTime(Reflect.get(body, "createdAt"), "createdAt"),
    lastUsedAt: backupTime(Reflect.get(body, "lastUsedAt"), "lastUsedAt"),
  };
}

/** Issue a person's sign-in link, replacing any they had. One subrequest. */
async function issueLink(
  reads: Reads,
  link: SignInD1.LinkRow,
): Promise<SignInD1.LinkRow> {
  const [, [row]] = await SignInD1.write(
    SignInD1.writer(reads),
    SignInD1.issueLinkQueries(link),
  );
  if (row === undefined) throw new Error("issueLink: no row returned");
  return row;
}

/** Revoke a person's sign-in link: false when they had none. One subrequest. */
async function revokeLink(reads: Reads, accountId: number): Promise<boolean> {
  const [gone] = await SignInD1.write(SignInD1.writer(reads), [
    SignInD1.revokeLinkQuery(accountId),
  ]);
  return gone.length > 0;
}

/** The account a sign-in link is for, while it's good. One subrequest. */
async function liveLink(
  reads: Reads,
  hash: string,
  now: number,
): Promise<SignInD1.LinkRow | undefined> {
  const [row] = await query(reads, SignInD1.liveLinkQuery(hash, now));
  return row;
}

/** Following a sign-in link: the account it signed in to, and whether the identity was new to it. */
type LinkUsed =
  | { readonly accountId: number; readonly linked: boolean }
  | { readonly refused: "link" | "linked_other" | "linked_full" };

/**
 * Follow a sign-in link with the identity a provider vouched for: linked to the link's account
 * (whatever the join policy: an administrator chose this person), and the link used up. One linked
 * to someone else, or an account with no room, leaves the link usable. One subrequest.
 */
async function useLink(
  reads: Reads,
  hash: string,
  external: External,
  now: number,
): Promise<LinkUsed> {
  try {
    const [, , inserted, [owner], used] = await SignInD1.write(
      SignInD1.writer(reads),
      SignInD1.useLinkQueries(hash, identityOf(external, 0, now), now),
    );
    const [link] = used;
    if (link === undefined || owner === undefined)
      return { refused: "linked_other" };
    return { accountId: link.account_id, linked: inserted.length > 0 };
  } catch (error) {
    if (isUpgrading(error)) throw error;
    if (error instanceof Refused)
      return { refused: error.reason === "stale" ? "link" : "linked_full" };
    throw error;
  }
}

/** Claim the instance's first administrator for this person: false when someone else has. One subrequest. */
async function claim(
  reads: Reads,
  accountId: number,
  now: number,
): Promise<boolean> {
  try {
    await SignInD1.write(
      SignInD1.writer(reads),
      SignInD1.claimQuery(accountId, now),
    );
    return true;
  } catch (error) {
    if (isUpgrading(error)) throw error;
    if (error instanceof Refused) return false;
    throw error;
  }
}

/** The person's linked identities. One subrequest. */
async function identitiesOf(
  reads: Reads,
  accountId: number,
): Promise<Service.Identity[]> {
  return (await SignInD1.selectIdentitiesOf(reads, accountId)).map((i) => ({
    provider: i.provider,
    issuer: i.issuer,
    subject: i.subject,
    email: i.email,
    createdAt: i.createdAt,
    lastUsedAt: i.lastUsedAt,
  }));
}

/**
 * Unlink one of the person's identities, never the last that still works: an identity at a
 * provider that's off (or now trusts another issuer) is no way in. `enabled`: the providers on now,
 * with their issuers. Two subrequests: the read, and the write that re-checks it.
 */
async function unlink(
  reads: Reads,
  accountId: number,
  ref: { readonly provider: string; readonly subject: string },
  enabled: readonly { readonly provider: string; readonly issuer: string }[],
): Promise<void> {
  const usable = (i: SignInD1.IdentityVal): boolean =>
    enabled.some((e) => e.provider === i.provider && e.issuer === i.issuer);
  const mine = await SignInD1.selectIdentitiesOf(reads, accountId);
  const it = mine.find(
    (i) => i.provider === ref.provider && i.subject === ref.subject,
  );
  if (it === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such linked identity",
    });
  if (usable(it) && !mine.some((i) => i !== it && usable(i)))
    throw new HttpError({
      status: 409,
      type: "last",
      message: "This is the only way to sign in to this account",
    });
  await SignInD1.write(
    SignInD1.writer(reads),
    SignInD1.deleteIdentityQuery(it, accountId, mine.length),
  );
}

export type { Admission, External, LinkRefusal, LinkUsed, Refusal, Settings };
export {
  issueLink,
  liveLink,
  parseIdentityRestoreBody,
  parseLinkBody,
  revokeLink,
  useLink,
  DEFAULT_NAME,
  admit,
  beginJoin,
  claim,
  identitiesOf,
  invite,
  joinIdentity,
  link,
  linkAs,
  lookup,
  normalizeEmail,
  parseInstanceName,
  parseInviteBody,
  parsePolicy,
  readSettings,
  readSettingsAndInvites,
  setInstanceName,
  setPolicy,
  unlink,
  withdrawInvite,
};
