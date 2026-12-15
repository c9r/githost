// The reviews aspect's contract: the Tenant's index of pull requests and issues, for review pages,
// built from the Repo streams' `review/upsert` and `review/removed`.

interface ReviewEntry {
  readonly repoId: number;
  readonly number: number;
  readonly kind: "issue" | "pull";
  readonly state: "open" | "closed" | "merged";
  readonly title: string;
  readonly authorId: number;
  /** Accounts asked to review, or assigned. */
  readonly involved: readonly number[];
  readonly updatedAt: number;
}

interface ReviewsQuery {
  readonly filter: "involved" | "authored" | "all";
  readonly state: "open" | "closed" | "all";
  /** One repository's; null: all. Ordered by updatedAt, newest first. */
  readonly repoId: number | null;
  readonly cursor: string | null;
  readonly limit: number;
}

interface ReviewsAnswer {
  readonly reviews: readonly ReviewEntry[];
  readonly cursor: string | null;
}

export type { ReviewsAnswer, ReviewEntry as Entry, ReviewsQuery as Query };
