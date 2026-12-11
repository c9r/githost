// Triggering: the `ci` queue's consumer (program repo, projects/platform/MODEL.md §5). The events
// router gives it `push` and `pull_request` envelopes unchanged; each one that can start
// workflows becomes a dispatch to the runner, which reads `.github/workflows/*.yml` at the
// commit and decides which workflows its `on:` filters select (the gateway never reads trees).
//
// Bounded by construction (charter): per invocation, one Repo DO call per repository in the
// batch, at most MAX_REPOS of them; messages for further repositories are retried, not dropped.
// The consumer never calls the runner: the DO records each dispatch pending and due now, and
// its alarm sends it (a few per alarm) and retries with backoff while no runner is up, the
// same path as API dispatches, so an event is acked as soon as its dispatch is recorded.
// At-least-once end to end: a redelivered event gets its first dispatch (same dispatchId) back
// from the DO, and a repeated registration of a dispatchId's workflow returns the same run.

import { JOB_ACTOR } from "../auth/jobtoken";
import { type Env, repoStub } from "../env";
import { fullName, repoDoName, splitRepo } from "./names";
import type { Dispatch } from "./store";

/** Repositories per invocation: one DO call each, well within the 16-subrequest budget. */
export const MAX_REPOS = 8;
/** Pull request actions that run `pull_request` workflows by default (GitHub's default types). */
export const PR_ACTIONS = new Set(["opened", "synchronize", "reopened"]);
const ZERO = "0".repeat(40);
const RETRY_S = 30;

/** The envelope (MODEL.md §5), as much of it as triggering reads. */
export interface Envelope {
  id: string;
  type: string;
  action: string | null;
  repo: { full_name: string };
  actor: { login: string };
  payload: Record<string, unknown>;
}

type NewDispatch = Omit<Dispatch, "dispatchId">;

/** The dispatch an event asks for, or null when it can't start a workflow. Pure. */
export function dispatchFor(ev: Envelope): NewDispatch | null {
  const p = ev.payload ?? {};
  // As on GitHub: what a job's GITHUB_TOKEN does starts no workflow runs (no loops).
  if (ev.actor?.login === JOB_ACTOR) return null;
  if (ev.type === "push") {
    const ref = typeof p.ref === "string" ? p.ref : "";
    const after = typeof p.after === "string" ? p.after : "";
    // Branches and tags only (not refs/reviews/*, refs/for/*); deletions run nothing.
    if (!/^refs\/(heads|tags)\//.test(ref) || !/^[0-9a-f]{40}$/.test(after) || after === ZERO || p.deleted === true) return null;
    const before = typeof p.before === "string" && /^[0-9a-f]{40}$/.test(p.before) ? p.before : undefined;
    return { repo: ev.repo.full_name, event: "push", sha: after, ref, ...(before ? { before } : {}), actor: ev.actor.login };
  }
  if (ev.type === "pull_request") {
    if (!ev.action || !PR_ACTIONS.has(ev.action)) return null;
    const pr = p.pull_request as
      | {
          number?: unknown;
          head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown; fork?: unknown } | null };
          base?: { ref?: unknown; sha?: unknown };
          user?: { login?: unknown } | null;
          title?: unknown;
        }
      | undefined;
    const number = Number(pr?.number ?? p.number);
    const head = pr?.head;
    const base = pr?.base;
    if (!Number.isInteger(number) || typeof head?.sha !== "string" || !/^[0-9a-f]{40}$/.test(head.sha) || typeof head.ref !== "string") return null;
    // base.sha is null when the base branch doesn't exist yet (collab): the zero id then.
    if (typeof base?.ref !== "string" || !(base.sha === null || (typeof base.sha === "string" && /^[0-9a-f]{40}$/.test(base.sha)))) return null;
    const short = (r: string) => r.replace(/^refs\/heads\//, "");
    return {
      repo: ev.repo.full_name,
      event: "pull_request",
      sha: head.sha,
      // GitHub runs PR workflows at refs/pull/<n>/merge; we run the head commit, named so.
      ref: `refs/pull/${number}/head`,
      actor: ev.actor.login,
      // head.ref is a branch, or refs/reviews/<n> for a PR opened by pushing to refs/for/*.
      pr: {
        number, baseRef: short(base.ref), baseSha: (base.sha as string | null) ?? ZERO, headRef: short(head.ref), action: ev.action,
        ...(typeof pr?.title === "string" && pr.title ? { title: pr.title.slice(0, 256) } : {}),
        // A head in another repository (a fork) runs without secrets and with a read-only token,
        // and waits for a writer's approval unless its author can write here (store.ts holdsFork).
        ...(fromFork(ev.repo.full_name, head.repo)
          ? {
              fork: true,
              author: typeof pr?.user?.login === "string" ? pr.user.login : ev.actor.login,
              ...(typeof head.repo?.full_name === "string" ? { headRepo: head.repo.full_name } : {}),
            }
          : {}),
      },
    };
  }
  return null;
}

/**
 * Is a pull request's head in another repository? Event payloads (collab) leave head.repo out
 * for a head in the same repository, give {full_name, fork: true} for a fork, and null for a
 * fork that has since been deleted (GitHub's "unknown repository"): still a fork's code. GitHub's
 * REST shape always has it, so a full_name other than the base's counts too.
 */
export function fromFork(base: string, repo: { full_name?: unknown; fork?: unknown } | null | undefined): boolean {
  if (repo === null) return true;
  if (!repo) return false;
  if (repo.fork === true) return true;
  return typeof repo.full_name === "string" && repo.full_name.toLowerCase() !== base.toLowerCase();
}

/** The `ci` queue consumer. */
export async function ciConsumer(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  // Decide per message; ack what runs nothing; take at most MAX_REPOS repositories; retry the rest.
  const byRepo = new Map<string, { msg: Message<unknown>; eventId: string; dispatch: NewDispatch }[]>();
  for (const msg of batch.messages) {
    const ev = msg.body as Envelope;
    const d = ev && typeof ev === "object" && typeof ev.id === "string" && ev.repo?.full_name ? dispatchFor(ev) : null;
    const r = d && splitRepo(d.repo);
    const doName = r && repoDoName(r.owner, r.name);
    if (!d || !r || !doName) {
      msg.ack();
      continue;
    }
    // The runner's paths are owner/name; today's envelopes may name acceptance repos flat.
    d.repo = fullName(r.owner, r.name);
    const list = byRepo.get(doName);
    if (!list && byRepo.size >= MAX_REPOS) {
      msg.retry({ delaySeconds: 1 });
      continue;
    }
    if (list) list.push({ msg, eventId: ev.id, dispatch: d });
    else byRepo.set(doName, [{ msg, eventId: ev.id, dispatch: d }]);
  }
  for (const [doName, items] of byRepo) {
    try {
      await repoStub(env, doName).ci("triggerDispatches", {
        repo: items[0].dispatch.repo,
        items: items.map(({ eventId, dispatch }) => ({ eventId, dispatch })),
      });
    } catch (e) {
      console.error(`ci trigger: ${doName}: ${(e as Error).message}`);
      for (const it of items) it.msg.retry({ delaySeconds: RETRY_S });
      continue;
    }
    for (const it of items) it.msg.ack();
  }
}
