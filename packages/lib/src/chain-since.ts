// Since when each account above an agent has been above it. Whoever adopts an agent, or is handed one,
// reads its transcripts and messages from then on and never before (requirements.md, "Every
// mechanism"): what was said earlier was said to someone else. auth keeps it beside the agent's chain
// and judges transcripts and briefs by it; the agent's home keeps its own and judges messages. An agent
// that never moved has no record: everyone above it has been there since it was made.

/** Each account above the agent, by id, and when it came to be there: 0 for since the agent was made. */
type ChainSince = ReadonlyMap<number, number>;

/** Past every time: what someone above an agent with no time recorded reads from, so nothing. */
const NEVER = Number.MAX_SAFE_INTEGER;

/**
 * What to keep once the chain goes from `was` to `chain` at `at`: whoever stays keeps their time,
 * whoever is new reads from `at`, and someone who left and came back is new. Before any record
 * (`since` undefined), all of `was` had been there since the agent was made.
 */
function movedTo(
  since: ChainSince | undefined,
  was: readonly number[],
  chain: readonly number[],
  at: number,
): ChainSince {
  const before = since ?? new Map(was.map((id) => [id, 0]));
  return new Map(chain.map((id) => [id, before.get(id) ?? at]));
}

/** From when `id`, who is above the agent now, reads what it was told and said. */
function sinceOf(since: ChainSince | undefined, id: number): number {
  return since === undefined ? 0 : (since.get(id) ?? NEVER);
}

const encode = (since: ChainSince): string =>
  JSON.stringify([...since].map(([id, at]) => [id, at]));

/** A stored record; one that doesn't read as one throws, so nobody reads by it. */
function decode(text: string): ChainSince {
  const value: unknown = JSON.parse(text);
  const list: readonly unknown[] = Array.isArray(value) ? value : [value];
  return new Map(
    list.map((pair): [number, number] => {
      const items: readonly unknown[] = Array.isArray(pair) ? pair : [];
      const id = items[0];
      const at = items[1];
      if (typeof id !== "number" || typeof at !== "number")
        throw new Error("chain since: malformed");
      return [id, at];
    }),
  );
}

export type { ChainSince as Since };
export { NEVER, decode, encode, movedTo, sinceOf };
