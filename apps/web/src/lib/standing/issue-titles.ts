// The titles of the issues statuses named, as they stand now: a status keeps none, so a renamed issue
// reads by its new name and an erased one leaves no copy. Each repository answers for its own, to
// whoever reads its issues, so a page asks the few named newest and no more however many agents it lists.
//
// Bounds, in subrequests: readTitles one for each repository asked, at most `most`.
import { HttpError } from "@githost/lib/http-error";
import * as SaidClient from "@githost/repo/said-client";
import { onRepo } from "../repo/collab";
import type { Services } from "../services/request";
import { titleKey, titlesToAsk, type AskedIssue } from "./titles-ask.ts";

/** Each issue's title where it was read; undefined past the repositories asked, or where it's gone. */
export async function readTitles(
  s: Services,
  issues: readonly AskedIssue[],
  reads: (repoId: number) => boolean,
  most: number,
): Promise<(issue: AskedIssue) => string | undefined> {
  const titles = new Map<string, string>();
  await Promise.all(
    [...titlesToAsk(issues, reads, most)].map(async ([repoId, asked]) => {
      const now = await onRepo(s, "repo issue titles", (a) =>
        SaidClient.issues(
          a,
          repoId,
          asked.map((i) =>
            "number" in i ? { number: i.number } : { path: i.path },
          ),
        ),
      ).catch((e: unknown) => {
        // Not theirs to read after all: the row keeps the number or the file's name.
        if (e instanceof HttpError && (e.status === 403 || e.status === 404))
          return [];
        throw e;
      });
      for (const i of now)
        titles.set(titleKey({ ...i.issue, repoId }), i.title);
    }),
  );
  return (issue) => titles.get(titleKey(issue));
}
