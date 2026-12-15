// Provenance's own writes (docs/api/record.md, "Provenance"): attaching a session to commits whose
// push the Repo object recorded. The Repo object decides everything (contents:write, then per
// commit its pusher, the pusher's owner or a repository admin, once per commit); this is its answer
// as the fronts give it, the gateway's shape: 201 with the session, or the refusal naming the
// commits at fault.
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Provenance from "@githost/repo/provenance";
import * as ProvenanceClient from "@githost/repo/provenance-client";
import type { Deps } from "./deps.ts";
import { notFound, signedIn } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = { attachSessions: 2 } as const;

/** An attach's answer as a front sends it: its status and body. */
export type AttachShaped = {
  readonly status: 201 | 403 | 422;
  readonly body: Readonly<Record<string, unknown>>;
};

function invalid(message: string): HttpError {
  return new HttpError({ status: 422, type: "validation", message });
}

/** The gateway's refusal body, its `documentation_url` under `origin`. */
export function attachShape(
  origin: string,
  answer: Provenance.AttachAnswer,
): AttachShaped {
  if (answer.ok)
    return {
      status: 201,
      body: {
        session: answer.session,
        via: answer.via,
        commits: answer.commits,
      },
    };
  return {
    status: answer.status,
    body: {
      message: answer.message,
      commits: answer.commits,
      documentation_url: origin + "/docs/api/record#provenance",
    },
  };
}

/**
 * `POST /api/v3/repos/:owner/:repo/provenance/sessions` `{commits, session}`: the Repo object checks
 * each SHA and the session; here only their types. 2 calls: the repository, the attach.
 */
export async function attachSessions(
  deps: Deps,
  owner: string,
  name: string,
  body: Readonly<Record<string, unknown>>,
): Promise<AttachShaped> {
  signedIn(deps);
  const commits: unknown = body["commits"];
  const session: unknown = body["session"];
  if (
    !Array.isArray(commits) ||
    !commits.every((c): c is string => typeof c === "string")
  )
    throw invalid("commits must be a non-empty list of full commit SHAs");
  if (typeof session !== "string") throw invalid("session must be a URL");
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  return attachShape(
    deps.origin,
    await ProvenanceClient.attachSessions(
      deps.collab,
      repo.id,
      commits,
      session,
    ),
  );
}
