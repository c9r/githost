// Reads for "Since you were last caught up" (./since.ts works it out): the viewer's marker and the
// default branch's newest updates. Apart from ./since.ts so its tests load no services.

import { feedSeen } from "../inbox/read";
import { readLogPage } from "../repo/ref-log";
import type { Services } from "../services/request";
import {
  branchRef,
  LANDED_READ,
  sinceOf,
  type Since,
} from "./since";

/**
 * What happened since the viewer was last caught up here, or null for a stranger or someone never
 * caught up. Reads their marker without moving it (at 0), and the default branch's newest updates,
 * together: 2 calls, none for a stranger.
 */
export async function readSince(
  s: Services,
  input: {
    readonly repoId: number;
    readonly branch: string | null;
    readonly closed: Parameters<typeof sinceOf>[0]["closed"];
    readonly runs: Parameters<typeof sinceOf>[0]["runs"];
  },
): Promise<Since | null> {
  if (s.viewerId === null) return null;
  const [seen, log] = await Promise.all([
    feedSeen(s),
    input.branch === null
      ? []
      : readLogPage(s, input.repoId, {
          limit: LANDED_READ,
          ref: branchRef(input.branch).ref,
        }).then((page) => page.items),
  ]);
  if (seen === undefined) return null;
  return sinceOf({ at: seen, log, closed: input.closed, runs: input.runs });
}
