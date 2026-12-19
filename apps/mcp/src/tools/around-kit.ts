// What an agent sees of those around it (whoami, and `statuses` under its own maker): who it answers
// to, the agents beside it and the ones it made, each with the newest thing it said. From one read at
// its home Tenant (GET /statuses/around), whose statuses may name repositories the agent can't read:
// they're left out here, by one POST /reads/readable, which judges any owner's. The agent stays, by
// name, and when it spoke doesn't place it. So is one whose words name another repository the agent can't
// read, by the same reading of them as a repository's pages (repo's said-named.ts).
//
// A status that names no issue may be about anything. Agents one agent made share its work, so they
// see each other's; agents a person made directly may have nothing to do with each other, so to
// those beside it such a status is left out the same way. Whoever made an agent sees all it says.
import { failureOf } from "../failure.ts";
import type { Named } from "@githost/directory/read";
import { sinceLastRelease } from "@githost/lib/since-last-release";
import { readable } from "@githost/repo/reads";
import * as SaidNamed from "@githost/repo/said-named";
import * as TenantClient from "@githost/repo/tenant";
import { iso, loginOf } from "./collab-kit.ts";
import type { ToolContext } from "./tool.ts";

const { Status } = TenantClient;

/** The most agents each list shows: what an agent takes in at a glance. */
const SHOWN = 10;

const STATUS_PURPOSE = "status";
const READS_PURPOSE = "reads";
/** What a tool that calls around() names among its purposes. */
const AROUND_PURPOSES: readonly string[] = [STATUS_PURPOSE, READS_PURPOSE];
/** The directory read that finds what the statuses' words name: none when none names another repository. */
const AROUND_NAMES = 1;

type Val = TenantClient.Status.Val;

/** The caller's token is for some repositories: what names none isn't known to be about those. */
const isNarrowed = (ctx: ToolContext): boolean => {
  const { token } = ctx.principal;
  return token !== null && token.repos !== "all";
};

/** A person made the caller directly: its chain, from its maker up to a person, is that one link. */
const isMadeByPerson = (ctx: ToolContext): boolean =>
  ctx.principal.chain.length === 1;

/** Why a status isn't shown, in the reader's words; null when it is. */
type Hidden = (s: Val) => string | null;
const NO_ISSUE = "it didn't name an issue";
const UNREADABLE = "about a repository or issues you can't read";

/** The most repositories one readable read judges. */
const MAX_JUDGED = 100;

/**
 * Which of these statuses the caller may read, and why not the others. It reads one about a repository
 * it reads, or about none, for a credential that isn't narrowed, when its words name no repository it
 * can't read. What's said about an issue takes `issues`, as the repository's own list does, unless the
 * repository is public. One readable read, when any names one; the names besides the issue's are found
 * first (AROUND_NAMES).
 */
async function readerOf(
  ctx: ToolContext,
  readsIssues: boolean,
  statuses: readonly (Val | null)[],
): Promise<Hidden> {
  const said = statuses.filter((s) => s !== null);
  const named = new Map(
    (
      await SaidNamed.repos(
        ctx.directory,
        said.map((s) => ({ text: s.text, issueRepo: s.issue?.repo ?? null })),
        ctx.links,
      )
    ).map((names, i) => [said[i], names] as const),
  );
  const ids = new Set(
    [
      ...said.flatMap((s) => (s.issue === null ? [] : [s.issue.repoId])),
      ...[...named.values()].flatMap((x) => (x === "hidden" ? [] : x)),
    ].slice(0, MAX_JUDGED),
  );
  const whole = !isNarrowed(ctx);
  const found =
    ids.size === 0
      ? []
      : (
          await ctx.call(
            "repo",
            (t) =>
              readable(
                { RepoService: ctx.bindings.RepoService, token: t },
                { names: [], ids: [...ids] },
              ),
            READS_PURPOSE,
          )
        ).found;
  const reads = new Set(
    found.flatMap(({ repo }) =>
      readsIssues || repo.visibility === "public" ? [repo.repoId] : [],
    ),
  );
  const seen = new Set(found.map(({ repo }) => repo.repoId));
  return (s) => {
    const others = named.get(s);
    if (
      others === undefined ||
      others === "hidden" ||
      !others.every((id) => seen.has(id))
    )
      return UNREADABLE;
    if (s.issue === null) return whole ? null : NO_ISSUE;
    return reads.has(s.issue.repoId) ? null : UNREADABLE;
  };
}

/** The same of agents beside the caller, and itself: agents a person made see only what names an issue. */
const besideReader =
  (ctx: ToolContext, reads: Hidden): Hidden =>
  (s) =>
    s.issue === null && s.agentId !== ctx.principal.id && isMadeByPerson(ctx)
      ? NO_ISSUE
      : reads(s);

/** What the agents beside the caller said, without what it can't be shown (1 call, and AROUND_NAMES). */
async function withoutHidden(
  ctx: ToolContext,
  page: TenantClient.Status.Beside,
): Promise<readonly Val[]> {
  const reads = await readerOf(ctx, page.readsIssues, page.statuses);
  const hidden = besideReader(ctx, reads);
  return page.statuses.filter((s) => hidden(s) === null);
}

/** An agent as another sees it. `hidden`: why what it said isn't shown, when it's left out. */
interface Seen {
  readonly agentId: number;
  readonly status: Val | null;
  readonly hidden: string | null;
}

interface SeenGroup {
  readonly agents: readonly Seen[];
  readonly more: number;
  readonly capped: boolean;
}

interface Near {
  readonly own: Seen;
  readonly maker: Seen | null;
  readonly beside: SeenGroup;
  readonly made: SeenGroup;
  /** Everyone above, to be named. */
  readonly ids: readonly number[];
}

function seen(agentId: number, status: Val | null, reads: Hidden): Seen {
  const hidden = status === null ? null : reads(status);
  return { agentId, status: hidden === null ? status : null, hidden };
}

/** Those who said something the reader can read, newest first; then the rest, the newest made first. */
function group(g: TenantClient.Status.Group, reads: Hidden): SeenGroup {
  const all = g.agents.map((a) => seen(a.agentId, a.status, reads));
  const agents = [
    ...all.filter((a) => a.status !== null),
    ...all
      .filter((a) => a.status === null)
      .toSorted((a, b) => b.agentId - a.agentId),
  ].slice(0, SHOWN);
  return {
    agents,
    more: Math.max(0, g.total - agents.length),
    capped: g.capped,
  };
}

/**
 * Those around the agent calling (2 calls, and AROUND_NAMES), or null for a person, or when they couldn't be read:
 * who it is and what it's for doesn't wait on them.
 */
async function around(ctx: ToolContext): Promise<Near | null> {
  const p = ctx.principal;
  const tenantId = p.kind === "agent" ? p.owner : null;
  if (tenantId === null) return null;
  try {
    const a = await ctx.call(
      "repo",
      (token) =>
        TenantClient.statusesAround(
          { TenantDomain: ctx.bindings.TenantDomain, token },
          { tenantId },
        ),
      STATUS_PURPOSE,
    );
    const { maker } = a;
    const reads = await readerOf(ctx, a.readsIssues, [
      // Its own words are its own, wherever they're about; a narrowed token reads only its part.
      ...(isNarrowed(ctx) ? [a.own] : []),
      maker?.status ?? null,
      ...a.beside.agents.map((x) => x.status),
      ...a.made.agents.map((x) => x.status),
    ]);
    const above =
      maker === null ? null : seen(maker.accountId, maker.status, reads);
    const beside = group(a.beside, besideReader(ctx, reads));
    const readsOwn = isNarrowed(ctx) ? reads : (): null => null;
    const made = group(a.made, reads);
    return {
      own: seen(p.id, a.own, readsOwn),
      maker: above,
      beside,
      made,
      ids: [
        ...(above === null ? [] : [above.agentId]),
        ...beside.agents.map((x) => x.agentId),
        ...made.agents.map((x) => x.agentId),
      ],
    };
  } catch (error) {
    console.error(
      "whoami: around " + String(p.id) + ": " + failureOf(error),
      error,
    );
    return null;
  }
}

const issueOf = (s: Val): string | null =>
  s.issue === null ? null : Status.formatIssue(s.issue);

/**
 * Where the session a status was said in stands now, so an old status from a session that ended
 * isn't read as current: live (`started`, `resumed`), `waiting` until a time, `failed` or `ended`,
 * with a fixed word for why. Null when its session is unknown.
 */
function sessionNowView(
  sent: Val["sessionNow"] | undefined,
): Record<string, unknown> | null {
  const now = sinceLastRelease(sent, null);
  return now === null
    ? null
    : {
        moment: now.moment,
        why: now.why,
        ...(now.until === null ? {} : { until: iso(now.until) }),
        ...(now.detail === null ? {} : { detail: now.detail }),
        at: iso(now.at),
      };
}

/**
 * The agent's newest session moment, only when it's of another session than the status's: the agent
 * is at work (or not) in a newer session, and hasn't said anything since.
 */
function agentNowView(
  s: Pick<Val, "session" | "agentNow">,
): Record<string, unknown> {
  const now = sinceLastRelease<Val["agentNow"]>(s.agentNow, null);
  return now === null || now.session === s.session
    ? {}
    : { agent_now: { session: now.session, ...sessionNowView(now) } };
}

/** An agent in a list: its name, and what it said, the issue and when, and its session now. */
function seenView(s: Seen, named: Named): Record<string, unknown> {
  const login = loginOf(named, s.agentId);
  if (s.status !== null)
    return {
      login,
      text: s.status.text,
      issue: issueOf(s.status),
      at: iso(s.status.at),
      session_now: sessionNowView(s.status.sessionNow),
      ...agentNowView(s.status),
    };
  return {
    login,
    text: null,
    ...(s.hidden === null ? {} : { hidden: s.hidden }),
  };
}

/** A list, and, when there are more, how many and the call that shows them. */
function groupView(
  g: SeenGroup,
  named: Named,
  see: string,
): Record<string, unknown> {
  return {
    agents: g.agents.map((a) => seenView(a, named)),
    ...(g.more === 0
      ? {}
      : { more: g.more, ...(g.capped ? { at_least: true } : {}), see }),
  };
}

/** whoami's part: the agent's own status whole, and those around it. */
function aroundView(near: Near | null, named: Named): Record<string, unknown> {
  if (near === null)
    return { around_error: "what agents said couldn't be read just now" };
  const { maker } = near;
  const own = near.own.status;
  const above = maker === null ? null : seenView(maker, named);
  const makerLogin = maker === null ? null : loginOf(named, maker.agentId);
  return {
    status:
      own === null
        ? null
        : {
            id: own.id,
            text: own.text,
            issue: issueOf(own),
            at: iso(own.at),
          },
    ...(near.own.hidden === null
      ? {}
      : { status_hidden: "this token doesn't cover what it's about" }),
    answers_to: above,
    beside: groupView(
      near.beside,
      named,
      "`statuses` with under: " + JSON.stringify(makerLogin),
    ),
    made: groupView(near.made, named, "`agents`"),
  };
}

export {
  AROUND_NAMES,
  AROUND_PURPOSES,
  around,
  aroundView,
  isMadeByPerson,
  agentNowView,
  sessionNowView,
  withoutHidden,
};
