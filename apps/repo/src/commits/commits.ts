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
  /**
   * Instead of content, which is then null: a file uploaded from a page before this commit, by its
   * staged receive's id (commits-stage.ts). The caller's own, stored and not yet expired.
   */
  readonly staged?: string | undefined;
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
  /**
   * The other open branches changing the files this commit's branch changes, as a push's `remote:`
   * lines say them (overlaps, §5): absent when there are none. `link.path` is under the repository.
   */
  readonly overlaps?:
    | {
        readonly lines: readonly string[];
        readonly link: { readonly text: string; readonly path: string } | null;
      }
    | undefined;
}

/** A file that changed since the caller read it: its blob now (null: no file there now). */
interface CommitConflict {
  readonly path: string;
  readonly blob: Repo.Oid | null;
}

/** POST /commits/file: one text file from an editor, at the blob it opened (commits-save.ts). */
interface FileSave {
  readonly branch: string;
  /** A new branch starts here, as a CommitRequest's. The file is compared with the one there. */
  readonly from?: string | undefined;
  readonly path: string;
  /** The path it was opened at, when the save renames it. */
  readonly was?: string | undefined;
  /** The blob the editor opened (null: a new file). */
  readonly base: Repo.Oid | null;
  /** Its new text, UTF-8, at most MAX_BYTES. */
  readonly content: Uint8Array;
  readonly message: string;
}

/** A passage both edits changed: as the base had it, as it is now, and as this save has it. */
interface FilePassage {
  /** Its first line in the file as it is now (1-based). */
  readonly line: number;
  /** Its first line in the draft (1-based), and how many lines it has there (this save's). */
  readonly draftLine: number;
  readonly draftLines: number;
  readonly base: string;
  readonly theirs: string;
  readonly ours: string;
}

/** What a save did: landed (merged when the file had changed), or nothing, with what to reopen on. */
type FileSaved =
  | {
      readonly saved: true;
      readonly path: string;
      readonly commit: Repo.Oid;
      /** The file's blob now: the next save's base. */
      readonly blob: Repo.Oid;
      /** Someone else's edit landed since `base`, and this one was merged with it. */
      readonly merged: boolean;
    }
  | {
      readonly saved: false;
      readonly path: string;
      /** changed: the passages overlap. gone: deleted since. binary: no longer text. */
      readonly reason: "changed" | "gone" | "binary";
      /** The file as it is now, where it's there and is text. */
      readonly current: {
        readonly blob: Repo.Oid;
        readonly content: string;
      } | null;
      /** Both edits merged as far as they go, each passage as this save has it; no conflict markers. */
      readonly draft: string;
      readonly passages: readonly FilePassage[];
    };

/** A file uploaded before its commit (commits-service.ts): the id a commit's edit names it by, and its blob. */
interface Uploaded {
  readonly id: string;
  readonly blob: string;
  readonly size: number;
}

export type {
  Uploaded,
  FilePassage as Passage,
  FileSave as Save,
  FileSaved as Saved,
  CommitEdit as Edit,
  CommitRequest as Request,
  Committed,
  CommitConflict as Conflict,
};
export { MAX_EDITS, MAX_BYTES };
