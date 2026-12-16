// The answers aspect's routes, within the repository's object `r<repoId>`: what an agent does once a
// question is answered. Each is can() and a fixed number of lookups, then one transaction. Passing an
// answer on is one request for each piece of work, so no request grows with how many there are.
import {
  anonymous,
  FRONTS,
  principal,
  type Route,
  service,
} from "@githost/lib/route-table";

const read = [anonymous, principal, service(FRONTS, "collab")];
const write = [principal, service(FRONTS, "collab")];

const ANSWERS_ROUTES: readonly Route[] = [
  {
    aspect: "answers",
    method: "GET",
    path: "/answers/beliefs",
    accepts: read,
    subrequests: 0,
    summary:
      "What was said here to things agents were assuming (contents:read): ?belief=owner/agent#<status id>.<n>, repeated, at most 50. Answers.About[], none for a belief nobody has answered.",
  },
  {
    aspect: "answers",
    method: "POST",
    path: "/answers/tell",
    accepts: write,
    subrequests: 4,
    summary:
      "Tell one account of a decision's answer, about one piece of work (issues:write, and write access or having been told): {path, number | accountId, elsewhere?, why}, or {path, repo, number, accountId, why} for a pull request or issue in another repository, where the caller leaves the comment. `number` tells that pull request's or issue's author and comments there as you; an `accountId` with pull requests open here is refused (409, naming them) unless `elsewhere`; the account must read here (the Tenant 1) and not be retired (the directory 1), and the names the comment says are one read (1). 200 with Answers.Told: told, already, or gone.",
  },
  {
    aspect: "answers",
    method: "POST",
    path: "/answers/reply",
    accepts: write,
    subrequests: 1,
    summary:
      "Say something back about a decision's answer (issues:write, and write access or having been told): {path, text}. 201 with Answers.ReplyVal.",
  },
];

export { ANSWERS_ROUTES };
