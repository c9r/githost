// Triggering: the `ci` queue's consumer (program repo, projects/platform/MODEL.md §5). The events
// router gives it `push`, `pull_request` and `merge_group` envelopes unchanged; each one that can start
// workflows becomes a dispatch to the runner, which reads `.github/workflows/*.yml` at the
// commit and decides which workflows its `on:` filters select (the gateway never reads trees).
//
// Bounded by construction (charter): per invocation, one Repo DO call per repository in the
// batch, at most MAX_REPOS of them. The queue's max_batch_size is MAX_REPOS, so a batch never names
// more; past it (a batch larger than configured), messages are retried, not dropped.
// The consumer never calls the runner: the DO records each dispatch pending and due now, and
// its alarm sends it (a few per alarm) and retries with backoff while no runner is up, the
// same path as API dispatches, so an event is acked as soon as its dispatch is recorded.
// At-least-once end to end: a redelivered event gets its first dispatch (same dispatchId) back
// from the DO, and a repeated registration of a dispatchId's workflow returns the same run.

import type { Message, MessageBatch } from "@cloudflare/workers-types";
import { cutText } from "../text-cut";
import { JOB_ACTOR } from "../auth/jobtoken";
import { type Env, repoStub } from "../env";
import { isNamed } from "../crossed";
import { fullName, repoDoName, splitRepo } from "./names";
import type { Dispatch } from "./store";

/** Repositories per invocation, and the ci queue's max_batch_size: one DO call each, well within the 16-subrequest budget. */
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

/**
 * A queue message's body as an envelope, or undefined when it can't be one (no id, no repository).
 * Bodies are any producer's JSON: what triggering reads is checked here, once. An envelope
 * without an actor or a payload reads as one with neither: no login, nothing in it.
 */
export function envelopeOf(body: unknown): Envelope | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { id, type, action, repo, actor, payload } = body as Record<
    string,
    unknown
  >;
  const full =
    typeof repo === "object" && repo !== null && "full_name" in repo
      ? repo.full_name
      : undefined;
  if (typeof id !== "string" || typeof full !== "string" || full === "")
    return undefined;
  const login =
    typeof actor === "object" && actor !== null && "login" in actor
      ? actor.login
      : undefined;
  return {
    id,
    type: typeof type === "string" ? type : "",
    action: typeof action === "string" ? action : null,
    repo: { full_name: full },
    actor: { login: typeof login === "string" ? login : "" },
    payload:
      typeof payload === "object" && payload !== null && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : {},
  };
}

type NewDispatch = Omit<Dispatch, "dispatchId">;
const SHA = /^[0-9a-f]{40}$/;

/** A merge group's fields, as GitHub's `merge_group` payload spells them. */
function mergeGroupOf(p: Record<string, unknown>) {
  const m = p.merge_group as
    | {
        head_sha?: unknown;
        head_ref?: unknown;
        base_sha?: unknown;
        base_ref?: unknown;
      }
    | undefined;
  if (typeof m?.head_ref !== "string" || !m.head_ref.startsWith("refs/heads/"))
    return undefined;
  return m as {
    head_sha?: unknown;
    head_ref: string;
    base_sha?: unknown;
    base_ref?: unknown;
  };
}

/**
 * The merge group whose runs an event ends, or undefined: `merge_group` `destroyed` (merged,
 * invalidated or dequeued). As on GitHub, its runs still going are cancelled. Pure.
 */
export function cancelFor(ev: Envelope): { ref: string } | undefined {
  if (ev.type !== "merge_group" || ev.action !== "destroyed") return undefined;
  const m = mergeGroupOf(ev.payload);
  return m !== undefined ? { ref: m.head_ref } : undefined;
}

/** The dispatch an event asks for, or undefined when it can't start a workflow. Pure. */
export function dispatchFor(ev: Envelope): NewDispatch | undefined {
  const p = ev.payload;
  // As on GitHub: what a job's GITHUB_TOKEN does starts no workflow runs (no loops).
  if (ev.actor.login === JOB_ACTOR) return undefined;
  if (ev.type === "push") {
    const ref = typeof p.ref === "string" ? p.ref : "";
    const after = typeof p.after === "string" ? p.after : "";
    // Branches and tags only (not refs/reviews/*, refs/for/*); deletions run nothing.
    if (
      !/^refs\/(heads|tags)\//.test(ref) ||
      !/^[0-9a-f]{40}$/.test(after) ||
      after === ZERO ||
      p.deleted === true
    )
      return undefined;
    // The engine found no workflow files at the new tip: nothing would run, so no runner starts
    // (a container each, in production). Only an explicit false: merges and the rest dispatch.
    if (p.has_workflows === false) return undefined;
    // Past the first refs of a push that start runs (repo.ts MAX_PUSH_WORKFLOWS): the pusher was told.
    if (p.workflows_skipped === true) return undefined;
    const before =
      typeof p.before === "string" && /^[0-9a-f]{40}$/.test(p.before)
        ? p.before
        : undefined;
    return {
      repo: ev.repo.full_name,
      event: "push",
      sha: after,
      ref,
      ...(before !== undefined ? { before } : {}),
      actor: ev.actor.login,
    };
  }
  if (ev.type === "pull_request") {
    if (ev.action === null || !PR_ACTIONS.has(ev.action)) return undefined;
    const pr = p.pull_request as
      | {
          number?: unknown;
          head?: {
            ref?: unknown;
            sha?: unknown;
            repo?: { full_name?: unknown; fork?: unknown } | null;
          };
          base?: { ref?: unknown; sha?: unknown };
          user?: { login?: unknown } | null;
          title?: unknown;
        }
      | undefined;
    const number = Number(pr?.number ?? p.number);
    const head = pr?.head;
    const base = pr?.base;
    if (
      !Number.isInteger(number) ||
      typeof head?.sha !== "string" ||
      !/^[0-9a-f]{40}$/.test(head.sha) ||
      typeof head.ref !== "string"
    )
      return undefined;
    // base.sha is null when the base branch doesn't exist yet (collab): the zero id then.
    if (
      typeof base?.ref !== "string" ||
      !(
        base.sha === null ||
        (typeof base.sha === "string" && /^[0-9a-f]{40}$/.test(base.sha))
      )
    )
      return undefined;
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
        number,
        baseRef: short(base.ref),
        baseSha: base.sha ?? ZERO,
        headRef: short(head.ref),
        action: ev.action,
        ...(typeof pr?.title === "string" && pr.title !== ""
          ? { title: cutText(pr.title, 256) }
          : {}),
        // A head in another repository (a fork) runs without secrets and with a read-only token,
        // and waits for a writer's approval unless its author can write here (store.ts holdsFork).
        ...(fromFork(ev.repo.full_name, head.repo)
          ? {
              fork: true,
              author:
                typeof pr?.user?.login === "string"
                  ? pr.user.login
                  : ev.actor.login,
              ...(typeof head.repo?.full_name === "string"
                ? { headRepo: head.repo.full_name }
                : {}),
            }
          : {}),
      },
    };
  }
  // The merge queue (collab) asks for its required checks on the group's temporary ref:
  // `merge_group` workflows run at head_sha, their check runs land on it, and the queue reads them.
  if (ev.type === "merge_group") {
    if (ev.action !== "checks_requested") return undefined;
    const m = mergeGroupOf(p);
    if (
      m === undefined ||
      typeof m.head_sha !== "string" ||
      !SHA.test(m.head_sha)
    )
      return undefined;
    if (
      typeof m.base_ref !== "string" ||
      typeof m.base_sha !== "string" ||
      !SHA.test(m.base_sha)
    )
      return undefined;
    const baseRef = m.base_ref.startsWith("refs/")
      ? m.base_ref
      : `refs/heads/${m.base_ref}`;
    return {
      repo: ev.repo.full_name,
      event: "merge_group",
      sha: m.head_sha,
      ref: m.head_ref,
      actor: ev.actor.login,
      mergeGroup: { baseRef, baseSha: m.base_sha },
    };
  }
  return undefined;
}

/**
 * Is a pull request's head in another repository? Event payloads (collab) leave head.repo out
 * for a head in the same repository, give {full_name, fork: true} for a fork, and null for a
 * fork that has since been deleted (GitHub's "unknown repository"): still a fork's code. GitHub's
 * REST shape always has it, so a full_name other than the base's counts too.
 */
export function fromFork(
  base: string,
  repo: { full_name?: unknown; fork?: unknown } | null | undefined,
): boolean {
  if (repo === null) return true;
  if (repo === undefined) return false;
  if (repo.fork === true) return true;
  return (
    typeof repo.full_name === "string" &&
    repo.full_name.toLowerCase() !== base.toLowerCase()
  );
}

/** The `ci` queue consumer. */
export async function ciConsumer(
  batch: MessageBatch<unknown>,
  env: Env,
): Promise<void> {
  // Decide per message; ack what runs nothing; take at most MAX_REPOS repositories; retry the rest.
  type Item = { msg: Message<unknown>; eventId: string; repo: string } & (
    | { dispatch: NewDispatch }
    | { cancelGroup: string }
  );
  const byRepo = new Map<string, Item[]>();
  for (const msg of batch.messages) {
    const ev = envelopeOf(msg.body);
    if (ev === undefined) {
      msg.ack();
      continue;
    }
    const d = dispatchFor(ev);
    const c = d === undefined ? cancelFor(ev) : undefined;
    const work =
      d !== undefined
        ? { dispatch: d }
        : c !== undefined
          ? { cancelGroup: c.ref }
          : undefined;
    const r = work !== undefined ? splitRepo(ev.repo.full_name) : undefined;
    const doName = r !== undefined ? repoDoName(r.owner, r.name) : undefined;
    if (work === undefined || r === undefined || doName === undefined) {
      msg.ack();
      continue;
    }
    // The runner's paths are owner/name; today's envelopes may name acceptance repos flat.
    const repo = fullName(r.owner, r.name);
    if ("dispatch" in work) work.dispatch.repo = repo;
    const list = byRepo.get(doName);
    if (list === undefined && byRepo.size >= MAX_REPOS) {
      msg.retry({ delaySeconds: 1 });
      continue;
    }
    const item: Item = { msg, eventId: ev.id, repo, ...work };
    if (list !== undefined) list.push(item);
    else byRepo.set(doName, [item]);
  }
  for (const [doName, items] of byRepo) {
    // Each list starts with its first item, so this never skips.
    const [first] = items;
    if (first === undefined) continue;
    try {
      await repoStub(env, doName).ci("triggerDispatches", {
        repo: first.repo,
        items: items.map((it) =>
          "dispatch" in it
            ? { eventId: it.eventId, dispatch: it.dispatch }
            : { eventId: it.eventId, cancelGroup: it.cancelGroup },
        ),
      });
    } catch (e) {
      // No such repository (src/construct.ts): nothing to dispatch, so retrying would never succeed.
      if (isNamed(e, "NotFound")) {
        for (const it of items) it.msg.ack();
        continue;
      }
      console.error(`ci trigger: ${doName}: ${(e as Error).message}`);
      for (const it of items) it.msg.retry({ delaySeconds: RETRY_S });
      continue;
    }
    for (const it of items) it.msg.ack();
  }
}
