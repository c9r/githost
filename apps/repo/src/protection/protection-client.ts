// The protection aspect's typed client (backend-client): one function per route in
// protection-routes.ts, each one call to the repository's object `r<repoId>` on the caller's seal
// (or a front's on it). A pattern goes as one segment: `release/*` travels as `release%2F*`.
import { pathSegment as seg } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Protection from "./protection.ts";

const rulePath = (pattern: string): string => "/protection/" + seg(pattern);

/** `GET /protection`: every protected pattern with its rule, in the order they were protected. */
async function listRules(
  access: CollabAccess,
  repoId: number,
): Promise<Protection.Val[]> {
  return (await callRepo(access, repoId, "GET", "/protection")).json<
    Protection.Val[]
  >();
}

/** `GET /rules`: every rule as a reader sees them; `actors` asks whether the caller may change them. */
async function readRules(
  access: CollabAccess,
  repoId: number,
  actors: boolean,
): Promise<Protection.Rules> {
  return (
    await callRepo(access, repoId, "GET", actors ? "/rules?actors=1" : "/rules")
  ).json<Protection.Rules>();
}

/** `GET /protection/:pattern`: the rule written for exactly `pattern`; 404 when it isn't protected. */
async function getRule(
  access: CollabAccess,
  repoId: number,
  pattern: string,
): Promise<Protection.Val> {
  return (
    await callRepo(access, repoId, "GET", rulePath(pattern))
  ).json<Protection.Val>();
}

/** `PUT /protection/:pattern`: write its rule, protecting it if it wasn't. */
async function putRule(
  access: CollabAccess,
  repoId: number,
  pattern: string,
  rule: Protection.RuleWrite,
): Promise<Protection.Val> {
  return (
    await callRepo(access, repoId, "PUT", rulePath(pattern), rule)
  ).json<Protection.Val>();
}

/** `DELETE /protection/:pattern`: unprotect it; 404 when it isn't protected. */
async function deleteRule(
  access: CollabAccess,
  repoId: number,
  pattern: string,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", rulePath(pattern));
}

export { listRules, readRules, getRule, putRule, deleteRule };
