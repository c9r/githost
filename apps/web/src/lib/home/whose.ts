// Whose words Home reads, as a rule with no reads, so tests run it as it is: which Tenants it reads
// as whom (./agents.ts).

import { isYours } from "../ready-list.ts";

/** The orgs a person reads, owned first (every agent's words), then the rest (the agents they made). */
export function orgReads(
  sources: readonly {
    readonly sourceId: number;
    readonly role: string | null;
  }[],
  viewer: number,
): { tenantId: number; creatorId: number | null; entitled: boolean }[] {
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

/**
 * The owners Home totals: the ones whose agents' words it reads whole, so a stop it counts is one
 * whose words it has. The others the person owns are in `past`, which the page names.
 */
export function ownersRead(
  owned: { readonly ids: readonly number[]; readonly past: readonly number[] },
  reads: readonly {
    readonly tenantId: number;
    readonly creatorId: number | null;
  }[],
): { ids: number[]; past: number[] } {
  const whole = new Set(
    reads.filter((r) => r.creatorId === null).map((r) => r.tenantId),
  );
  const all = [...owned.ids, ...owned.past];
  return {
    ids: all.filter((id) => whole.has(id)),
    past: all.filter((id) => !whole.has(id)),
  };
}

/** The agents among `authors` whose owner is one of `owners`, the logins of the accounts the person owns. */
export function agentsOwned(
  authors: readonly number[],
  ownerOf: (id: number) => string | undefined,
  owners: readonly string[],
): number[] {
  const own = new Set(owners.map((o) => o.toLowerCase()));
  return authors.filter((id) => isYours(ownerOf(id), own));
}

/**
 * Agents' words with the issue each names only where the viewer reads its repository now, by the
 * name it has now. An agent's home answers its words to people who can't read every repository it
 * works in, and the issue would tell them a private one's name.
 */
export function issuesReadable<
  A extends {
    readonly said: {
      readonly issue: { readonly repoId: number; readonly repo: string } | null;
    } | null;
  },
>(agents: readonly A[], readable: ReadonlyMap<number, string>): A[] {
  return agents.map((a) => {
    const issue = a.said?.issue ?? null;
    if (a.said === null || issue === null) return a;
    const repo = readable.get(issue.repoId);
    return {
      ...a,
      said: {
        ...a.said,
        issue: repo === undefined ? null : { ...issue, repo },
      },
    };
  });
}
