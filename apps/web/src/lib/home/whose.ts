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
