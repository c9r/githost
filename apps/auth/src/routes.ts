// Every route the auth Worker serves: its Account Domain's and its service scope's. Each row says
// what the route accepts and how many subrequests it makes at most: a fixed number, never one that
// grows with anything (the charter). worker-config.md's `limits.subrequests` is taken from this
// table, and each route's bound test reads it, so the two can't drift apart.
//
// Claims (design/account.md, "Routes"): a principal seal minted by auth; service claims from a named
// issuer for a purpose; runner claims; a raw credential (the exchange routes only); or anonymous.

import type { IssuerName } from "@githost/lib/claims";
import {
  FRONTS,
  anonymous,
  principal,
  raw,
  runner,
  service,
  type Accepts,
  type Consumer,
  type Method,
  type ObjectRows,
  type Route,
} from "@githost/lib/route-table";

/** The Account Domain's routes. */
const ACCOUNT_ROUTES: readonly Route[] = [
  {
    aspect: "account",
    method: "POST",
    path: "/",
    accepts: [service(["auth"], "create")],
    subrequests: 3,
    summary:
      "Construct the account (auth's create, after the directory claim). External resources go first: the Tenant's POST / (people and organizations; an agent's home is its owner's Tenant), then its Inbox's POST /, both S(auth, \"construct\"). Then its first facts on the Account stream to its home Tenant (account/created, and an agent's account/grant at version 0), S(auth, \"replication\").",
  },
  {
    aspect: "account",
    method: "POST",
    path: "/pitr",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    summary:
      "{at} | {bookmark}: point-in-time recovery (a site administrator, through api): the next session starts at that moment. 200 {bookmark, undo}; 422 when the storage refuses the moment (no history, past 30 days). Served before the account's own state is read.",
  },
  {
    aspect: "account",
    method: "POST",
    path: "/pitr/restart",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    summary:
      "End this session after /pitr, so the next request opens the recovered one. The call always fails.",
  },
  {
    aspect: "account",
    method: "GET",
    path: "/",
    accepts: [
      anonymous,
      principal,
      service(FRONTS, "profile"),
      service(["api"], "instance-export"),
    ],
    subrequests: 1,
    summary:
      "The profile: everything to the account itself, its person owner or an administrator (another principal's Account is asked, 1), or api's S(api, instance-export) acting for one (the scheduled backup's read: that id's Account is asked, 1); the public view to anyone else.",
  },
  {
    aspect: "account",
    method: "PATCH",
    path: "/",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Change the profile, its name and bio (an organization's description): the account itself, never a session's token, or an owner of the organization (its Tenant says, 1). A new name's `account/profile` fact goes to the Tenant (1).",
  },
  {
    aspect: "account",
    method: "GET",
    path: "/whoami",
    accepts: [principal, service(FRONTS, "profile")],
    subrequests: 6,
    summary:
      "The caller's own account, its current session and its budget: the account itself only. For an agent with no budget of its own, what it spent is read from each budget it spent from (GET /budget/used, at most 6).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "account",
    method: "PUT",
    path: "/site-admin",
    accepts: [principal, service(["auth"], "claim")],
    subrequests: 3,
    summary:
      "Make or unmake a person a site administrator: an administrator on a session or full token (the caller's Account says it is one, 1), or auth's first-administrator claim (`claim`, for this account). The row first, then signin.admins (D1, 1), then the directory's display copy (D1, 1).",
  },
  {
    aspect: "account",
    method: "GET",
    path: "/site-admin",
    accepts: [service(["auth"], "site-admin")],
    subrequests: 0,
    summary:
      "Whether this account is a site administrator: the row, read for another Account's administrator check (the seal never says).",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/verify",
    accepts: [raw],
    // An agent's owner, asked for a lease of its shared bucket and asked once more when that
    // lease is spent at once (RateLimitOps.chargeShared): once per 200 requests, two at most.
    subrequests: 2,
    summary:
      "A raw token (the bearer) to a principal seal for `aud`, charging the request's meter.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/verify/front",
    accepts: [service(["auth"], "verify")],
    // An agent's owner, asked for a lease of its shared bucket and asked once more when that
    // lease is spent at once (RateLimitOps.chargeShared): once per 200 requests, two at most.
    subrequests: 2,
    summary:
      "auth's service scope verifying a raw token for a front: {credential, aud, rid, meter, via}, `via` the front's iss from its own claim. As /verify, and a connector token only via mcp.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/sessions",
    accepts: [raw],
    subrequests: 0,
    summary: "Sign in with a full personal token: a web session.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/sessions/oidc",
    accepts: [service(["auth"], "sign-in")],
    subrequests: 0,
    summary:
      "A web session for an account auth's sign-in resolved (GitHub, Google, OIDC).",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/browser/code",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 0,
    summary:
      "{session, next?}: a one-time code (60 s) for the agent's own running session to sign its container's browser in with (docs/api/runners.md). Only the agent itself on that session's token (credential `session`). {code, expiresAt}; 403 anyone else, 409 a session that isn't running, 422 a `next` that isn't a path on this site. With no session: a person's own web sign-in link, made with their full personal token on their own bare seal and nothing else (403), bound to that token; `next` as for an agent: a path on this site, \"/\" when absent, else 422. Its making is in the audit log.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/browser/sessions",
    accepts: [service(["auth"], "sign-in")],
    subrequests: 0,
    summary:
      "{code}: auth's sign-in trades a browser code for the browser session the page cookie holds (`ghw_`, at most 12 hours, only while its session runs): the code taken, its session checked and the browser session kept in one transaction. {token, expiresAt, next}; 401 for a code that's unknown, used, expired, or whose session has stopped.",
  },
  {
    aspect: "credential",
    method: "DELETE",
    path: "/sessions/current",
    accepts: [raw],
    subrequests: 0,
    summary: "Sign out: the session's own token ends it.",
  },
  {
    aspect: "credential",
    method: "DELETE",
    path: "/credentials",
    accepts: [principal],
    subrequests: 1,
    summary:
      "End a person's every credential, the account staying live: personal tokens, web sessions and connected apps. The person themselves, or a site administrator (whose own Account says so, 1). An agent gets 422; its tokens end one by one.",
  },
  {
    aspect: "credential",
    method: "GET",
    path: "/apps/:appId",
    accepts: [service(["api"], "apps")],
    subrequests: 0,
    // One token, by its app id's index (CredentialSql.selectByAppId).
    rows: { read: 10, written: 0 },
    summary:
      "A person's named token as GitHub's app, by the random app id its acts carry (githost#112): its name, to api for whoever holds its slug; a 404 for an id no token shows as a program's, the same as one no token has.",
  },
  {
    aspect: "credential",
    method: "GET",
    path: "/tokens",
    accepts: [principal],
    subrequests: 2,
    summary:
      "The account's tokens, live then ended: the account itself, its person owner, an owner of the organization that owns it (its Tenant says, 1) or an administrator (the caller's Account says it is one, 1).",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens",
    accepts: [principal, service(["auth"], "issue")],
    subrequests: 2,
    summary:
      "Make a fine-grained token, shown once. A person's: themselves or an administrator, in a session they signed in to (403 for any token, a session a token opened, or a connector). An agent's: itself, its person owner, an owner of its organization (1), an administrator (the caller's Account says it is one, 1), or auth's own issue (an agent's first token, the one full token made here). An organization holds none (422).",
  },
  {
    aspect: "credential",
    method: "GET",
    path: "/tokens/:tokenId/agents",
    accepts: [principal],
    subrequests: 0,
    summary:
      "The agents a personal token (or a session it opened) made, issued a token for or changed the grant of, by id (?after=&limit=, ≤100 a page), live or revoked token: the account itself, on a full credential.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/full",
    accepts: [raw],
    subrequests: 0,
    summary:
      "A person's full-access token, shown once, on their web session's own text: {name, expires}. 403 for any token, and for a session a token opened; it always ends (422 for never).",
  },
  {
    aspect: "device",
    method: "POST",
    path: "/device/look",
    accepts: [raw],
    subrequests: 2,
    summary:
      "web's /login/device: the pending grant a typed code names (signin D1, 1), with where and when it was asked for, on the person's own web session's text; charged to the person (CredentialLimiter, 1). 404 \"No such code\" for anything else.",
  },
  {
    aspect: "device",
    method: "POST",
    path: "/device/approve",
    accepts: [raw],
    subrequests: 3,
    summary:
      "web's /login/device approves a code {code, repositories}: on a session the person signed in to themselves (never a token, nor a session a token opened: 403), gh's token is made here (DEVICE_PERMISSIONS, 90 days) and held sealed in the grant (signin D1: the read and the approval, 2) for the poll to take once; charged to the person (1). A grant gone meanwhile revokes the token and is 404.",
  },
  {
    aspect: "device",
    method: "POST",
    path: "/device/deny",
    accepts: [raw],
    subrequests: 3,
    summary:
      "web's /login/device denies a code {code}: the client's next poll is access_denied (signin D1, 2); charged to the person (1).",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/:tokenId/agents",
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    summary:
      "auth, for this account, records {agentId} under the token that is about to issue that agent a token. A repeat changes nothing. 204.",
  },
  {
    aspect: "credential",
    method: "GET",
    path: "/tokens/:tokenId/runners",
    accepts: [principal],
    subrequests: 0,
    summary:
      "The runners a personal token (or a session it opened) registered, for the person or an organization, by id (?after=&limit=, ≤100 a page), live or revoked token: the account itself, on a full credential.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/:tokenId/runners",
    accepts: [service(["auth"], "runner")],
    subrequests: 0,
    summary:
      "auth, for this account, records {ownerId, runnerId, name} under the token that is about to register that runner for an organization. A repeat changes nothing. 204.",
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/tokens/replace",
    accepts: [principal],
    subrequests: 4,
    summary:
      "At an agent: one new full token, shown once, in place of its every personal token, the web sessions they opened and its connected apps; its children, roles and grant stay, and so does a session its runner holds. Its person owner or an owner of its organization (its Tenant says, 1), on a full credential or a token with agents: write for that organization when the agent's grant fits inside it and neither it nor an agent below it has been given a saved key (403 agent-has-keys; its home says, 1). 409 revoked or retired: it never restores. Recorded under the caller's token (their Account, 1); its new grant version goes to its home Tenant (1), and the token is answered even if that's queued.",
  },
  {
    aspect: "credential",
    method: "DELETE",
    path: "/tokens/:tokenId",
    accepts: [principal],
    subrequests: 3,
    summary:
      "Revoke a token: the account itself, its person owner, an owner of its organization (1) or an administrator (1). An agent's: its grant version goes up and reaches its home Tenant (1) before this answers.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/:tokenId/exported",
    accepts: [service(["api"], "instance-export")],
    subrequests: 0,
    summary:
      "api's S(api, instance-export) acting for this account: an export its backup token (instance_export, program#375) started, `{repository}` (an id, or null for the accounts) or `{project}` (an id), is written to the audit log as this account's, through that token. 204; 403 acting for anyone else; 404 for a token that isn't a live backup token here.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/:tokenId/rotate",
    accepts: [principal],
    subrequests: 3,
    summary:
      "Rotate a token (the account itself, its person owner, an owner of its organization, 1, or an administrator, 1; a person's fine-grained one, only in a session they signed in to, and their full-access one never, 403): a new one in its place, shown once, and the old one and every session it opened end. An agent's: its grant version goes up and is delivered to its home Tenant (1); the new token is answered even if that delivery is queued, and the agent waits (grant-pending) until it lands.",
  },
  {
    aspect: "ratelimit",
    method: "POST",
    path: "/rate/charge",
    whileStopped: true,
    accepts: [service(FRONTS, "rate")],
    // As /verify: an agent's owner, for its lease.
    subrequests: 2,
    summary:
      "Charge a request a front serves on a seal it holds, as verify charges the first: the rate state, refused or not. On the seal of this account, with the credential's SHA-256 (hex): 401 once that credential no longer stands (revoked, expired, its account ended), so a cached seal outlives none of them.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ratelimit",
    method: "POST",
    path: "/rate/late",
    whileStopped: true,
    accepts: [service(FRONTS, "rate")],
    subrequests: 0,
    summary:
      "Charge a request whose cost was known only at its end. `for` must be this account.",
  },
  {
    aspect: "ratelimit",
    method: "POST",
    path: "/rate/lease",
    accepts: [service(["auth"], "lease")],
    subrequests: 0,
    summary:
      "{resource, want}: at an agent's owner, from the agent's Account (auth's claim `for` the agent, one of this owner's): up to `want`, at most 200, of the bucket all the owner's agents share (`requests` an hour, its caps), never more than it has left. {granted, limit, used, reset}; 403 for anyone else.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ratelimit",
    method: "GET",
    path: "/rate",
    accepts: [principal, service(["api"], "instance-export")],
    subrequests: 1,
    summary:
      "The caps and buckets: an administrator (the caller's Account says it is one, 1), or api's S(api, instance-export) acting for one (the scheduled backup's read: that id's Account says, 1).",
  },
  {
    aspect: "ratelimit",
    method: "PUT",
    path: "/rate",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Set the caps: an administrator any (the caller's Account says it is one, 1); an agent's person owner, or an owner of its organization (the org's Tenant, 1), core and graphql, up to the defaults.",
  },
  {
    aspect: "caps",
    method: "GET",
    path: "/caps",
    accepts: [principal, service(["auth"], "caps")],
    subrequests: 1,
    summary:
      "The caps on what this account makes (docs/using/limits.md): each in force, its default, and the change that set it, with the latest changes. The account itself, auth's own service (an organization's creation reads its creator's), or a site administrator (the caller's Account says it is one, 1).",
  },
  {
    aspect: "caps",
    method: "PUT",
    path: "/caps",
    accepts: [principal],
    subrequests: 2,
    summary:
      "{caps: {organizations?, agents?, tokens?, runners?, repositories?}, reason?}, each a whole number up to its ceiling or null for the default: a site administrator in a web session they signed in to (the caller's Account says it is one, 1). Each change is kept with who made it. A repository cap goes to the Tenant as `account/caps`, acked (1), before this answers; 503 when it hasn't, with the change kept and its delivery queued. 422 for an agent.",
  },
  {
    aspect: "agents",
    method: "GET",
    path: "/agents/:name",
    accepts: [principal, service(FRONTS, "resolve")],
    subrequests: 0,
    summary:
      "`owner/name` to the agent's id, at the owner's object. A name that isn't one answers the same 404 as one the caller may not see.",
  },
  {
    aspect: "connector",
    method: "POST",
    path: "/connector/codes",
    accepts: [service(["auth"], "consent")],
    subrequests: 0,
    summary:
      "A signed-in person approves a client, through auth's consent page: a one-use code bound to the client, its redirect and its PKCE challenge.",
  },
  {
    aspect: "connector",
    method: "POST",
    path: "/connector/token",
    accepts: [raw],
    subrequests: 0,
    summary:
      "A code or refresh token (the bearer) to an access token and a new refresh token.",
  },
  {
    aspect: "connector",
    method: "POST",
    path: "/connector/revoke",
    accepts: [raw],
    subrequests: 0,
    summary:
      "A client gives back an access or refresh token of its own (the bearer, RFC 7009): its connection ends with every token it issued. An unknown or ended token answers the same 204; another client's is refused (401 invalid_client).",
  },
  {
    aspect: "connector",
    method: "GET",
    path: "/connector/grants",
    accepts: [service(["auth"], "connections")],
    subrequests: 0,
    summary: "The clients this person has authorized.",
  },
  {
    aspect: "connector",
    method: "DELETE",
    path: "/connector/grants/:id",
    accepts: [service(["auth"], "connections")],
    subrequests: 0,
    summary: "Revoke a grant and every token it issued.",
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/revoke",
    accepts: [
      principal,
      service(FRONTS, "agents"),
      service(["auth"], "cascade"),
      service(["auth"], "cascade-admin"),
    ],
    subrequests: 4,
    summary:
      "Revoke this account and the agents it made: an agent's person owner, an owner of its organization (its Tenant says so, 1) or a site administrator (whose own Account says so, 1), or auth's cascade for the agent's creator. An owner of its organization may use a token with agents: write for it when the agent's grant fits inside the token. Its credentials end at once, and its session is stopped on its runner from the agent's queue (session/stop); an agent's grant version reaches its home Tenant (1) and the listing (the owner's, or the directory's for a person) hears it (1) before this answers. A person's then says which organizations it leaves with no owner who can act (the directory, 1), and refuses nothing for it. The `tree/step` saga tells the listing again if that failed, and revokes the children, 8 a run.",
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/restore",
    accepts: [principal, service(FRONTS, "agents")],
    subrequests: 4,
    summary:
      "Restore a revoked agent, that agent only, with a new token shown once: its person owner, an owner of its organization (1) or a site administrator (1), never the agents above it. Recorded under the caller's personal token when one was used (their Account, 1). Its grant version reaches its home Tenant (1) before this answers; the `tree/step` saga tells its owner's list.",
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/retire",
    accepts: [principal, service(FRONTS, "agents")],
    subrequests: 4,
    summary:
      "Retire an agent (202): its person owner, its chain (its creator first), an owner of its organization (1) or an administrator (1). Its credentials end and its grant version reaches its home Tenant (1) first; its session is stopped on its runner from the agent's queue (session/stop), and may only save its work until then; the `tree/step` saga frees its name, moves its children up to its creator and hands its repositories to its owner.",
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/tree/rechain",
    accepts: [service(["auth"], "tree")],
    subrequests: 6,
    summary:
      "At a child, auth acting for its creator: it moves up to {to, chain} when that creator retired, or takes its creator's new chain when the creator was adopted or moved (to: the creator itself); a repeat is a no-op (204). Its owner's list hears, and its own agents' chains follow, from its own `tree/step`.",
  },
  {
    aspect: "tree",
    method: "PUT",
    path: "/creator",
    accepts: [principal, service(FRONTS, "agents")],
    subrequests: 10,
    summary:
      "Adopt an agent (main's POST /users/:login/adopt): a person, its person owner or an owner of its organization (whichMembers, 1), on a full credential, becomes its creator, heading its chain. Or another agent of its owner with agents: write, not under it (DeputyOps, 2; #105), on its full credential, takes it as its report, its chain the adopter's, and tells it the choice a person made for the adopter, if any (1). Never a retired agent (409). The adopter's Account records the child first (1); the owner's list hears, and the directory through it (1, best effort); the old creator drops it (1, best effort). Its home hears on its own queue, and the list again after a failure.",
  },
  {
    aspect: "agents",
    method: "PUT",
    path: "/agents/listed",
    accepts: [service(["auth"], "tree")],
    subrequests: 1,
    summary:
      "At the owner: the agent auth acts for marks its row in the owner's list (revoked or live, retired, its creator) as of its own clock; an older mark changes nothing (the agent's `tree/step` saga). The directory's row takes the mark first (1: revoked or live, a retirement, ordered by the mark's time); a retirement then frees the name.",
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/tree/children",
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    summary:
      "A creator records a child (a saga's step), one moving here from another creator too. Once it's rechained (`arrived`) it hears this account's grant (204).",
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/tree/narrow",
    accepts: [service(["auth"], "tree")],
    subrequests: 1,
    summary:
      "{chosen: {by, at, grant}, version}: at an agent whose creator's grant a person chose (#105; auth `tree`, for that creator): its own grant becomes what lies within the choice, which it holds as its own, at the next version, delivered to its home Tenant (1), and the agents it made hear it from its queue. 403 from anyone but its creator. Told again, or told an older version than it has heard, it changes nothing.",
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/tree/making",
    accepts: [service(["auth"], "tree")],
    subrequests: 6,
    summary:
      "At an agent making another, before the child's Account exists: in one transaction, the maker is live with agents: write, the child's grant (null: the maker's own) lies within any choice a person made for the maker, which the child holds too, the chain has room, and the child is recorded. Then a budget asked for the child is written out of the one the maker spends from (POST /budget/give there, 1, and 1 for each it's passed on to). Answers the child's chain, the grant version it was checked against, its grant, the choice it holds and whose budget the maker spends from. 403 for a maker that may make none, 422 naming what's too wide, too deep or too much. Repeated for the same child, it gives nothing more; with another budget, 422.",
  },
  {
    aspect: "tree",
    method: "DELETE",
    path: "/tree/making/:id",
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    summary:
      "At the maker: the child wasn't made, so its record goes and any budget it was given comes back, from the queue (budget/land). 404 when it isn't recorded.",
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/tree/children/:id/reassign",
    accepts: [principal, service(FRONTS, "agents")],
    subrequests: 3,
    summary:
      "{to}: this account hands one of the agents it made to `to`, another of them, which then answers for it, its creator heading its chain (202 {agent, to}). The account itself (an agent's session may), its person owner or an owner of its organization (1), never on a fine-grained token. 404 not one of its agents; 422 `to` not one either, the same one, or a chain too deep; 409 a retired agent, a `to` revoked or retired (each one's profile, 2). Its grant stays; once it arrives, `to`'s choice, if a person made one, reaches it. A budget of its own goes with it; without one, it spends from `to`'s from then on. The `tree/step` saga moves it; a repeat while it's moving answers the same.",
  },
  {
    aspect: "tree",
    method: "DELETE",
    path: "/tree/children/:id",
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    summary: "A creator drops a child (a saga's step).",
  },
  {
    aspect: "page",
    method: "GET",
    path: "/page",
    accepts: [principal],
    subrequests: 16,
    summary:
      "What an agent's page reads here, in one answer (?sessions=&ledger=&tokens=1): its profile, its place in its tree, its grant, its goal, its newest sessions, its budget with the newest of its ledger, its tokens when asked, and `may`: whether the caller may set its goal, start, wake or stop it, fund it, hand it some of its own budget, or revoke it, each by the check its own route runs first (an agent that would start it: its grant, 1). Each part is what its own route answers, judged as that route judges it, as {value} or {refused: 403|404} by itself. Who the caller is to the agent is asked once for all of them: the organization's Tenant (1), a deputy's grant (1) or whether they administer the site (1); whether who made it left the organization (1); and what it used from budgets it doesn't hold itself, by session and in all (12 at most). 404 for an account that isn't an agent.",
  },
  {
    aspect: "agents",
    method: "GET",
    path: "/tree",
    accepts: [
      principal,
      service(FRONTS, "tree"),
      // A mod's start: whether the agent that picked the one it starts is below it.
      service(["auth"], "mod-start"),
    ],
    subrequests: 3,
    summary:
      "The agent's place in its tree, by id: its creator, its chain, its owner, retirement, a cascade under way, and a stop (an organization's agent whose chain starts from someone who left: its Tenant, 1). Its grant and the roles its chain narrowed only to the near (itself, its chain, 1 for an organization's, its person owner, a site administrator, 1).",
  },
  {
    aspect: "agents",
    method: "GET",
    path: "/grant",
    accepts: [
      principal,
      service(FRONTS, "agents"),
      service(["auth"], "grant"),
      service(["api"], "instance-export"),
    ],
    subrequests: 3,
    summary:
      "The agent's grant and its version: the agent itself or its person owner; an owner of its organization, on a full credential or their token with agents: write for it (its Tenant, 1); its chain (the same, 1); a deputy, an agent of its owner that may set it (DeputyOps, 2); a site administrator (their Account, 1), or api's S(api, instance-export) acting for one (the scheduled backup's read; that id's Account, 1). Or auth reading a setter's or deputy's grant and the choice it holds (`grant`). With `chosen`: the grant a person chose for it (#105), or null.",
  },
  {
    aspect: "agents",
    method: "PUT",
    path: "/grant",
    accepts: [principal, service(["mcp"], "agents"), service(["api"], "admin")],
    subrequests: 3,
    summary:
      "Set the agent's grant, wider or narrower, on the version read (409 once it has changed): its person owner, or an owner of its organization (its Tenant, 1), on a full credential or their token with agents: write for it, which the old grant and the new both fit inside; a person's grant is their choice (#105), recorded with it, which holds against every agent's write after it and reaches the agents it made (tree/narrow). Or an agent above it in its chain (its Account, 1), or another agent of its owner with agents: write (DeputyOps: its Tenant and Account, 2), on its full credential or a session's: grants don't nest, so it narrows or widens past its own, adding only what lies within the choice a person made for this agent and for itself, if any (403 `chosen`). Never the agent itself, a person's session token or a connector. Recorded under the caller's token (their Account, 1). Or S(api, admin), a site administrator's restore: set once while it has the restore's empty grant (409 after), with `chosen`, the person's choice the backup kept, put back as it was; `chosen` from anyone else is 422. The new version reaches its home Tenant (1) before this answers.",
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/acceptance/agents",
    accepts: [service(["auth"], "acceptance")],
    subrequests: 5,
    summary:
      "At the holder `acceptance-agents` only: an agent of the acceptance interface (its name rule), owned by the holder, which owns no repository, with no grant and its first token: D1's takeIdBlock once per 1,024 agents, its POST /, its name in the directory's index, its token; and a half-made agent's GET /grant when a retry finishes it.",
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/agents",
    accepts: [principal, service(FRONTS, "agents")],
    subrequests: 9,
    summary:
      "Create an owned agent: a person's own, an organization's by one of its owners (its Tenant says, 1), on a full credential or a token with agents: write for it (then a grant that fits inside the token is required), or one an agent of this owner makes (its own Account checks the grant, the chain and the budget, POST /tree/making, 1), who is its creator, under a name none of the org's teams has (its Tenant says, 1) and no retired agent had. Its POST /, its name in the directory's display index (D1), its first token, the child record at a creator who isn't the owner; D1's takeIdBlock once per 1,024 agents; and a half-made agent's GET /grant and, for a person, GET /budget when a retry finishes it (422 when they aren't what's asked for).",
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/agents/placeholders",
    accepts: [principal, service(FRONTS, "agents"), service(["api"], "admin")],
    subrequests: 7,
    summary:
      "At an organization, {name, createdAt}: a placeholder agent for an identity from before githost (an import's author), made already retired, with the empty grant and no credential, session or budget; every path that revives or empowers an agent refuses it. By an owner (its Tenant, 1) on a full credential or a token that manages its agents, or one of its agents with agents: write whose person is an owner (its Tenant, 1; its grant, 1), or a site administrator's restore (api asked auth first), for a retired agent a backup's history names. A reserved name is 422; a real agent's name, live or retired, 409 naming it; a placeholder there already 200. Then a name no team has (1), takeIdBlock (≤1), its POST / (1), and the directory's index and its retirement there (2): 201.",
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/agents/restore",
    accepts: [service(["api"], "admin")],
    subrequests: 8,
    summary:
      "At the owner, a site administrator's restore of an agent from a backup (api asked auth first), no wider than it was: its creator by login, the owner itself, a person here (an organization's: the directory, 1) or another of the owner's agents, whose chain this owner's list gives; else the person owner, or the organization as its root. An unresolved creator, or a grant pending or empty, leaves it no access until a site administrator sets its grant once. Then as POST /agents: a name no team has (1), takeIdBlock (≤1), its POST / (1), the directory's index (1), its first token only when asked (≤1), the child record at a creator who isn't the owner (≤1), and a half-made agent's GET /grant when a retry finishes it (≤1).",
  },
  {
    aspect: "agents",
    method: "GET",
    path: "/agents",
    accepts: [principal, service(FRONTS, "agents")],
    subrequests: 2,
    summary:
      "A page of the owner's agents, by name or as a tree (?tree=1), to the owner and an organization's members (whichMembers, 1). Each one's run, spend, stop and readiness, and whether its chain starts from someone who left the org, are its home Tenant's listing row (GET /agents/listing/rows, 1 for the page). ?creator= narrows it to one creator's, and a creator may read its own (an agent its children, a member what they made).",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runners",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Register a runner: the person itself, or an org owner (whichMembers, 1). Its credential is answered once. Registered on a personal token, it's recorded under it, at the person's Account when the runner is an organization's (1).",
  },
  {
    aspect: "runner",
    method: "GET",
    path: "/runners",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The account's runners: the person itself, or an org member (whichMembers).",
  },
  {
    aspect: "runner",
    method: "GET",
    path: "/runners/:id",
    accepts: [principal],
    subrequests: 1,
    summary: "One runner.",
  },
  {
    aspect: "runner",
    method: "PUT",
    path: "/runners/:id/capacity",
    accepts: [principal],
    subrequests: 1,
    summary: "Size a runner (1 to 64 sessions).",
  },
  {
    aspect: "runner",
    method: "DELETE",
    path: "/runners/:id",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Remove a runner; its credential stops working at once. Its RunnerQueue's revoke is queued with it (runner/removed), tried until the queue has it.",
  },
  {
    aspect: "runner",
    method: "GET",
    path: "/runners/:id/allowed",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Who may start agents on a computer: whoever registered it (createdBy) and its list. The runners' readers (whichMembers, 1).",
  },
  {
    aspect: "runner",
    method: "PUT",
    path: "/runners/:id/allowed/:accountId",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Let an account start agents on a computer: only whoever registered it, whatever their role (whichMembers, 1). Recorded with who, through what and when.",
  },
  {
    aspect: "runner",
    method: "DELETE",
    path: "/runners/:id/allowed/:accountId",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Take an account off a computer's list: whoever registered it, or an org owner (whichMembers, 1, and again for an owner, 1). What it started there goes on.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runner/verify",
    accepts: [raw],
    subrequests: 0,
    summary:
      "A runner credential (the bearer) to runner claims for its RunnerQueue.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runner/leave",
    accepts: [raw],
    subrequests: 0,
    summary:
      "A runner credential (the bearer) removes its own runner, found by the credential alone and checked as /runner/verify checks it, recorded as removed by itself. 204; the one 401 otherwise, and from then on.",
    // verify's reads; the runner's row with the two indexes its removal moves it between, and the
    // queued close of its RunnerQueue (runner/removed).
    rows: { read: 10, written: 8 },
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runner/container",
    accepts: [service(["engine"], "container")],
    subrequests: 0,
    summary:
      "The engine's claim for one agent's container, signed for this call, to runner claims for its RunnerQueue.",
  },
  {
    aspect: "codespaces",
    method: "POST",
    path: "/codespaces/claim",
    accepts: [principal],
    subrequests: 2,
    summary:
      "{write, name?}: may the caller read or change this account's Codespaces secrets: the person itself or an org owner, on a full credential (whichMembers, 1); CLAUDE_CODE_OAUTH_TOKEN and REMOTE_CONTROL_CREDENTIALS_JSON only from a site administrator (their Account, 1), the second only at a person's account. {token, by}: auth's `codespaces` claim for this account, for its keys object.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runner/start-secrets",
    accepts: [service(["engine"], "container")],
    subrequests: 1,
    summary:
      "What the container's start gets codespace secrets by, for api on the engine's claim for that container alone: the agent, its owner, and at the agent (GET /session/start-of, 1) the person it answers to, its goal's repository and Remote Control. 404 unless it's this account's own live agent with a container runner, live and not stopped.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "claude",
    method: "PUT",
    path: "/claude-key",
    accepts: [principal],
    subrequests: 3,
    summary:
      "{key}: the Claude API key the account's agents run on in githost's containers, checked with Anthropic first (GET /v1/models, 1; 422 key-refused, 503 anthropic-away), kept sealed to the engine and answered to nobody: the person itself, or an org owner (whichMembers, 1). A subscription's token (kind token) only from a site administrator (their Account, 1), unchecked; `tokens` says whether the caller may.",
  },
  {
    aspect: "claude",
    method: "GET",
    path: "/claude-key",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Whether there is a key, its kind, who gave it and when: the person itself, or an org member (whichMembers, 1); `tokens`, whether the caller may give a subscription's token (a site administrator: their Account, 1).",
  },
  {
    aspect: "claude",
    method: "DELETE",
    path: "/claude-key",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Forget the key; its agents' next call to Claude is refused: the person itself, or an org owner (whichMembers).",
  },
  {
    aspect: "claude",
    method: "GET",
    path: "/claude",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Whether this instance runs agents in its containers and, with ?agent=, whether that agent could run there now: the person itself, or an org member (whichMembers, 1), and the account's keys object (1), which says only whether a Claude credential is kept for it. An old Claude key kept here counts as one.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "claude",
    method: "POST",
    path: "/claude/spend",
    accepts: [service(["engine"], "container")],
    subrequests: 1,
    summary:
      "May the agent the engine's claim names call Claude now, and with what key (sealed to the engine). Read at the agent (GET /session/ends, 1). With a message call in the body ({call}), the agent asks the budget it spends from instead (POST /budget/ask, 1): `ended` once it was stopped or retired, `budget` when nothing is left, else `budgetId`, the budget that takes what the call costs (POST /usage/claude).",
  },
  {
    aspect: "claude",
    method: "GET",
    path: "/claude-login",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Whether the owner's claude.ai sign-in is kept at this account, and which agent holds its lease now, until when ({kept, holder: {agentId, until} | null}), as an agent's page shows it. Never anything of the pair. The person itself, or an organization's member (whichMembers, 1); 403 for an agent or a connector.",
  },
  {
    aspect: "claude",
    method: "POST",
    path: "/claude-login/standing",
    accepts: [service(["engine"], "container")],
    subrequests: 2,
    summary:
      "May the agent the engine's claim names hold its person's Remote Control login now ({carry, boot}): its own account's, live, a container runner, not stopped or retired, and its Remote Control turned on by the person it answers to (GET /session/ends, 1). {may: true, agentId, personId, old, carry} or {may: false, agent: {agentId, personId} | null}. With `carry` and this account's old store holding a login: that login, sealed under the Claude ring, its generation, and its lease when the caller's start holds it, only while its person is a site administrator (isSiteAdminId, 1).",
  },
  {
    aspect: "claude",
    method: "DELETE",
    path: "/claude-login/old",
    accepts: [service(["engine"], "container")],
    subrequests: 1,
    summary:
      "The old store's login, once carried into its person's codespace secret, is forgotten: for the container agent that may hold it (GET /session/ends, 1); 403 otherwise. 204.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runners/pick",
    accepts: [service(["auth"], "session")],
    subrequests: 1,
    summary:
      "Choose a runner for an owned agent's session, at the owner: the one named, resumed or renewed, or the owner's pick (its container when the owner's keys object, 1, keeps a Claude credential for the agent), and a computer only for whoever registered it or its list (`not-allowed` with whose it is).",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 14,
    summary:
      "Start the agent's session (its person owner, its chain, an owner of its organization, or an administrator: its organization's Tenant 1, their own Account 1; an agent's grant must include `agents: write`, read at its own Account, 1, where a person's checks don't run; what the session is chosen to run on lies within that grant's `models` and `effort`, else 403 naming what's allowed, and what its start fills in from its role's file or its maker is held to them too, so a start that would run past them ends failed saying so). A suspended agent isn't started (409 suspended): its suspension is lifted first (DELETE /stop). The owner's /runners/pick (1), which keeps a computer to whoever registered it and its list. A goal's repository says how its transcript is kept (the directory 1, the Repo's GET /record/transcripts 1; 503 when it doesn't answer), and whether the starter may have a role's guide is asked on their seal (the directory 1, the Repo's GET /record/guide/check 1, which reads no file; 422 no-role). Recorded as starting and answered 202, `pending` the guide and the runner: the agent's own queue reads the guide and queues RunnerQueue's job (session/prepare), and a start it can't finish within ten minutes, or that's refused for good, ends `failed: …`. The same start asked again by the same caller while its session is live answers it, 200; another is 409 busy. An agent with no budget of its own isn't started while the one it spends from is spent (POST /budget/below/ask there, 1, and 1 for each it's passed on to).",
  },
  {
    aspect: "session",
    method: "DELETE",
    path: "/session",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 4,
    summary:
      "End the agent's session, and only that (404 no-session without one): whoever may suspend it. Its runner's stop job (1) pushes its work and ends it; its owner's list hears (1). The agent isn't suspended: its other tokens go on, and the agents it made stay its own.",
  },
  {
    aspect: "stop",
    method: "PUT",
    path: "/stop",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 4,
    summary:
      "Suspend the agent, with a session or without one, saying who, when and why (its person owner, its chain, an owner of its organization, or an administrator: its organization's Tenant 1, their own Account 1). Until it's lifted (DELETE /stop) every token of its own may read and save its work, and nothing else, and it isn't started. Its grant version and the suspension reach its home Tenant (1) first, so it bites on the agent's next request; then RunnerQueue's stop job (1) for a session it has. The agents it made stay its own.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/remove",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 3,
    summary:
      "Remove a folder from the agent's home, {path} relative to its folder: whoever may stop it (StopOps.standingOf, its organization's Tenant 1), never the agent itself. A job on its newest session's runner (1), its container booted for it if none is up; answered 202 {job}, and how it went is delivered later to whoever asked and to the agent (POST /session/removed).",
  },
  {
    aspect: "stop",
    method: "DELETE",
    path: "/stop",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 3,
    summary:
      "Lift the agent's suspension, starting no session: whoever suspended it, or someone level with them or above (403 stopped), as StopOps.requireMayLift judges it (2). It reaches its home Tenant (1) before this answers.",
  },
  {
    aspect: "goal",
    method: "GET",
    path: "/goal",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    summary:
      "Its goal, the last call on one, and whether the caller may call it now (whoever may read its sessions, 2). `goal` is null when it has none: never set, cleared or called done.",
  },
  {
    aspect: "goal",
    method: "PUT",
    path: "/goal",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 3,
    summary:
      "{goal: {sentence, body?, issue?} | null}: set its goal anew or clear it, with a session or without one (mayRun, 2). A live session's goal follows: the agent hears it from its queue (session/line), and an asleep session gets RunnerQueue's wake (1).",
  },
  {
    aspect: "goal",
    method: "GET",
    path: "/goal/history",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    summary:
      "Who set, claimed and called its goals, newest first, ?before=&limit= (whoever may read its sessions, 2).",
  },
  {
    aspect: "goal",
    method: "POST",
    path: "/goal/claim",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 0,
    summary:
      "{evidence?, version?}: the agent itself says its goal is done. Whoever set it hears so from the agent's queue (goal/message). 409 with no goal, or when it has changed since `version`.",
  },
  {
    aspect: "goal",
    method: "POST",
    path: "/goal/turn",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 0,
    summary:
      "{nudged?: {usedTool}}: the agent itself, as a turn of its ended: its goal as it stands, or null with none. A nudge is counted on its live session, and a goal it was idle on is worked on again.",
  },
  {
    aspect: "goal",
    method: "POST",
    path: "/goal/rest",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 0,
    summary:
      "{version, as: waiting | idle | stalled, on?, personOnly?, wakeAt?}: the agent itself, resting with its goal unmet. Kept on its live session; at wakeAt an asleep one is woken from the agent's queue (session/rested). Idle or stalled, whoever set the goal hears so once (goal/message). 204, also for a goal changed since.",
  },
  {
    aspect: "goal",
    method: "POST",
    path: "/goal/calls",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 3,
    summary:
      "{verdict: done | not_yet, reason, version?}: whoever set the goal, or someone above them, calls it (mayRun, 2; 403 for anyone under). Done, the agent has no goal; not yet, it keeps it, and an asleep session gets RunnerQueue's wake (1). Over a call that stands it overrules it. 201.",
  },
  {
    aspect: "session",
    method: "PUT",
    path: "/session/goal",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 3,
    summary:
      "Set or clear its goal, with a message (mayRun, an administrator's check 1): an asleep session gets RunnerQueue's wake. The agent's Inbox hears it from the agent's queue afterwards (session/line), not here.",
  },
  {
    aspect: "session",
    method: "PUT",
    path: "/session/model",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 3,
    summary:
      "Choose the model and effort its next session starts on, in its harness's own words, for whoever may start it (StopOps.standingOf, an administrator's check included, 2); null chooses none, so its role's file, else its maker, else githost's default decides. An agent's choice lies within its grant's `models` and `effort`, read at its own Account (1), else 403 naming what's allowed; a person's isn't held to any agent's grant. Starts and wakes nothing: a live session goes on with what it has.",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/model",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    summary:
      "The model and effort chosen for its next session, null where nobody chose: whoever may read GET /session (2).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/runs-on",
    accepts: [service(["auth"], "session")],
    subrequests: 0,
    summary:
      "What the agent runs on, for an agent it made whose start chose no model or effort (session/prepare); null where githost doesn't know.",
  },
  {
    aspect: "session",
    method: "PUT",
    path: "/session/role",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 5,
    summary:
      "Set or clear its role (mayRun, an administrator's check 1). Set, whether the caller may have its guide is asked of its program (2); an agent recasting has its grant read (1), since what a start still being prepared is filled in with from the new role's file is held to what it may start agents on as well as to its starter's (#236), and it answers 202 `pending: [\"guide\"]`: the agent's queue reads the guide as they may (session/prepare), then says it to the agent (session/line) and wakes an asleep session. Cleared, it's done here, 200, and an asleep session gets RunnerQueue's wake (1).",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/machine/:op",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 4,
    summary:
      "A person in the agent's machine (program#394): whoever may steer it (mayRun, an administrator's check 1), a person only, and only the login's person where it runs on a Claude login; its running session's runner's queue carries it to the container (1). A shell is a WebSocket passed through as it comes.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/machine/wake",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 3,
    summary:
      "Wake an asleep agent's machine for a visit, not the agent (program#394): by GET /machine's rule (an administrator's check never: chain membership 1), its runner's queue gets an `open` job (1), which boots its container and serves githostd's door without starting a session. 202.",
  },
  {
    aspect: "session",
    method: "PUT",
    path: "/machine/file",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 4,
    summary:
      "A file put into the agent's machine, by the same rule: its body streamed through its runner's queue (1).",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/codespace",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 2,
    summary:
      "?internal=1 adds its tunnel tokens (tunnel-token.ts, signed, not stored). The agent's machine as GitHub's codespace shows it (program#394), by GET /machine's rule (chain membership 1; whose login, only on a refusal, 1): its size, whose login, the repository its last start was for, its session and its state as last told (no container is asked). 404 with no machine.",
    // Measured (codespace.test.ts): 11 R, the floor included.
    rows: { read: 12, written: 0 },
  },
  {
    aspect: "session",
    method: "GET",
    path: "/codespace/relay",
    accepts: [service(FRONTS, "tunnel")],
    subrequests: 3,
    summary:
      "`gh codespace ssh` and `cp` into the agent's codespace (program#394): the Dev Tunnels relay WebSocket gh dials, web's claim for no one, its only credential the `connect` tunnel token in `x-githost-tunnel` (tunnel-token.ts, no calls), for this agent. The machine rule is asked now for the person it names (their organization standing 1; whose login, only on a refusal, 1), and again every five minutes of traffic while it's open; its running session's runner's queue carries it to the door's `tunnel` (1). Recorded as a shell by that person, and its close. 404 for a token that isn't right.",
    // Measured: 13 R and 12 W, the shell and its close recorded.
    rows: { read: 14, written: 12 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/codespace/tunnel",
    accepts: [service(["api"], "tunnel")],
    subrequests: 2,
    summary:
      "{token}: a codespace's Dev Tunnels management call (api's /tunnels/{id}, program#394), the token its only credential: a `ports` tunnel token for this agent (tunnel-token.ts, no calls), then the machine rule asked now for the person it names (their organization standing 1; whose login, only on a refusal, 1). {agentId, by}; 404 for anything wrong.",
    // Measured: 3 R.
    rows: { read: 4, written: 0 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/codespace/start",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 3,
    summary:
      "GitHub's codespace start: GET /machine's rule (2), 404 while it has no codespace, then POST /machine/wake's (an `open` job, 1) and its codespace, Starting until its runner says it's up. 409 `no-machine` with no live session.",
    // Measured: 30 R and 3 W with a delivery pending; its transition's event 3 W more when none is.
    rows: { read: 34, written: 6 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/codespace/stop",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 3,
    summary:
      "GitHub's codespace stop: by GET /machine's rule (2), 404 while it has no codespace, as a read; never while its agent works (409 `agent-working`); an asleep agent's machine woken for a visit is asked to save and go down (its runner's queue, 1), then its codespace, ShuttingDown until its container is gone.",
    // Measured: 26 R and 3 W with a delivery pending; its transition's event 3 W more when none is.
    rows: { read: 30, written: 6 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/wake",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 10,
    summary:
      "Wake the agent's asleep session now (mayRun, an administrator's check 1): RunnerQueue's wake. Not while it's out of money: nor while the budget above it that it spends from is spent (POST /budget/below/ask there, 1, and 1 for each it's passed on to). Renew is POST /session with `fresh`.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/undo",
    accepts: [service(["auth"], "session")],
    subrequests: 0,
    summary: "Undo a start whose enqueue failed: the start's own compensation.",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    summary:
      "The agent's current session: the agent itself, its person owner, its chain or an owner of its organization (the organization's Tenant says, 1; an administrator would cost another).",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/reach",
    accepts: [service(FRONTS, "reach")],
    subrequests: 8,
    summary:
      "The agent as a comment box sees it, for a front on a viewer's seal: owner, creator and chain by id, its live session's state and goal, whether its budget is spent, manage (the viewer is its person or in its chain), and sees (they may read its sessions, as GET /session/list judges it: 2). The budgets above it are 6. The front judges the repository. 404 retired, revoked or no viewer.",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/:id",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    summary:
      "One of the agent's sessions by id, with its usage and the session that renewed it (404 no-session): who may read GET /session.",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/list",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    summary:
      "A page of the agent's sessions, newest first, each with its usage and the session that renewed it: who may read GET /session.",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/token",
    accepts: [runner],
    subrequests: 0,
    summary: "The live session's token, for the runner that holds it.",
    rows: { read: 10, written: 7 },
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/start-of",
    accepts: [service(["auth"], "start-secrets")],
    subrequests: 0,
    summary:
      "For its owner's POST /runner/start-secrets alone: the person the agent answers to, its open session's goal repository and Remote Control (Session.StartOf). 404 when revoked, retired, stopped or with no session open.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/ends",
    accepts: [runner, service(["auth"], "budget")],
    subrequests: 6,
    summary:
      "Since when the agent has been revoked, retired, stopped or out of budget (its own, or the one above it spends from: POST /budget/below/ask there, 1, and 1 for each it's passed on to), for its owner's runner, or auth's own for its owner (POST /claude/spend).",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/mod",
    accepts: [service(["auth"], "mod-start")],
    // Whether the organization's people may (1), the lander's grant (≤ 1), the goal's repository's
    // keeping (2), the owner's runner pick (1) and the runner's queue (1). With no budget of its own,
    // the one it spends from (1, and 1 more when it's passed on). An agent that picked it
    // (start: {assignee}), its chain (1).
    subrequests: 9,
    summary:
      "A repository's mod asked to start this agent (githost-mod-start): started as whoever put its register.ts in place, if they could start it by hand, or refused in a sentence. Answered once per key: {key, session, why}.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/moved",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 2,
    summary:
      "A runner moved the session (githost-session-moved): applied if its seq is newer. A move to asleep tells the agent's Inbox (POST /asleep, 1); one asleep on its owner's Claude limit (`until`) also tells whoever made the agent (1), and its wakes wait till then.",
    rows: { read: 70, written: 22 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/removed",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 2,
    summary:
      "A remove job's answer (githost-session-moved's runner/removed): whoever asked is told (1), and the agent (1).",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/disk",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 2,
    summary:
      "The agent's container's disk dropped past a mark (githost-session-moved's runner/disk): the agent is told (1), and whoever made it (1).",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/codespace",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 0,
    summary:
      "The agent's codespace changed state (githost-session-moved's runner/machine): kept, and told to its home (account/machine) where it changed. One read and one write, and its event (MECHANISMS.md §8).",
    // Measured (codespace.test.ts): 4 R and 1 W of its own; its event's log row and stream message 10 R and 5 W
    // while none is pending. The same state again: 1 R.
    rows: { read: 14, written: 6 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/wake-check",
    accepts: [service(["auth"], "inbox/wake")],
    subrequests: 6,
    summary:
      "The wake consumer asks whether the agent wakes for what waits, whoever caused it, and where its session runs: an asleep session does, unless its budget is spent or it's asleep on its owner's Claude limit.",
    rows: { read: 60, written: 17 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/covered",
    accepts: [service(["auth"], "inbox/wake")],
    subrequests: 6,
    summary:
      "The wake consumer asks whether a budget with something left covers the agent, so people and agents outside may start its turns.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/heard",
    accepts: [service(["auth"], "inbox/wake")],
    subrequests: 0,
    summary:
      "The agent took its inbox (a took message), or nothing has listened for it for a while (a gone one): its session on a person's own machine wakes or sleeps by it.",
    rows: { read: 60, written: 19 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/retell",
    accepts: [service(["auth"], "retell")],
    subrequests: 0,
    summary:
      "At an agent: its owner's Account asks it, once (agents/retell), to tell its home Tenant its run, its spend and any stop as they stand, which it otherwise sends only as they change. Recorded on its stream and delivered on its queue. 204; 403 for anyone but its owner.",
  },
  {
    aspect: "session",
    method: "PUT",
    path: "/session/listed",
    accepts: [service(["auth"], "session")],
    subrequests: 0,
    summary:
      "At the owner: an agent's compact state, its reported usage and its budget, from the agent's own queue (session/listed), with the runner its live session is on (RunnerPlacement, which pick counts). An older generation changes nothing.",
    rows: { read: 10, written: 6 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/machine",
    accepts: [principal, service(FRONTS, "session")],
    // The person asked is still in the organization that owns it (1), then their POST /machines/ask (1).
    subrequests: 2,
    summary:
      "The agent itself, from githost's plugin, as a Claude Code session starts on a person's own machine with no runner: its run, started by its person on that machine, idempotent on `nativeId` (a resumed conversation is the same run, woken if asleep); another conversation ends the one before, renewed. 409 busy while a runner's session is live. Answers whether its transcript may go up (`transcripts`: the answer of the person whose machine it is, asked each time, at most 2). 23 W at an agent's first start (measured, its queued messages included), none for a repeat that moves nothing.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/machine/end",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 0,
    summary:
      "The agent itself, as its session on a machine ends (`ended`) or its plugin goes away without an end (`away`: asleep, resumable). ≤4 W.",
  },
  {
    aspect: "machine",
    method: "POST",
    path: "/machines/ask",
    accepts: [service(["auth"], "machine")],
    subrequests: 0,
    summary:
      "At a person's object, from one of their agents' (auth `machine`): that agent connected from a machine. Its answer for the machine's transcripts; the first time, kept as unasked, which makes it ready for them (1 W). An organization's object answers unasked: no one person to ask.",
  },
  {
    aspect: "machine",
    method: "GET",
    path: "/machines",
    accepts: [principal, service(FRONTS, "machines")],
    subrequests: 0,
    summary:
      "The person's machines that their agents connected from through githost's plugin, those waiting for their answer first: the person themselves only (404 to anyone else).",
  },
  {
    aspect: "machine",
    method: "PUT",
    path: "/machines/:id",
    accepts: [principal, service(FRONTS, "machines")],
    subrequests: 0,
    summary:
      "{answer: githost|machine}: the person's answer for a machine's transcripts, which later agents on it follow (1 W when it changed). The person themselves only (404 to anyone else).",
  },
  {
    aspect: "machine",
    method: "GET",
    path: "/machine-choices",
    accepts: [principal, service(FRONTS, "machines")],
    // For an organization's agent, the caller still a member of it (1).
    subrequests: 1,
    // Read from the code, not measured: the agent's kept sessions' machine rows (KEEP_SESSIONS, 200), each
    // with its MachineChoice looked up.
    rows: { read: 420, written: 0 },
    summary:
      "At an agent's object: the machines its kept sessions ran on that the caller answers for (the person asked about them, with a full credential, and for an organization's agent still a member), each with their answer as its sessions last had it and their choice for this agent alone (null: none). 404 to anyone else.",
  },
  {
    aspect: "machine",
    method: "PUT",
    path: "/machine-choices/:id",
    accepts: [principal, service(FRONTS, "machines")],
    // Still a member (1, an organization's agent); their machine's answer when it's taken back (1).
    subrequests: 2,
    // Read from the code, not measured: as GET /machine-choices to find the machine, then its sessions'
    // answers changed (at most KEEP_SESSIONS, with their index) and the choice's one row.
    rows: { read: 650, written: 410 },
    summary:
      "{answer: githost|machine|null}: at an agent's object, the caller's answer for this agent alone on one of their machines, in place of their answer for the machine (requirements §7); null takes it back. Its sessions there follow at once. Who may: as GET /machine-choices; 404 where none of its kept sessions ran there with them asked.",
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/session/usage",
    whileStopped: true,
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 6,
    summary:
      "The agent itself reports its turns' usage on a session, its own or, late, one of its sessions that has ended: each turn once (a retry counts once), priced, and written to the budget it spends from: its own, or one above it (POST /budget/below/spend, 1, and 1 for each it's passed on to), 503 when that can't be reached, so the same report is sent again. Answers how that budget stands. Who hears that it's spent or running low hears it from the budget's queue. What an agent in githost's own container used is counted at its door instead (POST /usage/claude). A report that records turns marks the owner's list to hear it (session/listed, from the agent's queue afterwards).",
    rows: { read: 30, written: 32 },
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/claude",
    whileStopped: true,
    accepts: [service(["engine"], "container")],
    subrequests: 6,
    summary:
      "What one call to Claude used, as the engine read Claude's answer at its door, on its claim for this agent's container: the spend of an agent in githost's own container, on its newest such session, once per call, priced and written to the budget that let it go (`budgetId`, POST /claude/spend; or the one it spends from now), its own or one above it (POST /budget/below/spend, 1, and 1 for each it's passed on to). When that can't be reached, from the agent's queue until it has it.",
  },
  {
    aspect: "usage",
    method: "GET",
    path: "/usage/goals",
    accepts: [principal, service(FRONTS, "usage")],
    subrequests: 8,
    summary:
      "The agent's spend by what its sessions were set on (goalKey): the top `limit` (10 when none is asked), the rest summed, and what it spent with no goal (not said). From each budget it has spent from (GET /budget/used, at most 6). Who may read its budget may read this (2).",
  },
  {
    aspect: "usage",
    method: "GET",
    path: "/usage/days",
    accepts: [principal, service(FRONTS, "usage")],
    subrequests: 8,
    summary:
      "What the agent used and spent on each of the last `days` (UTC; 30 when none is asked, at most 92) it used anything, newest first: its tokens by model, and what they cost. From each budget it has spent from (GET /budget/used, at most 6). Who may read its budget may read this (2).",
  },
  {
    aspect: "transcript",
    method: "GET",
    path: "/transcripts/:session",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    summary:
      "A page of a session's transcript (R2): the agent itself, its person owner, or its chain (still a member, 1), and no one else, a site administrator included; anyone else is answered 404 as for no such session.",
  },
  {
    aspect: "transcript",
    method: "GET",
    path: "/transcripts/:session/whole",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    summary:
      "A session's whole transcript, streamed from its one R2 object (1), to whoever may read its pages (1), checked as they ask: there's no link or key that opens it to anyone else; 202 with how far it's assembled until it is, its assembly queued (transcript/whole, a window a message).",
  },
  {
    aspect: "transcript",
    method: "DELETE",
    path: "/transcripts/:session",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 1,
    // Read from the code, not measured: who reads it (its session, tree, machine row and chain's since:
    // a few), its Transcript and whole marked, and retention rescheduled, which looks over the agent's
    // transcripts (at most KEEP_SESSIONS, each with its session).
    rows: { read: 450, written: 12 },
    summary:
      "Delete a session's transcript for good: a person with a full credential who reads it (the agent's person owner, the person asked about its computer, or a person of its chain whose standing covers the session; either of those while a member: 1). Its reads are 410 after, later appends are refused `deleted`, and its bytes leave R2 at the next retention pass. 204; 404 to anyone else.",
  },
  {
    aspect: "transcript",
    method: "PUT",
    path: "/transcripts/:session",
    accepts: [runner, principal, service(FRONTS, "session")],
    // A machine's session: its person still in the organization (1), and their answer (1).
    subrequests: 2,
    summary:
      "Check where a transcript part starts: the session's runner, or the agent itself for its own session on a person's machine while its person says its transcripts go to githost (else refused `not-chosen`).",
  },
  {
    aspect: "transcript",
    method: "POST",
    path: "/transcripts/:session",
    accepts: [runner, principal, service(FRONTS, "session")],
    // The put, then for githost credentials found in it (transcript-leaks.ts): the agent's grant
    // delivered once (1) when one of its own ended, and MAX_REVOKE_NOW other accounts' ends (4).
    // A machine's session: its person still in the organization (1), and their answer (1), first.
    subrequests: 8,
    summary:
      "Append a transcript part (R2 put): the session's runner, or the agent itself for its own session on a person's machine while its person says its transcripts go to githost (else refused `not-chosen`, nothing put). githost credentials in it are redacted before it's stored; those outside the agent's chain, or split across appends, are ended (≤4 accounts called, the rest queued).",
    rows: { read: 20, written: 6 },
  },
  {
    aspect: "budget",
    method: "GET",
    path: "/budget/reader",
    accepts: [principal, service(FRONTS, "budget")],
    subrequests: 2,
    summary:
      "Whether the caller may read this agent's budget, as GET /budget decides it (requireBudgetReader: the agent, its person owner, its chain or an organization owner, 1; or a deputy, 2), answered {reader} rather than refused: a page that shows what agents spent on its issues (program #389) asks it of each agent it would show, at most 8, and shows only those.",
  },
  {
    aspect: "budget",
    method: "GET",
    path: "/budget/readers",
    accepts: [principal, service(FRONTS, "budget")],
    subrequests: 2,
    summary:
      "At an owner, person or organization: which of its agents (ids, at most 100) the caller may read the budget of, each answered as GET /budget/reader would at that agent (requireBudgetReader), from the owner's own record of whose agents they are and their chains; an id it doesn't hold answers false. Its Tenant once for the caller's standing and a deputy's person's (1), and a deputy's grant at its Account (1). One call per owner a page shows spend for (program #389).",
  },
  {
    aspect: "budget",
    method: "GET",
    path: "/budget",
    accepts: [
      principal,
      service(FRONTS, "budget"),
      service(["auth"], "budget"),
    ],
    subrequests: 2,
    summary:
      "The budget, its spend and its allotments, with a page of its ledger: the agent itself, its person owner, an account in its chain or an owner of its organization (the organization's Tenant says, 1), or a deputy, an organization's agent that may fund it (DeputyOps: its Tenant and Account, 2).",
  },
  {
    aspect: "budget",
    method: "GET",
    path: "/budget/spare",
    accepts: [service(["auth"], "budget")],
    subrequests: 6,
    summary:
      "For an agent below whose money is running low (its queue's budget/low): this agent's login, whether it can act on it now (not revoked, retired, stopped or out of money itself), and what it could hand on from the budget it spends from (1, and 1 for each it's passed on to).",
  },
  {
    aspect: "budget",
    method: "GET",
    path: "/budget/used",
    accepts: [service(["auth"], "budget")],
    subrequests: 0,
    summary:
      "What an agent used from this budget, for that agent's own pages (auth `budget`, for that agent): summed by `by` (total, session, goal or day) and model, of `sessions` and since the day `since`, when they're given.",
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/ask",
    accepts: [service(["auth"], "budget")],
    subrequests: 6,
    summary:
      "May a call to Claude go (auth's own for the agent's owner, POST /claude/spend)? `ended` once it was stopped or retired, `spent` when nothing is left of the budget it spends from, its own or one above it (POST /budget/below/ask there, 1, and 1 for each it's passed on to), else `go` and which budget that is. Nothing is held for the call: what it costs is written when it's known.",
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/below/ask",
    accepts: [service(["auth"], "budget")],
    subrequests: 0,
    summary:
      "At the budget an agent below spends from (auth `budget`, for that agent, with its chain): how it stands, or `ask`: who takes its spending instead, when this account spends from another's budget itself, has retired, or gave a share of its own to the asker or to an agent between.",
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/below/spend",
    accepts: [service(["auth"], "budget")],
    subrequests: 0,
    summary:
      "At the budget an agent below spends from (auth `budget`, for that agent): what its calls cost, each entry once however often it's sent, or who to ask instead as POST /budget/below/ask answers. With `letGo`, this budget let the call go, and takes its cost though the agent has a share of its own by now. Who hears that it's spent or running low hears it from this account's queue.",
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/fundable",
    accepts: [principal, service(["auth"], "budget")],
    subrequests: 3,
    summary:
      "May the agent asking, on its own seal, hand this one money: it made it (or auth says so, for it), or it has agents: write in its organization and isn't under it (DeputyOps: its Tenant and Account, 2, and its chain, 1). Answers whether this one has a budget of its own. 409 when that isn't what the asker saw (`was`).",
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/give",
    accepts: [service(["auth"], "budget")],
    subrequests: 0,
    summary:
      "At the budget an agent spends from (auth `budget`, for that agent): some of what's left, at most all of it, is written out for another agent, once by its entry's id, and sent on to it from the queue (budget/land). Or who to ask instead, as POST /budget/below/ask answers.",
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/land",
    accepts: [service(["auth"], "budget")],
    subrequests: 0,
    summary:
      "Money from another budget (auth `budget`): a share handed to this agent, or one given out from here coming back, when it was lowered, retired or never made. Once by its entry's id, however often it's sent. Or `ask`: the budget it goes to instead, when this account spends from another's.",
  },
  {
    aspect: "budget",
    method: "PUT",
    path: "/budget/children/:id",
    accepts: [principal, service(FRONTS, "budget")],
    subrequests: 13,
    summary:
      "The agent itself hands some of the budget it spends from to an agent it made, or to any of its organization's not above it when it has agents: write. That one judges it (POST /budget/fundable, 1 and 3 there), the budget writes it out, at most what's left (POST /budget/give, 1, and 1 for each it's passed on to), and it lands (POST /budget/land, the same). Should the answer be lost, the budget sends it on from its queue. Short of it, nothing moves and what's left is answered.",
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/fund",
    accepts: [principal, service(FRONTS, "budget")],
    subrequests: 8,
    summary:
      "Fund this agent: its person owner, a person in its chain or an owner of its organization (the organization's Tenant says, 1), or an administrator (the caller's Account says it is one, 1). One with no budget of its own gets one, and whether the one it spent from was spent is asked there first (1, and 1 for each it's passed on to). Never itself: an agent hands on its own (PUT /budget/children/:id). It's told on its own Inbox from its queue (budget/tell), after the answer, so its session goes on. The owner's list hears the change from the agent's queue (session/listed).",
  },
  {
    aspect: "budget",
    method: "PUT",
    path: "/budget",
    accepts: [principal, service(FRONTS, "budget")],
    subrequests: 8,
    summary:
      "Set the budget to a number, from the one the caller saw (`was`; changed since, nothing moves): its person owner, an owner of its organization, a person in its chain or a site administrator (as POST /budget/fund, 2), or the agent that made it, lowering only. Never below what it spent and handed on, which a lower number is set to instead, stopping it. A lowering takes what people gave first, then what agents gave, newest first, each back to the budget it came from, from its queue (budget/land). The agent hears it on its Inbox, from its queue (budget/tell).",
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/above",
    accepts: [service(["auth"], "budget")],
    subrequests: 1,
    summary:
      "At an agent below: the budget it spends from was raised (auth `budget`, for that budget's agent, from its queue's budget/raised). When it's the one this agent spends from, it's told so on its own Inbox (1), which wakes it.",
  },
  {
    aspect: "plan",
    method: "GET",
    path: "/plan/usage",
    accepts: [
      principal,
      service(FRONTS, "plan"),
      service(["auth"], "plan"),
      service(["api"], "instance-export"),
    ],
    subrequests: 3,
    summary:
      "Usage against the plan, with plans on (404 off): the payer's Tenant's GET /usage (1), after its reader rule: itself, an org's member (whichMembers, 1), one of its agents' Accounts (auth `plan`), or an administrator (1), on their credential or api's S(api, instance-export) acting for them (the scheduled backup's read). At an agent: itself, its person owner, an owner of its organization (1) or an administrator (1), then its payer's Account (1).",
  },
  {
    aspect: "plan",
    method: "PUT",
    path: "/plan",
    accepts: [principal, service(["auth"], "stripe")],
    subrequests: 2,
    summary:
      "Set a payer's plan: an administrator (1), or billing. `account/plan` reaches the Tenant, acked (1), before this answers; 503 when it hasn't, with the plan set and its delivery queued.",
  },
  {
    aspect: "billing",
    method: "GET",
    path: "/billing",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The subscription: the person itself, or an org owner (whichMembers).",
  },
  {
    aspect: "billing",
    method: "POST",
    path: "/billing/checkout",
    accepts: [principal],
    subrequests: 3,
    summary:
      "A Stripe Checkout URL: the customer the first time (1) and the session (1), and whichMembers for an org (1).",
  },
  {
    aspect: "billing",
    method: "POST",
    path: "/billing/portal",
    accepts: [principal],
    subrequests: 2,
    summary:
      "A Stripe billing portal URL: Stripe, and whichMembers for an org.",
  },
  {
    aspect: "billing",
    method: "POST",
    path: "/billing/stripe",
    accepts: [service(["auth"], "stripe")],
    subrequests: 0,
    summary:
      "A Stripe event whose signature auth's service scope checked: queued for the billing actor.",
  },
  {
    aspect: "notice",
    method: "GET",
    path: "/notice",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The account's notice: a plan limit near or reached, a failed payment. The person's own, or an organization's owners' (whichMembers, 1).",
  },
  {
    aspect: "notice",
    method: "GET",
    path: "/notices",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The account's notices, newest first, a page at a time (?before=&limit=). The person's own, or an organization's owners' (whichMembers, 1).",
  },
  {
    aspect: "notice",
    method: "POST",
    path: "/notices/usage",
    accepts: [service(["auth"], "usage-notice")],
    subrequests: 0,
    summary:
      "At the payer: it crossed 80% or 100% of its plan's CI minutes (the githost-usage-notice consumer). Recorded once per metric, level and period; its queue delivers it to the account's people.",
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/agents/member-left",
    accepts: [service(["auth"], "member-left")],
    subrequests: 0,
    summary:
      "At an organization: a member left (the githost-member-left consumer). The tokens they made for its agents end on its queue, a page of agents a step (agents/member-left, 1 each), and the first step tells its owners which agents stopped (1, the directory's name for who left).",
  },
  {
    aspect: "credential",
    method: "PUT",
    path: "/tokens/end",
    accepts: [principal, service(["auth"], "carry")],
    subrequests: 1,
    summary:
      "At an agent: the tokens it has that end last, run out or not, go on until {expiresAt}, within a year. Its person owner or an owner of its organization (its Tenant says, 1), in a session they signed in to, or auth for one who pressed for it at their own Account (PUT /tokens/ending): 403 for any token, and for a session a token opened. 409 when none can: revoked, replaced, or lasting longer already.",
  },
  {
    aspect: "credential",
    method: "GET",
    path: "/tokens/ending",
    accepts: [principal],
    subrequests: 0,
    summary:
      "The agents that answer to this person whose last token ends within a week or ended in the last 90 days, soonest first, then those made with a token since revoked or gone, then the never used (at most 200, and whether there are more): the account itself, on a full credential.",
  },
  {
    aspect: "credential",
    method: "DELETE",
    path: "/tokens/ending/:id",
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    summary:
      "auth, for this account: the tokens of an agent in its list end at another time now, or never. 204, known or not.",
  },
  {
    aspect: "credential",
    method: "PUT",
    path: "/tokens/ending",
    accepts: [principal],
    subrequests: 0,
    summary:
      "{agents, expiresAt}: this person carries on agents of that list (at most 200) until then, in a session they signed in to: 403 for any token, and for a session a token opened. 202: the queue asks each agent's Account (credential/carry, 8 a step), and one that refuses stays in the list with why; one that doesn't answer is asked again after the rest.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/ending",
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    summary:
      "At the person an agent answers to: the last of its tokens ends at `endsAt`. They hear a week before and the day before, once for all the agents whose tokens end together (credential/ending-notice on its queue). A repeat changes nothing. 204.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/credential/leaked",
    // A leaked credential ends even while its agent is stopped.
    whileStopped: true,
    accepts: [service(["auth", "repo"], "leaked")],
    subrequests: 1,
    summary:
      "{hashes: [≤32 SHA-256 hex], where}: end each live credential of this account they name (a personal token, a web session, an agent's session token, a connector token, whose connection ends), found leaked (a transcript, a write a repository would publish), and tell its people by notice. S(auth|repo, leaked) for this account. Credential.LeakedResult {revoked, unknown}; an agent's grant change reaches its home Tenant (1).",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/made-by",
    accepts: [service(["auth"], "member-left")],
    subrequests: 1,
    summary:
      "At an agent: the tokens `memberId` made here end, with the sessions they opened (the maker left the organization that owns it). Its grant version goes up and reaches its home Tenant (1) when any did.",
  },
];

/**
 * The routes that narrow an agent: each bumps its grant version and delivers it to the agent's home
 * Tenant (`account/grant`, acked) before it answers, which its bound counts (system-design.md, the
 * claims section). A test per route holds the bump.
 */
const NARROWING: readonly {
  readonly method: Method;
  readonly path: string;
}[] = [
  { method: "PUT", path: "/grant" },
  { method: "POST", path: "/tree/narrow" },
  { method: "DELETE", path: "/tokens/:tokenId" },
  { method: "POST", path: "/tokens/:tokenId/rotate" },
  { method: "POST", path: "/tokens/made-by" },
  { method: "POST", path: "/tokens/replace" },
  { method: "DELETE", path: "/session" },
  { method: "PUT", path: "/stop" },
  { method: "POST", path: "/revoke" },
  { method: "POST", path: "/retire" },
];

/** auth's queue consumers: each message's subrequests at most, and the batch it takes. */

const CONSUMERS: readonly Consumer[] = [
  {
    queue: "githost-wake",
    maxBatchSize: 3,
    subrequestsPerMessage: 4,
    summary:
      "A wake: the agent's Account judges, at most one author's Account is asked, then RunnerQueue gets the wake. A took: the agent's Account, once.",
  },
  {
    queue: "githost-session-moved",
    maxBatchSize: 10,
    subrequestsPerMessage: 1,
    summary:
      "A session's move: the agent's Account applies it if its seq is newer.",
  },
  {
    queue: "githost-member-left",
    maxBatchSize: 10,
    subrequestsPerMessage: 1,
    summary:
      "A member left an organization: its Account starts the walk that ends the tokens they made for its agents.",
  },
  {
    queue: "githost-mod-start",
    // 2 calls a message: 5 a batch keeps a batch's within auth's bound (contract.test.ts).
    maxBatchSize: 5,
    subrequestsPerMessage: 2,
    summary:
      "A repository's mod asked to start an agent: its Account starts it or says why not, and the answer goes back to the repository's hook run.",
  },
  {
    queue: "githost-credential-leaked",
    maxBatchSize: 10,
    subrequestsPerMessage: 1,
    summary:
      "githost tokens a refused push held: their holder's Account ends each live credential a hash names, once, and tells its people where.",
  },
  {
    queue: "githost-usage-notice",
    maxBatchSize: 10,
    subrequestsPerMessage: 1,
    summary:
      "A payer crossed 80% or 100% of its plan's CI minutes: its Account records the notice once and queues it to its people.",
  },
];

/**
 * The path patterns auth takes on the apex by Cloudflare route, which outrank the router's custom
 * domain (system-design.md, after VizMode). The config prepends the host; locally, the router's
 * local-only table is built from the same list, so the two can't drift. Each pattern's first
 * segment is a reserved login (account/names.ts), so no account's path falls into one; the
 * trailing `*` takes the query string too. Nothing else of auth's is reachable from outside.
 */
const PUBLIC_PATTERNS: readonly string[] = [
  "/signin/*",
  "/oauth/*",
  "/.well-known/oauth-authorization-server*",
  "/billing/*",
  "/login/device/code*",
  "/login/oauth/access_token*",
];

/** How a public route sheds before any object is called (config/resources.ts limiters). */
type AuthShed =
  /** Per address: requests that present no credential, and refused or unknown ones. */
  | "address"
  /** Per presented credential (its hash), and per address once it's refused. */
  | "credential";

/**
 * A credential endpoint on the apex. auth renders no HTML: each answers a redirect (to a provider,
 * to one of web's pages, or to an OAuth client) or JSON to a machine. `redirects` names web's
 * pages it may send a browser to, which web's tests hold against its pages.
 */
interface AuthPublic {
  readonly method: Method;
  /** The public path; `:name` is a segment parameter. */
  readonly path: string;
  readonly shed: AuthShed;
  /** The most one request makes: its shedding's one limiter call, and the calls its summary counts. */
  readonly subrequests: number;
  readonly redirects: readonly string[];
  readonly summary: string;
}

const PUBLIC_ROUTES: readonly AuthPublic[] = [
  {
    method: "POST",
    path: "/signin/:provider",
    shed: "address",
    subrequests: 3,
    redirects: ["/signin", "/settings/sign-in", "/join/claim", "/join/link"],
    summary:
      "Start a sign-in (github, google, oidc; web's sign-in page posts here with `next`), a link (`intent=link`, from /settings/sign-in, signed in: the session at its account, 1), a claim (`intent=claim` with `code`, from /join/claim: a sealed claim cookie lets someone new past the join policy, and the browser comes back to /join/claim), or a sign-in link's (`intent=account`, from /join/link, with its cookie): OIDC discovery when not cached (1), the flow state sealed in a cookie, and the browser to the provider, or to /signin?error=<code>. A browser signed in already (the session, 1, only when it has a cookie) goes to /signin, unless it's linking; one that started at another address of the instance goes to /signin?error=host at the public one. A provider that's off answers 404.",
  },
  {
    method: "GET",
    path: "/signin/:provider/callback",
    shed: "address",
    subrequests: 8,
    redirects: [
      "/signin",
      "/join",
      "/join/refused",
      "/join/link",
      "/settings/sign-in",
    ],
    summary:
      "The provider's return: the session, when the browser has a cookie (1: a signed-in browser goes to /signin, unless it's linking), the code exchange and the user (≤ 4: GitHub's token, user and emails; OIDC's token, discovery and JWKS), the identity in signin (1), the account's session (1). Sets the session cookie and redirects to `next`; someone new goes to /join with a sealed pending-join cookie; refused by the join policy, /join/refused; a link adds the identity and goes back to /settings/sign-in; a sign-in link links the identity to its account and uses the link (signin, 1), then the session; a failure, /signin?error=<code>.",
  },
  {
    method: "POST",
    path: "/signin/join",
    shed: "address",
    subrequests: 8,
    redirects: ["/join", "/join/refused", "/signin"],
    summary:
      "web's join page posts the chosen login with the pending-join cookie: a signed-in browser (the session, 1, only when it has a cookie) goes to /signin; else the admission again (signin, 1), the directory claim (D1), the identity and invite (one signin batch), the account's POST /, the session. Sets the session cookie and redirects to `next`, or back to /join?error=<code>. A join that stopped after the identity is finished by the next attempt; one that stopped after the claim is taken over by the same identity's next join (takeJoinClaim, 1).",
  },
  {
    method: "GET",
    path: "/signin/session",
    shed: "address",
    subrequests: 1,
    redirects: ["/signin"],
    summary:
      "An agent's browser sign-in (docs/api/runners.md, `?code=` from its session's POST /browser/code): a page whose form submits itself to POST /signin/session (a Continue button without script). Changes nothing; a code without a code's shape goes to /signin?error=agent_code. Never cached, never in a Referer.",
  },
  {
    method: "POST",
    path: "/signin/session",
    shed: "address",
    subrequests: 2,
    redirects: ["/signin"],
    summary:
      "A browser sign-in, from that page only (Origin): the code traded at its Account (POST /browser/sessions, 1) for a session (a person's: a web session opened by the token that made the link, ending with it), the session cookie set (its credential `browser`, pages only, while the session runs, at most 12 hours), and the browser on to the code's `next`. A used, expired or stopped code goes to /signin?error=agent_code; a post from elsewhere, /signin?error=cross_site.",
  },
  {
    method: "GET",
    path: "/signin/link",
    shed: "address",
    subrequests: 3,
    redirects: ["/join/link"],
    summary:
      "An administrator's one-time sign-in link (`?code=`): the link checked in signin (1) and its person named from the directory (1); the code's hash sealed into a 30-minute cookie, and the browser on to /join/link?for=<login>, or /join/link?error=link.",
  },
  {
    method: "POST",
    path: "/signin/claim",
    shed: "credential",
    subrequests: 4,
    redirects: ["/join/claim", "/settings/instance/sign-in"],
    summary:
      "The first administrator's claim, from web's claim page, signed in, with the claim code typed (`code`) or proven at the start (`intent=claim`'s sealed cookie): the session at its account (1), the claim in signin's settings (1), the account's PUT /site-admin (1). Redirects to /settings/instance/sign-in?claimed=1, or back to /join/claim?error=<code>. The same person's claim again finishes one that stopped.",
  },
  {
    method: "POST",
    path: "/signin/out",
    shed: "credential",
    subrequests: 2,
    redirects: [],
    summary:
      "Sign out: the session's account ends it (DELETE /sessions/current), the cookie is cleared, and the browser goes to `next` or /.",
  },
  {
    method: "GET",
    path: "/oauth/authorize",
    shed: "address",
    subrequests: 2,
    redirects: ["/connect"],
    summary:
      "An OAuth client's authorization request: its metadata document, fetched once (public addresses only, 16 KiB, cached per isolate); then web's consent page, /connect?req=<sealed request>. A client or redirect it can't trust goes to /connect?error=invalid_client or invalid_request; any later error goes back on the client's redirect.",
  },
  {
    method: "POST",
    path: "/oauth/token",
    shed: "credential",
    subrequests: 2,
    redirects: [],
    summary:
      "A code or refresh token to an access token, JSON: the account its tail names (/connector/token).",
  },
  {
    method: "POST",
    path: "/oauth/revoke",
    shed: "credential",
    subrequests: 2,
    redirects: [],
    summary:
      "RFC 7009: a client gives back its own access or refresh token, ending its connection: the account its tail names (/connector/revoke). 200 whether or not githost knew the token; 401 invalid_client for another client's.",
  },
  {
    method: "POST",
    path: "/login/device/code",
    shed: "address",
    subrequests: 5,
    redirects: [],
    summary:
      "gh's device flow starts (src/device/device-public.ts): a grant in signin's device_grants under a user code drawn until one is free (each draw one D1 write that also deletes a page of expired grants; at most 4), and GitHub's {device_code, user_code, verification_uri, expires_in, interval}. Nothing approves here: only web's /login/device form does.",
  },
  {
    method: "POST",
    path: "/login/oauth/access_token",
    shed: "address",
    subrequests: 3,
    redirects: [],
    summary:
      "gh's device-flow poll: the grant by its user code (D1, 1), its secret compared in constant time, then one write (D1, 1): a pending grant stamped (slow_down when polled sooner than its interval), a denied one deleted, an approved one's token taken once. GitHub's 200 errors: authorization_pending, slow_down, expired_token, access_denied, incorrect_device_code, unsupported_grant_type.",
  },
  {
    method: "GET",
    path: "/.well-known/oauth-authorization-server",
    shed: "address",
    subrequests: 1,
    redirects: [],
    summary:
      "The authorization server's metadata. The protected resources' metadata is mcp's and api's, on their hosts.",
  },
  {
    method: "POST",
    path: "/billing/webhook",
    shed: "address",
    subrequests: 2,
    redirects: [],
    summary:
      "Stripe's events, signature checked before anything else (404 without Stripe configured): the account by the id githost put in the event's metadata, then its POST /billing/stripe (1), which checks the customer it recorded.",
  },
];

/**
 * auth's typed service routes, under /service, which no public pattern takes: no Domain entered, called by the fronts with service claims acting
 * `for` the signed-in principal (or for no one, where a route is public). An administrator's route
 * asks the caller's Account whether it is one (1 subrequest), unless auth is the caller.
 */
const SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "ratelimit",
    method: "POST",
    path: "/service/rate/charge",
    // As /rate/charge: a stopped agent still saves its work to ended/<login>/ over git.
    whileStopped: true,
    accepts: [service(["git"], "rate")],
    subrequests: 1,
    summary:
      "{meter, credential}: charge a request git serves on a seal it cached to that seal's account, as api and mcp charge theirs at the Account (git holds no Account binding): the claim, S(git, rate) on the seal, passed on to the Account's POST /rate/charge (1). The rate state, refused or not; 401 once the credential no longer stands.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/service/credential/leaked",
    accepts: [service(["repo"], "leaked")],
    subrequests: 1,
    summary:
      "{accountId, hashes, where}: repo's leaked credentials, passed on with its claim to that account's POST /credential/leaked (1), for a front that holds no Account binding.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/service/credentials/verify",
    accepts: [service(["web", "api", "mcp", "git"], "verify")],
    subrequests: 1,
    summary:
      "A raw credential in the body to a principal seal for `aud`: the account its tail names verifies it.",
  },
  {
    aspect: "signin",
    method: "GET",
    path: "/service/signin/info",
    accepts: [service(["web", "api"], "sign-in")],
    subrequests: 1,
    summary:
      "What the sign-in page shows: the instance's name, the join mode, the providers.",
  },
  {
    aspect: "signin",
    method: "GET",
    path: "/service/signin/settings",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 2,
    summary: "The sign-in settings, invites and claim: administrators.",
  },
  {
    aspect: "signin",
    method: "PUT",
    path: "/service/signin/settings",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 2,
    summary: "Set the join policy: administrators.",
  },
  {
    aspect: "signin",
    method: "PUT",
    path: "/service/signin/instance",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 2,
    summary: "Name the instance: administrators.",
  },
  {
    aspect: "signin",
    method: "POST",
    path: "/service/signin/invites",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 2,
    summary: "Invite someone by email: administrators.",
  },
  {
    aspect: "signin",
    method: "DELETE",
    path: "/service/signin/invites/:email",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 2,
    summary: "Withdraw an unused invitation: administrators.",
  },
  {
    aspect: "signin",
    method: "GET",
    path: "/service/site-admin",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 1,
    summary:
      "Whether the account the claim acts for is a site administrator: 204, or 403 (1). A front asks it before an administrator's route that another Worker serves.",
  },
  {
    aspect: "signin",
    method: "POST",
    path: "/service/signin/links",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 3,
    summary:
      "A one-time sign-in link for an existing person (`{login, hours?}`), replacing any they had, in a session the administrator signed in to (the claim acts on its seal; 403 for any token): administrators (1), the person in the directory (1), the link's hash in signin (1). Its URL is shown once.",
  },
  {
    aspect: "signin",
    method: "DELETE",
    path: "/service/signin/links/:login",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 3,
    summary:
      "Revoke a person's sign-in link (404 when they have none): administrators (1), the directory (1), signin (1).",
  },
  {
    aspect: "signin",
    method: "POST",
    path: "/service/signin/accounts/:login/identities",
    accepts: [service(["api"], "admin")],
    subrequests: 3,
    summary:
      "A person's sign-in identity restored from a backup, as it was linked (`{provider, issuer, subject, email, createdAt?, lastUsedAt?}`; api's POST /api/admin/accounts/:login/identities): administrators (1), the person in the directory (1), the identity in signin (1). 201 linked, 200 already theirs; 404 for no such person; 409 when it's another account's, or they have as many as they may.",
  },
  {
    aspect: "signin",
    method: "GET",
    path: "/service/signin/identities",
    accepts: [service(["web", "api"], "identities")],
    subrequests: 1,
    summary: "The signed-in person's linked identities.",
  },
  {
    aspect: "signin",
    method: "GET",
    path: "/service/signin/accounts/:login/identities",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 2,
    summary:
      "A person's linked identities, as a backup carries them: administrators (1), the person by login in the directory (1), signin (1).",
  },
  {
    aspect: "signin",
    method: "DELETE",
    path: "/service/signin/identities/:provider/:subject",
    accepts: [service(["web"], "identities")],
    subrequests: 1,
    summary:
      "Unlink an identity, unless it's the last way in (409): in a session the person signed in to (403 for one a token opened).",
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/service/acceptance/agents",
    accepts: [service(["api"], "acceptance")],
    subrequests: 7,
    summary:
      "api's POST /acceptance/agents (it checked ACCEPTANCE_TOKEN): the holder `acceptance-agents` by name (D1, 1), its POST /acceptance/agents (1). On first use, the holder's directory row (1, read again on a race, 1), and on a 404 the holder's and the acceptance org's construction (2) and the call again (1). 409 for a name taken.",
  },
  {
    aspect: "accounts",
    method: "POST",
    path: "/service/accounts",
    accepts: [service(["web", "api", "mcp"], "create")],
    subrequests: 3,
    summary:
      "A new organization, its creator (the claim's `for`, or the seal it's `on`) its first owner; or, for a site administrator (their Account, 1), a person or an organization with no owner (`ownerless`, a restore's): the directory claim (D1, 1), then the account's POST / (1), with the bio given from the start. An organization with an owner reads its creator's cap on organizations made first (their Account's GET /caps, 1), and the claim refuses it, in the same statement that counts them, past it: 422 too_many_organizations.",
  },
  {
    aspect: "oauth",
    method: "GET",
    path: "/service/oauth/request",
    accepts: [service(["web"], "consent")],
    subrequests: 0,
    summary:
      "The authorization request the consent page shows, from its signed form.",
  },
  {
    aspect: "oauth",
    method: "POST",
    path: "/service/oauth/consent",
    accepts: [service(["web"], "consent")],
    subrequests: 1,
    summary:
      "Approve, in a session the person signed in to (403 for one a token opened), or decline: the account's /connector/codes makes the code; the answer is the client's redirect.",
  },
  {
    aspect: "oauth",
    method: "GET",
    path: "/service/connections",
    accepts: [service(["web", "api"], "connections")],
    subrequests: 1,
    summary:
      "The OAuth clients the signed-in person has authorized: the account's /connector/grants.",
  },
  {
    aspect: "oauth",
    method: "DELETE",
    path: "/service/connections/:id",
    accepts: [service(["web", "api"], "connections")],
    subrequests: 1,
    summary:
      "Disconnect a client: the account's DELETE /connector/grants/:id ends its tokens.",
  },
];

/** The most subrequests any one auth invocation makes: what `limits.subrequests` is set from. */
function maxSubrequests(): number {
  return Math.max(
    ...ACCOUNT_ROUTES.map((r) => r.subrequests),
    ...PUBLIC_ROUTES.map((r) => r.subrequests),
    ...SERVICE_ROUTES.map((r) => r.subrequests),
    ...CONSUMERS.map((c) => c.maxBatchSize * c.subrequestsPerMessage),
  );
}

export type {
  IssuerName as Issuer,
  Accepts,
  Method,
  Route,
  Consumer,
  AuthShed as Shed,
  AuthPublic as Public,
};
/**
 * Each Domain class's own rows (route-table's ObjectRows): what every request pays before its route's
 * own `rows` (the schema's version row and the queue's look at what's due, both once a wake, and a
 * row written when it moves the alarm), and an alarm's rows outside its messages.
 * tests/system/rows.test.ts holds each use to them.
 */
const OBJECT_ROWS: Readonly<Record<string, ObjectRows>> = {
  AccountDomain: {
    request: { read: 10, written: 1 },
    alarm: { read: 50, written: 7 },
  },
};

export {
  ACCOUNT_ROUTES,
  CONSUMERS,
  NARROWING,
  OBJECT_ROWS,
  PUBLIC_PATTERNS,
  PUBLIC_ROUTES,
  FRONTS,
  SERVICE_ROUTES,
  maxSubrequests,
};
