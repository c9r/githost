// What someone said to a guess, beside the guess. repo marks a status's answered guesses without the
// words, which only the repository holding an answer gives, to whoever reads it. So a page asks one
// repository at a time, the few with the newest answers, and no more however many agents it lists:
// past those it says who answered, or only that someone did, and links there where the viewer may read.
//
// Pure but for readAnswers (test/standing-answers.test.ts). Bounds, in subrequests: readAnswers one
// for each repository asked, at most `most`, and none when nothing was answered.
import { HttpError } from "@githost/lib/http-error";
import * as AnswersClient from "@githost/repo/answers-client";
import type { User } from "../collab";
import { assumptionPath, beliefKey } from "@githost/lib/assumption";
import type { Services } from "../services/request";
import type { Answered } from "./answered.ts";

/** A mark, and the agent whose status carries it (`owner/name`). */
export interface Marked {
  readonly agent: string;
  readonly mark: Answered;
}

/** An answer as a page shows it. */
export interface Answer {
  readonly at: number;
  /** Null when it isn't known, or isn't this reader's to know. */
  readonly by: User | null;
  readonly byViewer: boolean;
  readonly href: string | null;
  /** Their sentence; null past the repositories asked. */
  readonly words: string | null;
}

/** What answers beside a page's guesses need, from its own reads. */
export interface Known {
  /** A repository's `owner/name` where the viewer reads it. */
  readonly repo: (id: number) => string | undefined;
  readonly who: (id: number) => User;
  readonly viewerId: number | null;
}

/** The most beliefs one read asks about (repo's BELIEFS_MAX). */
const BELIEFS = 50;

const keyOf = (m: Marked): string =>
  beliefKey({ agent: m.agent, ...m.mark.belief });

/** What to ask: the beliefs of the `most` readable repositories with the newest answers. */
export function toAsk(
  marks: readonly Marked[],
  repo: Known["repo"],
  most: number,
): ReadonlyMap<number, readonly string[]> {
  const asks = new Map<number, Set<string>>();
  for (const m of marks.toSorted((a, b) => b.mark.at - a.mark.at)) {
    const { repoId } = m.mark;
    if (repoId === null || repo(repoId) === undefined) continue;
    const held = asks.get(repoId);
    if (held === undefined) {
      if (asks.size < most) asks.set(repoId, new Set([keyOf(m)]));
    } else if (held.size < BELIEFS) held.add(keyOf(m));
  }
  return new Map([...asks].map(([id, keys]) => [id, [...keys]]));
}

/** The answer a mark stands for, with `words` where they were read. */
export function answerOf(
  m: Marked,
  known: Known,
  words: string | null,
): Answer {
  const { at, repoId, byId, belief } = m.mark;
  const repo = repoId === null ? undefined : known.repo(repoId);
  // Who answered is the repository's to tell, like the words.
  const by = repo === undefined ? null : byId;
  const named = by === null ? null : known.who(by);
  return {
    at,
    // An account the page didn't look up comes back as its number: no name is better.
    by: named?.login === String(by) ? null : named,
    byViewer: by !== null && by === known.viewerId,
    // The guess's own page, which leads on to its answer wherever that's been moved to.
    href:
      repo === undefined
        ? null
        : assumptionPath(repo, { agent: m.agent, ...belief }),
    words,
  };
}

/** The answers to `marks`, with the words of those in the `most` repositories answered newest. */
export async function readAnswers(
  s: Services,
  marks: readonly Marked[],
  known: Known,
  most: number,
): Promise<(m: Marked) => Answer> {
  const { RepoDomain } = await s.env();
  const said = new Map<
    string,
    { readonly at: number; readonly said: string }
  >();
  const read = await Promise.all(
    [...toAsk(marks, known.repo, most)].map(async ([repoId, beliefs]) => {
      const abouts = await s
        .withSeal((on) => {
          s.budget.spend("repo answers");
          return AnswersClient.about(
            { RepoDomain, token: on ?? undefined },
            repoId,
            beliefs,
          );
        })
        .catch((e: unknown) => {
          // Not theirs to read after all: said as an answer whose words aren't shown.
          if (e instanceof HttpError && (e.status === 403 || e.status === 404))
            return [];
          throw e;
        });
      return abouts.map((a) => ({ ...a, repoId }));
    }),
  );
  for (const a of read.flat()) {
    const key = `${a.repoId} ${a.belief.toLowerCase()}`;
    if ((said.get(key)?.at ?? -1) < a.at) said.set(key, a);
  }
  return (m) =>
    answerOf(m, known, said.get(`${m.mark.repoId} ${keyOf(m)}`)?.said ?? null);
}
