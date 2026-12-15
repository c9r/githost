// Applying review comments' suggestions (POST /pulls/:n/suggestions): the suggested lines written
// over the lines each comment is on, as one commit on the pull's head branch by the applier, with
// the suggesters as co-authors. Ported from the gateway's applySuggestions, on the Repo Domain's own
// commit path (commits-ops.ts commitFiles) instead of the engine's suggest.
//
// Subrequests, fixed: the engine's blobs at most SUGGEST_REVISIONS + 1 times (the head, and each
// older revision a comment is on, to check its file is unchanged since), the directory once for
// the suggesters' logins, then commitFiles' own (the Tenant's reserve, the applier's login, and per
// try the dirs and putPack). The pull then follows its head (MergeQueueOps.headMoved), in the Domain.
import type { CodeActions } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import * as CommitsOps from "../commits/commits-ops.ts";
import type * as Commits from "../commits/commits.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { actingOf } from "../repo/acting.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as PullsSql from "./pulls-sql.ts";

/** Comments one apply takes, at most; older revisions they may be on, besides the head. */
const SUGGEST_MAX = 50;
const SUGGEST_REVISIONS = 3;

/** What an apply made: the head's new commit, the comments applied, and the pull's revision. */
interface Applied {
  readonly sha: Repo.Oid;
  readonly applied: readonly number[];
  readonly revision: number;
}

function fail(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

/** A comment's suggestion block (```suggestion … ```), or null when it has none. */
function suggestionOf(body: string): string | null {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const open = lines.findIndex((l) =>
    /^\s*(`{3,}|~{3,})suggestion\s*$/.test(l),
  );
  if (open < 0) return null;
  const fence = lines[open]?.trim().match(/^(`{3,}|~{3,})/)?.[1];
  if (fence === undefined) return null;
  const close = lines.findIndex(
    (l, i) =>
      i > open &&
      l.trim().startsWith(fence.charAt(0)) &&
      l.trim().length >= fence.length &&
      /^[`~]+$/.test(l.trim()),
  );
  if (close < 0) return null;
  return lines.slice(open + 1, close).join("\n");
}

/** One suggestion on a file: lines `start` to `end` (1-based, inclusive) become `text`. */
interface Splice {
  readonly id: number;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/**
 * A file's text with its splices made, last first so earlier line numbers hold. Ranges that overlap
 * or run past the file are refused. The file keeps its final newline, or its lack of one.
 */
function spliced(
  path: string,
  text: string,
  splices: readonly Splice[],
): string {
  const final = text.endsWith("\n");
  const lines = (final ? text.slice(0, -1) : text).split("\n");
  const sorted = [...splices].sort((a, b) => b.start - a.start);
  let floor = Number.POSITIVE_INFINITY;
  for (const s of sorted) {
    if (s.end > lines.length)
      fail(
        422,
        "validation",
        `comment ${String(s.id)} is on lines ${path} no longer has`,
      );
    if (s.end >= floor)
      fail(
        422,
        "validation",
        `comment ${String(s.id)}'s lines overlap another suggestion's: apply them one at a time`,
      );
    lines.splice(s.start - 1, s.end - s.start + 1, ...s.text.split("\n"));
    floor = s.start;
  }
  return lines.join("\n") + (final ? "\n" : "");
}

/**
 * POST /pulls/:n/suggestions: apply the suggestions in review comments `ids` as one commit on the
 * pull's head branch. `answer` is the caller's contents:write on that branch. The head must be a
 * branch of this repository, and each comment on the new side of a line the head still has, its
 * file unchanged since the comment's revision.
 */
async function applySuggestions(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  number: number,
  asked: {
    readonly ids: readonly number[];
    readonly message?: string | undefined;
  },
): Promise<Applied> {
  const { context } = access;
  const { sql, entity } = context;
  const ids = [...new Set(asked.ids)];
  if (ids.length === 0 || ids.length > SUGGEST_MAX)
    fail(
      422,
      "validation",
      `comments: 1 to ${String(SUGGEST_MAX)} review comment ids`,
    );
  const pull =
    PullsSql.selectRow(sql, number) ??
    fail(404, "not-found", `pull request ${String(number)} not found`);
  const issue = IssuesSql.selectRow(sql, number);
  if (pull.mergedAt !== null || issue?.state === "closed")
    fail(422, "validation", "the pull request is closed");
  if (pull.headRepoId !== entity.repoId)
    fail(
      422,
      "validation",
      "the head branch is in another repository: apply the suggestion there and push",
    );
  const head = pull.headOid;
  if (RefsSql.select(sql, "refs/heads/" + pull.headRef)?.oid !== head)
    fail(409, "conflict", "the head branch has moved: review it and try again");
  const comments = ids.map((id) => {
    const c = PullsSql.selectReviewComment(sql, entity.repoId, id);
    if (c === undefined || c.pull !== number)
      fail(
        404,
        "not-found",
        `review comment ${String(id)} isn't on this pull request`,
      );
    if (c.line === null)
      fail(
        422,
        "validation",
        `comment ${String(id)} is outdated: its lines have changed since`,
      );
    if (c.side !== "RIGHT")
      fail(
        422,
        "validation",
        `comment ${String(id)} is on the old side of the diff; suggestions apply to the new side`,
      );
    const text =
      suggestionOf(c.body) ??
      fail(422, "validation", `comment ${String(id)} has no suggestion block`);
    return {
      id,
      path: c.path,
      start: c.startLine ?? c.line,
      end: c.line,
      text,
      at: c.commitOid,
      author: c.author.accountId,
    };
  });
  const older = [
    ...new Set(comments.flatMap((c) => (c.at === head ? [] : [c.at]))),
  ];
  if (older.length > SUGGEST_REVISIONS)
    fail(
      422,
      "validation",
      `these comments are on ${String(older.length)} earlier revisions: apply at most ${String(SUGGEST_REVISIONS)} revisions' at once`,
    );
  const grant = await codeGrant(context, answer.subject.accountId);
  const read = async (commit: Repo.Oid, paths: readonly string[]) => {
    const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
      grant,
      "blobs",
      { commit, paths: [...paths] },
    );
    if (!r.ok) fail(503, "unavailable", "engine: " + r.message);
    return new Map(r.value.files.map((f) => [f.path, f]));
  };
  const paths = [...new Set(comments.map((c) => c.path))];
  const atHead = await read(head, paths);
  // A comment on an older revision applies only where its file hasn't changed since.
  for (const commit of older) {
    const on = comments.filter((c) => c.at === commit);
    const then = await read(commit, [...new Set(on.map((c) => c.path))]);
    for (const c of on)
      if (then.get(c.path)?.oid !== atHead.get(c.path)?.oid)
        fail(
          409,
          "conflict",
          `${c.path} has changed since comment ${String(c.id)}: apply it by hand`,
        );
  }
  const edits: Commits.Edit[] = paths.map((path) => {
    const f = atHead.get(path);
    if (f === undefined || f.oid === null)
      fail(422, "validation", `${path} isn't on the head branch`);
    const text =
      f.text ?? fail(422, "validation", `${path} is too large to change here`);
    return {
      path,
      content: new TextEncoder().encode(
        spliced(
          path,
          text,
          comments.filter((c) => c.path === path),
        ),
      ),
      base: f.oid,
    };
  });
  // The suggesters, other than the applier, as co-authors: one directory read.
  const me = answer.subject.accountId;
  const others = [
    ...new Set(comments.map((c) => c.author).filter((a) => a !== me)),
  ];
  const logins =
    others.length === 0
      ? new Map<Repo.AccountId, string>()
      : await context.ports.directory.logins(others);
  // The same noreply address a commit's own author gets (commits-ops.ts identityOf).
  let host = "localhost";
  try {
    host = new URL(context.env.PUBLIC_ORIGIN).hostname.toLowerCase();
  } catch {
    // An origin that isn't a URL: the noreply host stays localhost.
  }
  const trailers = others.flatMap((a) => {
    const login = logins.get(a);
    return login === undefined
      ? []
      : [
          "Co-authored-by: " +
            login +
            " <" +
            String(a) +
            "+" +
            login.replace(/\//g, ".") +
            "@noreply." +
            host +
            ">",
        ];
  });
  const written = asked.message?.trim() ?? "";
  const subject =
    written !== ""
      ? written
      : ids.length === 1
        ? "Apply suggestion from code review"
        : "Apply suggestions from code review";
  const committed = await CommitsOps.commitFiles(access, answer, {
    branch: pull.headRef,
    expect: head,
    message:
      trailers.length === 0 ? subject : subject + "\n\n" + trailers.join("\n"),
    edits,
  });
  // The pull follows its head to the new commit: a new revision, its comments on these files
  // outdated and approvals of the old head dismissed, as a push to the head would (the gateway's
  // applySuggestions did the same).
  MergeQueueOps.headMoved(
    access,
    MergeQueuePath.domainPath,
    actingOf(access, answer),
    {
      number,
      head: committed.commit,
      base: pull.baseOid,
      forced: false,
      changedPaths: paths,
      keepApprovals: false,
    },
    Date.now(),
  );
  return {
    sha: committed.commit,
    applied: ids,
    revision: PullsSql.selectRow(sql, number)?.revision ?? pull.revision,
  };
}

export type { Applied };
export {
  SUGGEST_MAX,
  SUGGEST_REVISIONS,
  applySuggestions,
  spliced,
  suggestionOf,
};
