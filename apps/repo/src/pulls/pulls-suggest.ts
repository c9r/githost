// Applying review comments' suggestions (POST /pulls/:n/suggestions): the suggested lines written
// over the lines each comment is on, as one commit on the pull's head branch by the applier, with
// the suggesters as co-authors. Ported from the gateway's applySuggestions, on the Repo Domain's own
// commit path (commits-ops.ts commitFiles) instead of the engine's suggest.
//
// Subrequests, fixed: the engine's blobs at most SUGGEST_REVISIONS + 1 times (the head, and each
// older revision a comment is on, to check its file is unchanged since), the directory once for
// the suggesters' logins, then commitFiles' own (the Tenant's reserve, the applier's login, and one
// try's ≤ 5: it names the head it expects, so a head that moved meanwhile refuses a second). The commit moves the head through RefsOps.apply, so the pull follows
// it as it follows any push (MergeQueueOps.pushedHead): a new revision, approvals as the branch's
// rule says, and the comments the changed lines outdate.
import type { CodeActions } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import * as CommitsOps from "../commits/commits-ops.ts";
import type * as Commits from "../commits/commits.ts";
import * as GitPropose from "../git/git-propose.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import { actingOf } from "../repo/acting.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as PullsSql from "./pulls-sql.ts";

/** Comments one apply takes, at most; older revisions they may be on, besides the head. */
const SUGGEST_MAX = 50;
const SUGGEST_REVISIONS = 3;
/** A commit message's length, at most, in characters. */
const SUGGEST_MESSAGE_MAX = 10_000;

/** What an apply made: the head's new commit, the comments applied, and the pull's revision. */
interface Applied {
  readonly sha: Repo.Oid;
  readonly applied: readonly number[];
  readonly revision: number;
}

function fail(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

/**
 * A comment's suggestion block (```suggestion … ```) as its lines, or null when it has none. An empty
 * block is no lines: it deletes the lines the comment is on.
 */
function suggestionOf(body: string): readonly string[] | null {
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
  return lines.slice(open + 1, close);
}

/** One suggestion on a file: lines `start` to `end` (1-based, inclusive) become `lines`. */
interface Splice {
  readonly id: number;
  readonly start: number;
  readonly end: number;
  readonly lines: readonly string[];
}

/**
 * A file's text with its splices made, last first so earlier line numbers hold. Ranges that overlap
 * or run past the file are refused. The file keeps its line ending (CRLF when it has one) and its
 * final newline, or its lack of one.
 */
function spliced(
  path: string,
  text: string,
  splices: readonly Splice[],
): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const final = text.endsWith(eol);
  const lines = (final ? text.slice(0, -eol.length) : text).split(eol);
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
    lines.splice(s.start - 1, s.end - s.start + 1, ...s.lines);
    floor = s.start;
  }
  return lines.join(eol) + (final ? eol : "");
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
  const written = asked.message?.trim() ?? "";
  if (written.length > SUGGEST_MESSAGE_MAX)
    fail(
      422,
      "validation",
      `commit_message: at most ${String(SUGGEST_MESSAGE_MAX)} characters`,
    );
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
  // A proposal (refs/for) has no head branch: the commit becomes its next revision, as the author's
  // next push to refs/for would (git-propose.ts).
  const proposal = pull.topic !== null;
  const head = pull.headOid;
  if (
    !proposal &&
    RefsSql.select(sql, "refs/heads/" + pull.headRef)?.oid !== head
  )
    fail(409, "conflict", "the head branch has moved: review it and try again");
  const comments = ids.map((id) => {
    const c = PullsSql.selectReviewComment(sql, entity.repoId, id);
    if (c === undefined || c.pull !== number)
      fail(
        404,
        "not-found",
        `review comment ${String(id)} isn't on this pull request`,
      );
    // The lines changed since: a conflict with what's there now, 409 as for a moved head
    // (docs/api/pulls.md), not a request that could never have worked.
    if (c.line === null)
      fail(
        409,
        "conflict",
        `comment ${String(id)} is outdated: its lines have changed since`,
      );
    if (c.side !== "RIGHT" || (c.startSide !== null && c.startSide !== "RIGHT"))
      fail(
        422,
        "validation",
        `comment ${String(id)} is on the old side of the diff; suggestions apply to the new side`,
      );
    const lines =
      suggestionOf(c.body) ??
      fail(422, "validation", `comment ${String(id)} has no suggestion block`);
    return {
      id,
      path: c.path,
      start: c.startLine ?? c.line,
      end: c.line,
      lines,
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
      // No base: the commit is checked against `expect` on every try, so it lands only on the head
      // these files were read at (an unmoved head means unmoved files).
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
  const subject =
    written !== ""
      ? written
      : ids.length === 1
        ? "Apply suggestion from code review"
        : "Apply suggestions from code review";
  const onto: CommitsOps.Onto | null = proposal
    ? {
        ref: "refs/pull/" + String(number) + "/head",
        head: (s) => PullsSql.selectRow(s, number)?.headOid ?? null,
        land: (commit, at) => {
          GitPropose.moveProposal(
            access,
            actingOf(access, answer),
            // Its edits are checked against the applier's paths as it's made (commitFiles).
            { number, head: commit, pastPaths: false, addsToHead: true },
            at,
          );
        },
      }
    : null;
  const committed = await CommitsOps.commitFiles(
    access,
    answer,
    {
      // A proposal's commit names its base only to check the request; it lands on the pull.
      branch: proposal ? pull.baseRef : pull.headRef,
      expect: head,
      message:
        trailers.length === 0
          ? subject
          : subject + "\n\n" + trailers.join("\n"),
      edits,
    },
    onto,
  );
  // RefsOps.apply moved the pull with its head (pushedHead), or the proposal moved itself, in the
  // commit's own transaction.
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
  SUGGEST_MESSAGE_MAX,
  applySuggestions,
  spliced,
  suggestionOf,
};
