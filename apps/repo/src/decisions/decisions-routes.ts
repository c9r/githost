// The decisions aspect's routes, within the repository's object `r<repoId>`. Bounds as
// issues-routes.ts: can() once (one subrequest), then one transaction; deciding's effects (a
// review, auto-merge) are writes in that transaction, and nothing here calls out.
import {
  anonymous,
  job,
  principal,
  type Route,
} from "@githost/lib/route-table";

const read = [anonymous, principal, job];
const write = [principal];

const DECISIONS_ROUTES: readonly Route[] = [
  {
    aspect: "decisions",
    method: "GET",
    path: "/decisions",
    accepts: read,
    subrequests: 1,
    summary:
      "Decisions, most recently changed first (issues:read): ?state=open|closed|all (open), for=<account id>|me (held by), kind, subject, page, per_page (≤100). Each with the caller's `viewer` (what they may do). Decisions.Page.",
  },
  {
    aspect: "decisions",
    method: "POST",
    path: "/decisions",
    accepts: write,
    subrequests: 3,
    summary:
      "Ask a decision (issues:write): {kind: ask|merge, subject, askedOf, question}. askedOf is a person or agent who reads here (the Tenant's reach 1), not revoked or retired (the directory 1), else 422. An ask needs a question; a merge is asked on an open pull request. The same open question to the same account answers the one asked. 201 with Decisions.Read.",
  },
  {
    aspect: "decisions",
    method: "GET",
    path: "/decisions/:id(\\d+)",
    accepts: read,
    subrequests: 1,
    summary:
      "One decision with its chain and the caller's `viewer` (issues:read). Decisions.Read.",
  },
  {
    aspect: "decisions",
    method: "POST",
    path: "/decisions/:id(\\d+)",
    accepts: write,
    subrequests: 3,
    summary:
      "Act on a decision (issues:write; pulls:write to approve or answer a review, pulls:merge on the base to approve a merge; the decision's rules decide the rest): {action: approve|feedback|delegate|take_back, to?: account id or \"asker\", note?}. An account `to` is checked as an ask's askedOf (the Tenant's reach 1, the directory 1). Approving a review submits it as you; approving a merge turns on auto-merge as you, for the head approved; feedback needs a note. A note that becomes a review tells whom it names, its teams expanded (the Tenant's reach 1). 200 with Decisions.Read.",
  },
  {
    aspect: "decisions",
    method: "GET",
    path: "/decisions/:id(\\d+)/versions",
    accepts: write,
    subrequests: 1,
    summary:
      "A decision's prior versions, newest first (?before, limit ≤100): for whoever it was asked of, by or handed to, or a maintainer; 404 to anyone else.",
  },
  {
    aspect: "decisions",
    method: "POST",
    path: "/decisions/:id(\\d+)/versions/restore",
    accepts: write,
    subrequests: 1,
    summary:
      "Put a decision back as version {version} kept it (whoever may read its history). Only the decision: a review or auto-merge it caused has its own history. 200 with Decisions.Read.",
  },
];

export { DECISIONS_ROUTES };
