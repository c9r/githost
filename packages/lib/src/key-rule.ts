// Where a saved key may go: into which header, and on which calls (program projects/product/secrets.md, "The
// door"). The key's keeper judges a call by this and records it; the engine then sends exactly the call
// that was judged. The host is settled before here: a key's box opens only for its hosts.
//
// - A key goes only into a header it was saved for. One found elsewhere is refused, with the reason,
//   because the program meant to use it and would otherwise be told that its key is wrong.
// - Where calls are named, a path that services read differently is refused: what was judged has to be
//   what the service sees.

/** How a key sits in its header: "bearer" is `token` too, as GitHub's older clients write it. */
type KeyHow = "bare" | "basic" | "bearer";

/** A header a key may go in. */
interface KeyPlace {
  /** Lowercase. */
  readonly header: string;
  readonly how: KeyHow;
}

/**
 * Calls a key may make. The path is plain segments, `*` for any one, and `**` last for any rest. Never a
 * regular expression: people write these.
 */
interface KeyCalls {
  /** Uppercase. */
  readonly method: string;
  readonly path: string;
}

/** Where a key may go. */
interface KeyRule {
  readonly places: readonly KeyPlace[];
  /** Null: any. */
  readonly calls: readonly KeyCalls[] | null;
}

/** A call that wants to use the key. */
interface KeyCall {
  readonly method: string;
  /** As it will be sent, with no query. */
  readonly path: string;
  /** Each header the key was found in. */
  readonly places: readonly KeyPlace[];
}

/** A path services read differently: an empty or dotted segment, or something hidden by an escape. */
const UNCLEAR = /\/\/|\/\.{1,2}(?:\/|$)|\x5c|;|%(?:00|25|2e|3b|5c)/i;
const HIDDEN_SLASH = /%2f/gi;

/** Whether `path` is one `pattern` names. */
function matches(pattern: string, path: string): boolean {
  const want = pattern.split("/");
  const have = path.split("/");
  const rest = want.at(-1) === "**";
  const fixed = rest ? want.slice(0, -1) : want;
  return (
    (rest ? have.length > fixed.length : have.length === fixed.length) &&
    fixed.every((w, i) => (w === "*" ? have[i] !== "" : w === have[i]))
  );
}

const placeText = (p: KeyPlace): string =>
  p.how === "bare" ? `\`${p.header}\`` : `\`${p.header}\` (${p.how})`;

/**
 * Whether the key may make this call, and by which of its named calls (its place in `rule.calls`, null when
 * any will do). When it may not, why, in words for whoever reads the program's output: they say where
 * the key may go, which those who use it may know.
 */
function judge(
  rule: KeyRule,
  call: KeyCall,
):
  | { readonly may: true; readonly by: number | null }
  | { readonly may: false; readonly message: string } {
  const no = (message: string) => ({ may: false, message }) as const;
  for (const at of call.places)
    if (!rule.places.some((p) => p.header === at.header && p.how === at.how))
      return no(
        `this key may not go in ${placeText(at)}. ` +
          `It may go in ${rule.places.map(placeText).join(" or ")}`,
      );
  const { calls } = rule;
  if (calls === null) return { may: true, by: null };
  // npm writes a scoped package's slash as %2f, and services differ on whether that's a slash. So both
  // readings have to be named.
  const other = call.path.replaceAll(HIDDEN_SLASH, "/");
  if (UNCLEAR.test(call.path) || UNCLEAR.test(other))
    return no(
      "this key's paths are named, and this one could be read as another",
    );
  const named = (path: string): number =>
    calls.findIndex((c) => c.method === call.method && matches(c.path, path));
  const by = named(call.path);
  if (by === -1 || named(other) === -1)
    return no(
      `this key may not be used for ${call.method} ${call.path}. It may be used for ` +
        calls.map((c) => c.method + " " + c.path).join(", "),
    );
  return { may: true, by };
}

export type {
  KeyCall as Call,
  KeyCalls as Calls,
  KeyHow as How,
  KeyPlace as Place,
  KeyRule as Rule,
};
export { judge, matches };
