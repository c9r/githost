/**
 * Ready for you, in the same words wherever it's said: /agents' list and Notifications' first
 * section name the same things with the same verb and offer the same button, so a person who reads
 * one has read the other. Each verb follows its sender's name and comes before the item's title
 * ("builder-7 requested your review on Fix sign-in #12"); each button says what pressing it does.
 */

/** What can be ready for you from someone, by what they did. */
export type ReadyKind =
  | "review"
  | "merge"
  | "decision"
  | "mention"
  | "team_mention"
  | "assign";

/** The verb after the sender's name, before the item's title. */
export const READY_WORDS: Readonly<Record<ReadyKind, string>> = {
  review: "requested your review on",
  merge: "has this ready to merge:",
  decision: "asked a question on",
  mention: "mentioned you on",
  team_mention: "mentioned your team on",
  assign: "assigned you to",
};

/** The button: Review opens the changes, Reply answers the question; the rest open the item. */
export function readyAct(
  kind: ReadyKind,
  number: number | string | null,
): string {
  if (kind === "review") return "Review";
  if (kind === "decision") return "Reply";
  return number === null ? "Open" : `Open #${String(number)}`;
}

/**
 * A notification's reason as what's ready for you from its sender; undefined for one that isn't
 * something a sender asked of you (a failure, a message, a build), which says itself otherwise.
 */
export function readyKindOf(reason: string): ReadyKind | undefined {
  switch (reason) {
    case "review_requested":
      return "review";
    case "mention":
      return "mention";
    case "team_mention":
      return "team_mention";
    case "assign":
      return "assign";
    default:
      return undefined;
  }
}
