// "What starts agents here", worked out from the registration's hooks and the Repo's rule spend
// (githost#114, program #393 journey 7): one line per rule, each saying what the agents it started
// have spent, counting only agents whose budget the viewer may read (as "Spent on this" does,
// standing/spent.ts). Pure, so the rule rev-auth checks (a row counts only when its own owner named
// its agent) is tested without a Worker. The reads are ./rules-here.ts.

import type { Listing } from "@githost/repo/pushhooks";
import type * as Spend from "@githost/repo/spend";

/** A hook register.ts registered that starts agents, as the Agents tab names it. */
export interface RuleHook {
  /** The rule's kind and identity, as a session's cause keys its spend: a mod's hook name. */
  readonly kind: string;
  readonly rule: string;
  /** What the page names it by. */
  readonly name: string;
  /** Its event ("issues.labeled", "schedule"). */
  readonly event: string;
  /** A schedule hook's when: every "hour"|"day"|"week", and when it's next due (ms; null: not known). */
  readonly schedule: {
    readonly every: string;
    readonly next: number | null;
  } | null;
  /** Whom it starts: one agent's login, or the assignee or reviewer among globs. */
  readonly starts:
    | { readonly agent: string }
    | { readonly assignee: readonly string[] }
    | { readonly reviewer: readonly string[] };
}

/** The registration's hooks that start agents, in register.ts's order. */
export function startingHooks(
  listing: Pick<Listing, "registration" | "schedules"> | null,
): RuleHook[] {
  const hooks = listing?.registration?.hooks ?? [];
  const next = new Map((listing?.schedules ?? []).map((x) => [x.hook, x.next]));
  return hooks.flatMap((h): RuleHook[] => {
    const start = h.start;
    if (start === undefined) return [];
    const starts =
      typeof start === "string"
        ? { agent: start }
        : "assignee" in start
          ? { assignee: start.assignee }
          : { reviewer: start.reviewer };
    return [
      {
        kind: "mod",
        rule: h.name,
        name: h.name,
        event: h.event,
        schedule:
          h.schedule === undefined
            ? null
            : { every: h.schedule.every, next: next.get(h.name) ?? null },
        starts,
      },
    ];
  });
}

/** What the viewer may see the agents one rule started have spent. */
export interface RuleSpent {
  readonly microUsd: number;
  /** Of it, what was spent in the last 7 days. */
  readonly weekMicroUsd: number;
  /** The agents it started that spent, of those shown. */
  readonly agents: number;
  /** When one last spent. Null with nothing shown. */
  readonly lastAt: number | null;
  /** Something it started spent that isn't counted here: an agent not readable, or rows past those read. */
  readonly withheld: boolean;
}

/** One line under "What starts agents here". */
export interface RuleLine {
  readonly kind: string;
  /** The rule's identity, opaque; "" for a kind without one (assignment). */
  readonly rule: string;
  /** What the page names it by. */
  readonly label: string;
  /** The registered hook; null when it's no longer in register.ts, or for a kind that has none. */
  readonly registered: RuleHook | null;
  readonly spent: RuleSpent;
}

const NONE: RuleSpent = {
  microUsd: 0,
  weekMicroUsd: 0,
  agents: 0,
  lastAt: null,
  withheld: false,
};

const keyOf = (kind: string, rule: string): string => kind + "\u0000" + rule;

/**
 * The lines: each registered rule that starts agents, in register.ts's order, then rules that spent
 * but aren't registered now (a hook since removed, assignment), the costliest first. A row counts
 * only when its own owner was asked and named its agent; `more` (rows left unread) marks every line
 * withheld, since any of them may have had some.
 */
export function rulesShown(
  hooks: readonly RuleHook[],
  rows: readonly Spend.RuleRow[],
  more: boolean,
  readers: ReadonlyMap<number, ReadonlySet<number>>,
): RuleLine[] {
  const spent = new Map<
    string,
    {
      kind: string;
      rule: string;
      shown: Spend.RuleRow[];
      hidden: number;
    }
  >();
  for (const r of rows) {
    const key = keyOf(r.kind, r.rule);
    const at = spent.get(key) ?? {
      kind: r.kind,
      rule: r.rule,
      shown: [],
      hidden: 0,
    };
    if (readers.get(r.ownerId)?.has(r.agentId) === true) at.shown.push(r);
    else at.hidden += 1;
    spent.set(key, at);
  }
  const sum = (key: string): RuleSpent => {
    const at = spent.get(key);
    if (at === undefined) return more ? { ...NONE, withheld: true } : NONE;
    const { shown } = at;
    return {
      microUsd: shown.reduce((n, r) => n + r.microUsd, 0),
      agents: new Set(shown.map((r) => r.agentId)).size,
      lastAt: shown.length === 0 ? null : Math.max(...shown.map((r) => r.at)),
      weekMicroUsd: shown.reduce((n, r) => n + r.weekMicroUsd, 0),
      withheld: more || at.hidden > 0,
    };
  };
  const registered = new Set(hooks.map((h) => keyOf(h.kind, h.rule)));
  const lines: RuleLine[] = hooks.map((h) => ({
    kind: h.kind,
    rule: h.rule,
    label: h.name,
    registered: h,
    spent: sum(keyOf(h.kind, h.rule)),
  }));
  const rest = [...spent.entries()]
    .filter(([key, at]) => !registered.has(key) && at.shown.length > 0)
    .map(([key, at]) => ({
      kind: at.kind,
      rule: at.rule,
      label: at.rule,
      registered: null,
      spent: sum(key),
    }))
    .sort((x, y) => y.spent.microUsd - x.spent.microUsd);
  return [...lines, ...rest];
}
