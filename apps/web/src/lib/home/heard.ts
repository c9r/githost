// What Home's agents said where the viewer reads it: the newest status of each agent that named an
// issue in the repositories its agents worked in most. The Tenant answers every agent's words only to
// its owners and an agent's to whoever made it (./agents.ts readsOf), so an agent viewer, or an
// owner with more agents than one page holds, met rows that said nothing. A status that names an issue
// is the repository's to show to whoever reads it, as Standing shows it (platform-lead, program#393):
// this is Standing's read and Standing's filter (standing/agents.ts statusesHere), not a second rule.
//
// Bounds, in subrequests: at most HEARD_REPOS, together. The repositories come from the viewer's
// own feed, the merged reads' answer to them, so each was read as this viewer.

import type * as Said from "@githost/repo/said";
import * as SaidClient from "@githost/repo/said-client";
import { onRepo } from "../repo/collab";
export { HEARD_REPOS, heardRepos, withHeard } from "./whose";
import type { Services } from "../services/request";
import { refused } from "../standing/agents";

/** Each agent's newest there: a page of the said aspect's largest. */
const HEARD_AGENTS = 100;

/** Each repository's list, or null where it isn't the viewer's to read: one call each, together. */
export function readHeard(
  s: Services,
  repoIds: readonly number[],
): Promise<{ repoId: number; list: Said.List | null }[]> {
  return Promise.all(
    repoIds.map(async (repoId) => ({
      repoId,
      list: await onRepo(s, "repo statuses", (a) =>
        SaidClient.list(a, repoId, {
          of: { kind: "newest" },
          before: null,
          limit: HEARD_AGENTS,
        }),
      ).catch(refused),
    })),
  );
}
