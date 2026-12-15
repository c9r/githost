// `issues` hooks (docs/using/hooks.md, "React to an issue"; program projects/hooks
// notebooks/workflows.md): when something happens to an issue, the registration's hooks that react
// to it run off the write, from this Domain's actor queue. They see what a webhook would be sent, and
// act through `$` as a `pushed` hook does, but as whoever landed register.ts
// (pushhooks-landing.ts): the act that set them off is someone else's, who didn't write the code.
//
// `pushhooks/issue`, one event: whether whoever did it can write here (can() 1), its payload's names
// (directory 1), the leaf's /issue (1), then the notices' logins and readers (≤ 5), and, when a
// hook comments, whoever landed the file (can() ≤ 1).
// Each schedules itself again when a call fails that may pass, up to TRIES; the last
// records its runs as failed.
//
// What sets nothing off: what someone who can't write here did, unless the hook says
// `from: "anyone"`; what no account did (pushhooks-ops.ts recorded); and nothing a hook does is an
// `issues` event, since a comment isn't one.
import { hooksService, reactToIssue } from "@githost/hooks/client";
import { HOOKS_WALL_MS } from "@githost/hooks/contract";
import {
  reactsToIssue,
  type HookEvent,
  type Registration,
  type RunCause,
} from "@githost/hooks/types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Events from "../events/events.ts";
import * as EventsSql from "../events/events-sql.ts";
import { storageKey } from "../git/git-fetch.ts";
import type * as Repo from "../repo/repo.ts";
import { eventBody } from "../webhooks/webhooks-body.ts";
import { type CheckedReaction, checkPushed } from "./pushhooks-check.ts";
import * as PushHooksEffects from "./pushhooks-effects.ts";
import * as PushHooksLanding from "./pushhooks-landing.ts";
import * as PushHooksOps from "./pushhooks-ops.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import type { Landing } from "./pushhooks.ts";

/** Tries of one message when a call it makes doesn't answer. */
const TRIES = 11;

interface IssueMessage {
  readonly type: "pushhooks/issue";
  /** The event, in the repository's log. */
  readonly seq: number;
  /** This try, from 1. */
  readonly attempt: number;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface IssueEvent {
  readonly ev: Events.Val;
  /** `labeled`. */
  readonly action: string;
  /** `issues.labeled`. */
  readonly name: HookEvent;
  readonly number: number;
  readonly by: Repo.Actor;
}

function issueEventAt(context: Repo.Context, seq: number): IssueEvent | null {
  const [ev] = EventsSql.selectAfter(context.sql, seq - 1, 1);
  if (ev === undefined || ev.seq !== seq || ev.actor === null) return null;
  const action = PushHooksOps.issueActionOf(ev);
  return action === null
    ? null
    : {
        ev,
        action,
        // One of GitHub's actions for an issue, which are the events a hook can have.
        name: `issues.${action}` as HookEvent,
        number: Number(ev.subject.id),
        by: ev.actor,
      };
}

/** The login of whoever did it, as the payload names them. */
function senderOf(payload: Readonly<Record<string, unknown>>): string {
  const sender = payload["sender"];
  return typeof sender === "object" &&
    sender !== null &&
    "login" in sender &&
    typeof sender.login === "string"
    ? sender.login
    : "ghost";
}

/** Run `hooks` on the event: the leaf, its answer checked. */
async function react(
  context: Repo.Context,
  e: IssueEvent,
  reg: Registration & { readonly bundle: string },
  code: string,
  hooks: readonly number[],
  payload: Record<string, unknown>,
): Promise<CheckedReaction[]> {
  const names = hooks.map((i) => reg.hooks[i]?.name ?? `#${String(i)}`);
  const answer = await reactToIssue(
    context.ports.hooks ?? hooksService(context.env.HooksService),
    {
      key: storageKey(context.entity.repoId),
      bundle: reg.bundle,
      code,
      input: { event: e.name, number: e.number, payload, hooks: [...hooks] },
    },
  );
  if (!answer.ran) {
    const timedOut = answer.why === "timeout";
    return names.map((hook) => ({
      hook,
      outcome: timedOut ? "timeout" : "threw",
      message: timedOut
        ? `timed out after ${String(HOOKS_WALL_MS / 1000)} s`
        : answer.message,
      ms: answer.ms,
      effects: [],
    }));
  }
  const checked = checkPushed(answer.result, names, HOOKS_WALL_MS);
  // As for a push's reaction: what a hook logged is its run's message, when nothing else is.
  return checked.runs.map((r0) => {
    const r = { ...r0, ms: answer.ms };
    if (r.message !== null) return r;
    const said = checked.logs.filter((l) => l.startsWith(`${r.hook}: `));
    return said.length === 0 ? r : { ...r, message: said.join("\n") };
  });
}

/** Who the file's comments are written as: its landing's, checked now; asked only when one is made. */
async function writerOf(
  access: Repo.ContextAccess,
  runs: readonly CheckedReaction[],
  landing: Landing | null,
): Promise<PushHooksEffects.Reaction["writer"]> {
  if (!runs.some((r) => r.effects.some((x) => x.kind === "comment")))
    return { refused: "it made no comment" };
  return "refused" in as
    ? as
    : {
        accountId: as.actor.accountId,
        ownerId: as.actor.ownerId,
        role: as.role,
      };
}

/** pushhooks/issue: never lets a throw out. */
async function receiveIssue(
  access: Repo.ContextAccess,
  m: IssueMessage,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const e = issueEventAt(context, m.seq);
  const stored = PushHooksSql.selectRegistration(sql);
  if (e === null || stored === null || stored.code === null) return;
  const { registration: reg, code } = stored;
  const { bundle } = reg;
  if (bundle === null) return;
  const key = `event:${String(m.seq)}`;
  const done = PushHooksSql.selectPushedApplied(sql, key);
  const matched = reg.hooks.flatMap((h, i) =>
    reactsToIssue(h, e.action) && !done.has(h.name) ? [i] : [],
  );
  if (matched.length === 0) return;
  const landed = PushHooksSql.selectLanding(sql);
  let sender = `account ${String(e.by.accountId)}`;
  let runs: CheckedReaction[];
  let writer: PushHooksEffects.Reaction["writer"] = {
    refused: "it made no comment",
  };
  const nameOf = (i: number): string => reg.hooks[i]?.name ?? `#${String(i)}`;
  try {
    // Who did it decides which hooks hear of it; asked only when one of them cares.
    const open = matched.filter((i) => reg.hooks[i]?.from === "anyone");
    const writes =
      open.length === matched.length ||
      !(
        "refused" in
        (await PushHooksLanding.mayNow(
          access,
          { ...e.by, login: null, chain: [] },
          "contents:write",
        ))
      );
    const hooks = writes ? matched : open;
    const facts = {
      type: e.ev.type,
      actor: e.ev.actor,
      subject: { kind: "issue" as const, id: e.ev.subject.id },
      payload: e.ev.payload,
    };
    const payload = await eventBody(access, e.ev, facts, {
      event: "issues",
      action: e.action,
    });
    sender = senderOf(payload);
    runs =
      hooks.length === 0
        ? []
        : await react(context, e, { ...reg, bundle }, code, hooks, payload);
    writer = await writerOf(
      access,
      runs,
      landed?.landing ?? null,
    );
    // Said once, not at each thing a stranger does: it would push every other run out.
    for (const i of matched)
      if (
        !hooks.includes(i) &&
        PushHooksSql.lastOutcome(sql, nameOf(i)) !== "skipped"
      )
        runs.push({
          hook: nameOf(i),
          outcome: "skipped",
          message: `${sender} can't write here, so this hook didn't hear of it (said once; add from: "anyone" to hear of what anyone does)`,
          ms: 0,
          effects: [],
        });
  } catch (error) {
    if (m.attempt < TRIES) {
      again(context, m);
      return;
    }
    runs = matched.map((i) => ({
      hook: nameOf(i),
      outcome: "threw",
      message: `failed after ${String(TRIES)} tries: ${messageOf(error)}`,
      ms: 0,
      effects: [],
    }));
  }
  const readers = await PushHooksEffects.readersFor(context, runs, sender);
  const cause: RunCause = {
    event: e.name,
    subject: { kind: "issue", number: e.number },
    by: { accountId: e.by.accountId, login: sender },
  };
  const landing = landed?.landing ?? null;
  PushHooksEffects.apply(
    access,
    {
      event: key,
      url: `/repos/${String(context.entity.repoId)}/issues/${String(e.number)}`,
      by: { login: sender, actor: e.by },
      credit: `when ${sender} ${DID[e.action] ?? e.action} #${String(e.number)}`,
      writer,
      run: { ref: "", old: "", new: "", event: e.name, cause },
    },
    runs,
    readers,
    bundle,
  );
}

/** What the action's doer did, where GitHub's name for it doesn't read as a sentence. */
const DID: Readonly<Record<string, string>> = {
  unlabeled: "took a label off",
  milestoned: "set the milestone of",
  demilestoned: "took the milestone off",
};

const issuePolicies: Queue.Policies<IssueMessage> = {
  "pushhooks/issue": {
    kind: "must-not-be-lost",
    why: "An `issues` hook's reaction to one event, off the write that made it: who did it, the payload's names, the leaf's /issue, the notices' readers and who a comment is written as, then its effects applied once per hook. Records a failure on the hook's runs and schedules its own retry; never throws.",
    // Who did it 1, names 1, the leaf 1, readers 1 + 4, whoever landed it 1.
    cost: 9,
  },
};

export type { IssueMessage };
export { issuePolicies as policies, receiveIssue };
