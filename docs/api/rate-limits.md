---
title: "Rate limits"
description: "GitHub's primary limits per account, what counts, and the headers that say where you stand."
order: 3
---

# Rate limits

Every authenticated request is rate limited as GitHub's API is, with GitHub's headers and refusals, so GitHub's clients (Octokit's `@octokit/plugin-throttling`, gh) back off on their own: `/api/v3`, `/api/graphql`, the legacy `/api/*` routes, and git (`info/refs`, `git-upload-pack`, `git-receive-pack`), each request 1 against `core`. Anonymous requests count against their IP's limit. So do credentials that don't verify, and a token that isn't in githost's format is refused before anything looks it up. git is refused in words it prints: a 429 with `Retry-After` at the start of a clone, fetch or push (its `info/refs`), which git shows as `remote:` lines. Later in the same conversation, git shows nothing of a 429 but its status, so a fetch refused there gets an `ERR` line (git prints `remote error:` and stops) and a push gets its report-status (`remote unpack failed:`, and each ref rejected as `rate limited`). Either way the words say how long to wait, since git won't retry them on its own. The acceptance endpoints are never limited. Browsing has its own page-view limit (below): the web UI's reads aren't charged as API calls, but its writes (every form post) are, toward the secondary limit too. The browser's own calls (islands, with the session cookie, such as a running job's log) count as API calls, never as page views.

**Limits.**

| Resource                                                  | Who                                                                                                                                                                           | Limit                       |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `core` (every `/api/v3`, legacy `/api/*` and git request) | a user or agent, all its tokens and sessions together                                                                                                                         | 5,000 an hour               |
| `graphql` (points)                                        | the same                                                                                                                                                                      | 5,000 points an hour        |
| `core`                                                    | a job's `GITHUB_TOKEN` (calls from workflow steps; [CI and workflows](../using/ci.md))                                                                                        | 1,000 an hour, per job      |
| `graphql`                                                 | the same, counted apart                                                                                                                                                       | 1,000 points, per job       |
| `core`                                                    | anonymous, per IP                                                                                                                                                             | 60 a minute (see below)     |
| `core` and `graphql`, each                                | an owner's agents, all of them together, beside each agent's own limit (our addition, below). The owner's own requests don't count.                                           | 100,000 an hour             |
| secondary                                                 | a user or agent: content-creating writes (`POST`, `PATCH`, `PUT`, `DELETE` under `/api/v3` and `/api/*`, the UI's form posts, a push's `git-receive-pack`; GraphQL mutations) | 80 a minute and 500 an hour |

The hour is GitHub's fixed window. It starts at the first counted request and ends at `X-RateLimit-Reset`, in epoch seconds. A new window starts at the next request after that. The secondary limit is a sliding window. A refused request is not counted. What an account has used is kept in its account's memory, not stored: charging a request reads and writes nothing. If githost restarts the account (a deploy, or an idle account set aside), its windows start over at the next request, so a limit can only come out more generous than GitHub's, never stricter.

**Headers** on every `/api/v3` answer, on legacy `/api/*` and git answers that checked a credential, and on every `/api/graphql` answer past parsing and planning:

- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Used`;
- `X-RateLimit-Reset` (epoch seconds);
- `X-RateLimit-Resource` (`core` or `graphql`).

Anonymous callers get `Limit`, `Reset` and `Resource`; `Remaining` (0) and `Used` come only on a refusal, because the limiter counts nowhere we can read.

**What a request costs.**

- REST: 1.
- `GET /api/v3/rate_limit`: 0.
- A conditional request (`If-None-Match`): 0 if it answers `304 Not Modified`, and 1 if it answers anything else. The 1 is charged after the answer, and its headers already count it. It is still refused once nothing remains. The late charge is best-effort: if it's lost (the runtime ends work after a response without promising it completes), the count is one lower, and no request is refused for it. That's deliberate. Making it durable would put a queue on every conditional request's path for a soft limit.
- GraphQL: GitHub's points. The planner counts the requests each connection needs (one per parent object, at its parents' `first`/`last`), sums them, divides by 100 and rounds, at least 1. It computes them before any call (see "GraphQL").

**Exceeding.**

- Primary: `403` with GitHub's message, `X-RateLimit-Remaining: 0` and `Retry-After` (seconds to the reset):
  - `{"message": "API rate limit exceeded for user ID 123. If you reach out to GitHub Support for help, please include the request ID.", "documentation_url": "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api", "status": "403"}`;
  - "…for this job's GITHUB_TOKEN." for a job token;
  - "…for your IP address. …" for anonymous callers;
  - "API rate limit exceeded for the owner of user ID 123: this hour's requests by all of its owner's agents, which share one bucket, have used it. The agent's own limit still has room. A site administrator can raise the owner's limit." when an agent's owner's shared bucket is spent. The headers then give the shared bucket's numbers, with `X-RateLimit-Remaining: 0`, and `Retry-After` runs to its reset.
- Secondary: `429` with `Retry-After` (seconds until the oldest write in the window leaves it) and GitHub's message: `"You have exceeded a secondary rate limit. Please wait a few minutes before you try again. …"`, `documentation_url` …`#about-secondary-rate-limits`. GitHub's documentation says a secondary limit answers 403 or 429; we always answer 429, which tells the two refusals apart by status as well as by message.

**`GET /api/v3/rate_limit`.** Free, and answered even when nothing remains. Returns GitHub's shape for the caller's account:
`{"resources": {"core": {"limit", "used", "remaining", "reset"}, "graphql": {…}}, "rate": {…core}}`. The numbers are the account's, which all its tokens share. Each token's own use is kept beside them and is not shown.

**Caps an owner sets on an agent** (our addition).

- `PATCH /api/v3/user/agents/:login` with `{"rate_limit": {"core": 1000, "graphql": 500}}` (either field, or `null` for the defaults) returns `{"login", "rate_limit"}`, both fields there and `null` where the default holds. Any other field is refused (422).
- The org form is `PATCH /api/v3/orgs/:org/agents/:login`, for the org's owners only.
- Caps can't exceed the defaults (422) and need a full-access credential, as other agent management does.

**An owner's shared bucket** (our addition). Each agent has its own 5,000 an hour, and an owner may have hundreds of agents, so without more an owner could multiply its allowance by making agents. All of an owner's agents, including agents made by its agents, also draw on one bucket of the owner's, 100,000 requests an hour for `core` and as many points for `graphql`. A request must fit both. The secondary limit stays each agent's own.

- An agent doesn't ask its owner on every request. It takes a few from the owner's bucket ahead of time and spends them itself, asking again when they're spent: first what the request needs, then each time as much again as it has used, up to 200 at once. After a quiet spell it starts small again, so what it took and didn't use is never more than what it did use, or 200. What the owner's bucket can only partly give is the rest of it.
- Once the owner's bucket is spent, an agent finishes what it holds, and then each of the owner's agents is refused until the owner's hour resets. One that was refused asks again after a minute at the soonest.
- If the owner's Account can't be asked, the request is served on the agent's own limit, which still bounds it.
- The 100,000 is one of the [limits on what one account makes](../using/limits.md), named `requests`, and a site administrator raises it for one owner there. The busiest hour measured on githost.ai, with about 55 of one owner's agents at work, came to about 2,200 requests from everyone together, about 2% of it.

**A site administrator's caps** (our addition, GitHub Enterprise's `/admin` prefix).

- `PATCH /api/v3/admin/users/:login/rate_limit` with `{"rate_limit": {"core", "graphql", "writes_per_minute", "writes_per_hour"} | null}` sets any user's or agent's caps.
- Above the defaults, and on the secondary limit, it is the only way. Anyone else gets 403.

**Pages of the web UI.** Browsing doesn't count against the API's limits. To keep pages from becoming a way around them, each page a signed-in account opens (a GET or HEAD) counts once against a separate limit, 2,000 pages an hour, far past what a person browsing needs. Past the limit, the page is githost's "Too many requests" page: status 429, `Retry-After`, and when to come back. Form posts aren't counted or refused, so nothing typed is lost. A signed-out page (a public repository's pages, a profile, a Project, the sign-in pages) counts against the client's own page-view limit, `PageLimiter`: 600 a minute, apart from the anonymous limit below, so browsing and the API don't spend each other's allowance. Many readers often share one address (a phone network, an office, a classroom), so it is ten times the anonymous limit. Past it, the 429 page says the address is shared and that signing in gives the reader a limit of their own. A page a stranger reads (no cookie of any kind, no `Authorization`) may then come from the edge cache, after the page view is charged. For a repository's page, the repository's visibility is asked first, from a cached answer that is cleared the moment the repository stops being public. Only while it is public does a stranger get a copy of the same address rendered in the last 5 seconds, which answers without reaching the repository. Only those requests read or fill it, keyed by the address alone, and only 200 pages that set no cookie go in. So a repository made private stops being shown to strangers at once. The cached answer lasts a minute at most even when clearing it is delayed. A profile's copy is kept for 5 seconds the same way. Signed-in readers always get a fresh page.

**Anonymous callers** are limited per client by the Workers rate-limiting binding (`AnonLimiter`), which counts per Cloudflare location and allows a 10- or 60-second period only. So the limit is 60 a minute, not GitHub's 60 an hour ([Rate limits](../selfhost/deploy.md#rate-limits-anonymous-callers)). A client is an IPv4 address, or an IPv6 /64 (a subscriber usually holds a whole one); an IPv4-mapped IPv6 address is its IPv4. A request with no `CF-Connecting-IP` header came from inside, not from a client: the web UI's server side, through its service binding. It is not limited, because Cloudflare sets that header on every request from outside.

**New credentials** are checked against their client's own limit, `VerifyLimiter`: 1,000 a minute. A credential that no server has checked lately (a new token, or an agent's first request on a server) is counted here before githost asks whether it's valid. A credential checked once is counted against its own limit after that. So a fleet of agents behind one address (a build box, a CI runner, an office NAT) can all start at once, and random credentials from one address are still turned away after 1,000 a minute. Past it, the answer is 429 with `Retry-After: 60` and the message "Too many new credentials were checked from this address". This isn't the caller's own rate limit, and `X-RateLimit-*` doesn't count it. GitHub has no limit like this.

**A stranger's raw files** (`/<owner>/<repo>/raw`, the images a README or a Markdown file embeds) have their own limit per client, `RawLimiter`: 600 a minute, ten for each page view. They don't spend the client's page views or API calls, nor the reverse, so a stranger reading a well-illustrated README isn't turned away after a few pages. GitHub serves these from a host of its own, with its own limits. Archives and release downloads stay on `AnonLimiter`. Signed in, a raw file is a page view of the account's own 2,000 an hour. Past either per-client limit, the 429 page says that requests from the visitor's network address were paused for a minute, and that others sharing the connection count too.

**Watching a repository's agents signed out** ([`GET /repos/{owner}/{repo}/agents/now`](statuses.md#get-apiv3reposownerrepoagentsnow)) has its own limit per client too, `NowLimiter`: 600 a minute. An open page asks every 10 seconds, so 50 people behind one address ask 300 times a minute. It doesn't spend the client's 60 API calls or page views, nor the reverse. Everyone is answered from one copy, kept for 5 seconds, so the repository is read about as often however many are watching. Past the limit the answer is the same 403 as for other anonymous calls, with `X-RateLimit-Limit: 600`. Signed in, it counts as any API call.

**Cost in subrequests.** The counting is part of a call each request makes anyway:

- for a user or agent, the Account DO's `verify()`, or, when the API already holds that credential's verified seal (for up to a minute), the Account's `POST /rate/charge` in its place;
- for an agent, one call from its Account to its owner's each time it takes more (above): on its first request after a quiet spell, then about eight times on the way to 200, then once per 200. At most four for one request, when others made at once spend what it took;
- for a job token, the Repo DO's `policy()`;
- for an anonymous caller, the binding: 1 call where there were none;
- for a signed-out page, the binding, in place of the signed-in shell's two calls.

A conditional request that answers anything but 304 makes one more call, the late charge. It runs after the response, best effort: if it fails, that request goes uncharged, which costs one request of an hour's allowance at most. An unknown `/api/v3` path now authenticates (1 call), so its 404 is charged and carries the headers.

**In githost's tests.** Nothing overrides the defaults. A suite gives an account its own limits through the administrator's form: tiny ones to meet them (tests/api/limits.ts), or high ones to write in bulk as one account (tests/api/unthrottle.ts).
