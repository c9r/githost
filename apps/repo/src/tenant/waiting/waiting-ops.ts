// What an agent is waiting on, from what this Tenant, its home, holds: its open pull requests, whom it
// mentioned, and whom it wrote to. Facts only, each read by an index and bounded, since the plugin asks
// at every turn's end (at most 30 rows). What happens in another owner's repositories isn't here.
import { isAgentId } from "@githost/directory/read";
import type * as Ingest from "../ingest/ingest.ts";
import * as StatusAroundOps from "../status/status-around-ops.ts";
import type * as Tenant from "../tenant.ts";
import type * as Waiting from "./waiting.ts";
import * as WaitingSql from "./waiting-sql.ts";

/** How long an unanswered mention or message counts: past a day, waiting is unlikely to bring it. */
const ASKED_MS = 24 * 3600_000;
/** The newest open pull requests and messages looked at. */
const MAX_PULLS = 5;
const MAX_MESSAGES = 8;
/** The unanswered mentions read: enough to say whether an agent is among those asked. */
const MAX_ASKED = 8;

/** What someone writes on an issue or pull request. */
const WRITES: ReadonlySet<string> = new Set([
  "issues.opened",
  "issues.comment_created",
  "pulls.opened",
  "pulls.review_submitted",
  "pulls.review_comment_created",
]);

/** The issue or pull request an event was written on; undefined when it isn't on one. */
function numberOf(e: Ingest.FeedEvent): number | undefined {
  const number =
    e.subject?.kind === "issue" || e.subject?.kind === "pull"
      ? Number(e.subject.id)
      : (e.payload["issue"] ?? e.payload["pull"]);
  return typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0
    ? number
    : undefined;
}

/**
 * A write of this aspect's, beside someone else's: in a savepoint of its own, so when it fails it's
 * undone and logged alone. These rows only save an agent a turn it didn't need; the feed entry, the
 * review index, the repository's removal and the retention they go with must never be lost with them.
 */
function aside<T>(context: Tenant.Context, failed: T, write: () => T): T {
  try {
    return context.storage.transactionSync(write);
  } catch (error) {
    console.error("waiting: a write failed, and was left out", error);
    return failed;
  }
}

/** A feed event: who wrote has answered whoever mentioned them there, and an agent's mentions ask. */
function wrote(context: Tenant.Context, e: Ingest.FeedEvent): void {
  const number = numberOf(e);
  if (!WRITES.has(e.kind) || e.actorId === null || number === undefined) return;
  const { actorId, repoId } = e;
  const asked = e.involved.filter((id) => id !== actorId);
  aside(context, undefined, () => {
    WaitingSql.answered(context.sql, repoId, number, actorId);
    if (isAgentId(actorId) && asked.length > 0)
      WaitingSql.ask(context.sql, actorId, { repoId, number }, asked, e.at);
  });
}

/** An issue or pull request closed or gone, or (null) its whole repository: nobody is waited for there. */
function closed(
  context: Tenant.Context,
  repoId: number,
  number: number | null,
): void {
  aside(context, undefined, () => {
    WaitingSql.drop(context.sql, repoId, number);
  });
}

/** Retention's page of mentions too old to count. */
const prune = (context: Tenant.Context, now: number, limit: number): number =>
  aside(context, 0, () => WaitingSql.prune(context.sql, now - ASKED_MS, limit));

/** `GET /waiting`: what the agent acting waits on. */
function waiting(access: Tenant.ContextAccess, now: number): Waiting.Waiting {
  const { sql } = access.context;
  const { id } = StatusAroundOps.requireSelf(access);
  const since = now - ASKED_MS;
  const facts = [
    ...WaitingSql.selectOpenPulls(sql, id, MAX_PULLS).flatMap(pending),
    ...spoken(WaitingSql.selectSpoken(sql, id, since, MAX_MESSAGES)),
  ];
  for (const asked of WaitingSql.selectAsked(sql, id, since, MAX_ASKED))
    facts.push({ on: "mention", person: !isAgentId(asked) });
  // One of each kind, and people's alone only if every one of that kind is.
  const byKind = new Map<Waiting.On, boolean>();
  for (const f of facts)
    byKind.set(f.on, f.person && (byKind.get(f.on) ?? true));
  return { waiting: [...byKind].map(([on, person]) => ({ on, person })) };
}

/** What's pending on one open pull request of the agent's. */
function pending(
  pull: ReturnType<typeof WaitingSql.selectOpenPulls>[number],
): Waiting.Fact[] {
  const facts: Waiting.Fact[] = [];
  const reviewers = reviewersOf(pull.waitingOn);
  if (reviewers.length > 0)
    facts.push({
      on: "review",
      person: !reviewers.some(isAgentId),
    });
  if (pull.checks === "pending") facts.push({ on: "check", person: false });
  // A failed entry is the agent's to look at.
  if (pull.queue !== null && pull.queue !== "failed")
    facts.push({ on: "merge", person: false });
  return facts;
}

/** The reviewers whose move it is; none when it's anyone else's. */
function reviewersOf(stored: string): number[] {
  const on: unknown = JSON.parse(stored);
  if (typeof on !== "object" || on === null) return [];
  const accounts: unknown = Reflect.get(on, "accounts");
  return Reflect.get(on, "kind") === "reviewers" && Array.isArray(accounts)
    ? accounts.filter((a): a is number => typeof a === "number")
    : [];
}

/** The conversations where the agent had the last word: newest first, so each one's first row says. */
function spoken(
  rows: ReturnType<typeof WaitingSql.selectSpoken>,
): Waiting.Fact[] {
  const last = new Map<number, string>();
  for (const r of rows)
    if (!last.has(r.otherId)) last.set(r.otherId, r.direction);
  return [...last].flatMap(([other, direction]) =>
    direction === "sent"
      ? [{ on: "message" as const, person: !isAgentId(other) }]
      : [],
  );
}

export { closed, prune, waiting, wrote };
