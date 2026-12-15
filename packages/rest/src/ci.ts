// CI's REST writes (docs/api/v3.md): a check run an app or agent reports, and a commit status.
// The Repo object records each on the caller's seal and decides who may (`checks:write`); rest
// turns GitHub's body into Repo's (ISO times into milliseconds) and shapes the answer with its
// creator's name.
//
// Each write: the repository (1), the Repo object (1), the creator's name (1).

import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import { checkRunShape, statusShape } from "@githost/github-shapes/ci";
import type { Shaping } from "@githost/github-shapes/people";
import type { Account } from "@githost/github-shapes/users";
import { createCheck, createStatus } from "@githost/repo/ci-client";
import type * as Ci from "@githost/repo/ci";
import { invalid, oneOf, record, text, time, type Body } from "./body.ts";
import type { Deps } from "./deps.ts";
import { namesOf, notFound } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  createCheckRun: 3,
  createStatus: 3,
} as const;

export type { Body } from "./body.ts";

const STATUSES = ["queued", "in_progress", "completed"] as const;
const CONCLUSIONS = [
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
] as const;
const STATES = ["error", "failure", "pending", "success"] as const;

/** A commit's full object id, as GitHub's `head_sha` and `:sha` name it. */
function oidOf(v: string | undefined, key: string): string {
  if (v === undefined || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(v))
    throw invalid(key + " must be a full commit sha");
  return v;
}

/** The repository by name, or 404. 1 call. */
async function repoNamed(
  deps: Deps,
  owner: string,
  name: string,
): Promise<DirectoryRepo> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return d;
}

/** The Shaping of `d`'s answers, with the name of the account (and agent's owner) that wrote it. */
async function shapingFor(
  deps: Deps,
  d: DirectoryRepo,
  creator: { readonly accountId: number; readonly ownerId: number | null },
): Promise<Shaping> {
  const names = await namesOf(
    deps,
    [],
    creator.ownerId === null
      ? [creator.accountId]
      : [creator.accountId, creator.ownerId],
  );
  return {
    origin: deps.origin,
    repo: { id: d.id, owner: d.owner, name: d.name },
    people: (id: number): Account =>
      names.accounts.get(id) ?? { id, login: "ghost", type: "User" },
  };
}

/**
 * `POST /repos/:owner/:repo/check-runs {name, head_sha, status?, conclusion?, details_url?,
 * external_id?, started_at?, completed_at?, output?}`: a check run at a commit, its creator the
 * caller. Annotations aren't stored for a reported check run yet, so a body with any is refused
 * rather than having them dropped. 3 calls.
 */
export async function createCheckRun(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  const checkName = text(b, "name");
  if (checkName === undefined || checkName === "")
    throw invalid("name is required");
  const output = record(b, "output");
  const annotations = output?.["annotations"];
  if (Array.isArray(annotations) && annotations.length > 0)
    throw invalid("output.annotations aren't supported on a check run yet");
  if (b["actions"] !== undefined)
    throw invalid("actions aren't supported on a check run yet");
  const write: Ci.CheckWrite = {
    name: checkName,
    headOid: oidOf(text(b, "head_sha"), "head_sha"),
    status: oneOf(b, "status", STATUSES),
    conclusion: oneOf(b, "conclusion", CONCLUSIONS),
    detailsUrl: text(b, "details_url"),
    externalId: text(b, "external_id"),
    startedAt: time(b, "started_at"),
    completedAt: time(b, "completed_at"),
    output:
      output === undefined
        ? undefined
        : {
            title: text(output, "title"),
            summary: text(output, "summary"),
            text: text(output, "text"),
          },
  };
  const d = await repoNamed(deps, owner, name);
  const c = await createCheck(deps.collab, d.id, write);
  return checkRunShape(await shapingFor(deps, d, c.creator), c);
}

/**
 * `POST /repos/:owner/:repo/statuses/:sha {state, context?, description?, target_url?}`: a commit
 * status; the newest per context counts. 3 calls.
 */
export async function createCommitStatus(
  deps: Deps,
  owner: string,
  name: string,
  sha: string,
  b: Body,
) {
  const state = oneOf(b, "state", STATES);
  if (state === undefined) throw invalid("state is required");
  const create: Ci.StatusCreate = {
    state,
    context: text(b, "context"),
    description: text(b, "description"),
    targetUrl: text(b, "target_url"),
  };
  const oid = oidOf(sha, "sha");
  const d = await repoNamed(deps, owner, name);
  const x = await createStatus(deps.collab, d.id, oid, create);
  return statusShape(await shapingFor(deps, d, x.creator), x);
}
