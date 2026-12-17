// What an agent said, quoted beside what it did (./acts.ts): a comment's opening as plain words.

/** How much of what it said an act quotes. */
export const SAID_SHOWN = 160;

/**
 * The opening of a comment as plain words, to quote beside the act: its first paragraph outside
 * code, Markdown's marks left out, cut at a word near `max`. Undefined for nothing to say.
 * (robin's answer showed as a bare "commented on #1", and the person read it as no answer.)
 */
export function saidOf(
  body: string | null,
  max = SAID_SHOWN,
): string | undefined {
  if (body === null) return undefined;
  const prose = body
    .replace(/\r\n/g, "\n")
    .replace(/^(```|~~~)[\s\S]*?^\1[^\n]*$/gm, "")
    .split(/\n\s*\n/)
    .map((p) =>
      p
        .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, "")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
        .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])/g, "$1$2")
        .replace(/(^|[^\w_])_(?=\S)([^_]*?\S)_(?![\w_])/g, "$1$2")
        .replace(/`([^`]*)`/g, "$1")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .find((p) => p !== "");
  if (prose === undefined) return undefined;
  if (prose.length <= max) return prose;
  const cut = prose.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, "")}…`;
}
