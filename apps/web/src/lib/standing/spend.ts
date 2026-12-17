// What agents spent on a repository's issues (program #389), counting only agents whose budget the
// viewer may read. The Repo keeps each agent's totals per issue, unfiltered, with the agent's owner
// (GET /spend). Each owner's Account then answers once for all of its agents on the page: which ones the
// viewer may read (auth GET /budget/readers, requireBudgetReader for each, as rev-auth set it on
// githost#51). A row is counted only when its own owner said yes. A row from an owner that wasn't
// asked, from an agent that owner doesn't hold, or with no owner is never counted, and the page says
// "of what you can see" when anything was left out.
//
// Subrequests: the Repo's rows (1), then one ask per owner, the owners with the most spent here
// first, at most MAX_OWNERS (2). None for a stranger, who sees no money.

import * as BudgetClient from "@githost/auth/budget-client";
import { HttpError } from "@githost/lib/http-error";
import type * as Spend from "@githost/repo/spend";
import * as SpendClient from "@githost/repo/spend-client";
import type { Services } from "../services/request";
import { askOf, shownOf, type SpentHere } from "./spent";

/** The rows read: enough for a board's cards and what's off it, largest first. */
const ROWS = 200;

const NOTHING: SpentHere = { issues: [], total: 0, withheld: false };

/** `p`, or null where the callee refuses or doesn't know the target (403, 404). */
const unlessRefused = <T>(p: Promise<T>): Promise<T | null> =>
  p.catch((e: unknown) => {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  });

/** What the viewer may see spent on issues in repository `repoId`, or on one issue there. */
export async function spentHere(
  s: Services,
  repoId: number,
  issue?: Spend.Issue | undefined,
): Promise<SpentHere> {
  if (s.viewerId === null) return NOTHING;
  const env = await s.env();
  // GET /spend takes only the fronts' S(web, collab) on the viewer's seal, never the seal itself
  // (rev-auth on githost#51): unfiltered rows go to a page that filters them, and to nothing else.
  const read = await unlessRefused(
    s.withSeal(async (on) => {
      s.budget.spend("repo spend");
      return SpendClient.listSpend(
        {
          RepoDomain: env.RepoDomain,
          token: await s.claimOn("repo", "collab", on),
        },
        repoId,
        { limit: ROWS, issue },
      );
    }),
  );
  if (read === null || read.rows.length === 0) return NOTHING;
  const answers = await Promise.all(
    [...askOf(read.rows).entries()].map(async ([ownerId, ids]) => {
      const answer = await unlessRefused(
        s.withSeal(async (on) => {
          s.budget.spend("auth budget readers");
          return BudgetClient.getReaders(
            { AccountDomain: env.AccountDomain, token: on ?? undefined },
            { accountId: ownerId },
            ids,
          );
        }),
      );
      // Only what was asked: an owner can't vouch for an agent it wasn't asked about.
      const asked = new Set(ids);
      return [
        ownerId,
        new Set((answer?.readers ?? []).filter((id) => asked.has(id))),
      ] as const;
    }),
  );
  return shownOf(read.rows, read.more, new Map(answers));
}
