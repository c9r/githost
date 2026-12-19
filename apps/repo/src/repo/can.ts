// can(): the one authorization of every Repo route (program design/repo.md, "The edge"), ported from
// the gateway's auth/can.ts. The decision's order and words are the gateway's. What moved is where the
// facts come from:
// - the role, capped by an agent's chain, and the collaborator grants' ref and path limits come from
//   the payer's Tenant (`GET /reach/role`, one subrequest), never from a policy loaded here;
// - an agent's grant comes from the Tenant too (its home's rows, never the seal), a token's limits from the seal;
// - protection comes from this repository's own table.
// Refusal follows GitHub's split: a caller who can't read the repository gets not-found, exactly as
// for a missing one; one who can read but lacks the action gets forbidden, naming what it needs.
// A credential never sees less than a visitor with none: where a token, an agent's grant or a job's
// token doesn't reach a public repository (or lacks the permission), a read is decided again as the
// anonymous visitor's, and a write is forbidden.
import {
  stoppedRefusal,
  type Claims,
  type Principal as ClaimsPrincipal,
  type Stopped as ClaimsStopped,
  type Token as ClaimsToken,
  viaAppOf,
  viaOf,
} from "@githost/lib/claims";
import {
  isAgentId,
  JOB_ID,
  JOB_LOGIN,
  MODS_ID,
  MODS_LOGIN,
} from "@githost/directory/read";
import {
  HttpError,
  acceptedPermissions,
  type RefusalCode,
} from "@githost/lib/http-error";
import { ENDED, isEnded } from "../refs/refs.ts";
import * as Acts from "../acts/acts.ts";
import * as CiRunsSql from "../ci/ci-runs-sql.ts";
import type * as Issues from "../issues/issues.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import type * as Protection from "../protection/protection.ts";
import {
  summary as protectionSummary,
  type Summary as ProtectionSummary,
} from "../protection/protection.ts";
import { ROLE_HELD_MS } from "../tenant/reach/reach-askers.ts";
import { isCutOff, noGrant } from "../tenant/reach/reach-grant.ts";
import type * as Reach from "../tenant/reach/reach.ts";
import {
  ACTIONS,
  type Action,
  type ActionRule,
  rank,
  type Role,
} from "./actions.ts";
import {
  JOB_SCOPE,
  MODS_SCOPE,
  heldScope,
  pathGate,
  type HeldBy,
  type PathGate,
  type PathScope,
} from "./path-gate.ts";
import { matchesAny, mostSpecific, normalizePattern } from "./patterns.ts";
import type * as Repo from "./repo.ts";

/** What an action is checked against beyond the repository: the ref it writes, and how. */
interface CanParams {
  readonly ref?: string | undefined;
  /** The write deletes the ref (allow_deletions). */
  readonly delete?: boolean | undefined;
  /** The ref doesn't exist yet (a push's old id is zero): what `refs/heads/ended/*` takes, and block_creations refuses. */
  readonly create?: boolean | undefined;
  /** A deleted repository's own routes (restore, purge): its `deleted` state passes the gate. */
  readonly deleted?: boolean | undefined;
  /** The write replaces the ref's tip with one that doesn't contain it (allow_force_pushes). */
  readonly force?: boolean | undefined;
  /**
   * A read for one who may merge into `ref` (the merge box): its `bypass` is whether they'd bypass
   * the ref's rule as a merger, as pulls:merge answers it, without refusing a locked branch.
   */
  readonly merger?: boolean | undefined;
}

type CanSubjectKind =
  | "user"
  | "agent"
  | "connector"
  | "service"
  | "job"
  | "mods"
  | "anonymous";

/** Who the caller is: an account (with its owner for an agent), a job, the repository's mods, or no one. */
interface CanSubject {
  readonly accountId: Repo.AccountId | null;
  readonly ownerId: Repo.AccountId | null;
  readonly login: string | null;
  readonly kind: CanSubjectKind;
  readonly chain: readonly Repo.AccountId[];
  /** The app a person's connection acts through, by the name they approved; null for anyone else. */
  readonly app: string | null;
  /**
   * The program a person acts through, their personal token's name (lib's viaOf, githost#112): what
   * they do is shown as "mona via agent-programs". Null for anyone else. It grants nothing.
   */
  readonly via: string | null;
  /** The app id that program is shown with (lib's viaAppOf); null with `via`. */
  readonly viaApp: number | null;
}

/**
 * The repository whose roles and grants decide here: a wiki's parent (wiki/wiki.ts), so whoever
 * reads or writes the repository reads or writes its wiki, and a grant or token naming it covers
 * its wiki; any other repository's own. Its Tenant ranks that row, and tells this object, the asker,
 * when a role changes. A CI job's token stays its own repository's: no workflow runs in a wiki.
 */
const grantedId = (repo: Repo.Val): number => repo.wikiOf ?? repo.repoId;

/** What can() answers on success. */
interface CanAnswer {
  readonly role: Role;
  /**
   * The caller holds a role here: the owner (or its agent), a grant, a team, an org's membership, or
   * a CI job of this repository. False for someone who reads only because the repository is public
   * or internal, and for an answer that isn't the caller's own (allows()).
   */
  readonly inside: boolean;
  readonly subject: CanSubject;
  /** The protection pattern whose pull request requirement this write bypasses, if any. */
  readonly bypass: string | null;
  /**
   * What of that pattern's rule a write to `ref` is let past, by GitHub's rule names
   * (`pull_request`, `non_fast_forward`, `creation`): written to the audit log with the move. [] for none, or
   * without a ref.
   */
  readonly skipped: readonly string[];
  /** The caller's path limits, for the write's changed paths. */
  readonly paths: PathGate;
  /**
   * can()'s check of `ref`, by the facts already read: the refusal thrown, or the pattern bypassed.
   * For a route that learns its ref after can() (asked without one), or asks about several.
   */
  readonly on: (ref: string) => string | null;
  /**
   * The caller could push here: the write role, and contents:write on its token, job token and
   * agent grant (each it has).
   */
  readonly pushes: boolean;
  /** Who they are here, and what their credential lets them do: what a write they make records. */
  readonly act: Acts.Def;
  /**
   * The principal's teams in the organization that owns the repository, as the Tenant answered
   * (RoleAnswer.teams): what an approval keeps, for code owners. Empty when it wasn't asked.
   */
  readonly teams: readonly number[];
  /**
   * Which of issues and pull requests the caller's token or grant doesn't read here: an answer about
   * one that tells of the other leaves it out (IssuesOps.withhold). None on a public repository,
   * which a visitor reads whole.
   */
  readonly withheld: readonly ("issues" | "pulls")[];
  /**
   * The ref pattern lists that hold the caller to some branches (its token's, its agent grant's, its
   * grants here): a ref must match every list; [] is any branch.
   */
  readonly refs: readonly (readonly string[])[];
  /**
   * Set when the caller's credential doesn't give this read and it was answered as the anonymous
   * visitor's (the repository is public): `subject` is no one, and nothing is done as the caller.
   */
  readonly visitor?: true;
}

type CanPerms = Readonly<Record<string, "read" | "write" | "none">>;

/** A hook of this repository's, acting as its mods bot. */
interface CanMods {
  /** What register.ts declares its mods may do. */
  readonly perms: CanPerms;
  /** The act that landed it: who answers for the hook. */
  readonly landing: Acts.Val;
  readonly hook: string;
  /** The act that set it off; null: a schedule did. */
  readonly cause: Acts.Id | null;
}

/** The facts can() decides from, gathered before any rule runs. */
interface CanFacts {
  readonly subject: CanSubject;
  readonly role: Role | null;
  readonly token: ClaimsToken | null;
  /** An agent's grant, as its home Tenant holds it (RoleAnswer.grant); null for a person or an unrestricted agent. */
  readonly grant: Reach.RoleAnswer["grant"];
  /** The seal's grant version: an agent's, else null. */
  readonly grantVersion: number | null;
  /** The Tenant's answer, when it was asked: grant scopes and the agent's grant version. */
  readonly reach: Reach.RoleAnswer | null;
  /** An agent's grant version at its home (the Tenant's answer, or its home's): null for a person. */
  readonly latest: number | null;
  /** What the act queued work goes by was let do, beside what its account may do now; else null. */
  readonly arranged: Acts.Def | null;
  /** A CI job's permissions. */
  readonly jobPerms: CanPerms | null;
  /** The hook acting as the repository's mods bot; null: none is. */
  readonly mods: CanMods | null;
  /** The caller's stop, if it was stopped: it reads, and saves its work to ended/. */
  readonly stopped: ClaimsStopped | null;
  /**
   * The caller holds a seal of its own, so a write it's let through coarsely names each ref next (a
   * push). Without one (canStill), nothing comes next: the coarse check is the whole of it.
   */
  readonly sealed: boolean;
}

type CanFactsBase = Omit<CanFacts, "role" | "reach" | "grant" | "latest">;

/** A locked branch's refusal, which an admin lifts: what queued work waits out (merge-actor.ts). */
const BRANCH_LOCKED = "protected: the branch is locked";

function refuse(
  status: 401 | 403 | 404,
  type: Repo.ErrorType,
  message: string,
  hint?: string,
  code?: RefusalCode,
  accepted?: string,
): never {
  throw new HttpError({
    status,
    type,
    code,
    accepted,
    message: hint === undefined ? message : `${message} (${hint})`,
  });
}

/** GitHub's words for a write to an archived repository, over REST and git alike. */
const ARCHIVED_MESSAGE = "Repository was archived so is read-only.";

/** What an archived repository refuses: every write to its work. Its settings aren't among them. */
const READ_ONLY_WHEN_ARCHIVED: ReadonlySet<Action> = new Set<Action>([
  "contents:write",
  "issues:write",
  "issues:triage",
  "pulls:write",
  "pulls:triage",
  "pulls:review",
  "pulls:merge",
  "checks:write",
  "actions:write",
]);

/** `outside`: why, to a caller who holds a role here and whose credential leaves the repository out. */
const notFound = (outside?: CanLacks): never =>
  refuse(404, "not-found", "Not Found", outside?.message, outside?.code);

const NO_ONE: CanSubject = {
  accountId: null,
  ownerId: null,
  login: null,
  kind: "anonymous",
  chain: [],
  app: null,
  via: null,
  viaApp: null,
};

/**
 * The claims can() decides on: a front's service claim acting on a seal is that seal's own claims
 * (a principal's, a job's), so its token, grant version and job permissions apply as if presented
 * bare. Every other claim is itself.
 */
function decidingClaims(c: Claims | undefined): Claims | undefined {
  return c?.kind === "service" && c.acting.kind === "on" ? c.acting.claims : c;
}

function subjectOf(access: Pick<Repo.ContextAccess, "claims">): CanSubject {
  const c = decidingClaims(access.claims);
  if (c === undefined) return NO_ONE;
  switch (c.kind) {
    case "user":
    case "agent":
    case "connector":
      return {
        accountId: c.id,
        ownerId: c.owner,
        login: c.login,
        kind: c.kind,
        chain: c.chain,
        app: c.credential.kind === "connector" ? c.credential.app : null,
        via: viaOf(c) ?? null,
        viaApp: viaAppOf(c) ?? null,
      };
    case "service":
      // Acting for an id, or for a signed-out caller (a service claim on a seal was unwrapped).
      return c.acting.kind === "for"
        ? { ...NO_ONE, accountId: c.acting.id, kind: "service" }
        : { ...NO_ONE, kind: "service" };
    case "job":
      return { ...NO_ONE, kind: "job" };
    case "runner":
    case "report":
    case "packs":
      return NO_ONE;
  }
}

/**
 * The facts: the role (a job's repository, the visibility, the owner, then the Tenant), the agent's
 * grant (the Tenant's), and the seal's token. A person who owns the repository is answered with no Tenant call. Anyone
 * else with an account asks the Tenant: an agent always, even its owner's, so its grant version is
 * compared on every route.
 */
async function factsOf(
  access: Repo.ContextAccess,
  subject: CanSubject,
  rule: ActionRule,
  exact: boolean,
  read: boolean,
  arranged: Acts.Def | null,
  mods: CanMods | null,
): Promise<CanFacts> {
  const repo = access.context.entity;
  const c = decidingClaims(access.claims);
  const principal =
    c !== undefined &&
    (c.kind === "user" || c.kind === "agent" || c.kind === "connector")
      ? c
      : undefined;
  const base: CanFactsBase = {
    subject,
    token: principal?.token ?? null,
    grantVersion: principal?.grantVersion ?? null,
    jobPerms: c?.kind === "job" ? c.perms : null,
    arranged,
    mods,
    // A seal carries its own stop. Without one (canStill), the agent's home answers it below: acting
    // for an agent follows the home's state, as the agent itself would.
    stopped: principal?.stopped ?? null,
    sealed: principal !== undefined,
  };
  // The repository's mods hold write here, within what register.ts declares (lacking).
  if (mods !== null)
    return { ...base, role: "write", reach: null, grant: null, latest: null };
  // A job's token holds write here while its job runs (its run's current attempt, not completed),
  // and nothing once it ends or a re-run replaces it (mint.ts promises this check). One an agent set
  // going writes only while the agent may (requireSetGoing, 1).
  if (c?.kind === "job") {
    const live =
      c.repoId === repo.repoId
        ? CiRunsSql.jobLive(access.context.sql, c.run, c.job, c.attempt)
        : undefined;
    if (live !== undefined && !read) await requireSetGoing(access, live);
    return {
      ...base,
      role: live === undefined ? null : "write",
      reach: null,
      grant: null,
      latest: null,
    };
  }
  const floor: Role | null =
    repo.visibility === "public" ||
    (repo.visibility === "internal" && subject.accountId !== null)
      ? "read"
      : null;
  if (subject.accountId === null)
    return { ...base, role: floor, reach: null, grant: null, latest: null };
  // An agent's grant is at its owner's: with no owner it can't be read, so it's refused, never
  // taken as unrestricted.
  if (isAgentId(subject.accountId) && subject.ownerId === null)
    return noGrant();
  if (subject.kind === "user" && subject.accountId === repo.ownerId)
    return { ...base, role: "admin", reach: null, grant: null, latest: null };
  // A deleted repository is unlisted at its Tenant, its grants waiting there for a restore, so the
  // Tenant has no role to answer for it: its owner's people reach it, as admin, to restore it or
  // delete it for good. That's the account that pays for it (a person whose agent owns it), or an
  // owner of the organization that does (one call). Nobody else.
  if (repo.state === "deleted") {
    const owner =
      subject.kind === "user" &&
      (subject.accountId === repo.tenantId ||
        (await access.context.ports.tenant.owns(
          repo.tenantId,
          subject.accountId,
        )));
    return {
      ...base,
      role: owner ? "admin" : null,
      reach: null,
      grant: null,
      latest: null,
    };
  }
  // Only allowed, not the role (allows()): the floor already gives what the action needs, and the
  // action checks no ref, so the owner's Tenant can't change the yes (a role here is the higher of
  // its answer and the floor, and its refs, paths and teams only narrow ref writes): it isn't
  // asked. Without this every signed-in read of a public repository, from every tenant, went
  // through the owner's one Tenant object (program projects/platform/notebooks/choke-points.md).
  // An agent's grant still bounds it: read from its own home, where the load follows the caller.
  const owned = subject.ownerId !== null && subject.ownerId === repo.ownerId;
  if (
    !exact &&
    !owned &&
    rule.ref === undefined &&
    rank(floor) >= rank(rule.min)
  ) {
    if (subject.kind !== "agent" && subject.ownerId === null)
      return { ...base, role: floor, reach: null, grant: null, latest: null };
    if (subject.ownerId !== null && subject.ownerId !== repo.tenantId) {
      const home = await homeGrantOf(
        access,
        subject.ownerId,
        subject.accountId,
      );
      return {
        ...base,
        role: floor,
        reach: null,
        grant: home.grant,
        latest: home.latest,
        stopped: base.stopped ?? home.stopped ?? null,
      };
    }
  }
  const reach = await reachOf(
    access,
    subject.accountId,
    subject,
    read ? base.grantVersion : undefined,
    floor !== null,
  );
  // An owner's agent holds no role from ownership, as on main: the Tenant's answer, what it was
  // granted (rev-authority's A-339), or the visibility's floor.
  const role: Role | null = rank(reach.role) > rank(floor) ? reach.role : floor;
  return {
    ...base,
    role,
    reach,
    grant: reach.grant,
    latest: reach.grantVersion,
    stopped: base.stopped ?? reach.stopped ?? null,
  };
}

/**
 * A job writes for whoever set its run going. An agent's does only while the agent itself may act
 * (cutOffAgent): 403 `agent-stopped` otherwise. The run goes on and reads as before.
 */
async function requireSetGoing(
  access: Repo.ContextAccess,
  live: CiRunsSql.LiveJob,
): Promise<void> {
  const why = await cutOffAgent(access, live);
  if (why === undefined) return;
  throw new HttpError({
    status: 403,
    type: "agent-stopped",
    message:
      why +
      ". The run can read, and change nothing on githost: to let it write, someone who may write here re-runs it",
  });
}

/**
 * Why a job no longer works for the agent that set its run going, a sentence for a person with no
 * full stop; undefined while it does. It doesn't once the agent is stopped or revoked, and still not
 * when it has begun again since it set the run going, because starting an agent again doesn't bring
 * back what it had going. Retiring an agent says its work is finished, so what it set going before
 * then finishes too, such as the release its last merge started; nothing it does while it saves its
 * work sets going a run that writes. A schedule on the default branch is finished work too, and the
 * repository's: its runs go on after the agent retires, with what they had before, the repository's own
 * token and secrets and nothing of the agent's. That's `schedule` alone. One suspended or revoked
 * before it retired, or revoked since, has no `retiredAt`, so its schedules stop. A person's run isn't
 * asked about; an agent's home is (1), and this throws when it can't say.
 */
async function cutOffAgent(
  access: Repo.ContextAccess,
  live: CiRunsSql.LiveJob,
): Promise<string | undefined> {
  const { accountId, ownerId } = live.triggeringActor;
  if (!isAgentId(accountId)) return undefined;
  if (ownerId === null) return noGrant();
  const held = await readHomeGrant(access, ownerId, accountId);
  const { resumedAt, retiredAt, stopped } = held;
  const now =
    retiredAt === null
      ? isCutOff(held)
      : live.event !== "schedule" && live.setGoingAt >= retiredAt;
  if (!now && !isBefore(live.setGoingAt, resumedAt)) return undefined;
  if (stopped !== null)
    return (
      stopped.by +
      " stopped the agent that started this run at " +
      new Date(stopped.at).toISOString()
    );
  return now
    ? "The agent that started this run was revoked or retired"
    : "The agent that started this run was stopped after it began";
}

/**
 * Why nothing runs on a schedule agent `actor` set up, a clause for a person with no full stop; undefined
 * while it does: it's suspended now, or was revoked. As a scheduled workflow's jobs, which cutOffAgent
 * asks about. Retiring it doesn't count here: its work is finished, and what it left goes on. A
 * person's isn't asked about; an agent's home is (1), and this throws when it can't say.
 */
async function scheduleCutOff(
  access: Repo.ContextAccess,
  actor: Repo.Actor,
): Promise<string | undefined> {
  const { accountId, ownerId } = actor;
  if (!isAgentId(accountId)) return undefined;
  if (ownerId === null) return noGrant();
  const held = await readHomeGrant(access, ownerId, accountId);
  if (held.stopped !== null)
    return `was suspended by ${held.stopped.by} at ${new Date(held.stopped.at).toISOString()}`;
  return held.retiredAt === null && isCutOff(held) ? "was revoked" : undefined;
}

/** Whether what an agent did at `at` came before it last began again: a stop between them ended it. */
const isBefore = (at: number, resumedAt: number | null): boolean =>
  resumedAt !== null && at <= resumedAt;

/** How long a page may go on an agent's home's answer about its stop; what acts for it always asks. */
const STANDING_HELD_MS = ROLE_HELD_MS;
interface HeldStanding {
  readonly at: number;
  readonly answer: Reach.GrantAnswer;
}
/** Each Repo DO's answers about agents' stops, by its state: for pages alone. */
const standingBy = new WeakMap<object, Map<Repo.AccountId, HeldStanding>>();

/**
 * Whose stop ended what `actor` arranged here at `at` (an auto-merge, a place in a merge queue), or
 * undefined while it may go on: the agent is stopped, revoked or retired now, or has begun again
 * since, which doesn't bring back what it had arranged. A person's is never ended so. An agent's home
 * says (1), and this throws when it can't. `page`: for a page, which may go on an answer it had in the
 * last minute.
 */
async function arrangementEnded(
  access: Repo.ContextAccess,
  actor: Repo.Actor,
  at: number,
  page = false,
): Promise<Issues.StoppedAgent | undefined> {
  const { accountId, ownerId } = actor;
  if (!isAgentId(accountId)) return undefined;
  if (ownerId === null) return noGrant();
  const { state } = access.context;
  const held = standingBy.get(state) ?? new Map<Repo.AccountId, HeldStanding>();
  standingBy.set(state, held);
  const now = Date.now();
  const kept = page ? held.get(accountId) : undefined;
  // One heard before `at` says nothing of it: the agent may have begun again in between.
  const answer =
    kept !== undefined && at < kept.at && now - kept.at < STANDING_HELD_MS
      ? kept.answer
      : await readHomeGrant(access, ownerId, accountId);
  if (held.size >= REACH_HELD) held.clear();
  if (kept?.answer !== answer) held.set(accountId, { at: now, answer });
  return isCutOff(answer) || isBefore(at, answer.resumedAt)
    ? { accountId, ownerId, by: answer.stoppedBy }
    : undefined;
}

/** What a page may still go on about agent `accountId`'s stop is dropped: it's retired, told by auth. */
function forgetStanding(
  context: Repo.Context,
  accountId: Repo.AccountId,
): void {
  standingBy.get(context.state)?.delete(accountId);
}

/** "githost/pd-tryall is capped by githost/sh-sysdog, who has no role here" (RoleAnswer.cappedBy). */
function cappedWords(subject: CanSubject, capped: Reach.CappedBy): string {
  return (
    (subject.login ?? "this agent") +
    " is capped by " +
    capped.login +
    ", who has " +
    (capped.role === null ? "no role" : "only " + capped.role) +
    " here"
  );
}

/**
 * How long a read may use the owner's Tenant's answer for one caller; a write always asks. The
 * Tenant counts on it to know who may still hold one (tenant/reach/reach-askers-ops.ts).
 */
const REACH_TTL_MS = ROLE_HELD_MS;
/** Most answers one Repo DO holds; full, it starts over. */
const REACH_HELD = 1_000;
interface HeldReach {
  readonly at: number;
  readonly answer: Reach.RoleAnswer;
}
/** Each Repo DO's answers, by its state: held as long as the object lives, never shared. */
const heldBy = new WeakMap<object, Map<string, HeldReach>>();

/**
 * The owner's Tenant's answer for `subject` here (`/reach/role`, one call). A read (`seal` is the
 * caller's seal grant version, or null) takes an answer at most REACH_TTL_MS old, unless the seal
 * names a newer grant than it holds (a grant widened since: its new seal asks); anything else asks,
 * so a revoked role or narrowed grant holds from the next write. From reads too: when a role changes,
 * the Tenant has every repository it answered forget what it holds (forgetRoles), and the minute is
 * only what a repository it couldn't reach would wait. An agent's grant narrowed at a home that
 * isn't this Tenant is the one change it isn't told of: still on its old seal, the agent reads as
 * before until the held answer expires, since both name the old version. Without holding each request
 * by a member or collaborator asked the Tenant again (program
 * projects/platform/notebooks/choke-points.md).
 *
 * "No role" is held only where the repository's own visibility lets the caller read (`open`), so
 * a public one's many signed-in readers don't each ask; made private, it's asked again. A refusal
 * is asked every time: someone just granted reads at once, whether or not the Tenant could reach
 * this repository. A stranger's 404 costs the one call its route counts anyway.
 */
async function reachOf(
  access: Repo.ContextAccess,
  accountId: Repo.AccountId,
  subject: CanSubject,
  seal: number | null | undefined,
  open: boolean,
): Promise<Reach.RoleAnswer> {
  const repo = access.context.entity;
  let held = heldBy.get(access.context.state);
  if (held === undefined) {
    held = new Map<string, HeldReach>();
    heldBy.set(access.context.state, held);
  }
  const key = [
    repo.tenantId,
    repo.repoId,
    accountId,
    subject.ownerId,
    subject.chain.join("."),
  ].join("|");
  const now = Date.now();
  const kept = held.get(key);
  if (
    seal !== undefined &&
    kept !== undefined &&
    (open || kept.answer.role !== null) &&
    now - kept.at < REACH_TTL_MS &&
    (seal === null || seal <= (kept.answer.grantVersion ?? 0))
  )
    return kept.answer;
  const answer = await access.context.ports.tenant.role(repo.tenantId, {
    repoId: grantedId(repo),
    ...(repo.wikiOf === null ? {} : { asker: repo.repoId }),
    accountId,
    chain: subject.chain,
    homeId: subject.ownerId,
  });
  if (answer.role === null && !open) {
    held.delete(key);
    return answer;
  }
  if (held.size >= REACH_HELD) held.clear();
  held.set(key, { at: now, answer });
  return answer;
}

/**
 * `POST /roles/forget`: nothing the owner's Tenant answered is held any more. An answer on its way
 * meanwhile goes into the map this drops (reachOf took it before asking), so it isn't held either.
 */
function forgetRoles(context: Repo.Context): void {
  heldBy.delete(context.state);
}

/**
 * An agent's grant and version, read at its home Tenant (`GET /reach/grants/:accountId`), as the
 * owner's Tenant reads it for `/reach/role`. None there is 403 `no-grant` (closed).
 */
async function homeGrantOf(
  access: Repo.ContextAccess,
  homeId: Repo.AccountId,
  accountId: Repo.AccountId,
): Promise<{
  grant: Reach.RoleGrant | null;
  latest: number;
  stopped: Reach.AgentStop | null;
}> {
  const a = await readHomeGrant(access, homeId, accountId);
  return {
    grant: a.grant === null ? null : { ...a.grant, version: a.version },
    latest: a.version,
    stopped: a.stopped ?? null,
  };
}

/** What an agent's home holds for it (1); none there is 403 `no-grant` (closed). */
async function readHomeGrant(
  access: Repo.ContextAccess,
  homeId: Repo.AccountId,
  accountId: Repo.AccountId,
): Promise<Reach.GrantAnswer> {
  try {
    return await access.context.ports.tenant.grant(homeId, accountId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return noGrant();
    throw error;
  }
}

/**
 * A narrowed or revoked agent is refused on the next request: its seal names an older version than
 * its home Tenant holds (401 grant-stale; the front fetches a fresh seal, once). An agent's seal
 * without a version, against a Tenant that holds one, is refused the same way (closed). Queued work
 * has no seal to be out of date: it goes by the grant as it stands.
 */
function checkGrantVersion(f: CanFacts): void {
  const latest = f.latest;
  if (latest === null || f.subject.kind !== "agent" || !f.sealed) return;
  if (f.grantVersion === null || f.grantVersion < latest)
    refuse(
      401,
      "grant-stale",
      "this agent's grant has changed",
      "fetch a fresh seal and retry once",
    );
}

/** The first permission the action needs that `have` lacks, as `perm:level`, or null. */
function missingPermission(rule: ActionRule, have: CanPerms): string | null {
  for (const [perm, level] of rule.token) {
    const h = have[perm];
    if (h === undefined || h === "none" || (level === "write" && h !== "write"))
      return `${perm}:${level}`;
  }
  return null;
}

/** A refusal by what the caller's credential leaves out, and which credential it is. */
interface CanLacks {
  readonly code: RefusalCode;
  readonly message: string;
  readonly hint?: string | undefined;
}

/**
 * Why the caller's credential leaves this repository out (a grant's list, a token's, a job's own),
 * or null. Grants and tokens name `repoId` (grantedId); a job's token is only ever its own's (`ownId`).
 */
function outsideOf(
  f: CanFacts,
  c: Claims | undefined,
  repoId: number,
  ownId: number,
): CanLacks | null {
  const without = (repos: readonly number[] | "all"): boolean =>
    repos !== "all" && !repos.includes(repoId);
  if (f.grant !== null && without(f.grant.repos))
    return {
      code: "agent_grant",
      message: "this agent's grant doesn't include this repository",
    };
  if (f.token !== null && without(f.token.repos))
    return {
      code: "token_limit",
      message: "this token is not granted this repository",
    };
  if (c?.kind === "job" && c.repoId !== ownId)
    return {
      code: "token_limit",
      message: "this job's token is another repository's",
    };
  return null;
}

/** The refusal for a permission the token, the job's token or the agent's grant lacks, or null. */
function lacking(rule: ActionRule, f: CanFacts): CanLacks | null {
  const token =
    f.token === null ? null : missingPermission(rule, f.token.scopes);
  if (token !== null)
    return {
      code: "token_limit",
      message: `token lacks ${token}`,
      hint: `create a token with ${token}`,
    };
  const job = f.jobPerms === null ? null : missingPermission(rule, f.jobPerms);
  if (job !== null)
    return {
      code: "token_limit",
      message: `this job's token lacks ${job}`,
      hint: "the workflow's permissions grant it",
    };
  const mod = f.mods === null ? null : missingPermission(rule, f.mods.perms);
  if (mod !== null)
    return {
      code: "token_limit",
      message: `register.ts's permissions don't include ${mod}`,
      hint: "its `export const permissions` grants it",
    };
  const grant =
    f.grant === null ? null : missingPermission(rule, f.grant.scopes);
  if (grant !== null)
    return {
      code: "agent_grant",
      message: `outside this agent's grant: ${grant}`,
      hint: "whoever manages its grant can add it: its owner, or an agent above it",
    };
  const arranged =
    f.arranged === null || f.arranged.credential.scopes === null
      ? null
      : missingPermission(rule, f.arranged.credential.scopes);
  if (arranged !== null)
    return {
      code: "token_limit",
      message: `the credential this was set up with lacked ${arranged}`,
      hint: `set it up again with one that has ${arranged}`,
    };
  return null;
}

/**
 * An agent's ended work (program projects/runner/notebooks/server.md): when its session stops, the
 * runner keeps what wasn't pushed at `refs/heads/ended/<login>/<time>`. An agent may only create its
 * own there, never update, force or delete one, and only where it may write at all; there its
 * grant's and chain's ref limits don't apply (a fine-grained token's own refs, branch protection and
 * path grants do).
 */
const ENDED_TIME = /^\d{8}T\d{4}(?:\d{2})?Z$/;

function checkEnded(s: CanSubject, ref: string, params: CanParams): void {
  const rest = ref.slice(ENDED.length);
  const cut = rest.lastIndexOf("/");
  const login = rest.slice(0, cut);
  const time = rest.slice(cut + 1);
  if (s.login === null)
    refuse(
      403,
      "forbidden",
      `${ENDED}* takes only an agent's own ended work`,
      undefined,
      "ref_reserved",
    );
  const me = s.login;
  const hint = `push to ${ENDED}${me}/<yyyymmddThhmmssZ>, a new ref`;
  if (
    cut <= 0 ||
    login.toLowerCase() !== me.toLowerCase() ||
    !ENDED_TIME.test(time)
  )
    refuse(
      403,
      "forbidden",
      `${ENDED}* takes only an agent's own ended work`,
      hint,
      "ref_reserved",
    );
  if (params.create !== true || params.delete === true)
    refuse(
      403,
      "forbidden",
      `ended work is kept as it was: ${ENDED}* is never updated or deleted`,
      hint,
      "ref_reserved",
    );
}

/**
 * What a stopped agent may do here, as a list of what's allowed: read, and save its work to a new
 * ended/ branch (checkEnded, at each ref). Anything else is refused, whatever its role.
 */
function checkStopped(
  f: CanFacts,
  stopped: ClaimsStopped,
  action: Action,
  params: CanParams,
): void {
  if (action.endsWith(":read")) return;
  // Without a ref it's the coarse check: the push names each ref next. Work acting without a seal
  // names none after it, so for that a write without a ref is refused.
  if (
    action === "contents:write" &&
    (params.ref === undefined
      ? f.sealed
      : isEnded(normalizePattern(params.ref)))
  )
    return;
  throw stoppedRefusal(f.subject.login ?? "<agent>", stopped);
}

/** Ref pattern lists that limit the caller's writes; a ref must match every one. */
function refScopes(f: CanFacts, ended: boolean): (readonly string[])[] {
  const out: (readonly string[])[] = [];
  if (f.token !== null && f.token.refs !== null) out.push(f.token.refs);
  out.push(...(f.arranged?.credential.refs ?? []));
  // At ended/, a fine-grained token's own refs still narrow (its holder chose them); the rest don't.
  if (ended) return out;
  if (f.grant !== null && f.grant.refs !== null) out.push(f.grant.refs);
  for (const g of f.reach?.refs ?? []) out.push(g.patterns);
  return out;
}

/** The caller's path limits, each named for the refusal. */
/** What a narrowed credential needs to change some paths (path-gate.ts heldScope). */
const HELD: readonly HeldBy[] = ["workflows", "administration"];

function pathScopes(f: CanFacts): PathScope[] {
  const out: PathScope[] = [];
  const me = f.subject.login ?? "this caller";
  for (const g of f.reach?.paths ?? [])
    out.push({
      source:
        g.accountId === f.subject.accountId
          ? `${me}'s grant`
          : `${g.login}'s grant (${me}'s creator)`,
      paths: g.patterns,
    });
  if (f.token !== null && f.token.paths !== null)
    out.push({ source: "this token", paths: f.token.paths });
  if (f.grant !== null && f.grant.paths !== null)
    out.push({ source: `${me}'s agent grant`, paths: f.grant.paths });
  // Workflows and hooks run with the repository's secrets, and .githost/config is its policy: a
  // narrowed credential changes them only with workflows: write and administration: write, as
  // GitHub's fine-grained tokens change workflows and rulesets.
  for (const permission of HELD) {
    if (f.token !== null && f.token.scopes[permission] !== "write")
      out.push(heldScope(permission, "this token", "token"));
    if (f.grant !== null && f.grant.scopes[permission] !== "write")
      out.push(heldScope(permission, `${me}'s agent grant`, "grant"));
  }
  if (f.jobPerms !== null) out.push(JOB_SCOPE);
  if (f.mods !== null) out.push(MODS_SCOPE);
  if (f.arranged !== null) out.push(...Acts.pathScopesOf(f.arranged));
  return out;
}

/** The permissions left by every one of `limits` that set some; null: none did. */
function scopesLeft(
  limits: readonly (CanPerms | null)[],
): Acts.Credential["scopes"] {
  const set = limits.filter((l) => l !== null);
  const [first, ...rest] = set;
  if (first === undefined) return null;
  const out: Record<string, "read" | "write"> = {};
  for (const permission of Object.keys(first)) {
    const levels = [first, ...rest].map((l) => l[permission] ?? "none");
    if (levels.includes("none")) continue;
    out[permission] = levels.includes("read") ? "read" : "write";
  }
  return out;
}

/** Who the caller is and what it was let do, as the write it's let make records it (acts.ts). */
function actOf(access: Repo.ContextAccess, f: CanFacts, role: Role): Acts.Def {
  const { subject: s, arranged } = f;
  const roleFrom = f.reach?.countsAs ?? null;
  // Queued work is the act that arranged it, at the role its account has now.
  if (arranged !== null) return { ...arranged, role, roleFrom };
  if (f.mods !== null) {
    const { landing, hook, cause, perms } = f.mods;
    return {
      ...Acts.nobody,
      accountId: MODS_ID,
      login: MODS_LOGIN,
      // Whom it answers to: whoever landed it, and whoever they do.
      chain: (landing.accountId === null
        ? []
        : [landing.accountId, ...landing.chain]
      ).slice(0, Acts.MAX_CHAIN),
      role,
      credential: {
        kind: "mod",
        id: null,
        scopes: scopesLeft([perms]),
        refs: [],
        paths: [],
      },
      hook,
      cause,
    };
  }
  const c = decidingClaims(access.claims);
  const credential: Acts.Credential = {
    kind: credentialKindOf(c),
    id:
      c !== undefined && "credential" in c
        ? credentialIdOf(c.credential)
        : null,
    limited: f.token !== null,
    scopes: scopesLeft([
      f.token?.scopes ?? null,
      f.grant?.scopes ?? null,
      f.jobPerms,
    ]),
    refs: refScopes(f, false),
    paths: pathScopes(f)
      .filter((p) => p.except !== true)
      .map(({ source, paths }) => ({ source, paths })),
    ...viaFrom(c),
  };
  if (c?.kind === "job")
    return {
      ...Acts.nobody,
      accountId: JOB_ID,
      login: JOB_LOGIN,
      role,
      credential,
      job: { runId: c.run, jobId: c.job },
      cause: CiRunsSql.selectAct(access.context.sql, c.run),
    };
  return {
    accountId: s.accountId,
    ownerId: s.ownerId,
    login: s.login,
    chain: s.chain,
    role,
    roleFrom,
    credential,
    session: c !== undefined && "session" in c ? c.session : null,
    job: null,
    hook: null,
    cause: null,
  };
}

/** Who makes a repository that isn't there to ask yet: its administrator, with the credential `c` has. */
function actOfMaker(c: ClaimsPrincipal): Acts.Def {
  return {
    ...Acts.nobody,
    accountId: c.id,
    ownerId: c.owner,
    login: c.login,
    chain: c.chain,
    role: "admin",
    credential: {
      kind: c.credential.kind,
      id: credentialIdOf(c.credential),
      limited: c.token !== null,
      scopes: c.token?.scopes ?? null,
      refs: c.token?.refs == null ? [] : [c.token.refs],
      paths:
        c.token?.paths == null
          ? []
          : [{ source: "this token", paths: c.token.paths }],
      ...viaFrom(c),
    },
    session: c.session,
  };
}

/** Which credential it was: a token by its id, a connected app by its name; null for any other. */
const credentialIdOf = (c: ClaimsPrincipal["credential"]): string | null =>
  c.kind === "token" ? c.id : c.kind === "connector" ? c.app : null;

/** The program a person acts through, as an act's credential keeps it (lib's viaOf). */
const viaFrom = (
  c: Claims | undefined,
): Pick<Acts.Credential, "via" | "viaApp"> =>
  c !== undefined && "credential" in c
    ? Acts.viaIn({ via: viaOf(c), viaApp: viaAppOf(c) })
    : {};

function credentialKindOf(c: Claims | undefined): Acts.CredentialKind {
  if (c === undefined) return "none";
  if ("credential" in c) return c.credential.kind;
  return c.kind === "job" || c.kind === "service" ? c.kind : "none";
}

const QUEUE_PREFIX = "refs/heads/gh-readonly-queue/";

/**
 * Is `ref` under refs/heads/gh-readonly-queue/<base>/ for a base whose rule has a merge queue? A base
 * may hold slashes, so each split point is tried (bounded by the ref's slashes).
 */
function queueOwns(rules: readonly Protection.Summary[], ref: string): boolean {
  if (!ref.startsWith(QUEUE_PREFIX) || !rules.some((p) => p.queue))
    return false;
  const rest = ref.slice(QUEUE_PREFIX.length);
  for (let i = rest.indexOf("/"); i > 0; i = rest.indexOf("/", i + 1))
    if (mostSpecific(`refs/heads/${rest.slice(0, i)}`, rules)?.queue === true)
      return true;
  return false;
}

/**
 * What of its rule a write to `ref` that checkRef let through skipped: a force push the rule
 * doesn't allow (an admin's, where admins aren't held to it), and the pull request requirement; or
 * that it creates no branches.
 */
function skippedAt(
  access: Repo.ContextAccess,
  ref: string,
  params: CanParams,
): string[] {
  // Ended work moved by an administrator (checkRef's only bypass there).
  if (
    ref.startsWith(ENDED) &&
    (params.create !== true || params.delete === true)
  )
    return ["ended_work"];
  const rules = ProtectionSql.list(access.context.sql).map(protectionSummary);
  const p = mostSpecific(ref, rules);
  if (p === null || params.delete === true) return [];
  if (params.create === true) return p.blockCreations ? ["creation"] : [];
  return [
    ...(p.pr ? ["pull_request"] : []),
    ...(params.force === true && !p.forcePushes ? ["non_fast_forward"] : []),
  ];
}

/**
 * A named ref's checks: review refs, ended work, ref scopes, the merge queue's refs, then protection.
 * Answers the protection pattern bypassed, or null.
 */
function checkRef(
  access: Repo.ContextAccess,
  f: CanFacts,
  role: Role,
  rule: ActionRule,
  ref: string,
  params: CanParams,
): string | null {
  if (rule.ref === "write") {
    // Review refs: any writer may propose a change to any branch.
    if (ref.startsWith("refs/for/")) return null;
    if (ref.startsWith("refs/reviews/"))
      refuse(
        403,
        "forbidden",
        "refs/reviews/* is managed by the server",
        undefined,
        "ref_reserved",
      );
    // Advertised from the pulls (git-sql.ts): a stored one would show twice.
    if (ref.startsWith("refs/pull/"))
      refuse(
        403,
        "forbidden",
        "refs/pull/* is the pull requests': push to refs/for/<branch> to propose a change",
        undefined,
        "ref_reserved",
      );
  }
  // Ended work is agents' own: whoever writes under ended/, person, agent or job, is held to it.
  const underEnded = rule.ref === "write" && ref.startsWith(ENDED);
  // Main held every Bot to this, a CI job's token among them: a job has no ended work of its own.
  const ended =
    underEnded && (f.subject.kind === "agent" || f.subject.kind === "job");
  // An administrator here (and not stopped) may update, force or delete anyone's ended work, as on
  // any branch: for cleanup, a secret, a rewrite. Never make it for another (a create stays its
  // owner's alone), and the grant's and chain's ref limits hold as on any branch. Audited:
  // skippedAt and the push's skippedRules name it `ended_work`.
  const endedByAdmin =
    underEnded &&
    role === "admin" &&
    f.stopped === null &&
    (params.create !== true || params.delete === true);
  if (ended && !endedByAdmin) checkEnded(f.subject, ref, params);
  // Anyone else (a person, an app's connection): no ended work of their own to add, and only an
  // administrator moves an agent's.
  if (underEnded && !ended && !endedByAdmin)
    refuse(
      403,
      "forbidden",
      `${ENDED}* is agents' ended work: only an administrator here updates or deletes it`,
      undefined,
      "ref_reserved",
    );
  const outside = refScopes(f, ended && !endedByAdmin).find(
    (scope) => !matchesAny(ref, scope),
  );
  if (outside !== undefined)
    refuse(
      403,
      "forbidden",
      "not permitted: outside this agent's ref scope",
      `push to ${outside.join(" or ")}, or open a pull request (git push origin HEAD:refs/for/<branch>)`,
      "ref_limit",
    );
  if (rule.ref !== "write" && rule.ref !== "merge") return null;
  // Kept tips (main's ARCHIVE_PREFIX): the server's alone, whoever writes, so a pushed ref never
  // passes for one. The server's own writes don't come through can().
  if (ref.startsWith("refs/archive/"))
    refuse(
      403,
      "forbidden",
      "refs/archive/* is kept by the server",
      undefined,
      "ref_reserved",
    );
  const rules = ProtectionSql.list(access.context.sql).map(protectionSummary);
  if (rule.ref === "merge") return mergeBypass(f, role, rules, ref);
  if (queueOwns(rules, ref))
    refuse(
      403,
      "forbidden",
      "refs/heads/gh-readonly-queue/* is managed by the merge queue",
      "add the pull request to the merge queue instead (gh pr merge --auto)",
      "ref_reserved",
    );
  // Branch protection, last: it never widens a token's or an agent's ref scope (above).
  const p = mostSpecific(ref, rules);
  if (p === null) return endedByAdmin ? ENDED + "*" : null;
  const short = ref.replace(/^refs\/heads\//, "");
  if (p.lock)
    refuse(
      403,
      "forbidden",
      BRANCH_LOCKED,
      "a maintainer unlocks it in its protection rule (lock_branch)",
      "branch_protected",
    );
  if (params.delete === true) {
    if (!p.deletions)
      refuse(
        403,
        "forbidden",
        "protected: deleting it is not allowed",
        "a maintainer allows it in its protection rule (allow_deletions)",
        "branch_protected",
      );
    return null;
  }
  const id = f.subject.accountId;
  const teams = f.reach?.teams ?? [];
  const bypass =
    (id !== null && p.bypass.includes(id)) ||
    p.bypassTeams.some((t) => teams.includes(t)) ||
    (role === "admin" && !p.enforceAdmins);
  // Force pushes past the rule are an admin's alone where admins aren't enforced, as on GitHub: a
  // pull request bypass doesn't cover them (rev-git's G-git-41).
  if (
    params.force === true &&
    !p.forcePushes &&
    !(role === "admin" && !p.enforceAdmins)
  )
    refuse(
      403,
      "forbidden",
      "protected: force pushes are not allowed",
      "a maintainer allows them in its protection rule (allow_force_pushes)",
      "branch_protected",
    );
  // A ref that doesn't exist has nothing to review a change to: creating it is a setting of its own,
  // as on GitHub, and the rule holds from its first change on. The write compares the old tip, so a
  // ref that does exist can't be moved by a caller who says it doesn't.
  if (params.create === true) {
    if (!p.blockCreations) return null;
    if (!bypass)
      refuse(
        403,
        "forbidden",
        "protected: creating it is not allowed",
        "a maintainer allows it in its protection rule (block_creations)",
        "branch_protected",
      );
    return p.pattern;
  }
  if (!p.pr) return params.force === true && !p.forcePushes ? p.pattern : null;
  if (!bypass)
    refuse(
      403,
      "forbidden",
      "protected: merge a pull request instead",
      `git push origin HEAD:refs/for/${short}`,
      "branch_protected",
    );
  return p.pattern;
}

/**
 * A merge into `ref` (pulls:merge): the branch's rule, when the caller may bypass it (listed, in a
 * listed team, or an admin where admins aren't enforced), so the gate shows its blockers as
 * bypassed; null otherwise, and the gate enforces them. A locked branch takes no merge at all.
 */
function mergeBypass(
  f: CanFacts,
  role: Role,
  rules: readonly ProtectionSummary[],
  ref: string,
): string | null {
  const p = mostSpecific(ref, rules);
  if (p === null) return null;
  if (p.lock)
    refuse(
      403,
      "forbidden",
      BRANCH_LOCKED,
      "a maintainer unlocks it in its protection rule (lock_branch)",
      "branch_protected",
    );
  return bypassesRule(f, role, p) ? p.pattern : null;
}

/** Whether the caller may bypass rule `p` as a merger: listed, in a listed team, or an unenforced admin. */
function bypassesRule(f: CanFacts, role: Role, p: ProtectionSummary): boolean {
  const id = f.subject.accountId;
  const teams = f.reach?.teams ?? [];
  return (
    (id !== null && p.bypass.includes(id)) ||
    p.bypassTeams.some((t) => teams.includes(t)) ||
    (role === "admin" && !p.enforceAdmins)
  );
}

/**
 * CanParams.merger's answer: the pattern a writer would bypass merging into `ref`, read only (a
 * locked branch is the gate's to say), or null.
 */
function mergerBypass(
  access: Repo.ContextAccess,
  f: CanFacts,
  role: Role,
  ref: string,
): string | null {
  if (rank(role) < rank("write")) return null;
  const p = mostSpecific(
    ref,
    ProtectionSql.list(access.context.sql).map(protectionSummary),
  );
  return p === null || p.lock || !bypassesRule(f, role, p) ? null : p.pattern;
}

/**
 * Whether the caller may do `action` here, or an HttpError: not-found, unauthenticated, forbidden, or
 * an agent's grant refused (401 grant-stale, grant-expired). 0 subrequests for a person who owns the
 * repository and for anonymous reads; 1 otherwise. A route that writes calls it before its
 * transaction, and the transaction re-reads the row it writes (re-validate after
 * await).
 */
async function can(
  access: Repo.ContextAccess,
  action: Action,
  params: CanParams = {},
): Promise<CanAnswer> {
  return canAs(access, subjectOf(access), action, params, true);
}

/**
 * can(), for a route that needs only the yes: it refuses exactly as can() does, but where the
 * repository's floor (public, or internal and signed in) already gives what the action needs and
 * it checks no ref, the owner's Tenant isn't asked, so every tenant's reads of a public repository
 * don't pass through one Tenant object (program projects/platform/notebooks/choke-points.md). An
 * agent's grant is still read, at its own home. 0 subrequests for a person there, 1 for an agent.
 * Answers whom the read is for, no one where it's a visitor's: what a route filters by, never
 * subjectOf(access), which a credential that doesn't reach this repository would widen.
 */
async function allows(
  access: Repo.ContextAccess,
  action: Action,
  params: CanParams = {},
): Promise<CanSubject> {
  return (await canAs(access, subjectOf(access), action, params, false))
    .subject;
}

/**
 * can() for an act recorded earlier: queued work going on as whoever arranged it (an auto-merge, a
 * merge queue's landing, a hook). `access` carries no seal. What its account may do is judged as it
 * stands now: its stop, its role, its agent's grant, protection. It never does more than the
 * credential it was arranged with let it: that one's permissions, refs and paths hold too.
 */
function canStill(
  access: Repo.ContextAccess,
  act: Acts.Def,
  action: Action,
  params: CanParams = {},
): Promise<CanAnswer> {
  return canAs(
    { ...access, claims: undefined, iss: undefined },
    {
      accountId: act.accountId,
      ownerId: act.ownerId,
      login: act.login,
      // By its id: an owner missing from a row never makes an agent a person.
      kind:
        act.accountId === null
          ? "anonymous"
          : isAgentId(act.accountId) || act.ownerId !== null
            ? "agent"
            : "user",
      app: Acts.appOf(act),
      // What it does now is shown as they arranged it, through the same program.
      via: act.credential.via ?? null,
      viaApp: act.credential.viaApp ?? null,
      chain: act.chain,
    },
    action,
    params,
    true,
    act,
  );
}

/**
 * can() for an account as it stands now, with no act and no credential of its own here: someone a
 * page or a message names, asked about rather than acting. An agent's `chain` caps its role as a
 * seal's would; [] for a person, or where it isn't known.
 */
function canNow(
  access: Repo.ContextAccess,
  actor: Repo.Actor,
  action: Action,
  params: CanParams = {},
  chain: readonly Repo.AccountId[] = [],
): Promise<CanAnswer> {
  return canStill(
    access,
    {
      ...Acts.nobody,
      ...actor,
      chain,
      credential: { ...Acts.nobody.credential, scopes: null },
    },
    action,
    params,
  );
}

/**
 * The caller's own principal claims (a person's, an agent's, a connector's; a front's service claim
 * on a seal is that seal's), for a check another repository makes as them (canAsCaller); null for
 * any other caller.
 */
function callerOf(access: Repo.ContextAccess): ClaimsPrincipal | null {
  const c = decidingClaims(access.claims);
  return c !== undefined &&
    (c.kind === "user" || c.kind === "agent" || c.kind === "connector")
    ? c
    : null;
}

/** `caller`, when it is `actor` itself (a loan's reader); else null, and the reader's account decides. */
function sameCaller(
  caller: ClaimsPrincipal | null,
  actor: Repo.Actor,
): ClaimsPrincipal | null {
  return caller !== null && caller.id === actor.accountId ? caller : null;
}

/**
 * can() for a caller of another repository, with the claims it presented there (callerOf): its
 * token, its seal's grant version and its chain hold here as they would on its own request, which
 * canNow's account alone doesn't (rev-git's G-fork-18: a token scoped to a fork, or an agent whose
 * chain lost the parent, still read the parent). The claims' signatures were checked where they
 * were presented; repo's own seal carries them here.
 */
function canAsCaller(
  access: Repo.ContextAccess,
  caller: ClaimsPrincipal,
  action: Action,
  params: CanParams = {},
): Promise<CanAnswer> {
  const as: Repo.ContextAccess = { ...access, claims: caller, iss: undefined };
  return canAs(as, subjectOf(as), action, params, true);
}

/**
 * Whether the caller holds a role here rather than reading by the visibility's floor: a job of this
 * repository, the owner or the owner's agent, or anyone the Tenant says holds one.
 */
function insideOf(f: CanFacts, repo: Repo.Val): boolean {
  if (f.mods !== null) return true;
  if (f.jobPerms !== null) return f.role !== null;
  const s = f.subject;
  if (s.accountId === null) return false;
  if (s.kind === "user" && s.accountId === repo.ownerId) return true;
  if (s.ownerId !== null && s.ownerId === repo.ownerId) return true;
  return f.reach !== null && f.reach.inside;
}

/**
 * can() for one of this repository's hooks, acting as its mods bot: write here, within what
 * register.ts declares. Protection and an archive hold it as they do anyone who can write. No
 * subrequest: its role is the repository's own to give.
 */
function canMods(
  access: Repo.ContextAccess,
  mods: CanMods,
  action: Action,
  params: CanParams = {},
): Promise<CanAnswer> {
  return canAs(
    { ...access, claims: undefined, iss: undefined },
    { ...NO_ONE, login: MODS_LOGIN, kind: "mods" },
    action,
    params,
    true,
    null,
    mods,
  );
}

/** `exact`: the answer's role is the caller's own; else only the yes is (allows()). */
async function canAs(
  access: Repo.ContextAccess,
  subject: CanSubject,
  action: Action,
  params: CanParams,
  exact: boolean,
  arranged: Acts.Def | null = null,
  mods: CanMods | null = null,
): Promise<CanAnswer> {
  // Own keys only: a cast string ("constructor", say) is no action and finds no rule.
  const rule: ActionRule | undefined = Object.hasOwn(ACTIONS, action)
    ? ACTIONS[action]
    : undefined;
  if (rule === undefined)
    return refuse(403, "forbidden", `unknown action ${action}`);
  const repo = access.context.entity;
  if (
    repo.state !== "live" &&
    !(repo.state === "deleted" && params.deleted === true)
  )
    return notFound();
  // A wiki whose repository has its wiki turned off (has_wiki, told by wiki/sync) is gone from view,
  // as on GitHub, until it's turned on again.
  if (repo.wikiOf !== null && !repo.settings.hasWiki) return notFound();
  const f = await factsOf(
    access,
    subject,
    rule,
    exact,
    action.endsWith(":read"),
    arranged,
    mods,
  );
  checkGrantVersion(f);
  // An agent's grant bounds what it reaches before its chain does.
  if (f.grant !== null) {
    if (f.grant.expiresAt !== null && f.grant.expiresAt <= Date.now())
      refuse(
        401,
        "grant-expired",
        "this agent's grant has expired",
        "its creator makes a new agent",
      );
  }
  const role = f.role;
  const outside = outsideOf(
    f,
    decidingClaims(access.claims),
    grantedId(repo),
    repo.repoId,
  );
  // An ended job's token (no role in its own repository) is refused, whatever it lacks.
  const lacks = role === null ? null : lacking(rule, f);
  if (
    (outside !== null || lacks !== null) &&
    repo.visibility === "public" &&
    action.endsWith(":read")
  )
    // As the visitor, not as the caller with the role "read": the caller's account, role and
    // standing here aren't this credential's to use. No call: a visitor's facts are the row's.
    return {
      ...(await canAs(
        { ...access, claims: undefined, iss: undefined },
        NO_ONE,
        action,
        params,
        exact,
      )),
      visitor: true,
    };
  if (outside !== null) {
    // 403, not a visitor's 401: the credential is good, and git would ask for another.
    if (repo.visibility === "public")
      refuse(403, "forbidden", outside.message, undefined, outside.code);
    return notFound(role === null ? undefined : outside);
  }
  const capped = f.reach?.cappedBy ?? null;
  // An agent its chain leaves nothing here is told who, not that there's no such repository, only
  // where its grant names this one: it was told of it. Any wider grant (all, or none) would let it
  // probe for private names its chain can't see (rev-authority), so that stays a 404.
  if (role === null) {
    if (
      capped !== null &&
      f.grant !== null &&
      f.grant.repos !== "all" &&
      f.grant.repos.includes(grantedId(repo))
    )
      refuse(
        403,
        "forbidden",
        cappedWords(subject, capped),
        "whoever gives " + capped.login + " a role here unblocks it",
        "role_required",
      );
    return notFound();
  }
  // An archived repository is read-only to everyone, its admins too, as on GitHub: no push, no new
  // issue, pull request, comment, review, label or merge, and no run. Its settings stay an admin's,
  // so unarchiving (settings:write) lifts it. One place every write passes through, not route by route.
  if (repo.settings.archived && READ_ONLY_WHEN_ARCHIVED.has(action))
    refuse(403, "forbidden", ARCHIVED_MESSAGE);
  // Anonymous callers (public repositories) only read.
  if (subject.kind === "anonymous" && !action.endsWith(":read"))
    refuse(401, "unauthenticated", "authentication required");
  // What the action takes, in GitHub's header, so the holder learns what to ask for.
  if (lacks !== null)
    refuse(
      403,
      "forbidden",
      lacks.message,
      lacks.hint,
      lacks.code,
      acceptedPermissions([rule.token]),
    );
  // A home or reach answer without a stop (a person's, or one from before stops were carried) is no stop.
  if (f.stopped != null) checkStopped(f, f.stopped, action, params);
  if (rank(role) < rank(rule.min)) {
    const readOnly =
      rank(role) < rank("write") && rank(rule.min) >= rank("write");
    refuse(
      403,
      "forbidden",
      `${rule.does} needs the ${rule.min} role (you have ${role})` +
        (capped === null ? "" : ": " + cappedWords(subject, capped)),
      readOnly
        ? "open a pull request or ask an admin for write access"
        : undefined,
      "role_required",
    );
  }
  // Without a ref this is the coarse check (may the caller do it to some ref?); callers check each
  // ref they touch again.
  const on = (ref: string, how: CanParams = {}): string | null =>
    rule.ref === undefined
      ? null
      : checkRef(access, f, role, rule, normalizePattern(ref), how);
  const bypass =
    params.ref === undefined
      ? null
      : (on(params.ref, params) ??
        (params.merger === true
          ? mergerBypass(access, f, role, normalizePattern(params.ref))
          : null));
  const skipped =
    bypass === null || params.ref === undefined || rule.ref !== "write"
      ? []
      : skippedAt(access, normalizePattern(params.ref), params);
  const push = ACTIONS["contents:write"];
  const holds = (asked: ActionRule): boolean =>
    [
      f.token?.scopes ?? null,
      f.jobPerms,
      f.mods?.perms ?? null,
      f.grant?.scopes ?? null,
      arranged?.credential.scopes ?? null,
    ].every((have) => have === null || missingPermission(asked, have) === null);
  const pushes =
    !repo.settings.archived && rank(role) >= rank(push.min) && holds(push);
  const withheld =
    repo.visibility === "public"
      ? []
      : (["issues", "pulls"] as const).filter(
          (kind) => !holds(ACTIONS[`${kind}:read`]),
        );
  return {
    role,
    inside: insideOf(f, repo),
    subject,
    bypass,
    skipped,
    pushes,
    withheld,
    act: actOf(access, f, role),
    teams: f.reach?.teams ?? [],
    on: (ref) => on(ref),
    refs: refScopes(f, false),
    paths: pathGate(pathScopes(f)),
  };
}

export type {
  CanParams as Params,
  CanSubject as Subject,
  CanSubjectKind as SubjectKind,
  CanAnswer as Answer,
  CanMods as Mods,
  CanFacts as Facts,
};
export {
  actOfMaker,
  BRANCH_LOCKED,
  allows,
  forgetRoles,
  forgetStanding,
  callerOf,
  can,
  canAsCaller,
  canNow,
  canStill,
  canMods,
  cutOffAgent,
  scheduleCutOff,
  arrangementEnded,
  sameCaller,
  subjectOf,
  decidingClaims,
};
