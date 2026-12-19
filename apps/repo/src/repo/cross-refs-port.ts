// What a repository's cross-references to others need outside it (issues-xref.ts): the directory's
// ids for the names a body mentions, and the call that tells each target. The Worker's own
// (ports.ts), or a test's fake.

/** What a cross-reference's source said: its title then, and the sentence that names the target. */
interface CrossRefSaid {
  readonly title: string;
  /** As written (issues-refs.ts sentenceAt): the target's subscribers hear it, and nothing keeps it. */
  readonly sentence: string;
}

/** A cross-reference's source as the target records it: what it was when it mentioned the target. */
interface CrossRefSource {
  readonly repoId: number;
  readonly number: number;
  readonly isPull: boolean;
  /**
   * Undefined when the source is another repository's private one: its words stay in it, and the
   * target records only that it was named, which its readers see (issues-xref.ts).
   */
  readonly said: CrossRefSaid | undefined;
  /**
   * The comment that named it; absent for the source's body. Its line is held under it
   * (NotifyState.referencedKey), and a source in the target's own repository reads its words there.
   */
  readonly commentId?: number | undefined;
  /**
   * The text was edited or deleted since: nothing is recorded, and whoever holds its line hears `said`
   * as it stands now (a sentence of "" when it names the target no more).
   */
  readonly rewrite?: true | undefined;
  /**
   * Who wrote it, sent beside a public source's words only: the target records it as the event's
   * actor, so notify leaves the writer out (their own reference never reaches them as news) and the
   * timeline names them. A private source's writer stays in it, as its words do.
   */
  readonly by?:
    | { readonly accountId: number; readonly ownerId: number | null }
    | undefined;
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
  /**
   * Tell the other end of a sub-issue link across repositories (issues-subs.ts) that ours is gone, so
   * it drops its own if it still names `from`: `end` "parent" is `to`'s listing of `from` as its
   * sub-issue, "sub" its naming of `from` as its parent. One call; "gone", no such repository or issue.
   */
  dropSubLink(
    to: { readonly repoId: number; readonly number: number },
    end: "parent" | "sub",
    from: { readonly repoId: number; readonly number: number },
  ): Promise<"told" | "gone">;
  /**
   * Tell the other end of a dependency across repositories (issues-deps-away.ts) that ours is gone
   * (`open` absent), or that `from` is now open or closed: `side` is the one `to` keeps `from` on.
   * One call; "gone", no such repository or issue, or no such end there.
   */
  depLink(
    to: { readonly repoId: number; readonly number: number },
    tell: {
      readonly side: "blocked_by" | "blocking";
      readonly from: { readonly repoId: number; readonly number: number };
      readonly open?: boolean | undefined;
    },
  ): Promise<"told" | "gone">;
}

export type {
  CrossRefsPort as Port,
  CrossRefSource as Source,
  CrossRefSaid as Said,
};
