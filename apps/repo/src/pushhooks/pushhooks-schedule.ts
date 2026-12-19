// register.ts's `schedule` hooks (docs/using/mods.md, "On a schedule"; program#361): a hook that runs
// because it's time, not because something happened, as whoever landed register.ts.
//
// Planned when a registration is written (`plan`, in that write's transaction, from register()): one
// row a schedule hook, with when it's next due, and one `pushhooks/tick` waiting in this object's own
// actor queue for the earliest. Its alarm is the queue's.
//
// `pushhooks/tick`: local SQL only, no subrequest. Takes every hook due by now, moves each to its next
// due time after now (a late run isn't followed by the ones it missed), queues one `pushhooks/schedule`
// for them, and waits again for the earliest.
// `pushhooks/schedule`: one run of the hooks due together: whether whoever landed register.ts can
// still push here (1), the names (1) and the leaf's /event (1).
// Each hook's run is recorded once however often it runs; what it asked for is queued with it, as an
// event's is (pushhooks-effects.ts, pushhooks-start.ts), and costs what an event's does there.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import { simpleUser } from "@githost/github-shapes/users";
import { orgListShape } from "@githost/github-shapes/orgs";
import { repositoryObject } from "@githost/github-shapes/webhooks";
import {
  nextDue,
  type RegisteredHook,
  type Registration,
  type Run,
  type RunCause,
  type Schedule,
} from "@githost/hooks/types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Repo from "../repo/repo.ts";
import { withNames } from "../webhooks/webhooks-body.ts";
import type { CheckedReaction } from "./pushhooks-check.ts";
import { modOf } from "./pushhooks-about.ts";
import type * as PushHooksEffects from "./pushhooks-effects.ts";
import {
  againAt,
  messageOf,
  nothing,
  react,
  TRIES,
} from "./pushhooks-events.ts";
import * as PushHooksLanding from "./pushhooks-landing.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import * as PushHooksStart from "./pushhooks-start.ts";
import type { Landing, Scheduled } from "./pushhooks.ts";

interface TickMessage {
  readonly type: "pushhooks/tick";
}

interface ScheduleMessage {
  readonly type: "pushhooks/schedule";
  /** The register.ts they're registered by: another registered since has its own plan. */
  readonly bundle: string;
  /** The hooks due, by name, each with the time it was due. */
  readonly due: readonly { readonly hook: string; readonly at: number }[];
  readonly attempt: number;
}

const TICK: TickMessage = { type: "pushhooks/tick" };

/** One schedule hook's row. */
interface Planned {
  readonly hook: string;
  readonly every: Schedule["every"];
  readonly at: string;
  readonly due: number;
  readonly last_due: number | null;
  readonly last_run: number | null;
  readonly last_at: number | null;
  readonly last_outcome: string | null;
}

function selectPlanned(sql: SqlStorage): Planned[] {
  return sql
    .exec<Planned & Record<string, string | number | null>>(
      "SELECT hook, every, at, due, last_due, last_run, last_at, last_outcome FROM push_hook_schedules ORDER BY due, hook",
    )
    .toArray();
}

/** Wait for the earliest due hook, in the caller's transaction: one tick waits, never more. */
function waitForEarliest(sql: SqlStorage): void {
  const next = sql
    .exec<{ due: number | null }>(
      "SELECT min(due) AS due FROM push_hook_schedules",
    )
    .one().due;
  if (next === null) return;
  QueueSql.replace<TickMessage>(sql, TICK, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: next,
  });
}

/**
 * Plan `reg`'s schedule hooks (null: none registered), in the transaction that writes it. A hook
 * whose schedule is unchanged keeps its due time and its last run; a new or changed one is next due
 * after `now`; one gone is dropped. Local SQL only.
 */
function plan(sql: SqlStorage, reg: Registration | null, now: number): void {
  const want = new Map<string, Schedule>();
  if (reg !== null && reg.bundle !== null)
    for (const h of reg.hooks)
      if (h.event === "schedule" && h.schedule !== undefined)
        want.set(h.name, h.schedule);
  for (const p of selectPlanned(sql)) {
    const s = want.get(p.hook);
    if (s !== undefined && s.every === p.every && s.at === p.at)
      want.delete(p.hook);
    else sql.exec("DELETE FROM push_hook_schedules WHERE hook = ?", p.hook);
  }
  for (const [hook, s] of want)
    sql.exec(
      "INSERT INTO push_hook_schedules (hook, every, at, due) VALUES (?, ?, ?, ?)",
      hook,
      s.every,
      s.at,
      nextDue(s, now),
    );
  waitForEarliest(sql);
}

/** pushhooks/tick: local SQL only; never throws. */
function receiveTick(access: Repo.ContextAccess, _m: TickMessage): void {
  const { context } = access;
  const { sql } = context;
  const now = Date.now();
  context.storage.transactionSync(() => {
    const bundle =
      PushHooksSql.selectRegistration(sql)?.registration.bundle ?? null;
    const due = selectPlanned(sql).filter((p) => p.due <= now);
    for (const p of due)
      sql.exec(
        "UPDATE push_hook_schedules SET due = ? WHERE hook = ?",
        nextDue({ every: p.every, at: p.at }, now),
        p.hook,
      );
    if (bundle !== null && due.length > 0)
      QueueSql.enqueue<ScheduleMessage>(
        sql,
        {
          type: "pushhooks/schedule",
          bundle,
          due: due.map((p) => ({ hook: p.hook, at: p.due })),
          attempt: 1,
        },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
    waitForEarliest(sql);
  });
}

const EVERY_WORD = { hour: "hourly", day: "daily", week: "weekly" } as const;

/** pushhooks/schedule: never lets a throw out. */
async function receiveSchedule(
  access: Repo.ContextAccess,
  m: ScheduleMessage,
): Promise<void> {
  const { context } = access;
  const { sql, entity } = context;
  const stored = PushHooksSql.selectRegistration(sql);
  if (stored === null || stored.code === null) return;
  const { registration: reg, code } = stored;
  if (reg.bundle !== m.bundle) return;
  const bundle = reg.bundle;
  // Each still registered, as the same schedule hook, and not yet run for this due time.
  const due = m.due.flatMap((d) => {
    const i = reg.hooks.findIndex((h) => h.name === d.hook);
    const h = reg.hooks[i];
    return h?.event === "schedule" &&
      h.schedule !== undefined &&
      !PushHooksSql.selectPushedApplied(sql, keyOf(d.at)).has(d.hook)
      ? [{ i, hook: d.hook, at: d.at, schedule: h.schedule, start: h.start }]
      : [];
  });
  if (due.length === 0) return;
  const landed = PushHooksSql.selectLanding(sql);
  const act = landed?.act;
  const landing = act?.id ?? Acts.NOBODY;
  const lander = act?.accountId ?? null;
  if (act === undefined || lander === null) {
    // Nothing to wait for: no one it could act as.
    const why =
      "didn't run: githost has no record of who put register.ts in place, as whom it acts; push or merge it again";
    record(
      context,
      due,
      due.map((d) => nothing(d.hook, "skipped", why)),
      { sender: "githost", landing, landed, bundle },
    );
    return;
  }
  let sender = "githost";
  let body: Readonly<Record<string, unknown>> = {};
  let runs: CheckedReaction[];
  try {
    // Nobody acted, so nobody's act vouches for it: it runs only while whoever landed the file can
    // still push here, as they could when it landed (1).
    const may = await PushHooksLanding.landerMay(access, act, "contents:write");
    if ("refused" in may) {
      const who = `${PushHooksLanding.nameOf(act)}, who put register.ts in place,`;
      // Who stopped them and when: the refusal's first sentence ("mona stopped you at …").
      const stopped = (may.refused.split(". ")[0] ?? may.refused).replace(
        " stopped you at ",
        " stopped them at ",
      );
      // A stop is undone by unsuspending them (not a start, which a suspension refuses), not by landing the file again.
      const why =
        may.stopped === true
          ? `didn't run: ${who} is stopped (${stopped}), and a schedule runs only for those who can act here; it runs again once they're unsuspended ("Start it again" on their page, or unsuspend_agent)`
          : `didn't run: ${who} can no longer push here, and a schedule runs only for those who can; push or merge register.ts again`;
      record(
        context,
        due,
        due.map((d) => nothing(d.hook, "skipped", why)),
        { sender: act.login ?? "githost", landing, landed, bundle },
      );
      return;
    }
    const payload = await withNames(context, (s) => {
      const owner = s.people(entity.ownerId);
      const landedBy = s.people(lander);
      return {
        repository: repositoryObject(s, entity),
        ...(owner.type === "Organization"
          ? { organization: orgListShape(s.origin, owner) }
          : {}),
        sender: simpleUser(s.origin, landedBy),
      };
    });
    sender = payload.sender.login;
    body = payload;
    runs = await react(
      context,
      { ...reg, bundle },
      code,
      due.map((d) => d.i),
      {
        event: "schedule",
        key: "schedule",
        payload,
        changed: null,
        work: undefined,
        each: Object.fromEntries(
          due.map((d) => [
            String(d.i),
            { schedule: d.schedule, due_at: new Date(d.at).toISOString() },
          ]),
        ),
      },
    );
  } catch (error) {
    // Tried again while it's still worth it: never past the hook's next due time.
    const next = Math.min(...due.map((d) => nextDue(d.schedule, d.at)));
    if (m.attempt < TRIES && againAt(m.attempt) < next) {
      context.storage.transactionSync(() =>
        QueueSql.enqueue<ScheduleMessage>(
          sql,
          { ...m, attempt: m.attempt + 1 },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled: againAt(m.attempt),
          },
        ),
      );
      return;
    }
    runs = due.map((d) =>
      nothing(
        d.hook,
        "threw",
        `didn't run when due, after ${String(m.attempt)} ${m.attempt === 1 ? "try" : "tries"}: ${messageOf(error)}`,
      ),
    );
  }
  record(context, due, runs, { sender, landing, landed, bundle, body });
}

/** What a run of the hook due at `at` is taken under (push_hook_pushed's `event`). */
const keyOf = (at: number): string => `schedule:${String(at)}`;

/** Record each hook's run once, with its last run on its row, and queue what it asked for. */
function record(
  context: Repo.Context,
  due: readonly {
    readonly hook: string;
    readonly at: number;
    readonly schedule: Schedule;
    readonly start: RegisteredHook["start"];
  }[],
  runs: readonly CheckedReaction[],
  who: {
    readonly sender: string;
    /** The act that landed register.ts. */
    readonly landing: Acts.Id;
    /** How it landed, read as the run began, which its acts name; null: unknown. */
    readonly landed: Landing | null;
    readonly bundle: string;
    /** The body the hooks were given, whose `repository` their acts name; {} before it was read. */
    readonly body?: Readonly<Record<string, unknown>>;
  },
): void {
  const { sql, entity } = context;
  const now = Date.now();
  context.storage.transactionSync(() => {
    const { accountId } = ActsSql.select(sql, who.landing);
    for (const r of runs) {
      const d = due.find((x) => x.hook === r.hook);
      if (
        d === undefined ||
        !PushHooksSql.takePushed(sql, keyOf(d.at), r.hook, now)
      )
        continue;
      const cause: RunCause = {
        event: "schedule",
        // "on schedule (due 2026-12-16T07:00:00.000Z) by ann", where a session says why it started.
        subject: { type: "due", id: new Date(d.at).toISOString() },
        by: { accountId: accountId ?? 0, login: who.sender },
      };
      const of: Run = {
        ...r,
        ref: "",
        old: "",
        new: "",
        event: "schedule",
        bundle: who.bundle,
        cause,
      };
      const [run] = PushHooksSql.insertRuns(sql, who.sender, [of], now);
      if (run === undefined) continue;
      sql.exec(
        `UPDATE push_hook_schedules SET last_due = ?, last_run = ?, last_at = ?, last_outcome = ?
         WHERE hook = ?`,
        d.at,
        run,
        now,
        r.outcome,
        r.hook,
      );
      const { hook } = r;
      for (const x of r.effects)
        if (x.kind === "start")
          PushHooksStart.planStart(
            context,
            {
              run,
              hook,
              start: d.start,
              agent: x.agent,
              goal: x.goal,
              message: x.message,
            },
            // Whoever landed register.ts could push here when it landed; auth asks again at the start.
            { standing: "writer", sender: who.sender, cause, brought: false },
            who.landing,
            now,
          );
      const effects = r.effects.flatMap((x) => (x.kind === "start" ? [] : [x]));
      if (effects.length === 0) continue;
      QueueSql.enqueue<PushHooksEffects.EffectsMessage>(
        sql,
        {
          type: "pushhooks/effects",
          run,
          hook,
          effects,
          cause: `${keyOf(d.at)}:${hook}`,
          url: `/repos/${String(entity.repoId)}`,
          credit: `on its ${EVERY_WORD[d.schedule.every]} schedule`,
          mod: modOf(
            `its ${EVERY_WORD[d.schedule.every]} schedule`,
            who.body ?? {},
            null,
            who.landed,
          ),
          // Nobody acted: whoever landed it wants to hear what it says too.
          quiet: null,
          landing: who.landing,
          by: null,
          attempt: 1,
        },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
    }
  });
}

function scheduled(sql: SqlStorage): Scheduled[] {
  return selectPlanned(sql).map((p) => ({
    hook: p.hook,
    every: p.every,
    at: p.at,
    next: p.due,
    last:
      p.last_run === null ||
      p.last_due === null ||
      p.last_at === null ||
      p.last_outcome === null
        ? null
        : {
            due: p.last_due,
            run: p.last_run,
            at: p.last_at,
            outcome: p.last_outcome,
          },
  }));
}

const schedulePolicies: Queue.Policies<TickMessage | ScheduleMessage> = {
  "pushhooks/tick": {
    kind: "must-not-be-lost",
    why: "register.ts's schedule hooks' alarm: one waits for the earliest due, in place of any before it. Takes the hooks due, moves each to its next due time, and queues their run; local SQL only, never throws.",
    cost: 0,
  },
  "pushhooks/schedule": {
    kind: "must-not-be-lost",
    why: "One run of the schedule hooks due together, off the tick: the names, then the leaf's /event; each hook's run, with what it asked for queued as its own message. Schedules its own retry while the hook isn't due again, and records a failure after; never throws.",
    // Whoever landed the file may push 1, the names 1, the leaf 1.
    cost: 3,
  },
};

export type { ScheduleMessage, TickMessage };
export {
  plan,
  receiveSchedule,
  receiveTick,
  scheduled,
  schedulePolicies as policies,
};
