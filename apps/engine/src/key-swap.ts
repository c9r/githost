// A request on its way out of a container, and the stand-ins in it (program projects/product/secrets.md,
// "The door"): which keys it wants to use, and what goes on in their place. Only questions of text: no
// call is made here, and nothing is known of containers. Where a key may go is KeyPlace's, in lib.
//
// A stand-in counts only where it's a whole credential: a header's whole value, or the whole token, user
// or password in it. Anywhere else it's left as it is, and gives nothing away.
import type * as KeyPlace from "@githost/lib/key-place";

/** One stand-in in one header. */
interface SwapFound extends KeyPlace.Header {
  /** The key's id. */
  readonly key: string;
}

/** A stand-in, and the key it's for. */
interface SwapStandIn {
  readonly key: string;
  readonly standIn: string;
}

const SCHEME = /^(basic|bearer|token) +(\S+)$/i;

const decoded = (text: string): string | undefined => {
  try {
    return atob(text);
  } catch {
    return undefined;
  }
};

/** A credential's parts: what of the header's value could be a key, and the value with them replaced. */
function partsOf(value: string): {
  readonly how: KeyPlace.Form;
  readonly parts: readonly string[];
  readonly join: (parts: readonly string[]) => string;
} {
  const [, scheme, rest] = SCHEME.exec(value) ?? [];
  if (scheme === undefined || rest === undefined)
    return { how: "bare", parts: [value], join: (p) => p.join("") };
  if (scheme.toLowerCase() !== "basic")
    return {
      how: "bearer",
      parts: [rest],
      join: (p) => scheme + " " + p.join(""),
    };
  const plain = decoded(rest) ?? "";
  const colon = plain.indexOf(":");
  return {
    how: "basic",
    parts:
      colon === -1 ? [plain] : [plain.slice(0, colon), plain.slice(colon + 1)],
    join: (p) => scheme + " " + btoa(p.join(":")),
  };
}

/** Every stand-in that's a whole credential in `headers`. */
function found(
  headers: Headers,
  standIns: readonly SwapStandIn[],
): readonly SwapFound[] {
  const out: SwapFound[] = [];
  for (const [header, value] of headers) {
    const { how, parts } = partsOf(value);
    for (const part of parts) {
      const is = standIns.find((s) => s.standIn === part);
      if (is !== undefined) out.push({ key: is.key, header, how });
    }
  }
  return out;
}

/** The headers that change when each stand-in is replaced by its key's value. */
function swapped(
  headers: Headers,
  standIns: readonly SwapStandIn[],
  values: ReadonlyMap<string, string>,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [header, value] of headers) {
    const { parts, join } = partsOf(value);
    const now = parts.map(
      (part) =>
        values.get(standIns.find((s) => s.standIn === part)?.key ?? "") ?? part,
    );
    if (now.some((part, i) => part !== parts[i])) out[header] = join(now);
  }
  return out;
}

const hexOf = (text: string): string =>
  [...new TextEncoder().encode(text)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/**
 * How a service that repeats a request may write `value`: as it is, in base64 wherever it starts in what
 * was encoded, escaped for an address or (by PHP) for JSON, or in hex. A second layer: it can be written in ways not here,
 * and the named paths are what keep a request from being repeated.
 */
function formsOf(value: string): readonly string[] {
  const base64 = [0, 1, 2].map((before) => {
    const text = btoa("\0".repeat(before) + value);
    // Whole groups of the value's own: what's shared with its neighbors, or padded, isn't known.
    const from = before === 0 ? 0 : 4;
    const own = Math.floor((before + value.length) / 3) * 4;
    return text.slice(from, own);
  });
  return [
    ...new Set(
      [
        value,
        ...base64,
        ...base64.map((t) => t.replaceAll("+", "-").replaceAll("/", "_")),
        encodeURIComponent(value),
        value.replaceAll("/", "\\/"),
        hexOf(value),
      ].filter((t) => t.length >= 8),
    ),
  ];
}

export type { SwapFound as Found, SwapStandIn as StandIn };
export { formsOf, found, swapped };
