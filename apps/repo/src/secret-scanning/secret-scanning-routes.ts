// The secret-scanning aspect's routes within the repository's object `r<repoId>`: push protection's bypasses, as
// GitHub's (POST /repos/{o}/{r}/secret-scanning/push-protection-bypasses). Only the pusher whose push was refused
// sees or takes a placeholder; anyone else is answered 404, as GitHub answers them.
import {
  FRONTS,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

const SECRET_SCANNING_ROUTES: readonly Route[] = [
  {
    aspect: "secret-scanning",
    method: "POST",
    path: "/secret-scanning/push-protection-bypasses",
    accepts: [principal, COLLAB],
    subrequests: 0,
    summary:
      "{reason: false_positive | used_in_tests | will_fix_later, placeholder_id}: the pusher whose push named the placeholder takes its bypass, so that token doesn't refuse their pushes here for 3 hours, audited. {reason, expire_at, token_type}, as GitHub's; 404 for anyone else, an unknown placeholder, or push protection off; 422 a bad reason. Rows: the repository and the placeholder read; the placeholder updated (with its two index entries), and the audit entry, its act and its copy queued. The round doesn't reach it, so these are a first guess to correct.",
    rows: { read: 20, written: 20 },
  },
  {
    aspect: "secret-scanning",
    method: "GET",
    path: "/secret-scanning/unblock-secret/:placeholder",
    accepts: [principal, COLLAB],
    subrequests: 0,
    summary:
      "One placeholder, to its pusher alone (the unblock page): {placeholder_id, token_type, token_type_display_name, commit, path, line, reason, expire_at}. 404 for anyone else. Rows: the repository and the placeholder, by key; nothing written.",
    rows: { read: 10, written: 0 },
  },
];

export { SECRET_SCANNING_ROUTES };
