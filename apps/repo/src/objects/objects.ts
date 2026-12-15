// The objects aspect: GitHub's git database writes. A client makes blobs, trees, commits and tags
// one at a time, then points a ref at what it made, which is how release tools and bots write.
import type { MakeObject, MakeWho } from "@githost/engine/contract";
import type * as Repo from "../repo/repo.ts";

/** A name on a commit or a tag; its time is now when it's left out. */
interface Who {
  readonly name: string;
  readonly email: string;
  readonly time?: number | undefined;
  readonly offset?: number | undefined;
}

/**
 * POST /objects's body: the engine's object, with the people it may leave out. A commit's author and
 * a tag's tagger are then the caller, and a commit's committer its author, as GitHub's.
 */
type Ask =
  | Extract<MakeObject, { kind: "blob" | "tree" }>
  | (Omit<Extract<MakeObject, { kind: "commit" }>, "author" | "committer"> & {
      readonly author?: Who | undefined;
      readonly committer?: Who | undefined;
    })
  | (Omit<Extract<MakeObject, { kind: "tag" }>, "tagger"> & {
      readonly tagger?: Who | undefined;
    });

interface MakeRequest {
  readonly object: Ask;
  /** The repository's API URL, which a tree's entry URLs start with. */
  readonly api: string;
}

interface Made {
  readonly oid: Repo.Oid;
  readonly kind: MakeObject["kind"];
  /** The object as its own read answers it (CodeActions commit, gitTag, object); null for a blob. */
  readonly value: unknown;
}

/** POST /objects/ref's body: a ref pointed at an object stored already. */
interface PointRequest {
  readonly ref: string;
  readonly oid: Repo.Oid;
  /** The ref must not exist, or must. */
  readonly create: boolean;
  /** The move may drop commits (an update's). */
  readonly force: boolean;
}

interface Pointed {
  readonly ref: string;
  readonly oid: Repo.Oid;
  readonly kind: MakeObject["kind"];
}

/** How long an object nothing points at is kept. */
const MADE_KEPT_MS = 7 * 24 * 60 * 60_000;
/**
 * What a repository may hold of them at once. They're the payer's storage like any push, but a push
 * stores nothing that no ref keeps, so without this a writer could store for a week without end.
 */
const MAX_UNUSED_OBJECTS = 50_000;
const MAX_UNUSED_BYTES = 1024 * 1024 * 1024;

export type {
  Ask,
  Made,
  MakeObject,
  MakeRequest,
  MakeWho,
  Pointed,
  PointRequest,
  Who,
};
export { MADE_KEPT_MS, MAX_UNUSED_BYTES, MAX_UNUSED_OBJECTS };
