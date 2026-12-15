// `pushed` reactions (program project/hooks notebooks/pushed.md): after a push lands, the
// repository's hooks registered for `pushed` run from a queue, off the push path, at least once,
// and act through `$`: they return effects as data, which the gateway checks (check.ts) and the
// Repo DO applies at most once (store.ts takePushed). One job is a fixed 4 subrequests: Repo DO
// pushedJob, the engine's push-hooks answer (only when a matched hook reads paths), the Loader, and
// Repo DO pushedDone.
import { engineFetch } from "../budget";
import type { Env } from "../env";
import { ZERO_ID } from "../wire";
import { type CheckedReaction, checkPushed } from "./check";
import {
  callLoader,
  HOOKS_WALL_MS,
  HooksTimedOut,
  HOOKS_OFF,
  refMatches,
  specHeader,
} from "./push";
import type { EngineHooks, PushedPull, Registration } from "./types";

export { HOOK_ACTOR } from "./types";

/** What the Repo DO hands the queue's job for one push event (Repo.pushedJob). */
export interface PushedJob {
  key: string;
  packs: string[];
  reg: Registration;
  /** register.ts's JavaScript, for a cold isolate. */
  code: string;
  /** Indices of the `pushed` hooks that match the ref and haven't reacted to this event yet. */
  hooks: number[];
  /** Comments on issue files a reaction queued and nothing has committed yet (a retry's). */
  files: FileGroup[];
  /** Open pull requests from the ref or into it (e.pulls). */
  pulls: PushedPull[];
}

/** A branch's queued comments on issue files (Repo.pushedFiles): the paths the pusher must be allowed. */
export interface FileGroup {
  ref: string;
  toDefault: boolean;
  paths: string[];
}

/** What a push event says of the update (events/emit.ts RepoEvent, payload of `push`). */
export interface PushedUpdate {
  seq: number;
  ref: string;
  old: string;
  new: string;
  pusher: { name: string; kind: string };
}

/** The `pushed` hooks of `reg` that react to an update of `ref`, by index. */
export function pushedHooks(reg: Registration, ref: string): number[] {
  return reg.hooks.flatMap((h, i) =>
    h.event === "pushed" &&
    (h.ref === null || h.ref.some((p) => refMatches(p, ref)))
      ? [i]
      : [],
  );
}

/** Run the job's hooks on the update: the engine (when a hook reads paths), then the Loader. */
export async function react(
  env: Env,
  job: PushedJob,
  u: PushedUpdate,
): Promise<CheckedReaction[]> {
  const names = job.hooks.map((i) => job.reg.hooks[i]?.name ?? `#${i}`);
  const failAll = (why: string): CheckedReaction[] =>
    names.map((hook) => ({
      hook,
      outcome: "threw",
      message: why,
      ms: 0,
      effects: [],
    }));
  let hooks = job.hooks;
  let changes: NonNullable<EngineHooks["refs"]>[number]["changes"] = [];
  const reads = hooks.some((i) => {
    const h = job.reg.hooks[i];
    return h !== undefined && (h.paths !== null || h.content);
  });
  const outcomes = new Map<number, CheckedReaction>();
  if (reads && u.new !== ZERO_ID) {
    const res = await engineFetch(
      env,
      `${env.ENGINE_URL}/repos/${job.key}/push-hooks`,
      {
        method: "POST",
        headers: {
          "x-githost-secret": env.INTERNAL_SECRET ?? "",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          packs: job.packs,
          spec: specHeader(job.reg, "pushed"),
          commands: [[u.ref, u.old, u.new]],
        }),
      },
    );
    if (!res.ok)
      // A retry may read it: the queue retries a job that throws.
      throw new Error(`the engine couldn't read the push (${res.status})`);
    const got = await res.json<EngineHooks>();
    const r = got.refs?.find((x) => x.ref === u.ref);
    changes = r?.changes ?? [];
    const cut = new Set(r?.cut ?? []);
    hooks = hooks.filter((i) => {
      const h = job.reg.hooks[i];
      if (h === undefined) return false;
      if (cut.has(i) && !h.partial) {
        outcomes.set(i, {
          hook: h.name,
          outcome: "cut",
          message:
            "couldn't see all of this push (over 1,000 changed paths, or too large a tree); set partial: true to see part of it",
          ms: 0,
          effects: [],
        });
        return false;
      }
      return h.paths === null || changes.some((c) => c.m.includes(i));
    });
  } else
    // A deletion changes no paths: only hooks without paths react.
    hooks = hooks.filter((i) => job.reg.hooks[i]?.paths === null);
  if (hooks.length === 0) return [...outcomes.values()];
  const bundle = job.reg.bundle;
  if (bundle === null) return failAll("no register.ts is registered");
  if (env.HookLoader === undefined)
    return [
      ...outcomes.values(),
      ...hooks.map((i): CheckedReaction => ({
        hook: job.reg.hooks[i]?.name ?? `#${i}`,
        outcome: "skipped",
        message: HOOKS_OFF,
        ms: 0,
        effects: [],
      })),
    ];
  let got: unknown;
  const t = Date.now();
  try {
    got = await callLoader<unknown>(
      env,
      job.key,
      bundle,
      () => Promise.resolve(job.code),
      (w) =>
        w.pushed({
          pusher: u.pusher,
          ref: u.ref,
          old: u.old,
          new: u.new,
          seq: u.seq,
          changes: changes.filter((c) => c.m.some((i) => hooks.includes(i))),
          hooks,
          pulls: job.pulls,
        }),
    );
  } catch (e) {
    const why =
      e instanceof HooksTimedOut
        ? `timed out after ${HOOKS_WALL_MS / 1000} s`
        : `couldn't run: ${e instanceof Error ? e.message : String(e)}`;
    return [
      ...outcomes.values(),
      ...hooks.map((i): CheckedReaction => ({
        hook: job.reg.hooks[i]?.name ?? `#${i}`,
        outcome: e instanceof HooksTimedOut ? "timeout" : "threw",
        message: why,
        ms: Date.now() - t,
        effects: [],
      })),
    ];
  }
  const checked = checkPushed(
    got,
    hooks.map((i) => job.reg.hooks[i]?.name ?? `#${i}`),
    HOOKS_WALL_MS,
  );
  // A reaction has no remote: lines to log to: a hook's $.log lines are its run's message, when
  // nothing else is (checkPushed has capped and cleaned them).
  // The isolate's clock stands still between I/O: each run records the Loader call, isolate start
  // included, timed here across it (as push.ts judge does).
  const took = Date.now() - t;
  const runs = checked.runs.map((r0) => {
    const r = { ...r0, ms: took };
    if (r.message !== null) return r;
    const said = checked.logs.filter((l) => l.startsWith(`${r.hook}: `));
    return said.length === 0 ? r : { ...r, message: said.join("\n") };
  });
  return [...outcomes.values(), ...runs];
}
