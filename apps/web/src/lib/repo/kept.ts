// Kept tips on repo's refs client (RefsClient.listDeleted, restoreKept, branchTip): the branches
// page's deleted branches and their restore, as lib/restore.ts and the page already draw them.
// Repo names a kept tip by its seq; the pages name it as the archived-refs docs do,
// refs/archive/<ref without refs/>/<yyyymmddThhmmssZ>-<seq>, so the stamp says when (keptTip) and
// the suffix says which.
//
// Bounds, in subrequests: readDeleted 2 (one page of deleted branches, then the people it names);
// removing 1; restoring 1, and 1 more to suggest a free name after "already exists".

import { HttpError } from "@githost/lib/http-error";
import * as RefsClient from "@githost/repo/refs-client";
import type { ArchivedRef, ArchivedRefs } from "../api";
import { keptName, seqOf, type RestoreApi } from "../restore";
import type { Services } from "../services/request";
import { onRepo, people } from "./collab";

/** Deleted branches a page lists. */
export const DELETED_LISTED = 30;

/** One page of deleted branches whose tips are kept, newest first; `before` is a previous `next`. */
export async function readDeleted(
  s: Services,
  repoId: number,
  before: string | undefined,
): Promise<ArchivedRefs> {
  const after = Number(before);
  const page = await onRepo(s, "repo deleted branches", (a) =>
    RefsClient.listDeleted(a, repoId, {
      before: Number.isSafeInteger(after) && after > 0 ? after : undefined,
      limit: DELETED_LISTED,
    }),
  );
  const ids = page.items.flatMap((k) =>
    k.by === null
      ? []
      : k.by.ownerId === null
        ? [k.by.accountId]
        : [k.by.accountId, k.by.ownerId],
  );
  const who = await people(s, ids);
  const items = page.items.map((k): ArchivedRef => ({
    name: keptName(k),
    ref: k.ref,
    sha: k.oid,
    archived_at: new Date(k.at).toISOString(),
    expires_at: new Date(k.expiresAt).toISOString(),
    archived_by:
      k.by === null
        ? null
        : {
            login: who(k.by.accountId).login,
            type: k.kind === "agent" ? "Bot" : "User",
            agent_owner:
              k.by.ownerId === null ? null : { login: who(k.by.ownerId).login },
          },
    reason: k.reason,
  }));
  return { items, next: page.next };
}

/** Remove the kept tip `archive` names for good (an administrator's); false when it isn't kept. */
export async function removeKeptTip(
  s: Services,
  repoId: number,
  archive: string,
): Promise<boolean> {
  const seq = seqOf(archive);
  if (seq === null) return false;
  try {
    await onRepo(s, "repo remove kept tip", (a) =>
      RefsClient.removeKept(a, repoId, { seq, name: archive }),
    );
    return true;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return false;
    throw e;
  }
}

/** lib/restore.ts's two calls on repo: a restore by seq, and whether a branch exists. */
export function repoRestore(s: Services, repoId: number): RestoreApi {
  return {
    async restoreArchived(_repo, body) {
      const seq = seqOf(body.archive);
      // A name not made here is no kept tip: lib/restore.ts says it's gone.
      if (seq === null)
        throw Object.assign(new Error("no such kept tip"), { status: 404 });
      try {
        const r = await onRepo(s, "repo restore kept tip", (a) =>
          RefsClient.restoreKept(
            a,
            repoId,
            seq,
            body.ref === undefined ? {} : { ref: body.ref },
          ),
        );
        return { ref: r.ref, sha: r.oid };
      } catch (e) {
        // Repo refuses a force over a protected branch as a 403 that says "protected"; the gateway
        // answered it as a 422, which restoreAction words as the protection it is (restore to a
        // new branch, then propose it), not as a writer's missing access.
        if (
          e instanceof HttpError &&
          e.status === 403 &&
          e.message.startsWith("protected")
        )
          throw new HttpError({
            status: 422,
            type: "validation",
            message: e.message,
          });
        throw e;
      }
    },
    async branchExists(_repo, branch) {
      const tip = await onRepo(s, "repo branch tip", (a) =>
        RefsClient.branchTip(a, repoId, branch),
      );
      return tip !== undefined;
    },
  };
}
