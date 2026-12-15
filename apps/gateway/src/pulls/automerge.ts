// Auto-merge (docs/api/pulls.md "Auto-merge"): "merge when green", said once. A pull request keeps who
// enabled it and how (`reviews.auto_merge`); whenever something that can clear a blocker
// happens (a review, a push, a check or status at the head, a resolved thread, a rule change, its
// base moving), `autoMergeDue` runs the gate (pulls/gate.ts) for the enabler inside the Repo DO,
// and if nothing blocks, puts one `collab.auto_merge` event in the outbox. The collab queue's
// consumer (pulls/consumer.ts) then merges as the enabler, with the merge the merge route uses
// (pulls/merge.ts), and the Repo DO checks the gate again inside the transaction that moves the
// base. No subrequests here: everything is the DO's own tables.
import type { SqlStorage } from "@cloudflare/workers-types";
import { mergeDecisionHolds } from "../repo/decisions";
import type { Actor } from "../repo";
import { actorOf, emit as emitRaw, type EventActor } from "../events/emit";
import {
  type ActingFor,
  actingFor,
  mustIssue,
  record,
  refuse,
  timeline,
} from "../issues/store";
import type { Kind } from "../directory/directory";
import { ZERO_ID } from "../wire";
import { readMeta } from "../repo/access";
import { gate } from "./gate";
import { emitActorStep } from "./mergeable";
import { dequeue, enqueueDue, queueOf } from "./queue";
import type { MergeMethod, PullDb } from "./store";

export interface AutoMerge {
  by: string;
  byKind: Kind;
  /** The enabler's account id (stable; a login can be re-registered): null for the site admin. */
  id: number | null;
  /** The enabler was a repository admin when they enabled it (admins may skip some blockers). */
  admin: boolean;
  /**
   * The enabler's teams in the owner org (ids) when they enabled it, for bypass teams in the
   * DO's own checks; the merge itself reads them fresh (pulls/consumer.ts). Absent on older rows.
   */
  teams?: string[] | undefined;
  method: "merge" | "squash" | "rebase";
  title: string | null;
  message: string | null;
  at: number;
  /**
   * Enabled by approving a merge decision (repo.ts sets these with json_set): the decision's id,
   * and who delegated it, in order. Absent otherwise.
   */
  decision?: number | undefined;
  delegatedBy?: { login: string; kind: Kind }[] | undefined;
  /** A Bot enabler's owner and chain, so the merge it makes later is credited to them too. */
  for?: ActingFor | undefined;
}

/** Pull requests looked at per trigger that covers several (a rule change, a base move). */
export const AUTO_MERGE_SCAN = 20;

/** Pull request `n`'s auto-merge, or undefined when it's off (or there's no such pull request). */
export function autoMergeOf(sql: SqlStorage, n: number): AutoMerge | undefined {
  const a =
    sql
      .exec<{ a: string | null }>(
        "SELECT auto_merge AS a FROM reviews WHERE id = ?",
        n,
      )
      .toArray()[0]?.a ?? null;
  return a === null ? undefined : (JSON.parse(a) as AutoMerge);
}

/** Enable (or re-enable, replacing the enabler and method). Then it's due if nothing blocks. */
export function enableAutoMerge(
  db: PullDb,
  a: Actor,
  n: number,
  o: {
    method: AutoMerge["method"];
    title: string | null;
    message: string | null;
    admin: boolean;
    teams: string[];
    id: number | null;
  },
  now: number,
): AutoMerge {
  const issue = mustIssue(db.sql, n);
  const r = db.sql
    .exec<{ state: string; draft: number }>(
      "SELECT state, draft FROM reviews WHERE id = ?",
      n,
    )
    .toArray()[0];
  if (issue.pull !== 1 || r === undefined)
    return refuse(404, "pull request not found");
  if (r.state === "merged") refuse(422, "Pull request is already merged");
  if (issue.state === "closed") refuse(422, "Pull request is closed");
  if (r.draft !== 0)
    refuse(
      422,
      "Pull request is in draft state: mark it ready for review first",
    );
  const am: AutoMerge = {
    by: a.name,
    byKind: a.kind,
    id: o.id,
    admin: o.admin,
    teams: o.teams,
    method: o.method,
    title: o.title,
    message: o.message,
    at: now,
    for: actingFor(a),
  };
  db.sql.exec(
    "UPDATE reviews SET auto_merge = ?, auto_merge_due = NULL, dirty = dirty + 1 WHERE id = ?",
    JSON.stringify(am),
    n,
  );
  record(
    db,
    a,
    issue,
    "pull_request",
    "auto_merge_enabled",
    { auto_merge: { merge_method: o.method } },
    now,
    { timeline: false },
  );
  timeline(db, a, n, "auto_merge_enabled", { merge_method: o.method }, now);
  autoMergeDue(db.sql, n, now);
  return am;
}

/** Disable, saying why; nothing if it wasn't on. `a`: who disabled it (or whose act did). */
export function disableAutoMerge(
  db: PullDb,
  a: Actor,
  n: number,
  reason: string,
  now: number,
  extra: Record<string, unknown> = {},
): boolean {
  if (autoMergeOf(db.sql, n) === undefined) return false;
  db.sql.exec(
    "UPDATE reviews SET auto_merge = NULL, auto_merge_due = NULL, dirty = dirty + 1 WHERE id = ?",
    n,
  );
  record(
    db,
    a,
    mustIssue(db.sql, n),
    "pull_request",
    "auto_merge_disabled",
    { reason, ...extra },
    now,
    { timeline: false },
  );
  timeline(db, a, n, "auto_merge_disabled", { reason, ...extra }, now);
  // On a queue base, auto-merge is how it entered: turning it off takes it out (gh pr merge --disable-auto).
  dequeue(db, a, n, "MANUAL", now, reason);
  return true;
}

/**
 * Is pull request `n` ready to auto-merge? If its auto-merge is on, the gate shows nothing
 * blocking the enabler, and it hasn't been queued for this (head, base tip) yet: queue one
 * `collab.auto_merge`. Safe to call from any write path (CI's transactions included): it only
 * reads and, at most, writes one row and one event. Never throws.
 */
export function autoMergeDue(sql: SqlStorage, n: number, now: number): boolean {
  try {
    const r = sql
      .exec<{
        auto: string | null;
        due: string | null;
        head: string;
        target: string;
        state: string;
        draft: number;
      }>(
        "SELECT auto_merge AS auto, auto_merge_due AS due, head, target, state, draft FROM reviews WHERE id = ?",
        n,
      )
      .toArray()[0];
    if (
      r === undefined ||
      r.auto === null ||
      r.state === "merged" ||
      r.state === "closed" ||
      r.draft !== 0
    )
      return false;
    const am = JSON.parse(r.auto) as AutoMerge;
    // Enabled by approving a merge decision: only while that decision holds for this head (canDecide).
    if (
      am.decision !== undefined &&
      !mergeDecisionHolds(sql, am.decision, r.head)
    )
      return false;
    const tip =
      sql
        .exec<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", r.target)
        .toArray()[0]?.oid ?? null;
    const token = `${r.head}:${tip ?? ZERO_ID}`;
    if (r.due === token) return false;
    // A merge queue on the base: "merge when ready" means enter the queue when ready (gh pr merge
    // --auto on a queue base). One `enqueue` step, which the collab consumer applies.
    if (queueOf(sql, r.target) !== undefined)
      return enqueueDue(sql, n, am, r.head, r.target, token, now);
    const g = gate(
      sql,
      n,
      { name: am.by, admin: am.admin, teams: am.teams ?? [] },
      tip,
    );
    if (g === undefined || g.blockers.length > 0) return false;
    sql.exec("UPDATE reviews SET auto_merge_due = ? WHERE id = ?", token, n);
    emitRaw(sql, {
      type: "collab.auto_merge",
      action: null,
      actor: actorOf(am.by, am.byKind),
      payload: {
        number: n,
        head: r.head,
        tip: tip ?? ZERO_ID,
        id: am.id ?? null,
      },
      at: now,
    });
    return true;
  } catch (e) {
    console.error(`pulls: autoMergeDue #${n}: ${(e as Error).message}`);
    return false;
  }
}

/**
 * The same for pull requests with auto-merge on that a change touches: AUTO_MERGE_SCAN of them
 * numbered above `after`, and, past them, one `collab.mergeable` `auto` step as `actor` for the
 * rest (pulls/mergeable.ts), so every one is reconsidered, a page an invocation.
 */
export function autoMergeDueWhere(
  sql: SqlStorage,
  where: "all" | { target: string } | { head: string },
  now: number,
  actor: EventActor,
  after = 0,
): void {
  try {
    const [w, args]: [string, unknown[]] =
      where === "all"
        ? ["", []]
        : "target" in where
          ? ["AND target = ?", [where.target]]
          : ["AND head = ?", [where.head]];
    const ids = sql
      .exec<{ id: number }>(
        `SELECT id FROM reviews WHERE auto_merge IS NOT NULL AND state NOT IN ('merged', 'closed') AND id > ? ${w} ORDER BY id LIMIT ?`,
        after,
        ...args,
        AUTO_MERGE_SCAN + 1,
      )
      .toArray()
      .map((r) => r.id);
    const page = ids.slice(0, AUTO_MERGE_SCAN);
    for (const id of page) autoMergeDue(sql, id, now);
    const last = page.at(-1);
    if (ids.length > AUTO_MERGE_SCAN && last !== undefined)
      emitActorStep(sql, actor, { op: "auto", where, after: last }, now);
  } catch {
    // no pull tables yet
  }
}

/** GitHub's `auto_merge` object on a pull request. */
export function autoMergeJson(
  am: AutoMerge | null,
  user: (
    login: string,
    kind: Kind,
    kept: {
      id: number | null;
      owner: string | null;
      ownerType: "User" | "Bot" | "Organization" | null;
    },
  ) => unknown,
) {
  if (am === null) return null;
  const none = { id: null, owner: null, ownerType: null };
  return {
    // The enabler, with a Bot's owner as kept when it was enabled.
    enabled_by: user(am.by, am.byKind, {
      id: am.id,
      owner: am.for?.owner ?? null,
      ownerType: am.for?.ownerType ?? null,
    }),
    merge_method: am.method,
    commit_title: am.title,
    commit_message: am.message,
    // githost (delegation): enabled by approving a merge decision, delegated by these.
    ...(am.decision !== undefined
      ? {
          decision: am.decision,
          delegated_by: (am.delegatedBy ?? []).map((x) =>
            user(x.login, x.kind, none),
          ),
        }
      : {}),
  };
}

export type { MergeMethod };

/**
 * Can `login`, who just pushed a pull request's head, merge into its base? From the DO's own
 * access table only, so it says no only when it knows: a direct collaborator below write, or
 * nobody at all on a user-owned repository without team grants. Where org membership or a
 * team grant could give write (which the DO doesn't see), it says yes; the merge itself still
 * re-authorizes whoever enabled auto-merge.
 */
export function pusherMayMerge(sql: SqlStorage, login: string): boolean {
  try {
    if (login === "admin") return true;
    const m = readMeta(sql);
    if (m === undefined || m.owner.toLowerCase() === login.toLowerCase())
      return true;
    const c = sql
      .exec<{ role: string }>(
        "SELECT role FROM collaborators WHERE login_lc = ?",
        login.toLowerCase(),
      )
      .toArray()[0];
    if (c !== undefined && ["write", "maintain", "admin"].includes(c.role))
      return true;
    const teams = sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM team_grants WHERE team_id IS NOT NULL",
      )
      .one().n;
    if (m.ownerType === "Organization" || teams > 0) return true;
    return false;
  } catch {
    return true;
  }
}
