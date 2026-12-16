// What an agent is assuming, as it wrote it: the belief is its first sentence, and how it knows, or
// what nobody checked, is the rest.

/** The belief, and what follows it ("" when nothing does). */
export function splitBelief(text: string): {
  readonly belief: string;
  readonly rest: string;
} {
  const belief = /^.+?[.?!](?=\s+["“(]?\p{Lu})/su.exec(text)?.[0] ?? text;
  return { belief, rest: text.slice(belief.length).trim() };
}
