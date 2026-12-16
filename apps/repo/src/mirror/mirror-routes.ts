// Repo's `/mirror` (mirror-http.ts): a repository's mirror, for its admins.
import { principal, type Route } from "@githost/lib/route-table";

const MIRROR_ROUTES: readonly Route[] = [
  {
    aspect: "mirror",
    method: "GET",
    path: "/mirror",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The repository's mirror (members:admin): Mirror.View, or null when it has none.",
  },
  {
    aspect: "mirror",
    method: "PUT",
    path: "/mirror",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Set up the mirror (members:admin, a person who chose to): Mirror.PutBody. Its default branch and v* tags go to the remote from now on. 201 or 200 Mirror.View, and a first push. 409 not-public; 422 key-not-given when the key isn't given to the mirror or doesn't go to the remote's host. can (1), the keys object (1).",
  },
  {
    aspect: "mirror",
    method: "DELETE",
    path: "/mirror",
    accepts: [principal],
    subrequests: 1,
    summary:
      "No mirror any more (members:admin): nothing is pushed after. 204; 404 when there was none.",
  },
  {
    aspect: "mirror",
    method: "POST",
    path: "/mirror/push",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Push now (members:admin): 202 Mirror.View, pending. 404 when there's no mirror.",
  },
];

export { MIRROR_ROUTES };
