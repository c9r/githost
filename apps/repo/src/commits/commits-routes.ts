// The commits aspect's routes within the repository's object `r<repoId>`: a commit githost makes on
// the caller's behalf. (GET /commits/:oid/pulls, under the same segment, is the pulls aspect's.)
import {
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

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
    rows: { read: 140, written: 92 },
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
];

export { COMMITS_ROUTES };
