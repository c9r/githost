// The watches aspect's routes, within the repository's object `r<repoId>`. Each is can() once (one
// subrequest), then local SQL; a write's Inbox copy follows on the outbox stream, in its transaction,
// so nothing here calls out. Readers may watch (contents:read), as on the gateway; a watch is always
// the caller's own.
import {
  FRONTS,
  principal,
  type Route,
  service,
} from "@githost/lib/route-table";

/** The caller's own seal, or a front's call on it (mcp's watch tools): can() checks the caller either way. */
const mine = [principal, service(FRONTS, "collab")];

const WATCHES_ROUTES: readonly Route[] = [
  {
    aspect: "watches",
    method: "GET",
    path: "/watches",
    accepts: mine,
    subrequests: 1,
    summary:
      "The caller's watches on this repository, by id (contents:read). Watches.Page.",
  },
  {
    aspect: "watches",
    method: "GET",
    path: "/watches/:watchId",
    accepts: mine,
    subrequests: 1,
    summary: "One of the caller's watches (contents:read). Watches.Val.",
  },
  {
    aspect: "watches",
    method: "PUT",
    path: "/watches/:watchId",
    accepts: mine,
    subrequests: 1,
    summary:
      "Create or replace the caller's watch (contents:read): {ref?: branch or full ref, null the default branch; paths: ≤10 globs}. A push by someone else that changes a matching path rings it once, then it holds until its thread is read. A replaced watch is kept as a version. ≤1,000 globs a repository (422). Watches.PutAnswer, 201 when created.",
  },
  {
    aspect: "watches",
    method: "PUT",
    path: "/watches/:watchId/once",
    accepts: mine,
    subrequests: 1,
    summary:
      "Create or replace the caller's watch on one thing: {thing: run/41, commit/<sha>, issue/12 or pull/7; why: their reason, ≤500 characters}. They're told once when it's done, or after 30 days, and the watch is gone. Takes the thing's own read permission (builds: actions and checks). ≤50 an account (422). Watches.OnceAnswer: 201 with the watch, or 200 with what happened when it's done already.",
  },
  {
    aspect: "watches",
    method: "DELETE",
    path: "/watches/:watchId",
    accepts: mine,
    subrequests: 1,
    summary:
      "Remove the caller's watch (contents:read); it's kept as a version, restorable. 204; 404 when there's none.",
  },
  {
    aspect: "watches",
    method: "GET",
    path: "/watches/:watchId/versions",
    accepts: mine,
    subrequests: 1,
    summary:
      "The caller's watch's prior versions, newest first (?before, limit ≤100), a removed one's too.",
  },
  {
    aspect: "watches",
    method: "POST",
    path: "/watches/:watchId/versions/restore",
    accepts: mine,
    subrequests: 1,
    summary:
      "Put the caller's watch back as {version} kept it, also after a removal; what it replaces is kept in turn. Watches.PutAnswer.",
  },
];

export { WATCHES_ROUTES };
