// The commits aspect's types: a commit githost makes on a caller's behalf (POST /commits), from file
// edits on a branch. Its author, committer and pusher is the caller.
import type { Role } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";

/** At most this many files, and this many bytes of content, per commit: push larger changes with git. */
const MAX_EDITS = 100;
const MAX_BYTES = 1 << 20;

/** One file's edit: its new content (null deletes it), its mode, and the blob the caller last read. */
interface CommitEdit {
  readonly path: string;
  readonly content: Uint8Array | null;
  /** 0o100644 or 0o100755; absent keeps the file's mode (a new file's is 0o100644). */
  readonly mode?: number | undefined;
  /**
   * The blob the caller read at `path` (null: it read no file there). The commit is refused (409)
   * when the file has changed since, whatever the tip; without it, the tip must be `expect`.
   */
  readonly base?: Repo.Oid | null | undefined;
}

/** POST /commits: edits on `branch`, as one commit. */
interface CommitRequest {
  /** A branch name (`main`), not a full ref. */
  readonly branch: string;
  /**
   * The tip the caller read (null: the branch doesn't exist yet). It may be left out when every
   * edit gives its base: the commit then goes on the tip as it is, and the bases are checked there.
   */
  readonly expect?: Repo.Oid | null | undefined;
  /** A new branch starts here: a branch name or a commit id. Refused when the branch exists. */
  readonly from?: string | undefined;
  readonly message: string;
  readonly edits: readonly CommitEdit[];
  /** An issue or a comment, and not a push (Refs.Write.as). Never a request's own field. */
  readonly as?: "issue" | undefined;
  /** Every path is an issue's or a question's Markdown, as its route checked (Refs.Write.standsFor). */
  readonly noCode?: true | undefined;
  /** A caller with many calls of its own: fewer tries before a busy branch is a 409 (FEW_CALLS). */
  readonly few?: true | undefined;
  /** The writer's role, where they can't push the branch themselves (the act's role). */
  readonly role?: Role | undefined;
}

/** A commit made: its id and tree, the tip it replaced, and each written file's blob. */
interface Committed {
  readonly commit: Repo.Oid;
  readonly tree: Repo.Oid;
  readonly old: Repo.Oid | null;
  readonly blobs: Readonly<Record<string, Repo.Oid>>;
  /**
   * The branch already held exactly what was asked (a retry of a commit that was made): `commit` is
   * its tip, `old` the same, and nothing was written.
   */
  readonly already?: true | undefined;
}

/** A file that changed since the caller read it: its blob now (null: no file there now). */
interface CommitConflict {
  readonly path: string;
  readonly blob: Repo.Oid | null;
}

export type {
  CommitEdit as Edit,
  CommitRequest as Request,
  Committed,
  CommitConflict as Conflict,
};
export { MAX_EDITS, MAX_BYTES };
