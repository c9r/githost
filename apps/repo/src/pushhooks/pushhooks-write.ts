// Push hooks on the Repo's own writes (main's gateway pushhooks/write.ts): what a server-side write
// is about to put on a branch (a commit through the contents API, MCP, the web or the record; a
// merge; a sync from upstream; a ref deleted or restored through the API) is judged as a push of it
// would be, by the same judge() over the engine's same change lists (crates/engine api.rs
// push-hooks, or the merge's own answer).
//
// Two halves around the caller's transaction:
// - judgeWrite, before it: none when nothing could match; else one engine call (none when the
//   caller has the engine's answer already, a merge's) and what judge() makes (≤ 1 /register,
//   ≤ 1 /push). A refusal's runs are recorded here, in their own transaction.
// - commitWrite, inside it: the runs, the registration if the update applied, and a 409 if another
//   write changed the registration since judging (the caller's transaction rolls back).
import type * as Acts from "../acts/acts.ts";
import type { HookChanges } from "@githost/engine/contract";
import { hooksService, type HooksService } from "@githost/hooks/client";
import type { Registration } from "@githost/hooks/types";
import { HttpError } from "@githost/lib/http-error";
import { grantWith } from "../code/code-ops.ts";
import { storageKey } from "../git/git-fetch.ts";
import { ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { subjectOf } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { registrationProblem } from "./pushhooks-check.ts";
import * as PushHooksJudge from "./pushhooks-judge.ts";
import * as PushHooksOps from "./pushhooks-ops.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import {
  BUILTIN,
  HOOKS_ADMIN_ONLY,
  type Carried,
  type Landing,
  type RegistrationWrite,
  type Verdict,
} from "./pushhooks.ts";

const GITHOST_DIR = ".githost";

/** One write a route is about to land. */
interface Write {
  readonly ref: string;
  readonly old: string;
  readonly new: string;
  /** The writer is the repository's admin (can()'s role). */
  readonly admin: boolean;
  /** A grant naming .githost/ lets this writer change the hooks (can()'s paths.hooksGranted). */
  readonly hooksGranted: boolean;
  /**
   * For a route that checks no path grants: why a change to the hooks through it is an admin's,
   * said under the refusal. null: the route checks them.
   */
  readonly adminOnly: string | null;
  /** The paths the write changes, when the route knows them all; null: unknown (judged). */
  readonly paths?: readonly string[] | null;
  /** The write's own pack, stored and not yet listed: the engine reads it. */
  readonly pack?: string | null;
  /** The engine's push-hooks answer, when the call that made the commit carried it (a merge's). */
  readonly given?:
    | (HookChanges & { readonly error?: string | undefined })
    | null;
}

type WriteJudged =
  | { readonly refused: string }
  | { readonly verdict: Verdict | null };

/**
 * Whether a write to `ref` needs judging: a registered hook's ref pattern or a built-in covers the
 * ref, or it may change `.githost/` on the default branch (which may register hooks). Pure.
 */
function writeJudged(
  reg: Registration | null,
  ref: string,
  defaultRef: string,
  paths: readonly string[] | null,
): boolean {
  if (!PushHooksJudge.judged(ref)) return false;
  if (
    ref === defaultRef &&
    (paths === null ||
      paths.some((p) => p === GITHOST_DIR || p.startsWith(`${GITHOST_DIR}/`)))
  )
    return true;
  if (reg === null) return false;
  // One that fails its checks is judged, so judge() refuses for it (an admin's way out stands).
  if (registrationProblem(reg) !== null) return true;
  if (reg.builtins[BUILTIN] !== null) return true;
  return reg.hooks.some(
    (h) =>
      h.event === "push" &&
      (h.ref === null || h.ref.some((p) => PushHooksJudge.refMatches(p, ref))),
  );
}

/** The leaf as the Domain holds it: its port, or env's binding. */
function leafOf(context: Repo.Context): HooksService {
  return context.ports.hooks ?? hooksService(context.env.HooksService);
}

/** The engine's push-hooks answer for `w`, or why there is none (fail closed). */
async function engineAnswer(
  access: Repo.ContextAccess,
  w: Write,
  reg: Registration | null,
): Promise<HookChanges | string> {
  const { context } = access;
  const headRef = "refs/heads/" + context.entity.defaultBranch;
  const headOid = RefsSql.select(context.sql, headRef)?.oid;
  const spec = PushHooksJudge.specOf(reg);
  const got = await context.ports.engine.code<HookChanges>(
    await grantWith(context, null, "code", w.pack == null ? [] : [w.pack]),
    "push-hooks",
    {
      ...(spec === null
        ? {}
        : { spec: encodeURIComponent(JSON.stringify(spec)) }),
      commands: [[w.ref, w.old, w.new]],
      head:
        headOid === undefined || headOid === ZERO_OID
          ? [headRef]
          : [headRef, headOid],
    },
  );
  return got.ok ? got.value : got.message;
}

/** Judge one write, before the caller's transaction. */
async function judgeWrite(
  access: Repo.ContextAccess,
  w: Write,
): Promise<WriteJudged> {
  const { context } = access;
  const now = Date.now();
  const stored = PushHooksSql.selectRegistration(context.sql);
  const reg = stored?.registration ?? null;
  const defaultRef = "refs/heads/" + context.entity.defaultBranch;
  if (w.given == null && !writeJudged(reg, w.ref, defaultRef, w.paths ?? null))
    return { verdict: null };
  const failed = (why: string): WriteJudged => ({
    refused: `githost refused ${w.ref}:\n  the hooks couldn't read this change (${why}); try again`,
  });
  if (w.given?.error !== undefined) return failed(w.given.error);
  const answer = w.given ?? (await engineAnswer(access, w, reg));
  if (typeof answer === "string") return failed(answer);
  const subject = subjectOf(access);
  const agent = subject.login ?? "anonymous";
  const verdict = await PushHooksJudge.judge({
    leaf: {
      hooks: leafOf(context),
      key: storageKey(context.entity.repoId),
      now,
    },
    reg,
    code: stored?.code ?? null,
    engine: PushHooksJudge.engineHooksOf(answer),
    updates: [{ ref: w.ref, old: w.old, new: w.new }],
    pusher: { name: agent, kind: subject.kind === "agent" ? "agent" : "user" },
    admin: w.admin,
    hooksGranted: w.hooksGranted,
    skip: false,
    registering: PushHooksSql.selectRegistering(context.sql, now),
  });
  const reason = new Map(verdict.refused).get(w.ref);
  if (reason === undefined) return { verdict };
  context.storage.transactionSync(() =>
    PushHooksOps.recordVerdict(context.sql, verdict, agent, Date.now()),
  );
  const why =
    w.adminOnly !== null && reason === HOOKS_ADMIN_ONLY
      ? [`  ${w.adminOnly}`]
      : [];
  return { refused: [...verdict.lines, ...why].join("\n") };
}

/** What making another branch the default one registers, found before the caller's transaction. */
interface Switch {
  readonly ref: string;
  /** The tips it was read at: the old default branch's, or ZERO_OID; and the new one's. */
  readonly from: string;
  readonly to: string;
  readonly judgedBy: Registration | null;
  readonly write: RegistrationWrite;
  readonly loaded: boolean;
}

/**
 * The default branch is about to be `branch`, whose register.ts then counts: registered here as a
 * push of it would be, and refused as one when it doesn't load. Only an admin switches it, who may
 * change the hooks. Engine 1, the hooks leaf ≤ 1.
 */
async function judgeSwitch(
  access: Repo.ContextAccess,
  branch: string,
  now: number,
): Promise<Switch | { readonly refused: string }> {
  const { context } = access;
  const { sql } = context;
  const ref = "refs/heads/" + branch;
  const to = RefsSql.select(sql, ref)?.oid ?? ZERO_OID;
  const from =
    RefsSql.select(sql, "refs/heads/" + context.entity.defaultBranch)?.oid ??
    ZERO_OID;
  const reg = PushHooksSql.selectRegistration(sql)?.registration ?? null;
  const got = await context.ports.engine.code<HookChanges>(
    await grantWith(context, null, "code", []),
    "push-hooks",
    // As a branch just made, so the answer is its `.githost/` whole, whatever is registered.
    { commands: [[ref, ZERO_OID, to]], head: [ref] },
  );
  if (!got.ok)
    return {
      refused: `the hooks on ${branch} couldn't be read (${got.message}); try again`,
    };
  const g = PushHooksJudge.engineHooksOf(got.value)?.githost;
  const made =
    g === undefined
      ? {
          write: { ref, registration: null, code: null },
          loaded: false,
        }
      : await PushHooksJudge.register(
          {
            hooks: leafOf(context),
            key: storageKey(context.entity.repoId),
            now,
          },
          g,
          reg,
          PushHooksSql.selectRegistering(sql, now),
        );
  if (typeof made === "string")
    return { refused: `${branch}'s hooks can't be registered: ${made}` };
  const { write, loaded } = made;
  return { ref, from, to, judgedBy: reg, write, loaded };
}

/** The switch's registration, inside the caller's transaction; whoever switched, by `act`, landed it. */
function commitSwitch(
  access: Repo.ContextAccess,
  s: Switch,
  act: Acts.Def,
  now: number,
): void {
  const { sql } = access.context;
  const reg = PushHooksSql.selectRegistration(sql)?.registration ?? null;
  if (
    (RefsSql.select(sql, s.ref)?.oid ?? ZERO_OID) !== s.to ||
    reg?.tree !== s.judgedBy?.tree ||
    reg?.bundle !== s.judgedBy?.bundle
  )
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "the branch or the push hooks changed meanwhile; try again",
    });
  if (s.loaded) PushHooksSql.countRegistering(sql, now);
  PushHooksOps.register(
    sql,
    s.write,
    subject.login ?? "anonymous",
    now,
  );
}

/**
 * The judged write's record, inside the caller's transaction (after RefsOps.apply): its runs, and
 * the registration its update makes. A registration another write changed since judging is a 409, which
 * rolls the caller's transaction back.
 */
function commitWrite(
  access: Repo.ContextAccess,
  verdict: Verdict | null,
  landing: Landing,
  now: number,
): void {
  if (verdict === null) return;
  const { sql } = access.context;
  if (!PushHooksOps.judgedByCurrent(sql, verdict))
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "the repository's push hooks changed meanwhile; try again",
    });
  PushHooksOps.recordVerdict(
    sql,
    verdict,
    landing.act.login ?? "anonymous",
    now,
  );
  PushHooksOps.registerIfApplied(sql, verdict, landing, now);
}

export type { Switch, Write, WriteJudged };
export {
  commitSwitch,
  commitWrite,
  judgeSwitch,
  judgeWrite,
  leafOf,
  writeJudged,
};
