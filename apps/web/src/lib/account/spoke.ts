// /agents: what each agent last said, newest first, over everyone the viewer answers for or one
// owner's (@githost/rest's homeStatuses and its sort=status listings). A read that fails says so:
// it's never an empty team.
//
// Bounds, in subrequests: everyone's, 6 for the statuses and 6 for the stops (the person's
// organizations, up to 4 owners, the names); one owner's, 4 for the statuses and no stops.
import { HttpError } from "@githost/lib/http-error";
import * as Agents from "@githost/rest/agents";
import * as Home from "@githost/rest/home";
import type { Services } from "../services/request";
import type { HeldGoal, Spoke, SpokeIssue, Trouble } from "./spoke-words";

/** Statuses a page shows. */
export const SPOKE_PAGE = 50;

/** Whose: everyone the viewer answers for, their own, or an organization's. */
export type Whose =
  | { readonly kind: "all" }
  | { readonly kind: "own" }
  | { readonly kind: "org"; readonly org: string };

export interface SpokePage {
  readonly rows: readonly Spoke[];
  /** The cursor of the next page; null on the last. */
  readonly next: string | null;
  /** Owners this page is without, and why. */
  readonly leftOut: readonly Home.LeftOut[];
}

type Row = ReturnType<typeof Agents.listedShape>;

/** A read of @githost/rest's, counted at the most it makes. */
function spend(s: Services, what: string, calls: number): void {
  for (let i = 0; i < calls; i++) s.budget.spend(what);
}

const ms = (at: string | null): number | null =>
  at === null ? null : Date.parse(at);

function issueOf(i: NonNullable<Row["status"]>["issue"]): SpokeIssue | null {
  if (i === null) return null;
  return "number" in i
    ? { repo: i.repository, number: i.number }
    : { repo: i.repository, path: i.path };
}

/** Why it isn't working. A stop someone made is theirs, whatever its session last did. */
function troubleOf(a: Row): Trouble | null {
  const s = a.suspended;
  if (s !== null && s.cause === "suspended")
    return { kind: "chosen", by: s.by, why: s.reason, since: ms(s.at) };
  if (a.stopped !== null)
    return { kind: "fault", cause: "creator-left", since: null, until: null };
  if (a.stopped_by !== null)
    return {
      kind: "fault",
      cause: a.stopped_by.cause,
      since: ms(a.stopped_by.since),
      until: ms(a.stopped_by.until),
    };
  if (s !== null)
    return { kind: "fault", cause: s.cause, since: ms(s.at), until: null };
  if (a.unreachable !== null)
    return { kind: "unheard", since: ms(a.unreachable.since) };
  return null;
}

/** Its goal, while it has one: a cleared goal is none. */
function goalOf(a: Row): HeldGoal | null {
  const g = a.held_goal;
  if (g === null || g.state === "cleared") return null;
  return {
    state: g.state,
    sentence: g.sentence,
    setBy: g.set_by,
    setAt: ms(g.set_at) ?? 0,
    version: g.version,
    claimedAt: ms(g.claim?.at ?? null),
    lastCall:
      g.last_call === null
        ? null
        : { ...g.last_call, at: ms(g.last_call.at) ?? 0 },
    mayCall: g.may_call,
  };
}

export function spokeOf(a: Row): Spoke {
  const trouble = troubleOf(a);
  return {
    id: a.id,
    login: a.login,
    said:
      a.status === null || a.status.body === ""
        ? null
        : {
            text: a.status.body,
            at: ms(a.status.at) ?? 0,
            issue: issueOf(a.status.issue),
          },
    withheld: a.status_withheld,
    madeAt: ms(a.created_at) ?? 0,
    creator: a.creator?.login ?? null,
    working:
      trouble === null &&
      (a.run?.status === "in_progress" || a.run?.status === "queued"),
    asleep: trouble === null && a.run?.status === "waiting",
    retired: a.retired_at !== null,
    trouble,
    goal: goalOf(a),
  };
}

/** A page of what agents said; null where the read failed. A cursor refused reads from the newest. */
export async function readSpoke(
  s: Services,
  whose: Whose,
  cursor: string | undefined,
): Promise<SpokePage | null> {
  const ask = (after: string | undefined): Promise<SpokePage> =>
    s.withSeal(async (on) => {
      const deps = await s.rest(on);
      const q = { cursor: after, limit: SPOKE_PAGE };
      if (whose.kind === "all") {
        spend(s, "home statuses", Home.BOUNDS.homeStatuses);
        const p = await Home.homeStatuses(deps, q);
        return {
          rows: p.agents.map(spokeOf),
          next: p.next,
          leftOut: p.left_out,
        };
      }
      const by = {
        sort: "status",
        incident: null,
        below: null,
        readyForYou: false,
        creator: null,
      } as const;
      spend(s, "agents by status", Agents.BOUNDS.listOrgListing);
      const p =
        whose.kind === "own"
          ? await Agents.listOwnListing(deps, by, q)
          : await Agents.listOrgListing(deps, whose.org, by, q);
      return { rows: p.items.map(spokeOf), next: p.next, leftOut: [] };
    });
  try {
    return await ask(cursor).catch((e: unknown) => {
      if (
        cursor !== undefined &&
        e instanceof HttpError &&
        (e.status === 400 || e.status === 422)
      )
        return ask(undefined);
      throw e;
    });
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) throw e;
    console.error("agents: statuses", e);
    return null;
  }
}

/** A stop nobody chose, and how many agents it holds. */
export interface Stopped {
  readonly owner: string;
  readonly cause: string;
  readonly agents: number;
  readonly until: number | null;
}

export interface StoppedNow {
  readonly stops: readonly Stopped[];
  /** Agents stopped in all, those past the stops listed included. */
  readonly agents: number;
}

/** Every stop that still stands and nobody chose, most agents first; null where the read failed. */
export async function readStopped(s: Services): Promise<StoppedNow | null> {
  try {
    return await s.withSeal(async (on) => {
      spend(s, "home stops", Home.BOUNDS.homeStops);
      const r = await Home.homeStops(await s.rest(on));
      return {
        agents: r.agents_count,
        stops: r.incidents.map((i) => ({
          owner: i.owner,
          cause: i.cause,
          agents: i.agents_count,
          until: ms(i.until),
        })),
      };
    });
  } catch (e) {
    console.error("agents: stops", e);
    return null;
  }
}
