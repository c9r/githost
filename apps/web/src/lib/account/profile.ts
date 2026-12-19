// Profiles as /<login> (a person's) and /agents/<owner>/<name> (an agent's) read them, signed in or
// not, on auth's, Tenant's and the merged reads' clients with the viewer's seal. auth decides who
// sees an agent's sessions, budget and tokens (its person, its chain, an administrator, itself):
// a refusal leaves that part out. The agent's activity is its home's (Tenant.agentActivity, for
// those auth's tree says may read it); anyone else sees its acts in the repositories they read,
// from the merged reads, as a person's are read.
//
// Bounds, in subrequests: personRead 2 (the directory's login, the Account), agentPublicRead 2 (the
// directory's agent, its Account), personRepos 1 (its
// Tenant's directory), personRepoRows 3 (4 on a refused key), actorActivity 3 (the merged reads,
// names, repositories; 4 on a refused cursor), accountTokens 1; agentProfile 13 at most (see
// there); the POSTs 2 (the directory's login, then the agent's or the person's Account).

import * as AccountClient from "@githost/auth/account-client";
import type * as AgentGoal from "@githost/auth/goal";
import { parseGoal } from "../goal";
import type * as Page from "@githost/auth/page";
import * as PageClient from "@githost/auth/page-client";
import type * as Agents from "@githost/auth/agents";
import * as AgentsClient from "@githost/auth/agents-client";
import type * as Budget from "@githost/auth/budget";
import * as BudgetClient from "@githost/auth/budget-client";
import type * as Credential from "@githost/auth/credential";
import * as CredentialClient from "@githost/auth/credential-client";
import type * as Session from "@githost/auth/session";
import * as SessionClient from "@githost/auth/session-client";
import {
  accountByLogin,
  agentsByLogins,
  isAgentId,
  type DirectoryAgent,
} from "@githost/directory/read";
import type { ModelChoice } from "@githost/lib/agent-model";
import { HttpError } from "@githost/lib/http-error";
import * as ReadsClient from "@githost/repo/reads";
import * as Tenant from "@githost/repo/tenant";
import type { GitEvent } from "../api";
import {
  eventIds,
  eventRows,
  eventsPage,
  readEvents,
  SHOWN_KINDS,
  shownEvents,
} from "../events/read";
import { exactly, type Paged } from "../paging";
import { people } from "../repo/collab";
import { namedOf, readReviews, repoNames } from "../reviews/read";
import { PULLS_READ, pullOf, type AgentPull } from "./agent-pulls";
import { readSaidTo, type SaidTo } from "../said-to";
import { readStatusLinks } from "../status-links";
import type { RefsNow } from "../status-refs";
import type {
  AgentSession,
  Compact,
  Goal,
  GoalSpend,
  LedgerEntry,
  Runner,
  Usage,
  Budget as WebBudget,
} from "../sessions";
import type { Services } from "../services/request";
import type { AccountRepo } from "../users";
import { orgRepos } from "./orgs";
import { listRunners } from "./runners";
import { goalOfKey } from "../sessions";
import type { WriteTo } from "./write-to";
import { agentNamed, budgetFrom, sessionFrom } from "./sessions";
import { readAgentKeys, type AgentKeys } from "./agent-keys";
import type { StartsOn } from "../runs-on";

const accountAccess = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

/** An Account's read, on the viewer's seal. */
const onAccount = <T>(
  s: Services,
  why: string,
  f: (a: Awaited<ReturnType<typeof accountAccess>>) => Promise<T>,
): Promise<T> =>
  s.withSeal(async (on) => {
    s.budget.spend(why);
    return f(await accountAccess(s, on));
  });

/** One part of auth's page read, or null where it refuses the viewer that part (or it wasn't asked). */
const partOrNull = <T>(p: Page.Part<T> | null): T | null =>
  p === null || "refused" in p ? null : p.value;

/** One part the page can't be without: refused, the page is refused as that part's route would be. */
const partOrThrow = <T>(p: Page.Part<T>): T => {
  if ("refused" in p)
    throw new HttpError({ status: p.refused, message: "Not Found" });
  return p.value;
};

/** `p`, or null where auth or a Tenant refuses the viewer (403) or hides it from them (404). */
const unlessRefused = <T>(p: Promise<T>): Promise<T | null> =>
  p.catch((e: unknown) => {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  });

/** `p`, or `fallback` for a cursor the read refuses (400: edited, or stale). */
const unlessBadCursor = <T>(p: Promise<T>, fallback: () => Promise<T>) =>
  p.catch((e: unknown) => {
    if (e instanceof HttpError && e.status === 400) return fallback();
    throw e;
  });

/** The display name, where it says more than the login does. */
const shownName = (name: string, login: string): string | null =>
  name !== "" && name !== login && !login.endsWith(`/${name}`) ? name : null;

/** How many events a profile's activity reads at a time: main's 50. */
export const PROFILE_EVENTS = 50;

/** A page of someone's activity as a profile shows it, oldest first. */
export interface ProfileFeed {
  readonly events: readonly GitEvent[];
  /** The next, older page's cursor; null at the end. */
  readonly older: string | null;
  /** Where its live tail follows from (the merged reads'); null off the newest page. */
  readonly tail: string | null;
}

// ---- A person ----

/** A person as their profile shows them. */
export interface PersonRead {
  readonly id: number;
  readonly login: string;
  /** The display name, when it's more than the login. */
  readonly name: string | null;
  readonly bio: string;
  readonly createdAt: number;
  readonly siteAdmin: boolean;
  /** A site administrator revoked them: they can't sign in, and it can't be undone. */
  readonly revoked: boolean;
}

/** The person `login` names; null for no account, or one that isn't a person's. */
export async function personRead(
  s: Services,
  login: string,
): Promise<PersonRead | null> {
  s.budget.spend("directory account by login");
  const a = await accountByLogin(await s.directory(), login);
  if (a === undefined || a.type !== "User") return null;
  const v = await onAccount(s, "auth account", (x) =>
    AccountClient.getAccount(x, { accountId: a.id }),
  );
  return {
    id: a.id,
    login: a.login,
    name: shownName(v.name, a.login),
    bio: v.bio,
    createdAt: v.createdAt,
    siteAdmin: v.siteAdmin,
    revoked: v.revokedAt !== null,
  };
}

/** An agent as anyone sees it: who it is, and since and until when (its owner is the page's to leave out). */
export interface AgentPublicRead {
  readonly agent: DirectoryAgent;
  /** The display name, when it's more than the login. */
  readonly name: string | null;
  readonly bio: string;
}

/**
 * The agent `login` (`owner/name`) names, retired too, as a stranger sees it: the directory's row
 * and its Account's public view (2 calls), as GET /api/v3/users/<owner>/<name> answers a stranger.
 * Null for a name no agent has had.
 */
export async function agentPublicRead(
  s: Services,
  login: string,
): Promise<AgentPublicRead | null> {
  s.budget.spend("directory agent by login");
  const agent = (
    await agentsByLogins(await s.directory(), [login], "retired-too")
  ).get(login.toLowerCase());
  if (agent === undefined) return null;
  const v = await onAccount(s, "auth account", (x) =>
    AccountClient.getAccount(x, { accountId: agent.id }),
  );
  return { agent, name: shownName(v.name, agent.login), bio: v.bio };
}

/**
 * A page of the person's own repositories anyone reads, from their Tenant, most recently pushed
 * first, as AccountRepos lists them: their profile as a stranger sees it. A cursor the Tenant
 * refuses reads as the first page.
 */
export async function personRepos(
  s: Services,
  person: { readonly id: number; readonly login: string },
  cursor: string | null,
): Promise<{ page: Paged<AccountRepo>; next: string | null }> {
  const read = await unlessBadCursor(orgRepos(s, person, cursor), () =>
    orgRepos(s, person, null),
  );
  return {
    page: {
      items: read.items.map((r) => ({
        fullName: `${r.ownerLogin}/${r.name}`,
        name: r.name,
        private: r.visibility !== "public",
        description: r.description,
        pushedAt: r.pushedAt,
        permissions: null,
      })),
      page: 1,
      perPage: read.items.length,
      next: null,
      after: read.next,
      last: null,
      // The Tenant's count, where it's every repository the viewer reaches: all of them, or, signed
      // out, the public ones, which is what a stranger sees.
      total: exactly(
        read.count === null
          ? 0
          : read.count.of === "all" || s.viewerId === null
            ? read.count.n
            : 0,
      ),
    },
    next: read.next,
  };
}

/**
 * Someone's acts in the repositories the viewer reads, from the merged reads (`actorId`), a page
 * of PROFILE_EVENTS from `cursor`. A cursor the reads refuse reads as the newest page: 4 calls.
 */
export async function actorActivity(
  s: Services,
  actorId: number,
  cursor: string | null,
): Promise<ProfileFeed> {
  const ask = (c: string | null) =>
    eventsPage(s, {
      cursor: c,
      after: null,
      wait: 0,
      limit: PROFILE_EVENTS,
      actorId,
    });
  const page =
    cursor === null
      ? await ask(null)
      : await unlessBadCursor(ask(cursor), () => ask(null));
  return {
    events: page.events,
    older: page.older,
    tail: cursor === null ? page.tail : null,
  };
}

/**
 * A page of the person's repositories, by id, as their Repositories tab lists them, from their
 * home (Tenant.agentRepos takes the person too): theirs they rank on, and their direct grants
 * elsewhere, each re-checked against what the viewer reads. Someone else signed in gets the
 * public ones of their grants elsewhere: as on GitHub, a person's private collaborations aren't
 * shown to others, even ones who read them. A key the home refuses reads as the first page.
 *
 * Bounds, in subrequests: the home 1 (2 for a key it refuses), the repositories' names 1, which
 * the viewer reads 1.
 */
export async function personRepoRows(
  s: Services,
  person: { readonly id: number },
  after: string | null,
): Promise<{ rows: AgentRepoRow[]; next: string | null; partial: boolean }> {
  const ask = (from: string | null) =>
    s.withSeal(async (on) => {
      s.budget.spend("tenant person repos");
      return Tenant.agentRepos(
        await tenantAccess(s, on),
        { tenantId: person.id },
        { accountId: person.id, after: from, limit: AGENT_REPOS_PAGE },
      );
    });
  const page =
    after === null
      ? await ask(null)
      : await unlessBadCursor(ask(after), () => ask(null));
  const repo = await repoNames(
    s,
    page.repos.map((r) => r.repoId),
  );
  const rows = page.repos.flatMap((r) => {
    const name = repo(r.repoId);
    return name === undefined
      ? []
      : [{ name, role: r.role, effective: r.effective }];
  });
  const reads = await readableOf(
    s,
    rows.map((r) => r.name),
  );
  return {
    rows: rows.filter((r) => reads.has(r.name.toLowerCase())),
    next: page.next,
    // Anyone else sees what they read of the person's own, and the public ones elsewhere.
    partial: s.viewerId !== person.id,
  };
}

/** The live ones of an account's tokens, as a Credentials card lists them. */
const liveTokens = (
  list: Credential.TokenList,
  now: number,
): ShownCredential[] =>
  list.tokens
    .filter(
      (t) =>
        t.revokedAt === null && (t.expiresAt === null || t.expiresAt > now),
    )
    .map((t) => ({ id: t.tokenId, name: t.name, expiresAt: t.expiresAt }));

/**
 * When an agent's last token ended, when that leaves it paused: its tokens that weren't revoked have
 * all ended, and no session on githost is open for it. Null otherwise.
 */
export const pausedSince = (
  tokens: readonly Pick<Credential.View, "expiresAt" | "revokedAt">[],
  inSession: boolean,
  now: number,
): number | null => {
  const kept = tokens.filter((t) => t.revokedAt === null);
  const ends = kept.flatMap((t) => (t.expiresAt === null ? [] : [t.expiresAt]));
  if (inSession || ends.length === 0 || ends.length < kept.length) return null;
  const last = Math.max(...ends);
  return last <= now ? last : null;
};

/**
 * An account's live tokens, for its profile's Credentials card, where auth lists them to the
 * viewer (the account itself, an administrator); null otherwise. One call.
 */
export async function accountTokens(
  s: Services,
  accountId: number,
): Promise<ShownCredential[] | null> {
  const list = await unlessRefused(
    onAccount(s, "auth tokens", (a) =>
      CredentialClient.listTokens(a, { accountId }),
    ),
  );
  return list === null ? null : liveTokens(list, Date.now());
}

// ---- An agent ----

/** One of the agent's repositories, as its Repositories tab lists it. */
export interface AgentRepoRow {
  readonly name: string;
  readonly role: Tenant.Reach.Role;
  /** Its role there, capped by its chain; false: as granted there, its people page says more. */
  readonly effective: boolean;
}

/** Where the agent's chain capped a role it held, by name. */
export interface Narrowed {
  /** Null for a repository the viewer doesn't read. */
  readonly repo: string | null;
  readonly was: Agents.Role;
  readonly now: Agents.Role | null;
  readonly by: string;
}

/** A token of the agent's as its Credentials card lists it. */
export interface ShownCredential {
  readonly id: string;
  readonly name: string;
  readonly expiresAt: number | null;
}

/** One part of an agent's budget: whose, and what of it is left, in dollars. */
export interface FundedRow {
  /** A login; null for the people who gave it money directly. */
  readonly by: string | null;
  /** Its maker, rather than another agent or a person who funded it. */
  readonly made: boolean;
  readonly part: number;
}

/** Who paid for an agent, oldest first; empty when its maker alone paid. */
function fundedOf(
  funded: Budget.View["funded"],
  makerId: number | null,
  who: (id: number) => string,
): FundedRow[] {
  if (funded.every((f) => f.by === makerId)) return [];
  return funded.map((f) => ({
    by: f.by === null ? null : who(f.by),
    made: f.by !== null && f.by === makerId,
    part: f.part / 1_000_000,
  }));
}

/** An agent's sessions as its page shows them, where auth lets the viewer read them. */
export interface ProfileSessions {
  /** Newest first. */
  readonly sessions: readonly AgentSession[];
  readonly compact: Compact;
  /** Its current session: live, and not renewed by another. */
  readonly live: AgentSession | undefined;
  readonly usage: Usage | null;
  readonly budget: WebBudget | null;
  /** On the Sessions tab: the latest changes to its budget, newest first. */
  readonly ledger: readonly LedgerEntry[];
  /**
   * On the Sessions tab: what it spent on each goal its sessions were set on, most first, and with
   * none (not said); null when the viewer may not read its budget.
   */
  readonly goals: {
    readonly goals: readonly GoalSpend[];
    readonly others: number;
    readonly notSaid: number;
  } | null;
  /**
   * On the Sessions tab: who its budget came from, oldest first, in dollars. Empty when its maker alone paid.
   */
  readonly funded: readonly FundedRow[];
  /** The model and effort chosen for its next session; null where nobody chose. */
  readonly chosen: ModelChoice;
  /** A session's id, to who renewed it, by login. */
  readonly renewedBy: ReadonlyMap<string, string>;
}

/** What an agent's page reads, for its tab. */
/** Its retirement, from auth's tree: when, by whom, and what it gave back. */
export interface AgentRetired {
  readonly at: number;
  /** The login that retired it, as it was then; null when nobody named did. */
  readonly by: string | null;
  /** What its budget had left, in dollars, given back; null when it had no budget. */
  readonly returned: number | null;
  /** Who it went back to: its creator, when that's an agent; null when a person made it, and it simply isn't spent. */
  readonly to: string | null;
}

export interface AgentProfile {
  readonly agent: DirectoryAgent;
  readonly name: string | null;
  readonly createdAt: number;
  readonly revoked: boolean;
  readonly siteAdmin: boolean;
  readonly creator: string | null;
  /** Creator first, up to its person: an agent can do no more than any of them. */
  readonly chain: readonly string[];
  /**
   * What the viewer may do to it, by each act's own check (auth's page read): who they are to it, not
   * what it's doing, which the page weighs as well.
   */
  readonly may: Page.May;
  /**
   * What it's for, set by whoever it answers to: its sentence, its brief (null for a reader outside
   * its chain), the issue that carries it, and who set it when. Null where it has none, where the
   * viewer may not see it, and where it isn't known yet.
   */
  readonly goal: {
    readonly sentence: string;
    readonly body: string | null;
    readonly issue: AgentGoal.Issue | null;
    readonly setBy: string;
    readonly setAt: number;
  } | null;
  readonly stopped: { readonly org: string } | null;
  /**
   * What its grant lets it start agents on (#236), where the viewer may read its grant; null where
   * they may not, or its grant has none.
   */
  readonly startsOn: StartsOn | null;
  /** Someone stopped it (its Stop): on the overview, what that did; null when nobody has. */
  readonly halt: AgentHalt | null;
  /** It was retired: its page reads as it was left, and nothing on it acts. Null while it works. */
  readonly retired: AgentRetired | null;
  /**
   * A placeholder for an identity from before githost (an import's author): retired from the start,
   * it never acted here, and its page says so rather than reading as an agent that worked.
   */
  readonly imported: boolean;
  readonly cascade: Agents.Cascade | null;
  readonly narrowed: readonly Narrowed[];
  /** Its repositories on the first page its home lists; `more`: there are more. */
  readonly repoCount: { readonly n: number; readonly more: boolean };
  /** The Repositories tab's page, and the next one's key. */
  readonly repos: {
    readonly rows: readonly AgentRepoRow[];
    readonly next: string | null;
  } | null;
  /** The overview's latest acts, or the Activity tab's page. */
  readonly feed: ProfileFeed | null;
  /** Null where auth doesn't show the viewer its sessions. */
  readonly sessions: ProfileSessions | null;
  /** Its owner's runners, where the page names one or offers a start. */
  readonly runners: readonly Runner[];
  /** Its live tokens, where the viewer may manage them; null otherwise. */
  readonly tokens: readonly ShownCredential[] | null;
  /** When its last token ended, if it's paused for that (on the overview, to who sees its tokens). */
  readonly pausedSince: number | null;
  /**
   * The agents it made, for its Revoke confirm (read on the overview): the first few names and
   * how many; null where its owner doesn't list them to the viewer, or nobody asked.
   */
  readonly made: {
    readonly names: readonly string[];
    readonly total: number;
    /** There are more than the read held: `started` is the first of them by name, not all. */
    readonly more: boolean;
  } | null;
  /**
   * The overview's stream, newest first: what it said, the notes steering it with whether it heard
   * them, and its sessions' moments. Null off the overview, or where its home doesn't show the
   * viewer its whole timeline (only those it answers to read it).
   */
  readonly stream: AgentStream | null;
  /**
   * What the viewer said to it lately in comments that mention it, with whether it heard
   * (lib/said-to.ts), newest first; null when the read failed.
   */
  readonly saidTo: readonly SaidTo[] | null;
  /** What its statuses, and those of the agents it made, point to (lib/status-links.ts). */
  readonly links: RefsNow;
  /** Its pull requests the viewer reads, newest updated first (agent-pulls.ts); null off the overview. */
  readonly pulls: readonly AgentPull[] | null;
  /** It has older pull requests than `pulls` read, so one left open for long may be among them. */
  readonly pullsMore: boolean;
  /** Where the overview's box writes to it (WriteTo); null off the overview. */
  readonly writeTo: WriteTo | null;
  /** The agents it made and still has, with their state, spend and newest words; overview only. */
  readonly started: readonly StartedAgent[];
  /** What it may use: the keys it was given and whether it holds its owner's Claude login (agent-keys.ts). */
  readonly uses: AgentKeys;
}

/** How many of its stream's newest entries the overview reads, and how many it shows. */
export const STREAM_READ = 24;
export const STREAM_SHOWN = 8;

/** One entry of an agent's stream (program#379), as its overview shows it. */
export type StreamEntry =
  | {
      /** A note to it from someone it answers to (`send`), and when it heard it. */
      readonly kind: "note";
      readonly id: string;
      readonly at: number;
      readonly from: string;
      /** The program the person sent it through, their token's name (githost#112); null for their own. */
      readonly via: string | null;
      readonly text: string;
      readonly heard: {
        readonly at: number;
        readonly session: string | null;
      } | null;
    }
  | {
      /** What it wrote to a person. */
      readonly kind: "said";
      readonly id: string;
      readonly at: number;
      readonly to: string;
      readonly text: string;
    }
  | StreamStatus
  | {
      readonly kind: "session";
      readonly id: string;
      readonly at: number;
      readonly session: string;
      readonly moment: Tenant.Timeline.SessionEvent["moment"];
      readonly why: Tenant.Timeline.SessionEvent["why"];
      readonly until: number | null;
      readonly detail: string | null;
      /** Who stopped or retired it, for an end that says; null otherwise. */
      readonly by: string | null;
    }
  | {
      /**
       * A person in its codespace (program#394): its machine acts as one line, from the first to the
       * last, with how many shells they opened and files they took out and put in.
       */
      readonly kind: "visit";
      readonly id: string;
      readonly at: number;
      readonly by: string | null;
      readonly from: number;
      readonly to: number;
      readonly shell: number;
      readonly took: number;
      readonly put: number;
    };

/** A status as the stream shows it: its words as written, when, and the issue it named. */
export interface StreamStatus {
  readonly kind: "status";
  readonly id: string;
  readonly at: number;
  readonly text: string;
  /** The issue it's on, by its repository's name now; null for none, or one the viewer doesn't read. */
  readonly issue:
    | { readonly repo: string; readonly number: number }
    | { readonly repo: string; readonly path: string }
    | null;
}

/** Most repositories the box offers a new issue in. */
const WRITE_REPOS = 10;

/** An agent it made, as the overview's "Agents it started" shows it. */
export interface StartedAgent {
  readonly login: string;
  readonly name: string;
  readonly state: string;
  /** Dollars spent, and its budget; null for none. */
  readonly spent: number | null;
  readonly budget: number | null;
  /** Stopped by someone, or its creator left the organization. */
  readonly stopped: boolean;
  readonly said: StreamStatus | null;
  /** The viewer may not read its statuses, so `said` null says nothing. */
  readonly saidWithheld: boolean;
}

export interface AgentStream {
  /**
   * Where it stands now: its newest status, however far back (the overview's "On" card), or null
   * where it has said nothing the viewer may read. `entries` leave it out.
   */
  readonly latest: StreamStatus | null;
  /** Newest first, after `latest`. */
  readonly entries: readonly StreamEntry[];
  /** How many notes steering it it hasn't heard yet. */
  readonly unheard: number;
}

/**
 * The stream's entries the overview shows: notes steering it, what it said to a person, its
 * statuses and its sessions' moments. Its messages to and from other agents are its own work, read
 * on their pages, and a removed status says nothing.
 */
function streamShown(
  events: readonly Tenant.Timeline.Event[],
  latest: number | undefined,
): Tenant.Timeline.Event[] {
  return events
    .filter((e) =>
      e.kind === "message"
        ? e.direction === "received"
          ? e.steering
          : e.toKind === "user"
        : e.kind === "status"
          ? e.status.removed === null && e.status.id !== latest
          : e.kind === "session" || e.kind === "visit",
    )
    .slice(0, STREAM_SHOWN);
}

/**
 * An agent someone stopped, as its page tells it: who and when, and on the overview what stopping it
 * put down, where its unpushed work went, and the agents it started that still work. A name only
 * where the viewer reads its repository; elsewhere the counts alone.
 */
export interface AgentHalt {
  readonly at: number;
  readonly by: string;
  /** In the suspender's words: '' when they gave none. */
  readonly why: string;
  /** From its home; null off the overview, or where its home doesn't answer the viewer. */
  readonly left: {
    /** Every repository it worked in lately answered; otherwise the counts are so far. */
    readonly done: boolean;
    /** Pull requests it had set to merge by themselves: now off. */
    readonly merging: number;
    readonly pulls: readonly {
      readonly repo: string;
      readonly number: number;
      readonly title: string;
    }[];
    /** CI runs it had started whose jobs haven't ended yet: each is cancelled at its next report. */
    readonly running: number;
    readonly runs: readonly {
      readonly repo: string;
      readonly runId: number;
      readonly name: string;
    }[];
  } | null;
  /** Where its runner pushed what its session hadn't, when that session ended at the stop. */
  readonly saved: readonly { readonly repo: string; readonly ref: string }[];
  /** The agents it started whose sessions still run, by login (HALT_NAMED at most). */
  readonly working: readonly string[];
  /** The session that ended at the stop, which Start it again resumes, with its goal. */
  readonly resumes: { readonly goal: Goal | null } | null;
}

/** How many of the agents it started the page reads, whoever spoke last first: the listing's most. */
const MADE_READ = 100;
/** How many of those still at work a stopped agent's page names. */
const HALT_NAMED = 20;
/** How many of the agents it started the overview lists. */
export const STARTED_SHOWN = 10;

/** How many made agents a Revoke confirm names: past this, it counts the rest. */
export const MADE_NAMED = 3;

export type ProfileTab = "overview" | "repositories" | "activity" | "sessions";

/**
 * How many repositories a page of the Repositories tab lists, and the overview counts: with the
 * latest PROFILE_EVENTS acts' repositories, what one readable read checks (MAX_READABLE, 100).
 */
export const AGENT_REPOS_PAGE = 50;
/** How many of its sessions the Sessions tab lists, newest first. */
const SESSIONS_LISTED = 50;
/** How many budget changes the Sessions tab lists. */
const LEDGER_LISTED = 10;

/** The agent's current session: live, and not one another has renewed (that one's stopping). */
const isCurrent = (d: Session.Detail): boolean =>
  d.state !== "ended" && d.renewedBy === null;

function compactOf(live: Session.Detail | undefined): Compact {
  if (live === undefined || live.state === "ended")
    return { state: "none", since: null, session: null };
  if (live.state === "running" && live.unheardAt !== null)
    return { state: "unheard", since: live.unheardAt, session: live.id };
  return { state: live.state, since: live.since, session: live.id };
}

/** Most goals the Sessions tab lists what it spent on. */
const GOALS_LISTED = 10;

/** auth's spend by goal, in dollars; a key that isn't a goal (none should be) counts as others. */
function goalsOf(g: Session.Goals): NonNullable<ProfileSessions["goals"]> {
  const usd = (n: number) => n / 1_000_000;
  const goals = g.goals.flatMap((x) => {
    const goal = goalOfKey(x.goal);
    return goal === undefined
      ? []
      : [{ goal, spent: usd(x.microUsd), lastAt: x.lastAt }];
  });
  const listed = goals.reduce((sum, x) => sum + x.spent, 0);
  return {
    goals,
    others: usd(g.total - g.notSaid) - listed,
    notSaid: usd(g.notSaid),
  };
}

function ledgerOf(e: Budget.Line, who: (id: number) => string): LedgerEntry {
  const usd = (n: number) => n / 1_000_000;
  return {
    id: String(e.id),
    at: e.at,
    kind: e.kind,
    amount: usd(e.amount),
    by: e.by === null ? null : who(e.by),
    session: e.session,
    agent: e.other === null ? null : who(e.other),
    tokens:
      e.kind === "spend"
        ? { uncached: e.uncached, cached: e.cached, output: e.output }
        : null,
    budget: e.budget === null ? null : usd(e.budget),
    spent: usd(e.spent),
    allotted: usd(e.allotted),
    before:
      e.before === null
        ? null
        : {
            budget: e.before.budget === null ? null : usd(e.before.budget),
            spent: usd(e.before.spent),
            allotted: usd(e.before.allotted),
          },
  };
}

/** The ids a session names: who started it, set its goal, ended it, and renewed it. */
const sessionIds = (d: Session.Detail): number[] => [
  d.startedBy,
  d.goalSetBy,
  ...(d.endedBy === null ? [] : [d.endedBy]),
  ...(d.renewedBy === null ? [] : [d.renewedBy.startedBy]),
];

const tenantAccess = async (s: Services, on: string | null) => ({
  TenantDomain: (await s.env()).TenantDomain,
  token: on ?? undefined,
});

/** `owner/name` as the merged reads' readable takes it; none for a name without its owner. */
const ownerName = (n: string): { owner: string; name: string }[] => {
  const slash = n.indexOf("/");
  return slash < 0
    ? []
    : [{ owner: n.slice(0, slash), name: n.slice(slash + 1) }];
};

/**
 * Which of `names` (`owner/name`) the viewer reads now, lowercased, each with whether it's public:
 * one call, none for none.
 */
async function readableOf(
  s: Services,
  names: readonly string[],
): Promise<Map<string, boolean>> {
  const asked = [...new Set(names)].slice(0, ReadsClient.MAX_READABLE);
  if (asked.length === 0) return new Map();
  return s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    const found = await ReadsClient.readable(reads, {
      names: asked.flatMap(ownerName),
    });
    return new Map(
      found.found.map(
        (f) => [f.asked.toLowerCase(), f.repo.visibility === "public"] as const,
      ),
    );
  });
}

/**
 * The agent `login` with what its page shows on `tab`; 404 (HttpError) for no such agent. `at`
 * is the Activity tab's cursor, or the Repositories tab's key.
 *
 * Bounds, in subrequests: the directory 1; its Account's page read (its account, tree, grant,
 * goal, sessions, budget and tokens), its owner's runners and its repositories, together, 3, and on the overview what a stop put down 1;
 * with them its activity: on the newest page its home's and the merged reads' (whose tail the page
 * follows), 2, and on the overview the agents it made 1; on an older page its home's 1, again from the
 * newest for a cursor it refuses 1, or the merged reads instead where the home refuses the viewer
 * 2; on the overview its stream 1; and what it may use, its keys and its owner's Claude login, 2
 * (agent-keys.ts). Then the names and the repositories 2, then which repositories the viewer
 * reads 1 and what its statuses name 1: 14 at most.
 */
export async function agentProfile(
  s: Services,
  login: string,
  tab: ProfileTab,
  at: string | null,
): Promise<AgentProfile> {
  const agent = await agentNamed(s, login, "retired-too");
  const ref = { accountId: agent.id };
  const home = { tenantId: agent.ownerId };
  const feedAt = tab === "activity" ? at : null;
  const wantsFeed = tab === "overview" || tab === "activity";
  // Its home answers the agent, its chain and the home's owners; anyone else, 404. The home
  // derives the chain itself.
  const homeActivity = (cursor: string | null) =>
    s.withSeal(async (on) => {
      s.budget.spend("tenant agent activity");
      return Tenant.agentActivity(await tenantAccess(s, on), home, {
        accountId: agent.id,
        kinds: [...SHOWN_KINDS],
        cursor,
        limit: PROFILE_EVENTS,
      });
    });
  const mergedActivity = (cursor: string | null) =>
    readEvents(s, {
      cursor,
      after: null,
      wait: 0,
      limit: PROFILE_EVENTS,
      actorId: agent.id,
    });
  /** Its activity: its home's where the home answers the viewer, the merged reads' otherwise. */
  const feedOf = async (cursor: string | null): Promise<FeedRead> => {
    if (cursor === null && tab === "overview") {
      // The overview's newest page shows its work, with no live feed to follow, so it needs no tail:
      // its home's alone, the merged reads' only where the home refuses the viewer (1, or 2).
      const h = await unlessRefused(homeActivity(null));
      if (h !== null)
        return { events: h.events, cursor: h.cursor, tail: null, home: true };
      const m = await mergedActivity(null);
      return { events: m.events, cursor: m.cursor, tail: null, home: false };
    }
    if (cursor === null) {
      // The Activity tab's newest page: both at once, the merged reads' for its live tail.
      const [h, m] = await Promise.all([
        unlessRefused(homeActivity(null)),
        mergedActivity(null),
      ]);
      return h !== null
        ? { events: h.events, cursor: h.cursor, tail: m.tail, home: true }
        : { events: m.events, cursor: m.cursor, tail: m.tail, home: false };
    }
    // An older page; a cursor its source refuses (edited, or stale) reads the newest of it.
    const h = await unlessRefused(
      unlessBadCursor(homeActivity(cursor), () => homeActivity(null)),
    );
    if (h !== null)
      return { events: h.events, cursor: h.cursor, tail: null, home: true };
    const m = await unlessBadCursor(mergedActivity(cursor), () =>
      mergedActivity(null),
    );
    return { events: m.events, cursor: m.cursor, tail: null, home: false };
  };
  const [
    page,
    runners,
    repos,
    feedRead,
    made,
    streamRead,
    spentOn,
    uses,
    pullsRead,
  ] = await Promise.all([
    // Its Account, tree, grant, goal, sessions, budget and, for the overview's Credentials card,
    // tokens: one read, each part answered or refused as its own route would (@githost/auth/page).
    onAccount(s, "auth page", (a) =>
      PageClient.getPage(a, ref, {
        sessions: SESSIONS_LISTED,
        ledger: tab === "sessions" ? LEDGER_LISTED : 1,
        tokens: tab === "overview",
      }),
    ),
    listRunners(s, { id: agent.ownerId, login: agent.owner }).catch(
      (e: unknown): Runner[] => {
        // Another owner's runners aren't the viewer's to list: the page names a runner by id.
        // Only a refusal (403, 404): a seal refused at a changeover (401) is the page's error.
        if (e instanceof HttpError && (e.status === 403 || e.status === 404))
          return [];
        throw e;
      },
    ),
    unlessRefused(
      s.withSeal(async (on) => {
        s.budget.spend("tenant agent repos");
        const access = await tenantAccess(s, on);
        const ask = (after: string | null) =>
          Tenant.agentRepos(access, home, {
            accountId: agent.id,
            after,
            limit: AGENT_REPOS_PAGE,
          });
        const after = tab === "repositories" ? at : null;
        return after === null
          ? ask(null)
          : unlessBadCursor(ask(after), () => ask(null));
      }),
    ),
    wantsFeed ? feedOf(feedAt) : Promise.resolve(null),
    // The agents it made: the overview's "Agents it started", its Revoke confirm, and a stop's.
    tab === "overview"
      ? unlessRefused(
          s.withSeal(async (on) => {
            s.budget.spend("tenant agents it made");
            return Tenant.listing(await tenantAccess(s, on), home, {
              sort: "status",
              incident: null,
              below: null,
              ready: false,
              creator: agent.id,
              repo: null,
              after: null,
              limit: MADE_READ,
            });
          }),
        )
      : Promise.resolve(null),
    // Its stream, for the overview's note box: its home shows it whole to those it answers to.
    tab === "overview"
      ? unlessRefused(
          s.withSeal(async (on) => {
            s.budget.spend("tenant agent stream");
            return Tenant.agentTimeline(await tenantAccess(s, on), home, {
              accountId: agent.id,
              with: null,
              // A person in its codespace: its machine acts, read folded into visits.
              kinds: ["message", "status", "session", "act"],
              what: ["machine"],
              steering: false,
              before: null,
              limit: STREAM_READ,
            });
          }),
        )
      : Promise.resolve(null),
    // What it bought: its spend by goal, the Sessions tab's.
    tab === "sessions"
      ? unlessRefused(
          onAccount(s, "auth goals", (a) =>
            SessionClient.getUsageGoals(a, ref, { limit: GOALS_LISTED }),
          ),
        )
      : Promise.resolve(null),
    // What it may use, the header's on every tab: its keys and whether it holds the owner's Claude login (2).
    readAgentKeys(s, { id: agent.id, ownerId: agent.ownerId }),
    // Its pull requests, open and closed (lib/account/agent-pulls.ts): the overview's
    // open and merged lists. 1, in the repositories the viewer reads.
    tab === "overview"
      ? readReviews(s, {
          filter: "all",
          state: "all",
          kind: "pull",
          repoId: null,
          q: null,
          narrow: { authorId: agent.id },
          cursor: null,
          limit: PULLS_READ,
        })
      : Promise.resolve(null),
  ]);
  const account = partOrThrow(page.account);
  const tree = partOrThrow(page.tree);
  const list = partOrNull(page.sessions);
  const budget = partOrNull(page.budget);
  const tokens = partOrNull(page.tokens);
  // A null sentence is one whose issue the viewer isn't told and which said only that issue: GoalLine
  // reads an empty sentence with no issue as an issue they can't read.
  const shown = partOrNull(page.goal)?.goal ?? null;
  const goal = sentenceNamed(
    shown === null ? null : { ...shown, sentence: shown.sentence ?? "" },
  );
  const held = partOrNull(page.grant)?.grant ?? null;
  const pullEntries = pullsRead?.reviews ?? [];
  const chain = [...tree.chain];
  const kept =
    feedRead === null
      ? []
      : shownEvents(
          { events: feedRead.events, cursor: feedRead.cursor, tail: null },
          { cursor: feedAt, after: null, wait: 0, limit: PROFILE_EVENTS },
        );
  const creatorLeft =
    tree.stopped?.reason === "creator_left" ? tree.stopped : null;
  const halted = tree.stopped?.reason === "stopped" ? tree.stopped : null;
  // What a stop put down, read once the tree says it's stopped: its home answers 404 otherwise, so
  // asking every time spent a call on nothing (the page's 20 now buys its pull requests).
  const left =
    halted !== null && tab === "overview"
      ? await unlessRefused(
          s.withSeal(async (on) => {
            s.budget.spend("tenant stop left");
            return Tenant.stopLeft(await tenantAccess(s, on), home, agent.id);
          }),
        )
      : null;
  const narrowed = tree.narrowed ?? [];
  const sessions = list?.sessions ?? [];
  const ledger = tab === "sessions" ? (budget?.ledger ?? []) : [];
  // Its newest status leads the overview, so the stream after it starts with what came before.
  const latestRead = streamRead?.latest ?? null;
  const streamEvents =
    streamRead === null ? [] : streamShown(streamRead.events, latestRead?.id);
  const saidOn = [
    ...(latestRead === null ? [] : [latestRead]),
    ...(made?.agents ?? []).flatMap((m) =>
      m.status === null ? [] : [m.status],
    ),
    ...streamEvents.flatMap((e) => (e.kind === "status" ? [e.status] : [])),
  ];
  const ids = [
    ...eventIds(kept),
    ...streamEvents.flatMap((e) =>
      e.kind === "message"
        ? [e.fromId, e.toId]
        : e.kind === "session" && e.by !== null
          ? [e.by]
          : e.kind === "visit" && e.by !== null
            ? [e.by.id]
            : [],
    ),
    ...chain,
    ...(tree.creatorId === null ? [] : [tree.creatorId]),
    ...(creatorLeft === null ? [] : [creatorLeft.orgId]),
    ...narrowed.map((n) => n.byId),
    ...sessions.flatMap(sessionIds),
    ...ledger.flatMap((e) => [
      ...(e.by === null ? [] : [e.by]),
      ...(e.other === null ? [] : [e.other]),
    ]),
    ...(tab === "sessions" && budget !== null
      ? budget.funded.flatMap((f) => (f.by === null ? [] : [f.by]))
      : []),
    ...pullEntries.flatMap((e) => e.pull?.waitingOn.accounts ?? []),
    ...(goal === null ? [] : [goal.setBy]),
  ];
  const [who, repo] = await Promise.all([
    people(s, ids),
    repoNames(s, [
      ...kept.map((e) => e.repoId),
      ...narrowed.map((n) => n.repoId),
      ...(repos?.repos ?? []).map((r) => r.repoId),
      ...(left?.pulls ?? []).map((p) => p.repoId),
      ...(left?.runs ?? []).map((r) => r.repoId),
      ...saidOn.flatMap((st) => (st.issue === null ? [] : [st.issue.repoId])),
      ...pullEntries.map((e) => e.repoId),
    ]),
  ] as const);
  const loginOf = (id: number): string => namedOf(who(id)).name;
  const rows = eventRows(kept, who, repo);
  const repoRows = (repos?.repos ?? []).flatMap((r) => {
    const name = repo(r.repoId);
    return name === undefined
      ? []
      : [{ name, role: r.role, effective: r.effective }];
  });
  // The merged reads only answer what the viewer reads; its home's copy is re-checked, as are its
  // repositories (a grant elsewhere can be in a repository the viewer doesn't read).
  const narrowedNames = narrowed.flatMap((n) => {
    const name = repo(n.repoId);
    return name === undefined ? [] : [name];
  });
  // The session the stop ended, and where its runner kept what it hadn't pushed.
  const ended =
    halted === null
      ? undefined
      : sessions.find(
          (d) =>
            d.state === "ended" &&
            d.endedWhy?.startsWith("stopped") === true &&
            (d.endedAt ?? 0) >= halted.at,
        );
  const keptRefs = (ended?.kept ?? []).flatMap((k) =>
    k.result === null && k.ref !== null ? [{ repo: k.repo, ref: k.ref }] : [],
  );
  const named = <T extends { readonly repoId: number }>(xs: readonly T[]) =>
    xs.flatMap((x) => {
      const name = repo(x.repoId);
      return name === undefined ? [] : [{ ...x, repo: name }];
    });
  const leftPulls = named(left?.pulls ?? []);
  const leftRuns = named(left?.runs ?? []);
  // What the viewer said to it in the repository its newest status names (lib/said-to.ts): 1, the
  // overview's, beside the last round's.
  const namedOn = (
    on: NonNullable<Tenant.Timeline.Page["latest"]>["issue"],
  ): StreamStatus["issue"] => {
    const name = on === null ? undefined : repo(on.repoId);
    return on === null || name === undefined
      ? null
      : "number" in on
        ? { repo: name, number: on.number }
        : { repo: name, path: on.path };
  };
  const saidWhere = (() => {
    const on = latestRead?.issue ?? null;
    const name = on === null ? undefined : repo(on.repoId);
    return on === null || name === undefined
      ? null
      : { repoId: on.repoId, repo: name };
  })();
  // Not for a stopped agent: its page spends that call on what the stop put down (stopLeft), and
  // it hears nothing until it's started again, which its notes already say.
  const saidToRead =
    tab === "overview" && saidWhere !== null && halted === null
      ? readSaidTo(s, agent.id, saidWhere)
      : Promise.resolve([]);
  // What its statuses and its goal name, each with its title and state: 1. Which of them the viewer sees is that
  // read's own to say.
  const linksRead = readStatusLinks(s, [
    // Its goal's issue first, which the goal's line names by its title.
    ...(goal?.issue == null
      ? []
      : [
          {
            text: "",
            issue:
              "number" in goal.issue
                ? { repo: goal.issue.repository, number: goal.issue.number }
                : { repo: goal.issue.repository, path: goal.issue.path },
          },
        ]),
    ...saidOn.map((st) => ({ text: st.text, issue: namedOn(st.issue) })),
  ]);
  const readable = await readableOf(s, [
    ...rows.map((r) => r.repo),
    ...repoRows.map((r) => r.name),
    ...narrowedNames,
    ...leftPulls.map((p) => p.repo),
    ...leftRuns.map((r) => r.repo),
    ...keptRefs.map((k) => k.repo),
    ...saidOn.flatMap((st) => {
      if (st.issue === null) return [];
      const name = repo(st.issue.repoId);
      return name === undefined ? [] : [name];
    }),
  ]);
  const [saidToIt, links] = await Promise.all([saidToRead, linksRead]);
  const reads = (n: string) => readable.has(n.toLowerCase());
  const shownRepos = repoRows.filter((r) => reads(r.name));
  const statusOf = (
    st: Pick<
      NonNullable<Tenant.Timeline.Page["latest"]>,
      "id" | "at" | "text" | "issue"
    >,
  ): StreamStatus => {
    const on = namedOn(st.issue);
    return {
      kind: "status",
      id: "s" + String(st.id),
      at: st.at,
      text: st.text,
      issue: on === null || !reads(on.repo) ? null : on,
    };
  };
  const isPublic = (n: string) => readable.get(n.toLowerCase()) === true;
  const writeToOf = (): WriteTo => {
    const on = latestRead === null ? null : statusOf(latestRead).issue;
    if (on !== null && "number" in on)
      return {
        kind: "thread",
        repo: on.repo,
        number: on.number,
        public: isPublic(on.repo),
      };
    const names = [
      ...new Map(
        [...rows.map((r) => r.repo), ...shownRepos.map((r) => r.name)]
          .filter(reads)
          .map((n) => [n.toLowerCase(), n]),
      ).values(),
    ].slice(0, WRITE_REPOS);
    return {
      kind: "open",
      repos: names.map((name) => ({ name, public: isPublic(name) })),
    };
  };
  const current = sessions.find(isCurrent);
  const shownSessions = sessions.map((d) =>
    sessionFrom(d, agent.login, loginOf),
  );
  return {
    agent,
    name: shownName(account.name, agent.login),
    createdAt: account.createdAt,
    revoked: account.revokedAt !== null,
    siteAdmin: account.siteAdmin,
    creator: tree.creatorId === null ? null : loginOf(tree.creatorId),
    chain: chain.map(loginOf),
    may: page.may,
    goal:
      goal === null
        ? null
        : {
            sentence: goal.sentence,
            body: goal.body,
            issue: goal.issue,
            setBy: loginOf(goal.setBy),
            setAt: goal.setAt,
          },
    stopped: creatorLeft === null ? null : { org: loginOf(creatorLeft.orgId) },
    startsOn:
      held === null ||
      ((held.models ?? null) === null && (held.effort ?? null) === null)
        ? null
        : { models: held.models ?? null, effortMax: held.effort ?? null },
    imported: account.placeholder,
    retired:
      tree.retired === null
        ? null
        : {
            at: tree.retired.at,
            by: tree.retired.by,
            returned:
              tree.retired.returned === null
                ? null
                : tree.retired.returned / 1_000_000,
            to:
              tree.creatorId === null || !loginOf(tree.creatorId).includes("/")
                ? null
                : loginOf(tree.creatorId),
          },
    halt:
      halted === null
        ? null
        : {
            at: halted.at,
            by: halted.by,
            why: halted.why,
            left:
              left === null
                ? null
                : {
                    done: left.done,
                    merging: left.merging,
                    pulls: leftPulls
                      .filter((p) => reads(p.repo))
                      .map((p) => ({
                        repo: p.repo,
                        number: p.number,
                        title: p.title,
                      })),
                    running: left.running,
                    runs: leftRuns
                      .filter((r) => reads(r.repo))
                      .map((r) => ({
                        repo: r.repo,
                        runId: r.runId,
                        name: r.name,
                      })),
                  },
            saved: keptRefs.filter((k) => reads(k.repo)),
            working: (made?.agents ?? [])
              .filter(
                (m) => !["none", "stopping", "ended"].includes(m.run.state),
              )
              .slice(0, HALT_NAMED)
              .map((m) => `${agent.owner}/${m.login}`),
            resumes:
              ended === undefined || ended.nativeId === null
                ? null
                : { goal: ended.goal },
          },
    cascade: tree.cascade,
    narrowed: narrowed.map((n) => {
      const name = repo(n.repoId);
      return {
        repo: name !== undefined && reads(name) ? name : null,
        was: n.was,
        now: n.now,
        by: loginOf(n.byId),
      };
    }),
    repoCount: {
      n: shownRepos.length,
      more: repos === null ? false : repos.next !== null,
    },
    // Its home lists its repositories to the agent, its chain and its home's owners only
    // (authority.ts A-721): anyone else sees its activity, not its repositories.
    repos: repos === null ? null : { rows: shownRepos, next: repos.next },
    feed:
      feedRead === null
        ? null
        : {
            events: feedRead.home ? rows.filter((r) => reads(r.repo)) : rows,
            older: feedRead.cursor,
            tail: feedRead.tail,
          },
    sessions:
      list === null
        ? null
        : {
            sessions: shownSessions,
            compact: compactOf(current),
            live: shownSessions.find((x) => x.id === current?.id),
            usage:
              current === undefined
                ? null
                : sessionFrom(current, agent.login, loginOf).usage,
            budget: budget === null ? null : budgetFrom(budget.state),
            ledger: ledger.map((e) => ledgerOf(e, loginOf)),
            goals: spentOn === null ? null : goalsOf(spentOn),
            funded:
              tab === "sessions" && budget !== null
                ? fundedOf(budget.funded, tree.creatorId, loginOf)
                : [],
            chosen: list.chosen,
            renewedBy: new Map(
              sessions.flatMap((d) =>
                d.renewedBy === null
                  ? []
                  : [[d.id, loginOf(d.renewedBy.startedBy)] as const],
              ),
            ),
          },
    runners,
    tokens: tokens === null ? null : liveTokens(tokens, Date.now()),
    pausedSince:
      tokens === null || account.revokedAt !== null
        ? null
        : pausedSince(tokens.tokens, current !== undefined, Date.now()),
    made:
      made === null
        ? null
        : {
            names: made.agents.slice(0, MADE_NAMED).map((m) => m.login),
            total: made.total ?? made.agents.length,
            more: made.next !== null,
          },
    started:
      made === null
        ? []
        : made.agents.map((m): StartedAgent => ({
            login: `${agent.owner}/${m.login}`,
            name: m.login,
            state: m.run.state,
            spent: m.spend === null ? null : m.spend.spent / 1_000_000,
            budget:
              m.spend === null || m.spend.budget === null
                ? null
                : m.spend.budget / 1_000_000,
            stopped: m.stop !== null || m.creatorLeft,
            said: m.status === null ? null : statusOf(m.status),
            saidWithheld: m.statusWithheld,
          })),
    uses,
    links,
    saidTo: saidToIt === null ? null : saidToIt.filter((x) => reads(x.repo)),
    writeTo: tab !== "overview" ? null : writeToOf(),
    pulls:
      pullsRead === null
        ? null
        : pullEntries.flatMap((e) => {
            const name = repo(e.repoId);
            const p =
              name === undefined ? null : pullOf(e, name, loginOf, s.viewerId);
            return p === null ? [] : [p];
          }),
    pullsMore: (pullsRead?.cursor ?? null) !== null,
    stream:
      streamRead === null
        ? null
        : {
            entries: streamEvents.map((e): StreamEntry => {
              switch (e.kind) {
                case "message":
                  return e.direction === "received"
                    ? {
                        kind: "note",
                        id: e.id,
                        at: e.at,
                        from: loginOf(e.fromId),
                        via: e.via,
                        text: e.text,
                        heard: e.heard,
                      }
                    : {
                        kind: "said",
                        id: e.id,
                        at: e.at,
                        to: loginOf(e.toId),
                        text: e.text,
                      };
                case "status":
                  return statusOf(e.status);
                case "session":
                  return {
                    kind: "session",
                    id: e.id,
                    at: e.at,
                    session: e.session,
                    moment: e.moment,
                    why: e.why,
                    until: e.until,
                    detail: e.detail,
                    by: e.by === null ? null : loginOf(e.by),
                  };
                case "visit":
                  return {
                    kind: "visit",
                    id: e.id,
                    at: e.at,
                    by: e.by === null ? null : loginOf(e.by.id),
                    from: e.from,
                    to: e.to,
                    shell: e.shell,
                    took: e.took,
                    put: e.put,
                  };
                default:
                  throw new Error(
                    "the stream shows messages, statuses, sessions and visits",
                  );
              }
            }),
            latest: latestRead === null ? null : statusOf(latestRead),
            unheard: streamRead.unheard ?? 0,
          },
  };
}

/** An agent's activity as its page read it: from its home, or the merged reads. */
interface FeedRead {
  readonly events: ReadsClient.EventsAnswer["events"];
  readonly cursor: string | null;
  readonly tail: string | null;
  readonly home: boolean;
}

/**
 * Sign the person `login` out everywhere, as an administrator (or the person): auth ends their
 * tokens, web sessions and connected apps; their agents keep working. auth's refusal throws
 * (HttpError). Bounds, in subrequests: 2 (the directory's login, then their Account).
 */
export async function personCutOff(
  s: Services,
  login: string,
): Promise<number> {
  s.budget.spend("directory account by login");
  const a = await accountByLogin(await s.directory(), login);
  if (a === undefined || a.type !== "User")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no such person",
    });
  const r = await onAccount(s, "auth end credentials", (x) =>
    CredentialClient.endCredentials(x, { accountId: a.id }),
  );
  return r.ended;
}

/** What the agent's page asks of it, each one call at its Account. */
export type AgentAct =
  | { readonly kind: "fund"; readonly dollars: number }
  | {
      readonly kind: "start";
      readonly runner: string | null;
      readonly goal: Goal | null;
      readonly message: string | null;
      /** Chosen in the form; null chooses nothing, undefined leaves each as it is. */
      readonly model: string | null | undefined;
      readonly effort: string | null | undefined;
    }
  | {
      readonly kind: "goal";
      readonly goal: Goal | null;
      readonly message: string | null;
    }
  | {
      readonly kind: "renew";
      readonly goal: Goal | null;
      readonly message: string | null;
      readonly model: string | null | undefined;
      readonly effort: string | null | undefined;
    }
  /** End its live session, and only that: it isn't suspended. */
  | { readonly kind: "end" }
  /** Suspend the agent, with a session or without: from its next request it can't change anything. */
  | { readonly kind: "suspend"; readonly why: string | null }
  /** Lift its suspension, starting no session. */
  | { readonly kind: "lift" }
  /** Its tokens that ended, or end last, go on until then: its owner, signed in. */
  | { readonly kind: "carry"; readonly until: number }
  | { readonly kind: "wake" }
  | { readonly kind: "revoke" };

/** What an act did, for the page's flash: a fund's resume, a start's session. */
export interface Acted {
  readonly resumed: boolean;
  readonly session: string | null;
}

/**
 * Agent `login`'s act on its Account, as the viewer; auth decides who may (its person, its chain,
 * an administrator; never the agent on itself), and its refusal throws (HttpError) for the page's
 * flash. Bounds, in subrequests: 2 (the directory's login, then the act).
 */
export async function agentAct(
  s: Services,
  login: string,
  act: AgentAct,
): Promise<Acted> {
  const agent = await agentNamed(s, login);
  const ref = { accountId: agent.id };
  const none: Acted = { resumed: false, session: null };
  switch (act.kind) {
    case "fund": {
      // As MCP's and the API's fund: an agent hands on part of the budget it spends from, anyone else
      // funds directly.
      const by = s.viewerId;
      if (by === null)
        throw new HttpError({
          status: 401,
          type: "unauthorized",
          message: "Sign in to fund an agent",
        });
      const r = await onAccount(s, "auth fund budget", (a) =>
        BudgetClient.fundBy(
          a,
          { kind: isAgentId(by) ? "agent" : "user", id: by },
          ref,
          // auth keeps micro-dollars.
          Math.round(act.dollars * 1_000_000),
        ),
      );
      return { resumed: r.resumed, session: null };
    }
    case "start":
    case "renew": {
      const started = await onAccount(s, "auth start session", (a) =>
        SessionClient.startSession(a, ref, {
          runner: act.kind === "start" ? act.runner : null,
          goal: act.goal,
          message: act.message,
          model: act.model,
          effort: act.effort,
          role: null,
          // A renew ends its live session and starts afresh in its folder, on its runner.
          fresh: act.kind === "renew",
          // Starting a stopped agent goes on from where it was.
          resume: act.kind === "start",
        }),
      );
      return { resumed: false, session: started.id };
    }
    case "carry":
      await onAccount(s, "auth carry on", (a) =>
        CredentialClient.carryOn(a, ref, { expiresAt: act.until }),
      );
      return none;
    case "goal":
      await onAccount(s, "auth session goal", (a) =>
        SessionClient.setSessionGoal(a, ref, {
          goal: act.goal,
          message: act.message,
        }),
      );
      return none;
    case "end":
      await onAccount(s, "auth stop session", (a) =>
        SessionClient.stopSession(a, ref),
      );
      return none;
    case "suspend": {
      const r = await onAccount(s, "auth suspend agent", (a) =>
        SessionClient.stopAgent(a, ref, { why: act.why }),
      );
      return { resumed: false, session: r.session?.id ?? null };
    }
    case "lift":
      await onAccount(s, "auth lift suspension", (a) =>
        SessionClient.liftStop(a, ref),
      );
      return none;
    case "wake":
      await onAccount(s, "auth wake session", (a) =>
        SessionClient.wakeSession(a, ref),
      );
      return none;
    case "revoke":
      await onAccount(s, "auth revoke agent", (a) =>
        AgentsClient.revokeAccount(a, ref),
      );
      return none;
  }
}

/**
 * A goal whose sentence is an issue's reference ("harbor/host#6", or with words after it) and that
 * has no issue of its own is read as that issue, with what's said after it for its sentence: the goal
 * line names an issue only to a reader who reads its repository.
 */
function sentenceNamed<
  G extends { sentence: string; issue: AgentGoal.Issue | null },
>(goal: G | null): G | null {
  if (goal === null || goal.issue !== null) return goal;
  const named = parseGoal(goal.sentence);
  if (named == null || !("repo" in named)) return goal;
  const issue: AgentGoal.Issue =
    "number" in named
      ? { repository: named.repo, number: named.number }
      : { repository: named.repo, path: named.path };
  return { ...goal, issue, sentence: named.text ?? "" };
}
