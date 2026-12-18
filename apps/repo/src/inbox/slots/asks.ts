// What's asked of a person, read off their slot's facets: someone meant it for them, and it still stands.
// A review request stands until they review or it's withdrawn, an assignment until it's removed, a key
// until it's given or declined, and a mention until they've read it or answered. Closing the issue or
// pull request ends them all, and reopening it brings back what nobody undid. Pure: slots-ops.ts calls it
// wherever it writes the facets, so an ask moves in the same row write.
import { askedOf, parseText } from "../inbox-json.ts";
import type * as Inbox from "../inbox.ts";
import type { Held } from "./slots-sql.ts";

/** A slot's ask as its columns hold it. */
interface SlotAsk {
  readonly kind: Inbox.AskKind | null;
  readonly card: Inbox.Asked | null;
}

const value = (h: Held, k: string): string | undefined => h[k]?.[0];

/** What the facets ask of their person now, the most pressing first; null when nothing. */
function kindOf(
  type: Inbox.SubjectType,
  seen: Held,
  now: Held,
  /** Asks no newer than this were put away (Done). */
  done: number,
): Inbox.AskKind | null {
  const state = value(now, "state");
  if (state === "closed" || state === "merged") return null;
  const since = (k: string): boolean => (now[k]?.[1] ?? 0) > done;
  if (value(now, "review") === "1" && since("review")) return "review";
  if (type === "KeyAsk") {
    // An ask sent before it had a facet of its own stands until it's read.
    const ask = value(now, "ask");
    return (ask === undefined ? unseen(seen, now, "event") : ask === "1") &&
      since(ask === undefined ? "event" : "ask")
      ? "key"
      : null;
  }
  if (value(now, "assigned") === "1" && since("assigned")) return "assigned";
  return unseen(seen, now, "mention") && since("mention") ? "mention" : null;
}

const unseen = (seen: Held, now: Held, k: string): boolean =>
  value(now, k) !== undefined && value(seen, k) !== value(now, k);

/**
 * The ask after a delivery or a look wrote the facets. `asked` is what it says of one: a new ask's words
 * replace the card, and an edit only a card that quotes the edited text.
 */
function next(
  before: SlotAsk,
  kind: Inbox.AskKind | null,
  d: Pick<Inbox.Delivery, "asked" | "actor" | "state">,
): SlotAsk {
  if (kind === null) return { kind, card: null };
  const asked = d.asked ?? null;
  if (asked !== null && (!asked.edited || before.card?.from === asked.from))
    return {
      kind,
      card: {
        ...asked,
        edited: false,
        by: asked.edited ? (before.card?.by ?? null) : asked.by,
      },
    };
  const card = before.kind === null ? null : before.card;
  return {
    kind,
    card: card ?? {
      from: "",
      by: d.actor?.accountId ?? null,
      words: "",
      more: false,
      issue: null,
      edited: false,
    },
  };
}

const KINDS: readonly Inbox.AskKind[] = [
  "review",
  "key",
  "assigned",
  "mention",
];

const kindIn = (v: unknown): Inbox.AskKind | null =>
  KINDS.find((k) => k === v) ?? null;

const cardIn = (text: string | null): Inbox.Asked | null =>
  text === null ? null : (askedOf(parseText(text)) ?? null);

export type { SlotAsk };
/** Whether `asked` takes back the comment the ask is in: a mention in it was never made. */
const takenBack = (before: SlotAsk, asked: Inbox.Asked | null): boolean =>
  before.kind === "mention" &&
  asked !== null &&
  asked.edited &&
  asked.words === "" &&
  asked.from !== "body" &&
  asked.from === before.card?.from;

export { cardIn, kindIn, kindOf, next, takenBack };
