// register.ts's hooks on what happens in the repository (docs/using/mods.md, "React to what happens";
// program projects/hooks notebooks/mods.md): each of the events a webhook could be sent sets off
// the registration's hooks that react to it, off the write that made it, from this Domain's actor
// queue. A hook sees the body the webhook would have (webhooks-body.ts), so whatever githost can tell
// a webhook it tells a hook, by the same names, and an event added for one reaches both.
//
// `pushhooks/event`, one event: the body (names 1, engine ≤ 2), a push's changed paths (engine 1),
// for a hook with `work: true` the other work's pushers' logins (directory 1, only when there's
// work; the work itself is the overlap index's, local SQL), the leaf's /event (1). A draft release's
// asks whether whoever landed the file may see it (1). Each hook's run is recorded once however often this runs, and what it
// asked for is its own message (pushhooks-effects.ts), queued with it.
// It schedules itself again when a call fails that may pass, up to TRIES; the last try records its
// runs as failed.
//
// What sets nothing off (pushhooks-ops.ts recorded): what a hook did, so no two hooks set each other
// going, its commits' builds included; and what no account did, githost's own acts and a CI job's.
// What someone who can't write here did sets off only a hook that says `from: "anyone"`.
import * as Acts from "../acts/acts.ts";
import type { HookChanges } from "@githost/engine/contract";
import type { WebhookEvent } from "@githost/github-shapes/webhooks";
import { hooksService, react as leafReact } from "@githost/hooks/client";
import { HOOKS_WALL_MS } from "@githost/hooks/contract";
import {
  isHookEvent,
  PUSHED_PULLS,
  PUSHED_WORK,
  PUSHED_WORK_PATHS,
  type EngineChange,
  type PushedPull,
  type PushedWorkList,
  type Registration,
  type Run,
} from "@githost/hooks/types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { grantWith } from "../code/code-ops.ts";
import * as OverlapsOps from "../overlaps/overlaps-ops.ts";
import type * as Events from "../events/events.ts";
import * as EventsSql from "../events/events-sql.ts";
import { storageKey } from "../git/git-fetch.ts";
import { ZERO_OID } from "../refs/refs.ts";
import type * as Repo from "../repo/repo.ts";
import { eventBody } from "../webhooks/webhooks-body.ts";
import * as WebhooksOps from "../webhooks/webhooks-ops.ts";
import {
  aboutOf,
  modOf,
  nameOf,
  senderOf,
  type About,
  type ModLine,
} from "./pushhooks-about.ts";
import { type CheckedReaction, checkReactions } from "./pushhooks-check.ts";
import type * as PushHooksEffects from "./pushhooks-effects.ts";
import * as PushHooksJudge from "./pushhooks-judge.ts";
import * as PushHooksLanding from "./pushhooks-landing.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import * as PushHooksStart from "./pushhooks-start.ts";

/** Tries of one message when a call it makes doesn't answer. */
const TRIES = 11;
const HEADS = "refs/heads/";

interface EventMessage {
  readonly type: "pushhooks/event";
  /** The event, in the repository's log. */
  readonly seq: number;
  /** Which of GitHub's events it is: one of the repository's can be several (a branch made is a push too). */
  readonly event: string;
  readonly action: string | null;
  /** Whose act it was, as it was recorded (Events.By). */
  readonly act: Acts.Id;
  readonly foreign: boolean;
  /** This try, from 1. */
  readonly attempt: number;
}

/** When a message tried `attempt` times goes again: a minute on, doubling, at most half an hour. */
const againAt = (attempt: number): number =>
  Date.now() + Math.min(30 * 60_000, 60_000 * 2 ** (attempt - 1));

/** Queue `m`'s next try. */
function again(context: Repo.Context, m: EventMessage): void {
  context.storage.transactionSync(() =>
    QueueSql.enqueue<EventMessage>(
      context.sql,
      { ...m, attempt: m.attempt + 1 },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: againAt(m.attempt) },
    ),
  );
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The event as the log has it, if the message's is still one of GitHub's events for it. */
function eventAt(
  context: Repo.Context,
  m: EventMessage,
): {
  readonly ev: Events.Val;
  readonly by: Repo.Actor;
  readonly w: WebhookEvent;
} | null {
  const [ev] = EventsSql.selectAfter(context.sql, m.seq - 1, 1);
  if (ev === undefined || ev.seq !== m.seq || ev.actor === null) return null;
  const w = WebhooksOps.githubEvents(ev).find(
    (x) => x.event === m.event && x.action === m.action,
  );
  return w === undefined ? null : { ev, by: ev.actor, w };
}

// ---- a push's own ----

/** A push's update: what its hooks' `ref` and `paths` match, and its run records. */
interface Moved {
  readonly ref: string;
  readonly old: string;
  readonly new: string;
}

function movedBy(ev: Events.Val): Moved | null {
  const { ref, old, new: to } = ev.payload;
  return typeof ref === "string" &&
    typeof old === "string" &&
    typeof to === "string"
    ? { ref, old, new: to }
    : null;
}

/** Open pull requests from `ref` (in this repository) or into it, newest first (e.pulls). */
function pullsOf(context: Repo.Context, ref: string): PushedPull[] {
  if (!ref.startsWith(HEADS)) return [];
  const branch = ref.slice(HEADS.length);
  return context.sql
    .exec<{
      number: number;
      title: string;
      head_ref: string;
      base_ref: string;
      draft: number;
    }>(
      `SELECT p.number, i.title, p.head_ref, p.base_ref, p.draft
       FROM pulls p JOIN issues i ON i.number = p.number
       WHERE i.state = 'open' AND ((p.head_ref = ? AND p.head_repo_id = ?) OR p.base_ref = ?)
       ORDER BY p.number DESC LIMIT ?`,
      branch,
      context.entity.repoId,
      branch,
      PUSHED_PULLS,
    )
    .toArray()
    .map((p) => ({
      number: p.number,
      title: p.title,
      head: p.head_ref,
      base: p.base_ref,
      draft: p.draft === 1,
    }));
}

interface Changed {
  readonly changes: EngineChange[];
  /** The hooks (by index) some of whose changes were left out. */
  readonly cut: readonly number[];
}

/** What a push changed that `hooks` cover, when one of them reads paths (1); a deletion changes none. */
async function changesOf(
  context: Repo.Context,
  reg: Registration,
  hooks: readonly number[],
  moved: Moved,
): Promise<Changed> {
  const reads = hooks.some((i) => {
    const h = reg.hooks[i];
    return h !== undefined && (h.paths !== null || h.content || h.work);
  });
  if (!reads || moved.new === ZERO_OID) return { changes: [], cut: [] };
  const got = await context.ports.engine.code<HookChanges>(
    await grantWith(context, null, "code", []),
    "push-hooks",
    {
      spec: encodeURIComponent(
        JSON.stringify(PushHooksJudge.specOf(reg, "push")),
      ),
      commands: [[moved.ref, moved.old, moved.new]],
    },
  );
  if (!got.ok)
    throw new Error(`githost couldn't read the push (${got.message})`);
  const r = got.value.refs?.find((x) => x.ref === moved.ref);
  return { changes: r?.changes ?? [], cut: r?.cut ?? [] };
}

/**
 * `e.work` for each of `hooks` with `work: true`: the other work on the paths this push changed that
 * the hook covers (program #360). One page of the open branches' rows over every such hook's
 * paths (local SQL, OverlapsOps.workOn), then each hook's own share of it; and one call for the logins of
 * whoever pushed the work, made only when there is some. Undefined when no hook asks.
 */
async function workOf(
  context: Repo.Context,
  reg: Registration,
  hooks: readonly number[],
  moved: Moved,
  changed: Changed,
  actor: Repo.Actor,
): Promise<Record<number, PushedWorkList> | undefined> {
  const asking = hooks.filter((i) => reg.hooks[i]?.work === true);
  if (asking.length === 0) return undefined;
  const pathsOf = (i: number): Set<string> =>
    new Set(
      changed.changes
        .filter((c) => c.m.includes(i))
        .flatMap((c) => (c.from === undefined ? [c.path] : [c.path, c.from])),
    );
  const mine = new Map(asking.map((i) => [i, pathsOf(i)]));
  const all = new Set([...mine.values()].flatMap((p) => [...p]));
  const found =
    all.size === 0
      ? { groups: [], more: false }
      : OverlapsOps.workOn(
          context,
          moved.ref,
          [...all],
          actor,
          PUSHED_WORK,
          Date.now(),
        );
  const ids = [
    ...new Set(
      found.groups.flatMap((g) => (g.agentId === null ? [] : [g.agentId])),
    ),
  ];
  const logins =
    ids.length === 0
      ? new Map<number, string>()
      : await context.ports.directory.logins(ids);
  const out: Record<number, PushedWorkList> = {};
  for (const [i, paths] of mine) {
    const work = found.groups.flatMap((g) => {
      const shared = g.paths.filter((p) => paths.has(p));
      if (shared.length === 0) return [];
      return [
        {
          ref: g.ref,
          branch: g.branch,
          pull: g.pull,
          by: g.agentId === null ? null : (logins.get(g.agentId) ?? null),
          paths: shared.slice(0, PUSHED_WORK_PATHS),
          more: Math.max(0, shared.length - PUSHED_WORK_PATHS),
          pushed_at: new Date(g.pushedAt).toISOString(),
        },
      ];
    });
    out[i] = { work, truncated: found.more };
  }
  return out;
}

// ---- running them ----

const nothing = (
  hook: string,
  outcome: CheckedReaction["outcome"],
  message: string,
  ms = 0,
): CheckedReaction => ({ hook, outcome, message, ms, effects: [] });

/** Run `hooks` on the event: the leaf, its answer checked (1). */
async function react(
  context: Repo.Context,
  reg: Registration & { readonly bundle: string },
  code: string,
  hooks: readonly number[],
  input: {
    readonly event: string;
    readonly key: string;
    readonly payload: Record<string, unknown>;
    readonly changed: Changed | null;
    readonly work: Record<number, PushedWorkList> | undefined;
    /** What one hook sees beside `payload`, by its index (SandboxEventInput.each). */
    readonly each?: Record<string, Record<string, unknown>> | undefined;
  },
): Promise<CheckedReaction[]> {
  if (hooks.length === 0) return [];
  const names = hooks.map((i) => reg.hooks[i]?.name ?? `#${String(i)}`);
  const { changed, work, ...rest } = input;
  const answer = await leafReact(
    context.ports.hooks ?? hooksService(context.env.HooksService),
    {
      key: storageKey(context.entity.repoId),
      bundle: reg.bundle,
      code,
      input: {
        ...rest,
        hooks: [...hooks],
        ...(changed === null
          ? {}
          : {
              changes: changed.changes.filter((c) =>
                c.m.some((i) => hooks.includes(i)),
              ),
              cut: [...changed.cut],
            }),
        ...(work === undefined ? {} : { work }),
      },
    },
  );
  if (!answer.ran)
    return names.map((hook) =>
      answer.why === "timeout"
        ? nothing(
            hook,
            "timeout",
            `timed out after ${String(HOOKS_WALL_MS / 1000)} s`,
            answer.ms,
          )
        : nothing(hook, "threw", answer.message, answer.ms),
    );
  const checked = checkReactions(answer.result, names, HOOKS_WALL_MS);
  // A reaction has no `remote:` lines: what a hook logged is its run's message, when nothing else is.
  return checked.runs.map((r0) => {
    const r = { ...r0, ms: answer.ms };
    if (r.message !== null) return r;
    const said = checked.logs.filter((l) => l.startsWith(`${r.hook}: `));
    return said.length === 0 ? r : { ...r, message: said.join("\n") };
  });
}

/** A release that's still a draft, which only those who can write here see. */
function isDraft(ev: Events.Val): boolean {
  const was = ev.payload["was"];
  return (
    ev.subject.kind === "release" &&
    typeof was === "object" &&
    was !== null &&
    "draft" in was &&
    was.draft === true
  );
}

/**
 * What a hook's limits are counted over: all of one commit's builds, all that one push did to issue
 * files (record-events.ts), or the one event.
 */
function causeOf(ev: Events.Val, about: About, key: string): string {
  if (about.build !== null) return `build:${about.build}`;
  const { push } = ev.payload;
  return typeof push === "string" ? `push:${push}` : key;
}

/** pushhooks/event: never lets a throw out. */
async function receiveEvent(
  access: Repo.ContextAccess,
  m: EventMessage,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const e = eventAt(context, m);
  const stored = PushHooksSql.selectRegistration(sql);
  if (e === null || stored === null || stored.code === null) return;
  const { registration: reg, code } = stored;
  const { bundle } = reg;
  if (bundle === null) return;
  const name = nameOf(e.w);
  if (!isHookEvent(name)) return;
  const key = `${String(m.seq)}:${name}`;
  const moved = e.w.event === "push" ? movedBy(e.ev) : null;
  const done = PushHooksSql.selectPushedApplied(sql, key);
  const matched = PushHooksJudge.hearers(reg, name, moved?.ref ?? null).filter(
    (i) => !done.has(reg.hooks[i]?.name ?? ""),
  );
  const hookOf = (i: number): string => reg.hooks[i]?.name ?? `#${String(i)}`;
  // Said once, not at each thing a stranger does: it would push every other run out.
  const skip = (is: readonly number[], why: string): CheckedReaction[] =>
    is
      .filter((i) => PushHooksSql.lastOutcome(sql, hookOf(i)) !== "skipped")
      .map((i) => nothing(hookOf(i), "skipped", `${why} (said once)`));
  const standing = EventsSql.standingOf(sql, m);
  const hooks =
    standing === "writer" || standing === "limited"
      ? matched
      : matched.filter((i) => reg.hooks[i]?.from === "anyone");
  const deaf = matched.filter((i) => !hooks.includes(i));
  if (hooks.length === 0 && skip(deaf, "").length === 0) return;
  const landed = PushHooksSql.selectLanding(sql);
  const landing = landed?.act.id ?? Acts.NOBODY;
  let sender = `account ${String(e.by.accountId)}`;
  let about: About | null = null;
  let mod: ModLine | null = null;
  let runs: CheckedReaction[];
  try {
    const payload = await eventBody(
      access,
      e.ev,
      WebhooksOps.eventFacts(e.ev),
      e.w,
    );
    sender = senderOf(payload);
    about = aboutOf(e.w, payload, isDraft(e.ev));
    mod = modOf(nameOf(e.w), payload, sender, landed);
    const stranger = skip(
      deaf,
      about.build === null
        ? `${sender} can't write here, so this hook didn't hear of it: add from: "anyone" to hear of what anyone does`
        : `this build runs code from someone who can't write here, so this hook didn't hear of it: add from: "anyone" to hear of anyone's`,
    );
    const hidden =
      isDraft(e.ev) && PushHooksLanding.permissionsOf(reg).contents !== "write"
        ? "only those who can write here see a draft release, and register.ts's permissions don't include contents: write"
        : null;
    if (hidden !== null) runs = [...stranger, ...skip(hooks, hidden)];
    else {
      const changed =
        moved === null ? null : await changesOf(context, reg, hooks, moved);
      const cut = hooks.filter(
        (i) =>
          changed?.cut.includes(i) === true && reg.hooks[i]?.partial !== true,
      );
      const run = hooks.filter(
        (i) =>
          !cut.includes(i) &&
          (changed === null ||
            (reg.hooks[i]?.paths ?? null) === null ||
            changed.changes.some((c) => c.m.includes(i))),
      );
      runs = [
        ...stranger,
        ...cut.map((i) =>
          nothing(
            hookOf(i),
            "cut",
            "couldn't see all of this push (over 1,000 changed paths, or too large a tree); set partial: true to see part of it",
          ),
        ),
        ...(await react(context, { ...reg, bundle }, code, run, {
          event: name,
          key: about.key.slice(0, KEY_CHARS),
          payload:
            moved === null
              ? payload
              : { ...payload, pulls: pullsOf(context, moved.ref) },
          changed,
          work:
            moved === null || changed === null
              ? undefined
              : await workOf(context, reg, run, moved, changed, e.by),
        })),
      ];
    }
  } catch (error) {
    if (m.attempt < TRIES) {
      again(context, m);
      return;
    }
    runs = hooks.map((i) =>
      nothing(
        hookOf(i),
        "threw",
        `failed after ${String(TRIES)} tries: ${messageOf(error)}`,
      ),
    );
  }
  const now = Date.now();
  const of: Pick<Run, "ref" | "old" | "new" | "event" | "draft" | "cause"> =
    moved !== null
      ? { ...moved, event: "push" }
      : {
          ref: "",
          old: "",
          new: "",
          event: name,
          draft: isDraft(e.ev),
          cause: {
            event: name,
            subject: about?.subject ?? {
              type: e.ev.subject.kind,
              id: e.ev.subject.id,
            },
            by: { accountId: e.by.accountId, login: sender },
          },
        };
  context.storage.transactionSync(() => {
    const taken = runs.filter((r) =>
      PushHooksSql.takePushed(sql, key, r.hook, now),
    );
    const seqs = PushHooksSql.insertRuns(
      sql,
      sender,
      taken.map((r) => ({ ...of, ...r, bundle })),
      now,
    );
    for (const [i, r] of taken.entries()) {
      const run = seqs[i];
      if (run === undefined || about === null) continue;
      const effects = r.effects.flatMap((x) => (x.kind === "start" ? [] : [x]));
      for (const x of r.effects)
        if (x.kind === "start")
          PushHooksStart.planStart(
            context,
            {
              run,
              hook: r.hook,
              start: reg.hooks.find((h) => h.name === r.hook)?.start,
              agent: x.agent,
              goal: x.goal,
              message: x.message,
            },
            {
              standing,
              sender,
              cause: of.cause ?? {
                event: name,
                subject: { type: "ref", id: of.ref },
                by: { accountId: e.by.accountId, login: sender },
              },
              // A push, or an issue file's change someone pushed: it came in a commit, whose author
              // line names anyone. One githost committed for an API or MCP act is theirs alone.
              brought: moved !== null || e.ev.payload["pushed"] === true,
            },
            landing,
            now,
          );
      if (effects.length === 0) continue;
      QueueSql.enqueue<PushHooksEffects.EffectsMessage>(
        sql,
        {
          type: "pushhooks/effects",
          run,
          hook: r.hook,
          effects,
          cause: causeOf(e.ev, about, key),
          url: `/repos/${String(context.entity.repoId)}${about.path}`,
          credit: about.credit,
          mod: mod ?? modOf(nameOf(e.w), {}, sender, landed),
          // Whoever began a build is the one who wants to hear how it went.
          quiet: about.build !== null && e.w.event !== "status" ? null : sender,
          landing,
          by: m.act,
          attempt: 1,
        },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
    }
  });
}

/** A notice's key, at most (hooks/types EFFECT_CAPS.keyChars). */
const KEY_CHARS = 100;

const eventPolicies: Queue.Policies<EventMessage> = {
  "pushhooks/event": {
    kind: "must-not-be-lost",
    why: "register.ts's hooks' reaction to one event, off the write that made it: the webhook's body for it, a push's changed paths, and the leaf's /event; then each hook's run, with what it asked for queued as its own message. Records a failure on the hook's runs and schedules its own retry; never throws.",
    // A push: the body 3, its changed paths 1, the other work's pushers' logins 1 (a hook with
    // `work: true`, when there's work), the leaf 1.
    cost: 6,
  },
};

export type { EventMessage };
export {
  againAt,
  eventPolicies as policies,
  messageOf,
  nothing,
  react,
  receiveEvent,
  TRIES,
};
