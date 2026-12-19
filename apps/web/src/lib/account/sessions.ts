// An agent's sessions, read on its Account (auth's session and budget clients) with the viewer's
// seal: the agent pages (/agents/<name>, its sessions) and their live tail (/-/read/transcript).
// auth decides who may read: the agent's owner and those it grants; anyone else gets its 404.
import type * as Budget from "@githost/auth/budget";
import * as BudgetClient from "@githost/auth/budget-client";
import type * as Session from "@githost/auth/session";
import * as SessionClient from "@githost/auth/session-client";
import {
  agentsByLogins,
  isAgentId,
  namedByIdsWithRepos,
  type DirectoryAgent,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { GitEvent } from "../api";
import {
  SHOWN_KINDS,
  eventIds,
  eventRows,
  shownEvents,
  type EventsAsk,
} from "../events/read";
import * as IssuesClient from "@githost/repo/issues-client";
import * as ReadsClient from "@githost/repo/reads";
import * as Tenant from "@githost/repo/tenant";
import { issuePath, pullPath } from "../format";
import { onRepo, people } from "../repo/collab";
import { repoNames } from "../reviews/read";
import {
  keptListOf,
  remoteControlUrlOf,
  shownState,
  type AgentSession,
  type Budget as WebBudget,
  type Runner,
  type Usage,
  type WokenFrom,
} from "../sessions";
import type { Services } from "../services/request";
import type { StartCause } from "../started";
import { listRunners } from "./runners";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const accountAccess = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

/**
 * The agent `login` names (`owner/name`), from the directory; 404 when there's none. Pages that
 * only read ask for a retired one too: its record stays readable, and nothing on them acts on it.
 */
export async function agentNamed(
  s: Services,
  login: string,
  which: "live" | "retired-too" = "live",
): Promise<DirectoryAgent> {
  s.budget.spend("directory agent by login");
  const found = (await agentsByLogins(await s.directory(), [login], which)).get(
    login.toLowerCase(),
  );
  if (found === undefined) throw notFound();
  return found;
}

/** One chunk of a transcript, as /-/read/transcript answers it. */
export interface TranscriptChunk {
  readonly from: number;
  readonly text: string;
  /** The `from` for the chunk after it; null: the end so far. */
  readonly next: number | null;
  /** The session closed it: nothing more will come. */
  readonly final: boolean;
  /** The byte this chunk reaches: where a live tail asks next once `next` is null. */
  readonly end: number;
}

/** How many of the agent's latest shown acts a session page reads, as main's did. */
const ACTS_SHOWN = 50;

const bytesOf = (text: string): number => new TextEncoder().encode(text).length;

/** Transcript `session`'s page from byte `from`, on agent `id`'s Account. */
export async function transcriptPage(
  s: Services,
  id: number,
  session: string,
  from: number,
): Promise<TranscriptChunk> {
  const page: Session.TranscriptPage = await s.withSeal(async (on) => {
    s.budget.spend("auth transcript page");
    return SessionClient.getTranscript(
      await accountAccess(s, on),
      { accountId: id },
      session,
      { from },
    );
  });
  // auth cuts a page at a character; a chunk ends at a line, so its next one starts a whole line
  // (the lines past the last newline come again with it). A page with no newline at all stays whole.
  const cut = page.next === null ? -1 : page.text.lastIndexOf("\n");
  if (page.next !== null && cut >= 0) {
    const dropped = page.text.slice(cut + 1);
    const next = page.next - bytesOf(dropped);
    return {
      from: page.from,
      text: page.text.slice(0, cut + 1),
      next,
      final: page.final,
      end: next,
    };
  }
  return {
    from: page.from,
    text: page.text,
    next: page.next,
    final: page.final,
    // Where auth says the next page starts, else what this one holds.
    end: page.next ?? page.from + bytesOf(page.text),
  };
}

/** The tail's read: agent `login`'s transcript `session` from byte `from`. */
export async function transcriptChunk(
  s: Services,
  login: string,
  session: string,
  from: number,
): Promise<TranscriptChunk> {
  const agent = await agentNamed(s, login, "retired-too");
  return transcriptPage(s, agent.id, session, from);
}

/** The agent's Account, on the viewer's seal. */
const onAccount = <T>(
  s: Services,
  why: string,
  f: (a: Awaited<ReturnType<typeof accountAccess>>) => Promise<T>,
): Promise<T> =>
  s.withSeal(async (on) => {
    s.budget.spend(why);
    return f(await accountAccess(s, on));
  });

/** `p`, or undefined for auth's 404 (a session the agent doesn't have). */
const unlessGone = <T>(p: Promise<T>): Promise<T | undefined> =>
  p.catch((e: unknown) => {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  });

/** A session's usage as the pages show it. */
function usageOf(u: Session.Detail["usage"]): Usage | null {
  if (u === null) return null;
  return {
    activity: u.activity,
    activitySince: u.activitySince,
    reportedAt: u.activityAt,
    models: u.models.map((m) => ({
      model: m.model,
      uncached: m.uncached,
      cached: m.cached,
      output: m.output,
    })),
  };
}

/** What started a session, in the pages' terms (lib/started.ts): a mod's hook is "a rule in" its repository. */
export function startCauseOf(c: Session.Cause | null): StartCause | null {
  if (c === null) return null;
  // Only a mod starts one by a cause today; an assignment adds its own branch.
  return { kind: "rule", repo: c.repo.name, hook: c.hook };
}

/** Who last woke a session, by login, and when; nobody when it woke itself. */
function wokenOf(
  d: Session.Detail,
  agent: string,
  who: (id: number) => string,
): { wokenBy: string | null; wokenAt: number | null } {
  const by = d.wokenBy === null ? null : who(d.wokenBy);
  return by === null || by === agent || by === "" || d.wokenAt === null
    ? { wokenBy: null, wokenAt: null }
    : { wokenBy: by, wokenAt: d.wokenAt };
}

const WROTE = {
  comment: { what: "comment", anchor: "issuecomment-" },
  review: { what: "review", anchor: "pullrequestreview-" },
  review_comment: { what: "line comment", anchor: "discussion_r" },
} as const;

/**
 * The issue or pull request `d` was woken from, as the viewer's own read of it: null where they
 * can't, as when nothing written there woke it. At most 1 call.
 */
async function wokenOn(
  s: Services,
  d: Session.Detail,
  agent: DirectoryAgent,
): Promise<{ title: string; isPull: boolean } | null> {
  const from = d.wokenFrom;
  if (from === null || from.by === agent.id) return null;
  return onRepo(s, "repo issue", (a) =>
    IssuesClient.get(a, from.repoId, from.number),
  ).catch((e: unknown) => {
    if (e instanceof HttpError && e.status < 500) return null;
    throw e;
  });
}

/** What woke it, said and linked: null unless the viewer read it (wokenOn) and its repository is there. */
function wokenFromOf(
  from: Session.Detail["wokenFrom"],
  on: { title: string; isPull: boolean } | null,
  repo: { readonly owner: string; readonly name: string } | undefined,
): WokenFrom | null {
  if (from === null || on === null || repo === undefined) return null;
  const { what, anchor } = WROTE[from.what];
  const at = on.isPull ? pullPath : issuePath;
  return {
    what,
    title: on.title,
    href: `${at(`${repo.owner}/${repo.name}`, from.number)}#${anchor}${String(from.id)}`,
  };
}

/** A session as the pages show it, its people by login (`who`). */
export function sessionFrom(
  d: Session.Detail,
  agent: string,
  who: (id: number) => string,
): AgentSession {
  return {
    id: d.id,
    agent,
    runner: d.runner,
    harness: d.harness,
    state: d.state,
    since: d.since,
    startedAt: d.startedAt,
    startedBy: who(d.startedBy),
    cause: startCauseOf(d.cause),
    goal: d.goal,
    message: d.message,
    goalSetAt: d.goalSetAt,
    goalSetBy: who(d.goalSetBy),
    renews: d.renews,
    nativeId: d.nativeId,
    workdir: d.workdir,
    endedAt: d.endedAt,
    endedWhy: d.endedWhy,
    endedBy: d.endedBy === null ? null : who(d.endedBy),
    unheardSince: d.unheardAt,
    // Woken by itself (githost woke it, or its own watch was answered) says nothing to a reader.
    ...wokenOf(d, agent, who),
    wokenFrom: null,
    role:
      d.guide === null
        ? null
        : {
            role: d.guide.role,
            program: d.guide.program,
            commit: d.guide.commit,
            files: [...d.guide.files],
          },
    usage: usageOf(d.usage),
    resumes: d.resumes,
    remoteControl: d.remoteControl,
    remoteControlUrl: remoteControlUrlOf(d.remoteControlUrl),
    resumed: d.resumed,
    freshWhy: d.freshWhy,
    kept: keptListOf(d.kept),
  };
}

/** An agent's budget as the pages show it: auth keeps micro-dollars, the pages dollars. */
export function budgetFrom(b: Budget.State): WebBudget {
  const usd = (n: number) => n / 1_000_000;
  return {
    budget: b.budget === null ? null : usd(b.budget),
    spent: usd(b.spent),
    allotted: usd(b.allotted),
    headroom: b.budget === null ? null : usd(b.budget - b.spent - b.allotted),
    exhausted: b.exhaustedAt !== null,
    exhaustedAt: b.exhaustedAt,
    unpriced: [...b.unpriced],
  };
}

/** What the session page reads. */
export interface SessionPage {
  readonly agent: DirectoryAgent;
  readonly session: AgentSession;
  /** The session that renewed it: its id, start, and who started it, by login. */
  readonly renewedBy: {
    id: string;
    startedAt: number;
    startedBy: string;
  } | null;
  /** The sessions it renewed and resumed, where the agent still has them. */
  readonly older: AgentSession | undefined;
  readonly resumedFrom: AgentSession | undefined;
  /** The agent's budget, while this is its live session; null otherwise or with none. */
  readonly budget: WebBudget | null;
  readonly transcript: TranscriptChunk;
  readonly runners: readonly Runner[];
  readonly events: readonly GitEvent[];
}

/**
 * Agent `login`'s session `id` with what its page shows, its transcript from byte `from`. 404
 * (HttpError) for an agent or session the viewer can't see.
 *
 * Bounds, in subrequests: directory 1, the session 1, the two it follows 2 at most, its budget 1,
 * the transcript 1, names 1, runners 1, the agent's activity 4, what woke it 1: 13 at most.
 */
export async function sessionPage(
  s: Services,
  login: string,
  id: string,
  from: number,
): Promise<SessionPage> {
  const agent = await agentNamed(s, login, "retired-too");
  const ref = { accountId: agent.id };
  const d = await onAccount(s, "auth session by id", (a) =>
    SessionClient.getSessionById(a, ref, id),
  );
  const byId = (other: string | null) =>
    other === null
      ? Promise.resolve(undefined)
      : unlessGone(
          onAccount(s, "auth session by id", (a) =>
            SessionClient.getSessionById(a, ref, other),
          ),
        );
  // Its budget is the agent's, shown on its current session: live and not renewed.
  const live = d.state !== "ended" && d.renewedBy === null;
  const [older, resumed, budget, transcript, runners, feed, on] =
    await Promise.all([
      byId(d.renews),
      d.resumes === d.renews ? Promise.resolve(undefined) : byId(d.resumes),
      live
        ? onAccount(s, "auth budget", (a) =>
            BudgetClient.getBudget(a, ref, { before: null, limit: 1 }),
          ).then((b) => b.state)
        : Promise.resolve(null),
      transcriptPage(s, agent.id, id, from),
      listRunners(s, { id: agent.ownerId, login: agent.owner }).catch(
        (e: unknown): Runner[] => {
          // Another owner's runners aren't the viewer's to list: the page names the runner by id.
          if (e instanceof HttpError && e.status < 500) return [];
          throw e;
        },
      ),
      // Its acts, wherever it acted, in repositories the viewer reads.
      agentActivity(s, agent, null, ACTS_SHOWN),
      wokenOn(s, d, agent),
    ]);
  const followed = d.resumes === d.renews ? older : resumed;
  const ids = [
    ...[d, older, followed].flatMap((x) =>
      x === undefined
        ? []
        : [
            x.startedBy,
            x.goalSetBy,
            ...(x.endedBy === null ? [] : [x.endedBy]),
            ...(x.wokenBy === null ? [] : [x.wokenBy]),
          ],
    ),
    ...(d.renewedBy === null ? [] : [d.renewedBy.startedBy]),
  ];
  s.budget.spend("directory names by id");
  const woke = d.wokenFrom;
  const named = await namedByIdsWithRepos(
    await s.directory(),
    ids,
    woke === null || on === null ? [] : [woke.repoId],
  );
  const who = (n: number): string =>
    (isAgentId(n)
      ? named.agents.get(n)?.login
      : named.accounts.get(n)?.login) ?? "someone";
  return {
    agent,
    session: {
      ...sessionFrom(d, agent.login, who),
      wokenFrom: wokenFromOf(
        woke,
        on,
        woke === null ? undefined : named.repos.get(woke.repoId),
      ),
    },
    renewedBy:
      d.renewedBy === null
        ? null
        : {
            id: d.renewedBy.id,
            startedAt: d.renewedBy.startedAt,
            startedBy: who(d.renewedBy.startedBy),
          },
    older:
      older === undefined ? undefined : sessionFrom(older, agent.login, who),
    resumedFrom:
      followed === undefined
        ? undefined
        : sessionFrom(followed, agent.login, who),
    budget: budget === null ? null : budgetFrom(budget),
    transcript,
    runners,
    events: feed.events,
  };
}

/** What a live session page polls besides its transcript: its state and the agent's latest acts. */
export interface SessionTick {
  /** As the page's header says it (shownState): out of budget, unreachable, and the rest. */
  readonly state: string;
  readonly events: readonly GitEvent[];
}

/**
 * Agent `login`'s session `id`'s state now, and the agent's latest acts, as many as its page
 * shows.
 *
 * Bounds, in subrequests: directory 1, the session 1, its budget 1, the agent's activity 4: 7.
 */
export async function sessionTick(
  s: Services,
  login: string,
  id: string,
): Promise<SessionTick> {
  const agent = await agentNamed(s, login, "retired-too");
  const ref = { accountId: agent.id };
  const [d, budget, feed] = await Promise.all([
    onAccount(s, "auth session by id", (a) =>
      SessionClient.getSessionById(a, ref, id),
    ),
    onAccount(s, "auth budget", (a) =>
      BudgetClient.getBudget(a, ref, { before: null, limit: 1 }),
    ),
    agentActivity(s, agent, null, ACTS_SHOWN),
  ]);
  // Names aren't shown here: the state reads none.
  const session = sessionFrom(d, agent.login, () => "");
  return {
    // The agent's budget is its live session's: a renewed one that's still stopping isn't it.
    state: shownState(
      session,
      d.state !== "ended" && d.renewedBy === null
        ? budgetFrom(budget.state)
        : null,
    ),
    events: feed.events,
  };
}

/** A page of an agent's activity, as its pages show it. */
export interface AgentActivity {
  /** Oldest first, only in repositories the viewer still reads. */
  readonly events: readonly GitEvent[];
  /** The next, older page's cursor; null at the end of what's kept. A thinned page keeps it. */
  readonly cursor: string | null;
  /** What's kept starts here: "activity from the last 90 days". */
  readonly retainedSince: number;
}

/**
 * Agent `agent`'s activity across the Tenants it acts in, from its home (Tenant.agentActivity),
 * a page of `limit` after `cursor`; each page's repositories re-checked against what the viewer
 * reads now, as the reads would (POST /reads/readable).
 *
 * Bounds, in subrequests: the home 1, names 1, repositories 1, readable 1.
 */
export async function agentActivity(
  s: Services,
  agent: DirectoryAgent,
  cursor: string | null,
  limit: number,
): Promise<AgentActivity> {
  // Its home shows it to whoever auth shows its sessions (plat-git aligns the readers).
  const answer = await s.withSeal(async (on) => {
    s.budget.spend("tenant agent activity");
    return Tenant.agentActivity(
      { TenantDomain: (await s.env()).TenantDomain, token: on ?? undefined },
      { tenantId: agent.ownerId },
      { accountId: agent.id, kinds: [...SHOWN_KINDS], cursor, limit },
    );
  });
  const asked: EventsAsk = { cursor, after: null, wait: 0, limit };
  const kept = shownEvents(
    { events: answer.events, cursor: answer.cursor, tail: null },
    asked,
  );
  const [who, repo] = await Promise.all([
    people(s, eventIds(kept)),
    repoNames(
      s,
      kept.map((e) => e.repoId),
    ),
  ]);
  const rows = eventRows(kept, who, repo);
  const names = [...new Set(rows.map((r) => r.repo))].flatMap((n) => {
    const slash = n.indexOf("/");
    return slash < 0
      ? []
      : [{ owner: n.slice(0, slash), name: n.slice(slash + 1) }];
  });
  const readable =
    names.length === 0
      ? new Set<string>()
      : await s.withSeal(async (on) => {
          s.budget.spend("repo reads readable");
          const { reads } = await s.rest(on);
          const found = await ReadsClient.readable(reads, { names });
          return new Set(found.found.map((f) => f.asked.toLowerCase()));
        });
  return {
    events: rows.filter((r) => readable.has(r.repo.toLowerCase())),
    cursor: answer.cursor,
    retainedSince: answer.retainedSince,
  };
}
