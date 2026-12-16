// Passing an answer on to work it may reach: what someone names (a pull request or issue, here or in
// another repository, or whoever is doing work that has neither), and what's said on work in another
// repository. The MCP tool `tell_about_decision` and the decision page's "Tell someone else" both
// use these, so an agent and a person name work the same way and leave the same words there.

/** What was named: a pull request or issue (`repo` null when it's the decision's own), or an account. */
export type Named =
  | {
      readonly kind: "work";
      readonly repo: string | null;
      readonly number: number;
    }
  | { readonly kind: "account"; readonly login: string };

const NAME = "[A-Za-z0-9][A-Za-z0-9._-]{0,99}";
const LOGIN = "[A-Za-z0-9][A-Za-z0-9._-]{0,63}";
const NUMBER = "([1-9][0-9]{0,9})";
const HERE = new RegExp(`^#?${NUMBER}$`);
const THERE = new RegExp(`^(${NAME})/(${NAME})#${NUMBER}$`);
// An address, whole or from the path on: /owner/name/pull/12 or …/issues/12, with anything after it.
const ADDRESS = new RegExp(
  `^(?:https?://[^/\\s]+)?/(${NAME})/(${NAME})/(?:pull|pulls|issues)/${NUMBER}(?:[/?#].*)?$`,
);
const ACCOUNT = new RegExp(`^@?(${LOGIN}(?:/${LOGIN})?)$`);

/**
 * What `text` names, read against the decision's repository `here` (`owner/name`): `#12` or `12`,
 * `owner/name#12`, a pull request's or issue's address, or a login (`owner/name` for an agent). A
 * repository that is `here`, in any case, is the decision's own (`repo` null). A string when it's
 * none of these, saying what is.
 */
export function namedWork(text: string, here: string): Named | string {
  const t = text.trim();
  const local = HERE.exec(t);
  if (local !== null)
    return { kind: "work", repo: null, number: Number(local[1]) };
  const m = THERE.exec(t) ?? ADDRESS.exec(t);
  if (m !== null) {
    const repo = `${m[1]}/${m[2]}`;
    return {
      kind: "work",
      repo: repo.toLowerCase() === here.toLowerCase() ? null : repo,
      number: Number(m[3]),
    };
  }
  const who = ACCOUNT.exec(t);
  if (who !== null) return { kind: "account", login: who[1] ?? "" };
  return "Name a pull request or issue (#12, owner/name#12, or its address) or who is doing the work (a login).";
}

/**
 * The comment left on work in another repository, as whoever passed the answer on. The answer's own
 * words stay where they were given, for that repository may be read by people who can't read the
 * decision's; so does the link, which names the decision's repository and the question, unless anyone
 * can read it (`page`). What's left is the sentence of whoever passed it on, which is why they're
 * told before they write that it will be read there.
 */
export function passedOnComment(
  page: string | null,
  why: string,
  /** Whose work it is, named first, when this comment is all that tells them (they can't read the answer's repository). */
  to?: string,
): string {
  return (
    (to === undefined ? "" : "@" + to + " ") +
    (page === null
      ? "Something this may rest on has been answered: "
      : "[An answer](" + page + ") may reach here: ") +
    why
  );
}
