// The parity record: every check main makes on its request paths, and where the system makes the
// same one. Before the system replaces main, each authorization, rate limit or shed, size, count or
// storage-plan reserve, and guarding input validation on main is a row here, with main's file:line
// at MAIN and the system's equivalent on this tree, or the row says it's missing (platform-lead,
// 2026-12-15: a switch condition). The review's best finds were checks the port dropped silently;
// this record is how none is left.
//
// One file per area, each owned by its reviewer, inventoried from main's routes inward so the list
// is complete rather than a sample. An area is complete when its reviewer marks it inventoried and
// no row is missing. Until then GAPS (apps/web/src/lib/gaps.ts) holds `parity-<area>`, and
// apps/web/test/gaps.test.ts holds the two together: an incomplete area without its gap fails, and
// so does a complete area whose gap is still listed. GAPS is empty before the switch, so the
// switch can't pass while a row is missing.
import * as Authority from "./authority.ts";
import * as Backup from "./backup.ts";
import * as Engine from "./engine.ts";
import * as Git from "./git.ts";

/** The main every row's `main` location is read at. */
export const MAIN = "8bf53ed13";

/** What kind of check: who may, how often, how much, or what input is refused. */
export type Kind = "authorization" | "rate" | "size" | "reserve" | "validation";

/**
 * Where the system stands on main's check:
 * - same: the system makes the check, at `system`;
 * - different: it makes a check to the same end another way, at `system`, and `how` says how;
 * - declined: the system doesn't make it, by its owner's decision, and `how` gives the reason;
 * - missing: the system doesn't make it and should; `system` is null, and the row blocks the switch.
 */
export type Status = "same" | "different" | "declined" | "missing";

export interface Row {
  /** `<area letter>-<n>`, unique across the record: A-12 (authority), G-3 (git), E-7 (engine), B-4 (backup). */
  readonly id: string;
  readonly kind: Kind;
  /** main's check, `path:line` at MAIN. */
  readonly main: string;
  /** What main checks, in a sentence a reader can test the system against. */
  readonly check: string;
  /** The system's check, `path:line` on this tree; null when missing or declined. */
  readonly system: string | null;
  /**
   * Part of the text at or within three lines of `system`, so a citation that drifts as the code
   * changes fails the gate instead of passing: set exactly when `system` is. When the code moves,
   * move the line; when the check itself changes, check the row again and anchor it anew.
   */
  readonly anchor?: string;
  readonly status: Status;
  /** How the system differs, the owner's reason it's declined, or what's missing: "" when same. */
  readonly how: string;
  /** Who owns the system's side: the agent a missing row is sent to. */
  readonly owner: string;
  /** The review finding the row came from (A1, T4, W2, C1, …), if any. */
  readonly finding?: string;
}

export interface Area {
  /** The gap's suffix: GAPS holds `parity-<id>` until the area is complete. */
  readonly id: string;
  readonly reviewer: string;
  /** What main's routes the area covers, so what's outside every area shows. */
  readonly covers: string;
  /** True once the reviewer has walked every route in `covers`: the rows are the whole list. */
  readonly inventoried: boolean;
  readonly rows: readonly Row[];
}

export const AREAS: readonly Area[] = [
  Authority.area,
  Git.area,
  Engine.area,
  Backup.area,
];

/** Complete: inventoried, and no row missing. */
export function complete(area: Area): boolean {
  return area.inventoried && area.rows.every((r) => r.status !== "missing");
}

/** The gap an incomplete area holds open. */
export function gapOf(area: Area): string {
  return "parity-" + area.id;
}
