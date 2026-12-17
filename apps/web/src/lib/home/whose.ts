// Whose words Home shows, as rules with no reads, so tests run them as they are: which Tenants it
// reads as whom (./agents.ts), which repositories it hears (./heard.ts), and how a repository's words
// fill in an agent the Tenant didn't answer.

import type * as Said from "@githost/repo/said";
import { isAgentId } from "@githost/directory/read";
import { statusesHere } from "../standing/said-here.ts";
import type { AgentSaid, Read } from "./agents.ts";

/** The repositories Home reads statuses at, where its agents acted most. */
export const HEARD_REPOS = 2;

/** The orgs a person reads, owned first (every agent's words), then the rest (the agents they made). */
export function orgReads(
  sources: readonly {
    readonly sourceId: number;
    readonly role: string | null;
  }[],
  viewer: number,
): Read[] {
  const orgs = sources.filter((x) => x.sourceId !== viewer);
  // An org whose role in it isn't known may have let them go: its refusal is "not yours".
  return [
    ...orgs
      .filter((x) => x.role === "owner")
      .map((x) => ({ tenantId: x.sourceId, creatorId: null, entitled: true })),
    ...orgs
      .filter((x) => x.role !== "owner")
      .map((x) => ({
        tenantId: x.sourceId,
        creatorId: viewer,
        entitled: x.role !== null,
      })),
  ];
}

/** Of a feed page, the repositories agents acted in most, most first: at most HEARD_REPOS. */
export function heardRepos(
  events: readonly {
    readonly repoId: number | null;
    readonly actorId: number | null;
  }[],
): number[] {
  const n = new Map<number, number>();
  for (const e of events)
    if (e.repoId !== null && e.actorId !== null && isAgentId(e.actorId))
      n.set(e.repoId, (n.get(e.repoId) ?? 0) + 1);
  return [...n.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] - b[0]))
    .slice(0, HEARD_REPOS)
    .map(([id]) => id);
}

/**
 * The Tenant's words, and for each agent of `acted` (those in the feed shown) it didn't answer, its newest words in the heard
 * repositories (`name` gives each its `owner/name`; one it can't name is left out). The Tenant's
 * come first: they're everything the agent said, where a repository has only what named its issues.
 */
export function withHeard(
  tenant: readonly AgentSaid[],
  acted: ReadonlySet<number>,
  heard: readonly { repoId: number; list: Said.List | null }[],
  name: (repoId: number) => string | undefined,
): AgentSaid[] {
  const out = new Map<number, AgentSaid>();
  for (const a of tenant) out.set(a.agentId, a);
  const found = new Map<number, AgentSaid>();
  for (const { repoId, list } of heard) {
    const repo = name(repoId);
    if (repo === undefined) continue;
    for (const st of statusesHere(list, repoId, repo)) {
      if (!acted.has(st.agentId) || out.get(st.agentId)?.said != null) continue;
      const was = found.get(st.agentId);
      if (was?.said != null && was.said.at >= st.at) continue;
      found.set(st.agentId, {
        agentId: st.agentId,
        said: { text: st.text, at: st.at, issue: st.issue },
        now: out.get(st.agentId)?.now ?? null,
      });
    }
  }
  for (const [id, a] of found) out.set(id, a);
  return [...out.values()];
}
