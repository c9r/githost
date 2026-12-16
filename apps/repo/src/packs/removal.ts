// Removing a commit for good (packs/removal-ops.ts; docs/api/archived-refs.md): what a removal
// answers at each state, as the Repo serves it at /refs/kept/removals. Types only.
import type { HoldsResult } from "@githost/engine/contract";
import type * as Repo from "../repo/repo.ts";

/** One of LETS_GO's holders, as the page names it. */
type Holder =
  | {
      readonly kind: "kept";
      readonly seq: number;
      readonly ref: string;
      readonly oid: string;
      /** When the ref moved off it. */
      readonly at: number;
    }
  | { readonly kind: "pull"; readonly number: number; readonly oid: string }
  | { readonly kind: "made"; readonly object: string; readonly oid: string };

/** One of IN_THE_WAY's holders, as the page names it: what a person clears before asking again. */
type Blocker =
  | { readonly kind: "ref"; readonly ref: string; readonly oid: string }
  | { readonly kind: "pull"; readonly number: number; readonly oid: string }
  | {
      readonly kind: "merge-queue" | "decision" | "release";
      readonly oid: string;
    };

/** What a removal answers while it's looked into, and once it has been. */
type RemovalState =
  | { readonly id: number; readonly state: "looking" }
  | { readonly id: number; readonly state: "failed"; readonly error: string }
  /** The id isn't a commit stored in this repository: a tag, a tree, a file, or nothing. */
  | { readonly id: number; readonly state: "refused"; readonly reason: string }
  /**
   * Something is in the way, named in `inTheWay` (those of `look.holding`, the first 500), or a root
   * the look couldn't tell about. Nothing has changed.
   */
  | {
      readonly id: number;
      readonly state: "shown";
      readonly commit: string;
      readonly look: HoldsResult;
      readonly inTheWay: readonly Blocker[];
    }
  /** Nothing is in the way; what confirming lets go of is being counted. */
  | {
      readonly id: number;
      readonly state: "counting";
      readonly commit: string;
      readonly look: HoldsResult;
    }
  /**
   * Counted: `count.holding_total` kept tips, done pulls and made objects reach it, those named in
   * `count.holding` as `letsGo`. Waiting for an administrator to confirm.
   */
  | {
      readonly id: number;
      readonly state: "ready";
      readonly commit: string;
      readonly look: HoldsResult;
      readonly count: HoldsResult;
      readonly letsGo: readonly Holder[];
    }
  /** Confirmed: rounds are letting go of what holds it. */
  | {
      readonly id: number;
      readonly state: "confirmed";
      readonly commit: string;
      readonly confirmedBy: Repo.Actor | null;
      readonly rounds: number;
      readonly letGo: number;
    }
  /** A round found something in the way after all; what it let go of before stays let go. */
  | {
      readonly id: number;
      readonly state: "stopped";
      readonly commit: string;
      readonly reason: string;
      readonly letGo: number;
    }
  /**
   * Nothing that stays holds it: the hunks of review comments on commits that descend from it are
   * being cleared (clearing), then reclaim removes it (removing).
   * `commentsUnchecked`: comments whose commit couldn't be read to tell, so their hunks stay.
   */
  | {
      readonly id: number;
      readonly state: "clearing" | "removing";
      readonly commit: string;
      readonly letGo: number;
      readonly commentsCleared: number;
      readonly commentsUnchecked: number;
    }
  /**
   * Gone from this repository: once reclaim settled, the engine found it in none of its listed packs. Not wiped everywhere: a clone made earlier still has it, and a
   * fork that borrows a pack it was in keeps that pack, and serves it, until the fork lets go of it.
   */
  | {
      readonly id: number;
      readonly state: "gone";
      readonly commit: string;
      readonly letGo: number;
      readonly commentsCleared: number;
      readonly commentsUnchecked: number;
    };

/** POST /refs/kept/removals's body: the commit to remove, by its full id. */
interface RemovalAsk {
  readonly commit: string;
}

export type {
  Blocker,
  Holder,
  RemovalAsk as Ask,
  RemovalState as State,
};
