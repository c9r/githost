// Repository naming for CI. Repositories are `owner/name`; a flat name means
// `acceptance/<name>`. Everything in ci/ goes through these functions.

import { parseRepo } from "../accounts/names";

/** The Repo DO name for `owner/name` (its full name; repoStub lowercases), or null if no such repository can exist. */
export function repoDoName(owner: string, name: string): string | null {
  return parseRepo(`${owner}/${name}`)?.full ?? null;
}

/** `owner/name` as shown in URLs and payloads, and lowercased in R2 keys. */
export const fullName = (owner: string, name: string) => `${owner}/${name}`;

/** Accept `owner/name`, or a flat name (an acceptance repository). */
export function splitRepo(repo: string): { owner: string; name: string } | null {
  const parts = repo.split("/");
  if (parts.length === 1) return { owner: "acceptance", name: parts[0] };
  if (parts.length === 2 && parts[0] && parts[1]) return { owner: parts[0], name: parts[1] };
  return null;
}

/** R2 keys: live parts and whole logs, per job. */
export const liveKey = (full: string, jobId: number, seq: number) => `ci/live/${full.toLowerCase()}/${jobId}/${seq}`;
export const logKey = (full: string, jobId: number) => `ci/logs/${full.toLowerCase()}/${jobId}`;
