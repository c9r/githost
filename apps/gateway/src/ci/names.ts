// Repository naming for CI. Repositories are `owner/name`; a flat name means
// `acceptance/<name>`. Everything in ci/ goes through these functions.

import { parseRepo } from "../accounts/names";

/** The Repo DO name for `owner/name` (its full name; repoStub lowercases), or null if no such repository can exist. */
export function repoDoName(owner: string, name: string): string | null {
  return parseRepo(`${owner}/${name}`)?.full ?? null;
}

/** `owner/name` as shown in URLs and payloads. */
export const fullName = (owner: string, name: string) => `${owner}/${name}`;

/** Accept `owner/name`, or a flat name (an acceptance repository). */
export function splitRepo(
  repo: string,
): { owner: string; name: string } | null {
  const parts = repo.split("/");
  if (parts.length === 1) return { owner: "acceptance", name: parts[0] };
  if (parts.length === 2 && parts[0] && parts[1])
    return { owner: parts[0], name: parts[1] };
  return null;
}

/**
 * R2 keys, under the repository's storage key (`r<id>`, never its name, which a rename, transfer or
 * delete-and-recreate would reuse): `ci/<key>/<kind>/…`, except live log parts, which live under
 * `ci/live/<key>/…` so one bucket lifecycle rule on `ci/live/` expires them (nothing deletes them by
 * request; R2 lifecycle prefixes can't wildcard). A repository's delete sweeps both prefixes.
 */
export const liveKey = (key: string, jobId: number, seq: number) =>
  `ci/live/${key}/${jobId}/${seq}`;
export const logKey = (key: string, jobId: number) => `ci/${key}/logs/${jobId}`;
/** A check run's output.text and steps past 90 days (ci/retention.ts): kept forever, exported. */
export const checkArchiveKey = (key: string, checkId: number) =>
  `ci/${key}/checks/${checkId}.json`;
