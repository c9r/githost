// What an agent has open for the viewer, and what it may touch, in words. Pure: no reads here, so the
// rules are tested without a server (test/open-items.test.ts).
import type { Principal } from "../api.ts";

/** One thing an agent has open for the viewer. `kind` is a decision card's, or a pull request to review. */
export interface OpenItem {
  readonly kind: "file" | "ask" | "review" | "merge" | "run";
  readonly title: string;
  readonly href: string;
  /** When it was asked, or opened. */
  readonly at: number;
}

/** What each kind is, said above its title. */
export const OPEN_WORDS: Readonly<Record<OpenItem["kind"], string>> = {
  file: "A question for you",
  ask: "A question for you",
  review: "Ready for your review",
  merge: "Ready for you to merge",
  run: "A run for you to approve",
};

/**
 * Each agent's open items, oldest first, the agent that has waited longest first. A person's are left
 * out: this is about agents. A pull request asked about twice (a held review, and the list of open
 * ones) is one thing to do, so it's one item.
 */
export function openByAgent(
  items: readonly (OpenItem & { readonly agent: string })[],
): ReadonlyMap<string, readonly OpenItem[]> {
  const out = new Map<string, OpenItem[]>();
  const seen = new Set<string>();
  for (const { agent, ...item } of [...items].sort((a, b) => a.at - b.at)) {
    if (!agent.includes("/") || seen.has(item.href)) continue;
    seen.add(item.href);
    const own = out.get(agent);
    if (own === undefined) out.set(agent, [item]);
    else own.push(item);
  }
  return out;
}

const VERBS = [
  ["admin", "administers"],
  ["writer", "writes to"],
  ["reader", "reads"],
] as const;

/**
 * What an agent may touch, counted: "Administers 3 repositories, writes to 12, reads 4". Short, so
 * someone with many agents can spot one with too much; the agent's own page names them. Null where
 * nothing is known.
 */
export function reachWords(p: Principal): string | null {
  const count = (n: number, i: number): string =>
    i > 0
      ? n.toLocaleString("en-US")
      : `${n.toLocaleString("en-US")} ${n === 1 ? "repository" : "repositories"}`;
  const every = VERBS.find(([role]) => role === p.every)?.[1];
  if (p.repos === undefined)
    return p.reposCount === undefined
      ? null
      : p.reposCount === 0
        ? "In no repositories"
        : `In ${count(p.reposCount, 0)}`;
  const parts = VERBS.flatMap(([role, verb]): [string, number][] => {
    const n = (p.repos ?? []).filter((r) => r.role === role).length;
    return n === 0 ? [] : [[verb, n]];
  }).map(
    ([verb, n], i) =>
      `${verb} ${count(n, i + (every === undefined ? 0 : 1))}${every === undefined ? "" : " more"}`,
  );
  if (every !== undefined) parts.unshift(`${every} every repository`);
  // Counted but not named here: another owner's repositories, or ones this reader can't see.
  const beyond = (p.reposCount ?? 0) - p.repos.length;
  if (parts.length === 0)
    return beyond > 0
      ? `In ${count(beyond, 0)}`
      : p.reposCount === 0
        ? "In no repositories"
        : "No repository you can see";
  const more =
    beyond > 0
      ? `, and is in ${count(beyond, 1)} more`
      : p.reposMore === true
        ? ", and more"
        : "";
  const all = parts.join(", ") + more;
  return all.charAt(0).toUpperCase() + all.slice(1);
}
