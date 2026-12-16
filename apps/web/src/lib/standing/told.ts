// `told` in a page's address: the guess someone just answered from there (./telling.ts).
import type { BeliefRef } from "@githost/lib/assumption";

const TOLD =
  /^([A-Za-z0-9][\w.-]{0,63}\/[A-Za-z0-9][\w.-]{0,63}):([1-9]\d{0,14})\.([1-9]\d?)$/;

export const sameGuess = (a: BeliefRef, b: BeliefRef): boolean =>
  a.agent.toLowerCase() === b.agent.toLowerCase() &&
  a.status === b.status &&
  a.n === b.n;

/** The guess `told` names; null when the page wasn't come back to from one. */
export function toldIn(url: URL): BeliefRef | null {
  const m = TOLD.exec(url.searchParams.get("told") ?? "");
  return m?.[1] === undefined
    ? null
    : { agent: m[1], status: Number(m[2]), n: Number(m[3]) };
}

/** The address to come back to once `ref` is answered: this page, at that guess. */
export function backTo(url: URL, ref: BeliefRef): string {
  const q = new URLSearchParams(url.search);
  q.set("told", `${ref.agent}:${ref.status}.${ref.n}`);
  return `${url.pathname}?${q}#told`;
}

/**
 * The guesses a short row shows: the first nobody has answered, else the first. The one `told` names
 * stays, above the next open one.
 */
export function shownFirst<
  G extends { readonly ref: BeliefRef; readonly answered: unknown },
>(all: readonly G[], told: BeliefRef | null): readonly G[] {
  const sent =
    told === null ? undefined : all.find((g) => sameGuess(g.ref, told));
  const open = all.find((g) => g.answered === null && g !== sent);
  return sent === undefined
    ? [open ?? all[0]].flatMap((g) => g ?? [])
    : [sent, ...(open === undefined ? [] : [open])];
}
