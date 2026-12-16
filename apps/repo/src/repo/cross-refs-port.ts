// What a repository's cross-references to others need outside it (issues-xref.ts): the directory's
// ids for the names a body mentions, and the call that tells each target. The Worker's own
// (ports.ts), or a test's fake.

/** A cross-reference's source as the target records it: what it was when it mentioned the target. */
interface CrossRefSource {
  readonly repoId: number;
  readonly number: number;
  readonly title: string;
  readonly isPull: boolean;
  /** The sentence that names the target, as written (issues-xref.ts sentenceAt): its subscribers hear it. */
  readonly sentence: string;
}

interface CrossRefsPort {
  /**
   * Of at most MAX_LOOKUP `owner/name`s, each ready repository's id (an old name follows its
   * redirect), keyed by the name as given, lowercased: one D1 batch. A name not found is left out.
   */
  repoIds(
    names: readonly { readonly owner: string; readonly name: string }[],
  ): Promise<ReadonlyMap<string, number>>;
  /**
   * Tell `targetRepoId`'s issue or pull request `number` that `source` mentions it: one call.
   * "gone": no such repository or issue there, which nothing retries.
   */
  tell(
    targetRepoId: number,
    number: number,
    source: CrossRefSource,
  ): Promise<"told" | "gone">;
}

export type { CrossRefsPort as Port, CrossRefSource as Source };
