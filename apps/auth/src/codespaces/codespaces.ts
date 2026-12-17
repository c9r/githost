// The codespaces aspect's types (codespaces-ops.ts): what a front sends auth's POST /codespaces/claim and
// what it answers. Types only, so a front importing the client brings none of auth's storage with it.

interface ClaimBody {
  /** The secret a write names (its value, selection or removal), upper-cased; absent for a read or a list. */
  readonly name?: string;
  readonly write: boolean;
}

interface ClaimAnswer {
  /** auth's `codespaces` claim for this account, for its keys object: as long-lived as this request. */
  readonly token: string;
  /** Who it's for: the person deciding, recorded as the secret's setter. */
  readonly by: number;
}

export type { ClaimAnswer, ClaimBody };
