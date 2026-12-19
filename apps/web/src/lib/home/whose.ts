// Whose words Home reads, as a rule with no reads, so tests run it as it is: which Tenants it reads
// as whom (./agents.ts).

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
