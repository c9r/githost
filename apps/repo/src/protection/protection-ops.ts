// Branch protection's writes: a rule put or removed for one pattern, in one transaction with its
// event and the work it causes. A rule is read live by can(), the push path and the merge gate, so
// those see it at once; what was computed under the old rule (open pulls' mergeability and code
// owners, auto-merge waiting on its checks, the merge queues' built groups) is redone by
// protection/changed, a page at a time, so no step grows with the repository's pulls or queues.
import * as ActsSql from "../acts/acts-sql.ts";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as AuditActs from "../audit/audit-acts.ts";
import type * as Events from "../events/events.ts";
import * as RecordEvent from "../events/record.ts";
import type * as Issues from "../issues/issues.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as MergeSql from "../merge/merge-sql.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueueSql from "../merge-queue/merge-queue-sql.ts";
import { matchesAny, normalizePattern } from "../repo/patterns.ts";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import type * as Protection from "./protection.ts";
import { MAX_RULES } from "./protection.ts";
import type * as ProtectionActor from "./protection-actor.ts";
import * as ProtectionSql from "./protection-sql.ts";

/** Open pulls looked at per protection/changed step. */
const PULLS_PAGE = 50;
/** Merge queues settled again per step: each is at most MergeQueueSql.MAX_ENTRIES entries. */
const BASES_PAGE = 5;

const fail = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};

/**
 * The rule's bypass teams by id: the owner org's team for each slug, in one Tenant call (only when
 * the rule names teams). A slug the owner has no team for is 422, as is any team on a repository
 * no organization owns.
 */
async function resolveTeams(
  access: Repo.ContextAccess,
  slugs: readonly string[],
): Promise<Protection.BypassTeam[]> {
  if (slugs.length === 0) return [];
  const { context } = access;
  const found = await context.ports.tenant.teamIds(
    context.entity.ownerId,
    slugs,
  );
  const ids = new Map(found.map((t) => [t.slug.toLowerCase(), t.teamId]));
  const missing = slugs.filter((s) => !ids.has(s));
  if (missing.length > 0)
    fail(
      422,
      "validation",
      "bypassTeams: this repository's owner has no team " +
        missing.map((s) => '"' + s + '"').join(", "),
    );
  return slugs.map((slug) => ({ id: ids.get(slug) ?? 0, slug }));
}

/** Queue protection/changed's first step for `pattern`. Call inside the write's transaction. */
function changed(
  access: Repo.ContextAccess,
  pattern: string,
  now: number,
): void {
  const message: ProtectionActor.ChangedMessage = {
    type: "protection/changed",
    pattern: normalizePattern(pattern),
    pulls: 0,
    bases: "",
  };
  QueueSql.enqueue(access.context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/** A rule's settings for its event. Not who may bypass it: the log is no place for that list. */
function settingsOf(r: Protection.Rule): Events.Json {
  return {
    reviews: r.reviews === null ? null : { ...r.reviews },
    checks:
      r.checks === null
        ? null
        : {
            strict: r.checks.strict,
            contexts: [...r.checks.contexts],
            runner: [...r.checks.runner],
          },
    enforceAdmins: r.enforceAdmins,
    linearHistory: r.linearHistory,
    forcePushes: r.forcePushes,
    deletions: r.deletions,
    lock: r.lock,
    conversationResolution: r.conversationResolution,
    mergeQueue: r.mergeQueue !== null,
    blockCreations: r.blockCreations,
  };
}

const idOf = (access: Repo.ContextAccess, pattern: string): number =>
  ProtectionSql.idOf(access.context.sql, pattern) ??
  fail(500, "internal", "the rule for " + pattern + " has no row");

function record(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  type: "protection.created" | "protection.edited" | "protection.deleted",
  pattern: string,
  rule: { readonly id: number; readonly is: Protection.Rule },
  was: Protection.Rule | null,
  now: number,
): void {
  RecordEvent.event(
    access.context,
    {
      type,
      actor: acting.actor,
      subject: { kind: "protection", id: normalizePattern(pattern) },
      payload: {
        pattern: normalizePattern(pattern),
        id: rule.id,
        rule: settingsOf(rule.is),
        ...(was === null ? {} : { was: settingsOf(was) }),
      },
    },
    now,
    { act: ActsSql.put(access.context.sql, acting.act) },
  );
}

/**
 * PUT /protection/:pattern: write `pattern`'s rule, protecting it if it wasn't (at most MAX_RULES
 * patterns). At most 1 subrequest, the Tenant's team lookup when the rule names teams.
 */
async function putRule(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  pattern: string,
  write: Protection.RuleWrite,
  now: number,
): Promise<Protection.Val> {
  const bypassTeams = await resolveTeams(access, write.bypassTeams);
  const rule: Omit<Protection.Rule, "blockCreations"> = {
    reviews: write.reviews,
    checks: write.checks,
    enforceAdmins: write.enforceAdmins,
    linearHistory: write.linearHistory,
    forcePushes: write.forcePushes,
    deletions: write.deletions,
    lock: write.lock,
    conversationResolution: write.conversationResolution,
    bypass: write.bypass,
    bypassTeams,
    mergeQueue: write.mergeQueue,
  };
  const { context } = access;
  return AuditActs.byCaller(access, { now }, () => {
    const { sql } = context;
    const had = ProtectionSql.select(sql, pattern);
    // Moved from another pattern: that one's row goes, and this one takes its number.
    const moved =
      write.from === undefined ||
      normalizePattern(write.from) === normalizePattern(pattern)
        ? undefined
        : (ProtectionSql.select(sql, write.from) ??
          fail(
            404,
            "not-found",
            normalizePattern(write.from) + " isn't protected",
          ));
    if (moved !== undefined && had !== undefined)
      fail(
        422,
        "validation",
        normalizePattern(pattern) + " has a rule already: change that one",
      );
    if (moved !== undefined) {
      const gone = { id: idOf(access, moved.pattern), is: moved.rule };
      ProtectionSql.remove(sql, moved.pattern);
      record(
        access,
        acting,
        "protection.deleted",
        moved.pattern,
        gone,
        null,
        now,
      );
      changed(access, moved.pattern, now);
    } else if (had === undefined && ProtectionSql.count(sql) >= MAX_RULES)
      fail(
        422,
        "validation",
        "at most " + String(MAX_RULES) + " protected patterns",
      );
    // A writer who doesn't name it (a tool from before it, or GitHub's defaults) never loosens a rule,
    // nor one moved to another pattern.
    const blockCreations =
      write.blockCreations ?? (had ?? moved)?.rule.blockCreations ?? false;
    const whole: Protection.Rule = { ...rule, blockCreations };
    ProtectionSql.put(
      sql,
      pattern,
      whole,
      acting.actor.accountId,
      now,
      moved?.number,
    );
    record(
      access,
      acting,
      had === undefined ? "protection.created" : "protection.edited",
      pattern,
      { id: idOf(access, pattern), is: whole },
      had?.rule ?? null,
      now,
    );
    changed(access, pattern, now);
    return (
      ProtectionSql.select(sql, pattern) ??
      fail(500, "internal", "the rule for " + pattern + " wasn't written")
    );
  });
}

/** DELETE /protection/:pattern: unprotect `pattern`. 404 when it isn't protected. */
function removeRule(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  pattern: string,
  now: number,
): void {
  const { context } = access;
  AuditActs.byCaller(access, { now }, () => {
    const { sql } = context;
    const had =
      ProtectionSql.select(sql, pattern) ??
      fail(404, "not-found", normalizePattern(pattern) + " isn't protected");
    const rule = { id: idOf(access, pattern), is: had.rule };
    ProtectionSql.remove(sql, pattern);
    record(access, acting, "protection.deleted", pattern, rule, null, now);
    changed(access, pattern, now);
  });
}

/**
 * One protection/changed step. First the open pulls, PULLS_PAGE at a time: each into a base the
 * pattern matches is computed again (its code owners and checks are the rule's), which reconsiders
 * its auto-merge. Then the merge queues, BASES_PAGE bases at a time: each the pattern matches is
 * settled again on the rule as it now stands, and a queue the rule dropped is cleared by its tick.
 */
function changedStep(
  access: Repo.ContextAccess,
  message: ProtectionActor.ChangedMessage,
  now: number,
): void {
  const { context } = access;
  const pattern = [message.pattern];
  context.storage.transactionSync(() => {
    const { sql } = context;
    if (message.pulls !== null) {
      const page = MergeSql.selectOpenAfter(sql, message.pulls, PULLS_PAGE);
      for (const open of page)
        if (matchesAny(normalizePattern(open.baseRef), pattern))
          MergeOps.requestCompute(access, open.number, now);
      const last = page.at(-1);
      next(
        access,
        message,
        page.length === PULLS_PAGE && last !== undefined
          ? { pulls: last.number, bases: "" }
          : { pulls: null, bases: "" },
      );
      return;
    }
    const bases = MergeQueueSql.selectBasesAfter(
      sql,
      message.bases,
      BASES_PAGE,
    );
    for (const base of bases)
      if (matchesAny(normalizePattern(base), pattern))
        MergeQueueOps.ruleChanged(access, base, now);
    const last = bases.at(-1);
    if (bases.length === BASES_PAGE && last !== undefined)
      next(access, message, { pulls: null, bases: last });
  });
}

function next(
  access: Repo.ContextAccess,
  message: ProtectionActor.ChangedMessage,
  cursor: ProtectionActor.Cursor,
): void {
  const step: ProtectionActor.ChangedMessage = {
    type: "protection/changed",
    pattern: message.pattern,
    pulls: cursor.pulls,
    bases: cursor.bases,
  };
  QueueSql.enqueue(access.context.sql, step, {
    priority: Queue.PRIORITY_BACKGROUND,
  });
}

export { putRule, removeRule, changedStep, PULLS_PAGE, BASES_PAGE };
