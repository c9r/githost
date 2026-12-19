// GitHub's diff_hunk for new line comments, stored with them: the diff's lines down to the one each is
// on, which an outdated thread shows once the head has moved on. One engine call however many
// comments, over the pull's diff at the commit they're on (main's withHunks, pulls/routes.ts).
import type { CodeActions } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as PullsSql from "./pulls-sql.ts";
import * as Pulls from "./pulls.ts";

/**
 * `comments` with their hunks at `commit` (null: pull `number`'s head now). A reply takes its
 * thread's instead (pulls-ops.ts). A line the diff doesn't have is refused, as GitHub refuses it: the
 * comment would show nowhere. Without the engine's answer, or when the head moved while it was asked,
 * they're stored without a hunk rather than refused. At most 2 subrequests: a fork head's loan,
 * and the engine. Nothing awaits after the head is compared, so it's the one the op then reads.
 */
async function withHunks(
  access: Repo.ContextAccess,
  number: number,
  comments: readonly Pulls.ReviewCommentCreate[],
  commit: Repo.Oid | null,
): Promise<readonly Pulls.ReviewCommentCreate[]> {
  const { context } = access;
  const pull = PullsSql.selectRow(context.sql, number);
  const ask = comments.filter((c) => c.inReplyTo === undefined);
  // Too many, or no such pull: the op refuses them.
  if (
    pull === undefined ||
    ask.length === 0 ||
    ask.length > Pulls.MAX_REVIEW_COMMENTS
  )
    return comments;
  const params: CodeActions["hunks"]["params"] = {
    base: pull.baseOid,
    head: commit ?? pull.headOid,
    mergeBase: true,
    comments: ask.map((c) => ({
      path: c.path,
      line: c.line,
      side: c.side ?? "RIGHT",
    })),
  };
  let found: CodeActions["hunks"]["answer"];
  try {
    const answer = await context.ports.engine.code<
      CodeActions["hunks"]["answer"]
    >(
      await codeGrant(context, null, "code", number, [
        pull.baseOid,
        commit ?? pull.headOid,
      ]),
      "hunks",
      { ...params },
    );
    if (!answer.ok) return comments;
    if (
      commit === null &&
      PullsSql.selectRow(context.sql, number)?.headOid !== pull.headOid
    )
      return comments;
    found = answer.value;
  } catch (error) {
    console.error(
      "pulls: no diff hunk for a comment on " + String(number) + ":",
      error instanceof Error ? error.message : String(error),
    );
    return comments;
  }
  const outside = ask.find((_, i) => found[i] === null);
  if (outside !== undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `${outside.path} line ${String(outside.line)}${outside.side === "LEFT" ? " of the old side" : ""} isn't in this pull request's diff: comment on a line the diff shows`,
    });
  const hunks = new Map(ask.map((c, i) => [c, found[i]?.diffHunk]));
  return comments.map((c) =>
    hunks.has(c) ? { ...c, diffHunk: hunks.get(c) } : c,
  );
}

export { withHunks };
