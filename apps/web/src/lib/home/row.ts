// A pull request on Home: the Tenant's review entry, with the names the reads found, as Home's
// sections draw it. Nothing here asks for more.
import type { Kind, Mergeable, Review, ReviewState } from "../api";
import type { ReviewRow } from "../reviews/read";

/** An open pull request as Home's sections draw it. */
export interface HomeRow {
  readonly repo: string;
  readonly repoId: number;
  readonly id: number;
  readonly title: string;
  /** Its author's full login, and an agent's owner. */
  readonly author: string;
  readonly authorKind: Kind;
  readonly authorOwner: string | undefined;
  /** The branch it merges into. */
  readonly target: string;
  readonly state: ReviewState;
  readonly mergeable: Mergeable;
  /** The first conflicting paths, for the first CONFLICTS_LISTED that conflict; null unread. */
  readonly conflicts: readonly string[] | null;
  /** How many paths conflict, past `conflicts`. */
  readonly conflictCount: number;
  readonly revision: number;
  /** The viewer's verdict at the current head, if any. */
  readonly myVerdict: "approve" | "reject" | undefined;
  readonly size: { files: number; adds: number; dels: number };
  readonly checks: Review["checks"];
  readonly waitingOn: Review["waitingOn"];
  /**
   * Its place in its base's merge queue (1 at the head) and how it stands there; null when it isn't
   * queued, as once it leaves without merging. Queued, it's landing: no one's move.
   */
  readonly queue: {
    readonly position: number;
    readonly state: "queued" | "building" | "landing" | "failed";
  } | null;
  readonly draft: boolean;
  readonly updatedAt: number;
  readonly commentCount: number;
  /** The viewer may review it: write, maintain or admin where it lives. */
  readonly canReview: boolean;
}

const STATE: Record<
  "none" | "commented" | "approved" | "changes_requested",
  ReviewState
> = {
  none: "open",
  commented: "open",
  approved: "approved",
  changes_requested: "rejected",
};
const MERGEABLE: Record<"clean" | "conflicting" | "unknown", Mergeable> = {
  clean: "clean",
  conflicting: "conflict",
  unknown: "unknown",
};

/** A check's URL as a link may carry it: http(s) only (a CI names it, so never javascript:). */
function webUrl(url: string | null): string | null {
  if (url === null) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

/** An open pull request's entry as Home draws it; null for an issue. */
export function homeRow(r: ReviewRow): HomeRow | null {
  const { entry } = r;
  const pull = entry.pull;
  if (pull === null) return null;
  return {
    repo: r.repo,
    repoId: entry.repoId,
    id: entry.number,
    title: entry.title,
    author: r.author.name,
    authorKind: r.author.kind,
    authorOwner: r.author.forWhom,
    target: pull.baseRef,
    state: STATE[pull.reviewState],
    mergeable: MERGEABLE[pull.mergeable],
    conflicts: null,
    conflictCount: 0,
    revision: pull.revision,
    // Only a verdict at the current head counts: a push since asks for the viewer's review again.
    myVerdict:
      pull.myVerdict === null || !pull.myVerdict.current
        ? undefined
        : pull.myVerdict.state === "approved"
          ? "approve"
          : pull.myVerdict.state === "changes_requested"
            ? "reject"
            : undefined,
    size: {
      files: pull.changedFiles,
      adds: pull.additions,
      dels: pull.deletions,
    },
    // The head's failing required checks, kept on the review entry by repo: they put it on its
    // author. With none, every check at the head rolled up; no state when none reported.
    checks:
      pull.failingRequired.length === 0
        ? pull.checks === null
          ? null
          : { state: pull.checks, failing: [] }
        : {
            state: "failing",
            failing: pull.failingRequired.map((name, i) => ({
              name,
              required: true,
              url: webUrl(pull.failingUrls[i] ?? null),
            })),
          },
    waitingOn: r.waitingOn,
    queue:
      entry.queue === null
        ? null
        : { position: entry.queue.position, state: entry.queue.state },
    draft: pull.draft,
    updatedAt: entry.updatedAt,
    commentCount: entry.comments,
    canReview:
      entry.role === "write" ||
      entry.role === "maintain" ||
      entry.role === "admin",
  };
}
