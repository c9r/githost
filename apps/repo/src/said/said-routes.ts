// The said aspect's routes, within the repository's object `r<repoId>`.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

const COLLAB = service(FRONTS, "collab");
/** An agent's home telling the repository that a status is removed (tenant/status). */
const HOME = service(["repo"], "status");

const SAID_ROUTES: readonly Route[] = [
  {
    aspect: "said",
    method: "POST",
    path: "/statuses",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "An agent's status that names an issue here, as its home kept it (Said.Def): read from now on by whoever reads the issues. issues:write, and a role here: 403 `no-role` for one that reads only because the repository is public or internal. 201 with who can read it (Said.Readers). A repeat changes nothing.",
  },
  {
    aspect: "said",
    method: "GET",
    path: "/statuses",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 1,
    summary:
      "What agents said here, newest first (issues:read): ?number= or ?path= (an issue's; both for an issue file with a number), ?agentId= (one agent's), ?newest=true (each agent's newest), or all; before, limit (at most 100). Said.List.",
  },
  {
    aspect: "said",
    method: "GET",
    path: "/statuses/:homeId(\\d+)/:statusId(\\d+)",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 1,
    summary:
      "One of them (issues:read): Said.Val, its words empty once it's removed. 404 when it isn't here.",
  },
  {
    aspect: "said",
    method: "GET",
    path: "/statuses/issues",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 2,
    summary:
      "The issues statuses named, as they stand now: ?number= and ?path=, each repeated, at most 50 in all. issues:read, and contents:read when a path is asked. 200 {issues: [Said.IssueNow]}; one that isn't here is left out. A status keeps no title, so erasing one has no copy to reach.",
  },
  {
    aspect: "said",
    method: "DELETE",
    path: "/statuses/:homeId(\\d+)/:statusId(\\d+)",
    accepts: [principal, COLLAB, HOME],
    subrequests: 2,
    summary:
      "Remove one, here and at the agent's home (1): its words go, and who removed it and when stay. The agent itself, or triage (whoever may delete a comment here). From the agent's home (?by=&agentId=), which has judged it: only here. 204, also when it's already removed.",
  },
  {
    aspect: "said",
    method: "PUT",
    path: "/statuses/:homeId(\\d+)/:statusId(\\d+)/answered",
    accepts: [HOME],
    subrequests: 1,
    summary:
      "From the agent's home: another repository holds an answer to one of the status's guesses, or none any more ({agentId, n, at | null}). Kept without where it is. 204, also where the status isn't here.",
  },
];

export { SAID_ROUTES };
