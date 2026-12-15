// The push hooks' part in a write's two halves (git-receive.ts): what start hands RepoService to
// judge by, and what commit does with the verdict, inside its one transaction with no call.
import * as ActsSql from "../acts/acts-sql.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import { storageKey } from "../git/git-fetch.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import { SKIP_OPTION, type Start, type Verdict } from "./pushhooks.ts";

/**
 * A push's `-o githost.hooks=<v>` (main's git.ts): `skip`, an admin's only; any other value, or a
 * non-admin's skip, refuses the whole push with this. Null: allowed (or not given).
 */
function optionRefusal(value: string | null, admin: boolean): string | null {
  if (value === null) return null;
  if (value !== "skip")
    return `-o ${SKIP_OPTION}=${value}: the only value is skip`;
  if (!admin)
    return `-o ${SKIP_OPTION}=skip: only a repository admin can push without the hooks`;
  return null;
}

/** What start hands RepoService: the registration to judge by, and what the judge needs of the pusher. */
function startOf(
  sql: SqlStorage,
  repoId: number,
  pusher: Start["pusher"],
  gate: { admin: boolean; hooksGranted: boolean; skip: boolean },
  now: number,
): Start {
  const stored = PushHooksSql.selectRegistration(sql);
  return {
    key: storageKey(repoId),
    registration: stored?.registration ?? null,
    code: stored?.code ?? null,
    registering: PushHooksSql.selectRegistering(sql, now),
    pusher,
    ...gate,
  };
}

/**
 * Whether `v` was judged by the registration stored now: a registration changed between start and
 * commit (another push's) means the verdict judged by the wrong hooks, and the push goes again.
 */
function judgedByCurrent(sql: SqlStorage, v: Verdict): boolean {
  const now = PushHooksSql.selectRegistration(sql)?.registration ?? null;
  if (now === null || v.judgedBy === null) return now === null && v.judgedBy === null;
  return now.tree === v.judgedBy.tree && now.bundle === v.judgedBy.bundle;
}

/** Record the verdict's runs and count its registration, whether or not any ref goes ahead. */
function recordVerdict(
  sql: SqlStorage,
  v: Verdict,
  agent: string,
  now: number,
): void {
  PushHooksSql.insertRuns(sql, agent, v.runs, now);
  // The leaf loaded a new register.ts: counted, whatever then happens to the update.
  if (v.registered) PushHooksSql.countRegistering(sql, now);
}

/** Write the verdict's registration if its ref's update applied, in that update's transaction. */
function registerIfApplied(
  sql: SqlStorage,
  v: Verdict,
  landing: Landing,
  now: number,
): void {
  if (v.registration === null || !applied(v.registration.ref)) return;
  PushHooksSql.writeRegistration(sql, v.registration, agent, now);
}

/** The verdict's lines for the pusher, one message each (git shows a newline as "?"). */
function messagesOf(v: Verdict | null): string[] {
  return v === null ? [] : v.lines.flatMap((l) => l.split("\n"));
}

export {
  judgedByCurrent,
  messagesOf,
  optionRefusal,
  recordVerdict,
  registerIfApplied,
  startOf,
};
