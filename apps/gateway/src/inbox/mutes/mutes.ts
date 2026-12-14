// The Inbox's mutes (backend-types): a principal stops hearing about one subject, or a whole
// repository. GitHub's shapes carry them: a thread's subscription with `ignored: true`, a
// repository's subscription with `ignored: true`. program projects/platform/notebooks/inbox-domain.md.
import type { SqlStorageValue } from "@cloudflare/workers-types";

/** What a mute covers: one subject (its thread key) or a whole repository. */
type MuteKind = "thread" | "repo";

/**
 * The address of a mute. `target` is the thread's key as stored (`Acme/atlas|Issue|12`), or the
 * repository's full name in lowercase: names compare without case, so a repository mute holds
 * however its name was typed.
 */
interface MuteRef {
  readonly accountId: number;
  readonly kind: MuteKind;
  readonly target: string;
}

/** What defines a mute beyond its address: its repository, and how Settings lists it. */
interface MuteDef extends MuteRef {
  /** The repository's full name as it was shown, for a thread's mute as for a repository's. */
  readonly repo: string;
  /** The subject's title when it was muted, or the repository's name. */
  readonly label: string;
}

/** A mute as stored: muting again keeps the first time. */
interface MuteVal extends MuteDef {
  readonly createdAt: number;
}

/** A mute row as DO SQL returns it: the same columns as Val. */
type MuteRow = MuteVal & Record<string, SqlStorageValue>;

/** What a PUT carries: the mute's definition past its address, which the path gives. */
interface MutePutBody {
  readonly repo: string;
  readonly label: string;
}

/** Where a page of mutes starts: after this one, newest first. */
interface MuteCursor {
  readonly createdAt: number;
  readonly kind: MuteKind;
  readonly target: string;
}

/** A page of mutes, newest first, and where the next starts (undefined: this was the last). */
interface MutePage {
  readonly mutes: readonly MuteVal[];
  readonly next: MuteCursor | undefined;
}

/** Mutes in a page. */
const MUTES_PAGE = 100;

/** The longest target, repository name or label a mute takes; past it, the PUT is refused. */
const MUTE_TEXT_MAX = 1_024;

export type {
  MuteKind as Kind,
  MuteRef as Ref,
  MuteDef as Def,
  MuteVal as Val,
  MuteRow as Row,
  MutePutBody as PutBody,
  MuteCursor as Cursor,
  MutePage as Page,
};
export { MUTES_PAGE as PAGE, MUTE_TEXT_MAX as TEXT_MAX };
