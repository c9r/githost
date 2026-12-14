// The `pushed` queue's consumer (program project/hooks notebooks/pushed.md): one push event an
// invocation (max_batch_size 1), for which the router saw `pushed_hooks: true`. Subrequests: Repo
// DO pushedJob 1, engine ≤ 1, Loader 1, Repo DO pushedDone 1 (which flushes its own events): 4.
// Comments on issue files are commits: the pusher's authority (authorizeAs, 3), then one Repo DO
// pushedFiles a branch, at most PUSHED_FILE_COMMENTS (3), each called again on the last try to
// record a failure: ≤ 4 + 3 + 6 = 13.
// A job that throws is retried by the queue; on its last delivery the hooks' runs say it failed,
// so the hook's owner sees it rather than a dead letter nobody reads.
import type { MessageBatch } from "@cloudflare/workers-types";
import { parseRepo } from "../accounts/names";
import { authorizeAs } from "../auth/authorize";
import type { Env } from "../env";
import { repoStub } from "../env";
import { actorId, type QueueBody, type RepoEvent } from "../events/emit";
import type { CheckedReaction } from "./check";
import { type PushedUpdate, react } from "./pushed";

/**
 * The delivery after which the queue gives up: githost-pushed's max_retries is 10 (wrangler.jsonc,
 * wrangler.production.jsonc), so the 11th.
 */
export const PUSHED_LAST_ATTEMPT = 11;

type PushPayload = {
  ref: string;
  before: string;
  after: string;
  pushed_hooks?: boolean | undefined;
};

export async function pushedConsumer(
  batch: MessageBatch<QueueBody>,
  env: Env,
): Promise<void> {
  // One envelope an invocation, in code as well as config: the rest come back.
  for (const msg of batch.messages.slice(1)) msg.retry();
  for (const msg of batch.messages.slice(0, 1)) {
    try {
      await handle(env, msg.body, msg.attempts >= PUSHED_LAST_ATTEMPT);
      msg.ack();
    } catch (e) {
      console.error(`pushed queue: ${(e as Error).message}`);
      msg.retry();
    }
  }
}

async function handle(env: Env, b: QueueBody, last: boolean): Promise<void> {
  if (b.type !== "push") return;
  const e = b as RepoEvent;
  const p = e.payload as PushPayload;
  if (p.pushed_hooks !== true) return;
  const rn = parseRepo(e.repo.full_name);
  if (rn === undefined) return;
  const stub = repoStub(env, rn.full);
  const u: PushedUpdate = {
    seq: e.seq,
    ref: p.ref,
    old: p.before,
    new: p.after,
    pusher: { name: e.actor.login, kind: e.actor.kind ?? "user" },
  };
  const job = await stub.pushedJob(u.seq, u.ref);
  if (job === null) return;
  const failed = (err: unknown) =>
    `failed after ${PUSHED_LAST_ATTEMPT} tries: ${err instanceof Error ? err.message : String(err)}`;
  let files = job.files;
  if (job.hooks.length > 0) {
    let runs: CheckedReaction[];
    try {
      runs = await react(env, job, u);
    } catch (err) {
      if (!last) throw err;
      // Out of retries: said in the hooks' runs, applying nothing.
      runs = job.hooks.map((i) => ({
        hook: job.reg.hooks[i]?.name ?? `#${i}`,
        outcome: "threw",
        message: failed(err),
        ms: 0,
        effects: [],
      }));
    }
    if (runs.length > 0) files = await stub.pushedDone(u, u.pusher, runs);
  }
  if (files.length === 0) return;
  // A hook writes an issue file with the pusher's authority: their push to its branch, and their
  // path grants over the comments' paths (as conversations/routes.ts checks a person's).
  const who = await authorizeAs(
    env,
    { login: e.actor.login, id: actorId(e.actor) },
    rn,
  );
  for (const g of files) {
    const can = who.can("contents:write", g.ref);
    const paths = can.ok ? who.paths().check(g.paths, true, g.toDefault) : null;
    const refused = !can.ok
      ? `${u.pusher.name} may not push to ${g.ref}`
      : paths !== null && !paths.ok
        ? paths.reason
        : null;
    try {
      await stub.pushedFiles(u.seq, g.ref, refused);
    } catch (err) {
      if (!last) throw err;
      await stub.pushedFiles(u.seq, g.ref, failed(err));
    }
  }
}
