// Push hooks (githost's own, GitHub has none; docs/using/mods.md): what the repository's
// .githost/register.ts registered, the day's registrations, and every hook run githost witnessed,
// newest first. Main's v3-pushhooks.ts shape. The Repo object checks contents:read and the page.
import { repoByName } from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";
import { MODS_DEFAULT_PERMISSIONS } from "@githost/hooks/types";
import * as PushHooksClient from "@githost/repo/pushhooks-client";
import type { Deps } from "./deps.ts";
import { notFound } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = { listPushHooks: 2 } as const;

/** The answer as a front sends it: its body, and the next page's `before` (null: the last page). */
export interface PushHooksShaped {
  readonly body: Readonly<Record<string, unknown>>;
  readonly next: { readonly perPage: number; readonly before: number } | null;
}

const named = (login: string | null) => (login === null ? null : { login });

/**
 * `GET /repos/:owner/:repo/push-hooks?per_page=&before=` (≤ 100, default 30): the runs older than
 * run `before` when given. 2 calls: the repository, the Repo's GET /push-hooks.
 */
export async function listPushHooks(
  deps: Deps,
  owner: string,
  name: string,
  query: { readonly perPage: string | null; readonly before: string | null },
): Promise<PushHooksShaped> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  const per = query.perPage === null ? undefined : Number(query.perPage);
  const before = query.before === null ? undefined : Number(query.before);
  const got = await PushHooksClient.listPushHooks(deps.collab, d.id, {
    // The Repo object clamps per_page and refuses a `before` that isn't a run id (422).
    ...(per === undefined || Number.isNaN(per) ? {} : { perPage: per }),
    ...(before === undefined ? {} : { before }),
  });
  const runs = got.runs.slice(0, got.limit);
  const last = runs.at(-1);
  const reg = got.registration;
  return {
    body: {
      registration:
        reg === null
          ? null
          : {
              githost_tree: reg.tree,
              register_sha: reg.bundle,
              hooks: reg.hooks,
              builtins: reg.builtins,
              // What its mods may do, as the repository's own bot: what register.ts declares, or the default.
              permissions: reg.permissions ?? MODS_DEFAULT_PERMISSIONS,
              // Who answers for them: whoever landed register.ts.
              landed:
                got.landed === null
                  ? null
                  : {
                      by: named(got.landed.by),
                      pull_request: got.landed.pull,
                    },
            },
      // New register.ts files registered today (UTC), of the day's limit.
      registering: {
        today: got.registering.count,
        limit: got.registering.limit,
        resets_at: iso(got.registering.resets),
      },
      // Its schedule hooks: when each runs next, and how its last run went (its run's id in runs).
      schedules: got.schedules.map((x) => ({
        hook: x.hook,
        every: x.every,
        at: x.at,
        next_run_at: iso(x.next),
        last_run:
          x.last === null
            ? null
            : {
                id: x.last.run,
                due_at: iso(x.last.due),
                ran_at: iso(x.last.at),
                outcome: x.last.outcome,
              },
      })),
      runs: runs.map((r) => ({
        id: r.seq,
        // A run no ref update set off has a cause instead.
        ref: r.ref === "" ? null : r.ref,
        before: r.old === "" ? null : r.old,
        after: r.new === "" ? null : r.new,
        cause:
          r.cause === undefined
            ? null
            : {
                event: r.cause.event,
                // What it was about: {type: "issue", id: "12"}, {type: "release", id: "v1.0"}.
                subject: r.cause.subject,
                by: { login: r.cause.by.login },
              },
        hook: r.hook,
        event: r.event,
        outcome: r.outcome,
        message: r.message,
        duration_ms: r.ms,
        register_sha: r.bundle,
        pusher: { login: r.agent },
        created_at: iso(r.at),
      })),
    },
    next:
      got.runs.length > got.limit && last !== undefined
        ? { perPage: got.limit, before: last.seq }
        : null,
  };
}
