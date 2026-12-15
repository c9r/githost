// The decisions aspect's feed to Home (the record's file decisions are record-feed.ts): each open
// decision, as a card in its holder's Inbox, so Home lists the decisions asked of you across
// repositories in one read. A decision has one holder at a time, so every move is O(1): the write
// that moved it (DecisionsOps' `said`, in its transaction) withdraws it from whoever held it when
// they no longer do (decided, withdrawn, handed on) and tells whoever holds it now, at most two
// puts on the replication outbox, which delivers each Inbox's stream in order. Local SQL only.
// Closing an issue or pull withdraws its decisions through `said` (DecisionsOps.withdraw), so their
// cards leave; a route that deletes or transfers one (none yet) must withdraw them the same way.
import type * as Inbox from "../inbox/inbox.ts";
import * as Notify from "../notify/notify.ts";
import type * as Repo from "../repo/repo.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as DecisionsSql from "./decisions-sql.ts";
import type * as Decisions from "./decisions.ts";

/** Characters a card's text keeps. */
const TEXT = 300;

/** Where the decision is decided: the pull request, the issue, or the run. */
type SubjectKind = "pull" | "issue" | "run";

/** A held decision's card, as an Inbox keeps it (Inbox.DecisionEntry.card) and Home shows it. */
interface HeldCard {
  readonly kind: "review" | "merge" | "ask" | "run";
  readonly title: string;
  readonly question: string | null;
  readonly subject: { readonly kind: SubjectKind; readonly number: number };
  /** Who asked, by id: Home names them (the record keeps no names for an id). */
  readonly askedBy: { readonly accountId: number; readonly name: null };
  /** Who handed it to its holder, or null when it was asked of them. */
  readonly handedBy: number | null;
  readonly updatedAt: number;
}

const KIND: Record<Decisions.Kind, HeldCard["kind"]> = {
  review: "review",
  merge: "merge",
  ask: "ask",
  run_approval: "run",
};

const clip = (s: string): string => (s.length > TEXT ? s.slice(0, TEXT) : s);

function cardOf(d: Decisions.Val, subject: SubjectKind): HeldCard {
  return {
    kind: KIND[d.kind],
    title: clip(d.title),
    question: d.question === null ? null : clip(d.question),
    subject: { kind: subject, number: d.subject },
    askedBy: { accountId: d.askedBy.accountId, name: null },
    handedBy: d.chain.at(-1)?.from ?? null,
    updatedAt: d.updatedAt,
  };
}

/** The card's fields without its time: a move that changes only the time tells no one. */
function keyOf(card: string): string {
  const { updatedAt: _, ...rest } = fieldsOf(card);
  return JSON.stringify(rest);
}

function fieldsOf(card: string): Record<string, unknown> {
  const v: unknown = JSON.parse(card);
  const out: Record<string, unknown> = {};
  if (typeof v === "object" && v !== null && !Array.isArray(v))
    for (const [k, x] of Object.entries(v)) out[k] = x;
  return out;
}

/** The Inbox key of decision `id`: stable, apart from the record's file paths. */
const pathOf = (id: number): string => "decision/" + String(id);

/**
 * Decision `d` moved (as it is now, after the write): its holder's Inbox follows, in the caller's
 * transaction. ≤ 2 outbox puts; none when nothing a card shows changed.
 */
function moved(
  context: Pick<Repo.Context, "sql">,
  d: Decisions.Val,
  subject: SubjectKind,
  now: number,
): void {
  const { sql } = context;
  const told = DecisionsSql.selectFeedTold(sql, d.id);
  const holder = d.state === "open" ? d.holder : null;
  const card = holder === null ? null : JSON.stringify(cardOf(d, subject));
  const same =
    told !== undefined &&
    told.holder === holder &&
    (card === null || (told.card !== null && keyOf(told.card) === keyOf(card)));
  if (same || (told === undefined && holder === null)) return;
  const repo = RepoSql.select(sql);
  if (repo === undefined) return;
  const outbox = ReplicationOps.inboxOutbox(context, repo, now);
  let v = Math.max(now, (told?.v ?? 0) + 1);
  const put = (
    accountId: number,
    open: boolean,
    fields: Record<string, unknown>,
  ) => {
    const decision: Inbox.DecisionEntry = {
      repoId: repo.repoId,
      path: pathOf(d.id),
      v,
      open,
      askedAt: d.createdAt,
      card: fields,
    };
    outbox.put(Notify.inboxDest(accountId), {
      type: "inbox/decision",
      at: now,
      decision,
    });
  };
  if (
    told !== undefined &&
    told.holder !== null &&
    told.holder !== holder &&
    told.card !== null
  ) {
    put(told.holder, false, fieldsOf(told.card));
    v += 1;
  }
  if (holder !== null && card !== null) put(holder, true, fieldsOf(card));
  DecisionsSql.putFeedTold(sql, d.id, { holder, card, v });
}

export type { HeldCard, SubjectKind };
export { moved, pathOf };
