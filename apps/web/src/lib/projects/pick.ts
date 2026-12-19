// Add item's `#` picker (GitHub's "type # to select a repository, then an issue or pull request"):
// what the field's text asks for, and the reads that answer it, for pages/-/read/pick.ts.
//
// - `#` and part of a name: the viewer's repositories, the most recently updated when nothing is
//   typed yet, else those whose names hold it (`owner/` narrows to one owner's).
// - `owner/repo#` and words: that repository's issues and pull requests whose titles hold them,
//   most recently updated first; `owner/repo#12`: that one, by its number.
//
// Bounds, in subrequests: repositories 1 (the merged reads' search, or their recent repositories);
// an issue by number 1 (repo's named read); by words 2 (the directory's repository, then the
// merged reads' issues of it).

import { repoByName } from "@githost/directory/read";
import * as ReadsClient from "@githost/repo/reads";
import type { Services } from "../services/request";
import { recentRepos } from "../search/read";
import type { PickAsk } from "./moves";

export { pickAskOf, type PickAsk } from "./moves";

/** The most choices the picker lists. */
export const PICK_LISTED = 10;

/** One choice: a repository (`owner/name`), or an issue or pull request in one. */
export type Pick =
  | { readonly kind: "repo"; readonly full: string }
  | {
      readonly kind: "issue";
      readonly ref: string;
      readonly number: number;
      readonly title: string;
      readonly pull: boolean;
      readonly state: "open" | "closed" | "merged";
    };

export interface PickAnswer {
  readonly picks: readonly Pick[];
  /** Why there's none, in words for the person; null when there are some. */
  readonly none: string | null;
}

/** The choices `ask` lists, for the signed-in viewer. */
export async function picks(s: Services, ask: PickAsk): Promise<PickAnswer> {
  if (ask.kind === "repos") {
    const found =
      ask.owner === null && ask.words === ""
        ? (await recentRepos(s, PICK_LISTED)).map((r) => r.name)
        : await reposNamed(s, ask.owner, ask.words);
    return {
      picks: found.map((full) => ({ kind: "repo", full })),
      none:
        found.length === 0 ? "No repository you can read has that name." : null,
    };
  }
  const full = `${ask.owner}/${ask.repo}`;
  if (ask.number !== null) {
    const number = ask.number;
    const answer = await s.withSeal(async (on) => {
      s.budget.spend("repo reads named");
      const { reads } = await s.rest(on);
      return ReadsClient.named(reads, {
        refs: [{ owner: ask.owner, name: ask.repo, number }],
      });
    });
    const f = answer.found[0];
    return f === undefined
      ? {
          picks: [],
          none: `There's no #${String(number)} in ${full} you can read.`,
        }
      : {
          picks: [
            {
              kind: "issue",
              ref: `${f.repo}#${String(number)}`,
              number,
              title: f.title,
              pull: f.isPull,
              state: f.state,
            },
          ],
          none: null,
        };
  }
  s.budget.spend("directory repo by name");
  const repo = await repoByName(await s.directory(), ask.owner, ask.repo);
  if (repo === undefined)
    return { picks: [], none: `There's no repository ${full} you can read.` };
  const answer = await s.withSeal(async (on) => {
    const { reads } = await s.rest(on);
    s.budget.spend("repo reads reviews");
    return ReadsClient.reviews(reads, {
      filter: "all",
      state: "all",
      kind: null,
      repoId: repo.id,
      q: ask.words === "" ? null : ask.words,
      // Part of a word narrows too, as the person types it.
      narrow: { prefix: true },
      cursor: null,
      limit: PICK_LISTED,
    });
  });
  const named = `${repo.owner}/${repo.name}`;
  const found: Pick[] = answer.reviews.map((e) => ({
    kind: "issue",
    ref: `${named}#${String(e.number)}`,
    number: e.number,
    title: e.title,
    pull: e.kind === "pull",
    state:
      e.mergedAt !== null ? "merged" : e.state === "open" ? "open" : "closed",
  }));
  return {
    picks: found,
    none:
      found.length > 0
        ? null
        : ask.words === ""
          ? `${named} has no issues or pull requests yet.`
          : `No issue or pull request in ${named} has those words in its title.`,
  };
}

/** Repositories the viewer reads whose names hold `words`, under `owner` if named: one call. */
async function reposNamed(
  s: Services,
  owner: string | null,
  words: string,
): Promise<string[]> {
  const answer = await s.withSeal(async (on) => {
    const { reads } = await s.rest(on);
    s.budget.spend("repo reads search");
    return ReadsClient.search(reads, {
      q: words,
      narrow: { in: "name", ...(owner === null ? {} : { owner }) },
      cursor: null,
      limit: PICK_LISTED,
      rank: "bm25",
    });
  });
  return answer.repos.map((r) => `${r.ownerLogin}/${r.name}`);
}
