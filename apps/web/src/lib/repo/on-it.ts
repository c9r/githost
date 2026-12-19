// What agents said they're on about one issue, for its page (issues/[n].astro and an issue file's
// page): each agent's newest status that named it, newest first, never a removed one. One Said read
// (repo's said aspect), the agents' names from the page's own directory batch.
import type * as Said from "@githost/repo/said";
import * as SaidClient from "@githost/repo/said-client";
import { onRepo } from "./collab";
import type { Services } from "../services/request";

/** How many statuses are read, and how many agents are shown. */
const READ = 30;
export const SHOWN = 4;

/** An agent's newest word on the issue. */
export interface OnIt {
  readonly agentId: number;
  readonly at: number;
  readonly text: string;
}

/** The issue by its number, its file's path, or both (a numbered issue file is named either way). */
export type IssueNamed =
  | { readonly number: number; readonly path?: string }
  | { readonly number?: undefined; readonly path: string };

/** The newest SHOWN agents' statuses that named the issue, and one past them when there are more (1 call); none where they can't be read: the page stands without them. */
export async function onIt(
  s: Services,
  repoId: number,
  issue: IssueNamed,
): Promise<OnIt[]> {
  const of: Said.Of =
    issue.number !== undefined
      ? {
          kind: "issue",
          number: issue.number,
          ...(issue.path === undefined ? {} : { path: issue.path }),
        }
      : { kind: "issue", path: issue.path };
  const list = await onRepo(s, "repo issue statuses", (a) =>
    SaidClient.list(a, repoId, { of, before: null, limit: READ }),
  ).catch(() => null);
  const seen = new Set<number>();
  return (list?.statuses ?? [])
    .filter((x) => {
      const newest = !seen.has(x.agentId);
      seen.add(x.agentId);
      return newest && x.removed === null && x.text !== "";
    })
    .slice(0, SHOWN + 1)
    .map((x) => ({
      agentId: x.agentId,
      at: x.at,
      text: x.text,
    }));
}
