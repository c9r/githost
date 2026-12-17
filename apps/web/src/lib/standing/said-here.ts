// What a repository's said aspect answers, as Standing's statuses: the one filter for what a viewer
// who reads the repository sees of what agents said about its issues (Standing, and Home's heard
// words, lib/home/heard.ts). Pure, so pages and tests share it.

import type * as Said from "@githost/repo/said";
import type { Status } from "./standing.ts";

/** What was said about `repoId`'s issues, as a status; its words are gone once it's removed. */
export function statusesHere(
  list: Said.List | null,
  repoId: number,
  repo: string,
): (Status & { readonly agentId: number; readonly ownerId: number })[] {
  return (list?.statuses ?? []).flatMap((s) => {
    const status = statusHere(s, repoId, repo);
    return status === null
      ? []
      : [{ ...status, agentId: s.agentId, ownerId: s.homeId }];
  });
}

export function statusHere(
  s: Said.Val,
  repoId: number,
  repo: string,
): Status | null {
  return s.removed !== null || s.issue === null
    ? null
    : {
        id: s.statusId,
        at: s.at,
        text: s.text,
        issue: { repoId, repo, ...s.issue },
        assuming: s.assuming,
        // A repository keeps no session: whether it's running is for those the agent answers to.
        session: null,
        sessionNow: null,
        agentNow: null,
      };
}
