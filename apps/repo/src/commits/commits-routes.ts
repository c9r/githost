// The commits aspect's routes within the repository's object `r<repoId>`: a commit githost makes on
// the caller's behalf. (GET /commits/:oid/pulls, under the same segment, is the pulls aspect's.)
import {
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** RepoService calling its own object on the caller's seal, for a file uploaded from a page: S(repo, "uploads"). */
const UPLOADS = service(["repo"], "uploads");

const COMMITS_ROUTES: readonly Route[] = [
  {
    aspect: "commits",
    method: "POST",
    path: "/commits",
    // The fronts' writes (mcp's commit_files, the record's and the web's edits) on the caller's seal.
    accepts: [principal, job, service(FRONTS, "collab")],
    subrequests: 14,
    summary:
      "File edits on a branch as one commit by the caller (commits-ops.ts): {branch? (default HEAD's branch), expect?, from?, message?, edits: [{path, content | contentBase64 | delete, base?, mode?}]}. 201 Commits.Committed; 409 a stale tip or a file changed since its base (named; type changed, or gone when none of them is there now), 404 no such branch, 422 the request, 403 path grants or the plan. can() 1, the Tenant's reserve 1, the directory's login ≤1, the engine's reach 1 for a commit id in from, then its tries' ≤10 (the engine's dirs 1, putPack 1, and the push hooks' ≤3 when one could match): three tries when the branch moves meanwhile, two with hooks, then 409.",
    // Up to MAX_EDITS (100) staged files add theirs: each receive read twice (before the
    // reserve and again in the transaction) and taken, its pack's row, and its settle's message.
    rows: { read: 140 + 100 * 4, written: 92 + 100 * 8 },
  },
  {
    aspect: "commits",
    method: "POST",
    path: "/commits/file",
    accepts: [principal, service(FRONTS, "collab")],
    subrequests: 34,
    summary:
      "One text file saved from an editor, as one commit by the caller (commits-save.ts): {branch, from?, path, was? (a rename), base: <blob opened> | null, contentBase64, message}. 200 Commits.Saved: saved, merged with an edit that landed since base when they changed different lines; else saved: false with the file now, the draft and the passages both changed. 409 exists a rename onto another file, 404 no such branch, 422 the request, 403 path grants or the plan. can() ≤2, a renamed file's read 1, two rounds of a commit ≤12, a read 1 and a merge 1, and the record's settle ≤3 on the default branch.",
  },
  {
    aspect: "commits",
    method: "POST",
    path: "/commits/staged",
    accepts: [UPLOADS],
    subrequests: 2,
    summary:
      "RepoService only, on the caller's seal: a file uploaded from a page before its commit (commits-stage.ts). {branch, size} → 201 {id, key, bytes, grant}: a receive holding the file's one-blob pack's bytes for a day, `key` where the engine stores it under `grant`, `bytes` its length. 422 size outside 0 to 25 MiB, or a caller with no account; 403 contents:write on the branch; 402 over the plan. can() 1, the Tenant's reserve 1.",
    // The receive (its row and indexes) and its expiry's queued message.
    rows: { read: 30, written: 10 },
  },
  {
    aspect: "commits",
    method: "POST",
    path: "/commits/staged/:id([0-9a-f-]{36})",
    accepts: [UPLOADS],
    subrequests: 1,
    summary:
      "RepoService only, on the caller's seal: {branch, blob} names the blob a staged receive's stored pack holds, which a commit's edit may then name as `staged`. 409 gone when it expired, isn't the caller's, or already has one. can() 1.",
    rows: { read: 30, written: 4 },
  },
];

/** RepoService's upload stream (commits-service.ts): a file's bytes between the caller and the engine. */
const COMMITS_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "commits",
    method: "POST",
    path: "/repos/:repoId(\\d+)/uploads",
    accepts: [principal, service(FRONTS, "collab")],
    subrequests: 3,
    summary:
      "Upload a file before its commit (githost/githost#286): `?branch=`, the body its bytes (0 to 25 MiB), Content-Length required (411 without) → 201 {id, blob, size}. A commit's edit names it as `staged: id` within a day. The object stages it (1: can(), the Tenant's reserve), the engine stores it as a one-blob pack as it streams (1), the object names its blob (1). 400 a body of another length.",
  },
];

export { COMMITS_ROUTES, COMMITS_SERVICE_ROUTES };
