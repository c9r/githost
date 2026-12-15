---
title: "Rate limits"
description: "GitHub's primary limits per account, what counts, and the headers that say where you stand."
order: 3
---

# Rate limits

Every authenticated request is rate limited as GitHub's API is, with GitHub's headers and refusals, so GitHub's clients (Octokit's `@octokit/plugin-throttling`, gh) back off on their own: `/api/v3`, `/api/graphql`, the legacy `/api/*` routes, and git (`info/refs`, `git-upload-pack`, `git-receive-pack`), each request 1 against `core`. Anonymous requests count against their IP's limit. So do credentials that don't verify, and a token whose login no account could have is refused before anything looks it up. Git's refusals are plain text, which git prints. The acceptance endpoints are never limited. Browsing has its own page-view limit (below): the web UI's reads aren't charged as API calls, but its writes (every form post) are, toward the secondary limit too. The browser's own calls (islands, with the session cookie, such as a running job's log) count as API calls, never as page views.

**Limits.**

| Resource                                                  | Who                                                                                                                                                                           | Limit                       |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `core` (every `/api/v3`, legacy `/api/*` and git request) | a user or agent, all its tokens and sessions together                                                                                                                         | 5,000 an hour               |
| `graphql` (points)                                        | the same                                                                                                                                                                      | 5,000 points an hour        |
| `core`                                                    | a job's `GITHUB_TOKEN` (calls from workflow steps; [CI and workflows](../using/ci.md))                                                                                        | 1,000 an hour, per job      |
| `core`                                                    | anonymous, per IP                                                                                                                                                             | 60 a minute (see below)     |
| secondary                                                 | a user or agent: content-creating writes (`POST`, `PATCH`, `PUT`, `DELETE` under `/api/v3` and `/api/*`, the UI's form posts, a push's `git-receive-pack`; GraphQL mutations) | 80 a minute and 500 an hour |
| none                                                      | the administrator token (`$ACCEPTANCE_TOKEN`)                                                                                                                                 | exempt                      |

The hour is GitHub's fixed window. It starts at the first counted request and ends at `X-RateLimit-Reset`, in epoch seconds. A new window starts at the next request after that. The secondary limit is a sliding window. A refused request is not counted.

**Headers** on every `/api/v3` answer, on legacy `/api/*` and git answers that checked a credential, and on every `/api/graphql` answer past parsing and planning:

- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Used`;
- `X-RateLimit-Reset` (epoch seconds);
- `X-RateLimit-Resource` (`core` or `graphql`).

The administrator token sees the defaults, never decreasing. Anonymous callers get `Limit`, `Reset` and `Resource`; `Remaining` (0) and `Used` come only on a refusal, because the limiter counts nowhere we can read.

**What a request costs.**

- REST: 1.
- `GET /api/v3/rate_limit`: 0.
- A conditional request (`If-None-Match` or `If-Modified-Since`): 0 if it answers `304 Not Modified`, and 1 if it answers 200. The 1 is charged after the answer, and its headers already count it. It is still refused once nothing remains. The late charge is best-effort: if it's lost (the runtime ends work after a response without promising it completes), the count is one lower, and no request is refused for it. That's deliberate. Making it durable would put a queue on every conditional request's path for a soft limit.
- GraphQL: GitHub's points. The planner counts the requests each connection needs (one per parent object, at its parents' `first`/`last`), sums them, divides by 100 and rounds, at least 1. It computes them before any call (see "GraphQL").

**Exceeding.**

- Primary: `403` with GitHub's message, `X-RateLimit-Remaining: 0` and `Retry-After` (seconds to the reset):
  - `{"message": "API rate limit exceeded for user ID 123. If you reach out to GitHub Support for help, please include the request ID.", "documentation_url": "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api", "status": "403"}`;
  - "…for installation." for a job token;
  - "…for your IP address. …" for anonymous callers.
- Secondary: `429` with `Retry-After` (seconds until the oldest write in the window leaves it) and GitHub's message: `"You have exceeded a secondary rate limit. Please wait a few minutes before you try again. …"`, `documentation_url` …`#about-secondary-rate-limits`. GitHub's documentation says a secondary limit answers 403 or 429; we always answer 429, which tells the two refusals apart by status as well as by message.

**`GET /api/v3/rate_limit`.** Free, and answered even when nothing remains. Returns GitHub's shape for the caller's account:
`{"resources": {"core": {"limit", "used", "remaining", "reset"}, "graphql": {…}}, "rate": {…core}}`. The numbers are the account's, which all its tokens share. Each token's own use is kept beside them and is not shown.

**Caps an owner sets on an agent** (our addition).

- `PATCH /api/v3/user/agents/:login` with `{"rate_limit": {"core": 1000, "graphql": 500}}` (either field, or `null` for the defaults) returns `{"login", "rate_limit"}`.
- The org form is `PATCH /api/v3/orgs/:org/agents/:login`, for the org's owners only.
- Caps can't exceed the defaults (422) and need a full-access credential, as other agent management does.

**A site administrator's caps** (our addition, GitHub Enterprise's `/admin` prefix).

- `PATCH /api/v3/admin/users/:login/rate_limit` with `{"rate_limit": {"core", "graphql", "writes_per_minute", "writes_per_hour"} | null}` sets any user's or agent's caps.
- Above the defaults, and on the secondary limit, it is the only way. Anyone else gets 403.

**Pages of the web UI.** Browsing doesn't count against the API's limits: the web UI's server side calls the API through the gateway's `UiApi` entrypoint, which only its service binding reaches. To keep pages from becoming a way around them, each page a signed-in account opens (a GET or HEAD) counts once against a separate limit, 2,000 pages an hour, far past what a person browsing needs. The page's first gateway call (`GET /api/me`) is marked as the page view, and the `verify()` it makes anyway counts it, so there's no extra call. Past the limit, the page is githost's "Too many requests" page: status 429, `Retry-After`, and when to come back. Form posts aren't counted or refused, so nothing typed is lost. A signed-out page of a public repository counts against the anonymous limit below, under its own key (`page:<client>`), so browsing and the API don't spend each other's allowance: the page makes one call for it, `POST /api/page-view`, which only `UiApi` answers, carrying the client's `CF-Connecting-IP`. Tests set it with `RATE_LIMITS`' `web`. A page a stranger reads (no cookie of any kind, no `Authorization`) may then come from the edge cache, after the page view is charged. For a repository's page, the repository's visibility is asked first, from a cached answer that is cleared the moment the repository stops being public. Only while it is public does a stranger get a copy of the same address rendered in the last 5 seconds, which answers without reaching the repository. Only those requests read or fill it, keyed by the address alone, and only 200 pages that set no cookie go in. So a repository made private stops being shown to strangers at once. The cached answer lasts a minute at most even when clearing it is delayed. A profile's copy is kept for 5 seconds the same way. Signed-in readers always get a fresh page.

**Anonymous callers** are limited per client by the Workers rate-limiting binding (`AnonLimiter`), which counts per Cloudflare location and allows a 10- or 60-second period only. So the limit is 60 a minute, not GitHub's 60 an hour ([Rate limits](../selfhost/deploy.md#rate-limits-anonymous-callers)). A client is an IPv4 address, or an IPv6 /64 (a subscriber usually holds a whole one); an IPv4-mapped IPv6 address is its IPv4. A request with no `CF-Connecting-IP` header came from inside, not from a client: the web UI's server side, through its service binding. It is not limited, because Cloudflare sets that header on every request from outside.

**A stranger's raw files** (`/<owner>/<repo>/raw`, the images a README or a Markdown file embeds) have their own limit per client, `RawLimiter`: 600 a minute, ten for each page view. They don't spend the client's 60 page views or API calls, nor the reverse, so a stranger reading a well-illustrated README isn't turned away after a few pages. GitHub serves these from a host of its own, with its own limits. Archives and release downloads stay on `AnonLimiter`. Signed in, a raw file is a page view of the account's own 2,000 an hour. Past either per-client limit, the 429 page says that requests from the visitor's network address were paused for a minute, and that others sharing the connection count too.

**Cost in subrequests.** The counting is part of a call each request makes anyway:

- for a user or agent, the Account DO's `verify()`, or, when the API already holds that credential's verified seal (for up to a minute), the Account's `POST /rate/charge` in its place;
- for a job token, the Repo DO's `policy()`;
- for an anonymous caller, the binding: 1 call where there were none;
- for a signed-out page, the binding, in place of the signed-in shell's two calls.

A conditional request that answers 200 makes one more call, the late charge. It runs after the response, best effort: if it fails, that request goes uncharged, which costs one request of an hour's allowance at most. githost's tests hold each route's "conditional 200" to its ceiling + 1. An unknown `/api/v3` path now authenticates (1 call), so its 404 is charged and carries the headers.

**Tests only.** `GITHOST_RATE_LIMITS` makes `scripts/serve.ts` pass `RATE_LIMITS`, JSON overrides of the defaults, for example `{"core": 6, "graphql": 4, "minute": 3, "hour": 100, "windowS": 5, "job": 1000, "web": 20}`. Only githost's own tests set it, on a serve of their own. Production configuration never sets it. Suites that write in bulk as one account lift that account's caps through the administrator's form (tests/api/unthrottle.ts), so every other account runs on the defaults.
