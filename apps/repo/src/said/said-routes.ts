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
/** The reads' `named`, on the reader's seal (reads/reads-service.ts). */
const NAMED = service(["repo"], "named");

const SAID_ROUTES: readonly Route[] = [
  {
    aspect: "said",
    method: "POST",
    path: "/statuses",
    accepts: [principal, COLLAB],
    subrequests: 7,
    summary:
      "An agent's status that names this repository, as its home kept it (Said.Def, with the issue it names first when that's in another repository): read from now on by whoever has a role here, and by whoever else reads the issues while the setting `publicStatuses` is on. issues:write, and a role here: 403 `no-role` for one that reads only because the repository is public or internal. 201 with who can read it, and whether it is shown here (Said.Readers). What its words name is looked up in the directory (1), and whether each is public, and shows everyone what agents say about it, asked of its owner's Tenant (the directory for whose, 1, and ≤4 Tenants). A repeat changes nothing.",
    rows: { read: 20, written: 11 },
  },
  {
    aspect: "said",
    method: "GET",
    path: "/statuses",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 8,
    summary:
      "What agents said here, newest first (issues:read), for whoever has a role here; for anyone else none, or, while the setting `publicStatuses` is on, those said while they could read the repository: ?number= or ?path= (an issue's; both for an issue file with a number), ?agentId= (one agent's), ?newest=true (each agent's newest), or all; before, limit (at most 100). One whose words name another repository is there only while that one is public and, for whoever has no role here, has the setting on too (the directory, 1, and its owner's Tenant, ≤4). Said.List.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "said",
    method: "GET",
    path: "/statuses/:homeId(\\d+)/:statusId(\\d+)",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 8,
    summary:
      "One of them (issues:read): Said.Val, its words empty once it's removed. 404 when it isn't here, isn't shown to the caller, or names a repository that keeps it from them (≤5, as the list).",
  },
  {
    aspect: "said",
    method: "GET",
    path: "/statuses/issues",
    accepts: [anonymous, principal, job, COLLAB, NAMED],
    subrequests: 2,
    summary:
      "The issues and pull requests statuses named, as they stand now: ?number= and ?path=, each repeated, at most 100 in all. issues:read, and contents:read when a path is asked. 200 {issues: [Said.IssueNow]}; one that isn't here is left out. A status keeps no title, so erasing one has no copy to reach.",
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
    method: "GET",
    path: "/agents/now",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 9,
    summary:
      "What the repository's agents are doing, for its Agents page: the newest each said here in the last day that can be shown, whoever spoke last first, at most 100 agents (Said.Now). For whoever has a role here, and everyone who reads the issues while the setting `publicStatuses` is on: 404 otherwise. The answer is the same whoever asks. Leaves out an agent with no role here now (its owner's Tenant, 1), and a status as GET /statuses would for someone without a role (≤5). At most 400 rows.",
    rows: { read: 10, written: 0 },
  },
];

export { SAID_ROUTES };
