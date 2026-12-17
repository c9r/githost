// The git Worker's route table (lib's route-table.ts): smart HTTP's three paths, which git clients
// reach signed out or with a raw credential in Basic auth. Each makes at most SUBREQUESTS
// subrequests, by construction (serve.ts):
//   1 a limiter: GitStartLimiter or GitLimiter for none, AnonLimiter for a credential not yet verified;
//     CredentialLimiter for a cached one;
//   1 auth's charge, when the seal is cached;
//   1 auth's verify, when it isn't, or when the charge says the agent's grant changed since;
//   1 RepoService (refs, the fetch, or the push), and at most 2 more (serve.ts's MAX_REPO_CALLS):
//   after grant-pending's wait, or one more verify (1) on grant-stale or repo refusing a cached seal.
// Nothing in a request multiplies them: not refs, packs, history or pushes.
import {
  anonymous,
  maxSubrequests as tableMax,
  raw,
  type Consumer,
  type Route,
} from "@githost/lib/route-table";

const SUBREQUESTS = 7;

/** `/<name>.git/…` is the acceptance org's; `/<owner>/<name>.git/…` anyone's. `.git` is optional. */
const ROUTES: readonly Route[] = [
  {
    aspect: "smart-http",
    method: "GET",
    path: "/:owner/:repo/info/refs",
    accepts: [anonymous, raw],
    subrequests: SUBREQUESTS,
    summary: "The v0 advertisement or v2 capabilities, from repo's refs",
  },
  {
    aspect: "smart-http",
    method: "POST",
    path: "/:owner/:repo/git-upload-pack",
    accepts: [anonymous, raw],
    subrequests: SUBREQUESTS,
    summary: "A fetch or clone (v2 ls-refs too), as one call to repo",
  },
  {
    aspect: "smart-http",
    method: "POST",
    path: "/:owner/:repo/git-receive-pack",
    accepts: [raw],
    subrequests: SUBREQUESTS,
    summary: "A push, as one call to repo; a signed-out one is challenged",
  },
];

/** git consumes no queue. */
const CONSUMERS: readonly Consumer[] = [];

/** The production subrequest limit every invocation stays comfortably within (charter). */
const SUBREQUEST_CEILING = 16;

function maxSubrequests(): number {
  return tableMax(ROUTES, CONSUMERS);
}

export { CONSUMERS, ROUTES, SUBREQUEST_CEILING, maxSubrequests };
