// The stored aspect: what a repository keeps that counts toward its payer's storage (versions, packs,
// attachments), as one total. Aspects add to it in their own transactions; the payer's Tenant hears
// the change coalesced, from Repo's queue, never once per write (program design/repo.md).

/** The repository's stored bytes, and what the payer's Tenant hasn't been told yet. */
interface StoredVal {
  readonly bytes: number;
  readonly unsettled: number;
}

/** A settle in flight: resent unchanged until the Tenant answers, so a retry is the same call. */
interface StoredPending {
  readonly seq: number;
  readonly bytes: number;
}

export type { StoredVal as Val, StoredPending as Pending };
