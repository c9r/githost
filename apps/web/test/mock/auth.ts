// test/mock's stand-in for auth as a Worker, as ui.test runs it beside web: the two calls a served
// page makes of auth, answered from auth's own fixtures. Its types are stripped before Miniflare
// loads it, so it imports nothing but the runtime; the fixed answers come in as text bindings
// (ui.test builds them from @githost/auth/fixtures/credential): VERIFIED for verify, SIGN_IN for the
// sign-in info, TOKEN, the one personal token POST /sessions takes, opening OPENED, and ACCOUNT,
// ada's Account as she reads it herself (GET /; PATCH / answers it changed, bounded as auth), and
// RUNNER, the one runner ada and the acceptance org each have (r1 and r2: register answers a new
// one with its credential, capacity answers it resized, remove answers 204), and AGENTS, ada's and
// the org's agents (list, create with its token, resolve by name; revoke and restore on the agent's
// own Account, restore with a new token; creating "taken" is refused as auth refuses a name in use). The
// Account is a plain class, as the runtime takes a Durable Object: (state, env), and a fetch.

interface Env {
  readonly VERIFIED: string;
  /** ada's session a token opened, and what it verifies as. */
  readonly TOKEN_SESSION: string;
  readonly VERIFIED_BY_TOKEN: string;
  readonly SIGN_IN: string;
  readonly TOKEN: string;
  readonly OPENED: string;
  readonly ACCOUNT: string;
  readonly RUNNER: string;
  readonly AGENTS: string;
  readonly VERIFIED_AGENT: string;
  /** builder-1's session as its run opens it, and what it verifies as: auth keeps its own tokens from it. */
  readonly RUN_SESSION: string;
  readonly VERIFIED_RUN: string;
  /** a104's: past its limit, no seal. */
  readonly VERIFIED_LIMITED: string;
  readonly TOKENS: string;
  /** Ada's web session's text: what makes her a full-access token. */
  readonly SESSION: string;
  readonly SESSIONS: string;
}

/** ada/old-scribe, retired (test/mock/repo-worker.ts has its directory row). */
const OLD_SCRIBE = 2 ** 40 + 40;
const json = (body: string): Response =>
  new Response(body, { headers: { "content-type": "application/json" } });

/** An Account: POST /verify answers every session with the one fixture Verified (builder-1's, as the
 * agent); POST /sessions
 * opens a session for TOKEN and refuses any other. */
export class AccountDomain {
  readonly env: Env;
  /** The name the object is addressed by: a101 is ada's, a1 the acceptance org's. */
  readonly name: string;
  constructor(state: { id: { name?: string } }, env: Env) {
    this.env = env;
    this.name = state.id.name ?? "";
  }
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    // builder-1's Account verifies as the agent; every other, as ada.
    // a105 is met mid-deploy: lib's changeover answer (claims.ts `changeover`).
    if (request.method === "POST" && path === "/verify" && this.name === "a105")
      return new Response(
        JSON.stringify({
          type: "claims-invalid",
          message:
            "The seal's payload has a key this Worker doesn't know; retry shortly",
        }),
        {
          status: 503,
          headers: { "content-type": "application/json", "retry-after": "5" },
        },
      );
    // ada decides on her own secrets and the acceptance org's.
    if (request.method === "POST" && path === "/codespaces/claim")
      return json(JSON.stringify({ token: "codespaces-claim", by: 101 }));
    if (request.method === "POST" && path === "/verify")
      return json(
        this.name === `a${2 ** 40 + 1}`
          ? request.headers.get("authorization") ===
            `Bearer ${this.env.RUN_SESSION}`
            ? this.env.VERIFIED_RUN
            : this.env.VERIFIED_AGENT
          : this.name === "a104"
            ? this.env.VERIFIED_LIMITED
            : request.headers.get("authorization") ===
                `Bearer ${this.env.TOKEN_SESSION}`
              ? this.env.VERIFIED_BY_TOKEN
              : this.env.VERIFIED,
      );
    // ledger-bot's goal, with its brief: a change must keep that brief, and a next goal has none.
    // Anything else, the sentence the test has refused, or any other agent's, is refused.
    if (path === "/goal" && this.name === `a${String(2 ** 40 + 5)}`) {
      if (request.method === "GET")
        return json(
          JSON.stringify({
            goal: {
              sentence: "The March ledger balances",
              body: "Both refunds count.",
              issue: null,
              state: "working",
              stateAt: 1,
              setBy: 2 ** 40 + 1,
              setAt: Date.UTC(2026, 11, 1),
              version: 2,
              claim: null,
            },
            lastCall: null,
            mayCall: true,
          }),
        );
      const sent = (await request.json()) as {
        goal: { sentence: string; body: string; issue: unknown };
      };
      if (
        request.method === "PUT" &&
        sent.goal.sentence !== "Refused, as the test asks" &&
        (sent.goal.body === "Both refunds count." || sent.goal.body === "")
      )
        return json(
          JSON.stringify({ goal: null, lastCall: null, mayCall: false }),
        );
    }
    if (request.method === "PUT" && path === "/goal")
      return new Response(JSON.stringify({ message: "Not yours to set" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    // An answer to builder-1's goal goes through, with a reason as auth requires of every call (Done's
    // too); any other agent's is refused.
    if (request.method === "POST" && path === "/goal/calls") {
      const { reason } = (await request.json()) as { reason?: unknown };
      if (typeof reason !== "string" || reason.trim() === "")
        return new Response(JSON.stringify({ message: "reason: why" }), {
          status: 422,
          headers: { "content-type": "application/json" },
        });
      return this.name === `a${2 ** 40 + 1}`
        ? json(JSON.stringify({ goal: null, lastCall: null, mayCall: false }))
        : new Response(JSON.stringify({ message: "Not yours to call" }), {
            status: 403,
            headers: { "content-type": "application/json" },
          });
    }
    // builder-1's grant, as ada reads it: it may start agents on Sonnet 5.5 and Haiku 5.5, up to high
    // effort (#236). Every other Account's isn't the mock's to answer.
    if (
      request.method === "GET" &&
      path === "/grant" &&
      this.name === `a${2 ** 40 + 1}`
    )
      return json(
        JSON.stringify({
          grant: {
            scopes: { contents: "write", agents: "write" },
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            makesRepos: false,
            models: ["claude-sonnet-5-5", "claude-haiku-5-5"],
            effort: "high",
          },
          version: 3,
          covers: null,
          chosen: null,
        }),
      );
    // builder-1's goal, set by ada, with its brief, and x-sync's without; every other Account has none here.
    if (request.method === "GET" && path === "/goal")
      return this.name === `a${2 ** 40 + 1}`
        ? json(
            JSON.stringify({
              goal: {
                sentence: "Atlas's index loads in under a second",
                body: "Measure first.\nThen fix the slowest query.",
                issue: { repository: "ada/atlas", number: 3 },
                state: "working",
                stateAt: 1,
                setBy: 101,
                setAt: Date.UTC(2026, 11, 1),
                version: 1,
                claim: null,
              },
              lastCall: null,
              mayCall: true,
            }),
          )
        : this.name === `a${String(2 ** 40 + 9)}`
          ? // x-sync's, read as by someone outside its chain: the brief withheld.
            json(
              JSON.stringify({
                goal: {
                  sentence: "Sync keeps up with every push",
                  body: null,
                  issue: null,
                  state: "working",
                  stateAt: 1,
                  setBy: 101,
                  setAt: Date.UTC(2026, 11, 1),
                  version: 1,
                  claim: null,
                },
                lastCall: null,
                mayCall: false,
              }),
            )
          : new Response("not in the mock", { status: 404 });
    // GET /page: each part as its own route answers it here, a refusal (403, 404) kept as that part's.
    if (request.method === "GET" && path === "/page") {
      const q = new URL(request.url).searchParams;
      const part = async (route: string): Promise<unknown> => {
        const r = await this.fetch(
          new Request(new URL(route, request.url), {
            headers: request.headers,
          }),
        );
        if (r.status === 403 || r.status === 404) return { refused: r.status };
        if (!r.ok) throw new Error(`page part ${route}: ${String(r.status)}`);
        const value: unknown = await r.json();
        return { value };
      };
      const [account, tree, grant, goal, sessions, budget, tokens] =
        await Promise.all([
          part("/"),
          part("/tree"),
          part("/grant"),
          part("/goal"),
          part(`/session/list?limit=${q.get("sessions") ?? "10"}`),
          part(`/budget?limit=${q.get("ledger") ?? "1"}`),
          q.get("tokens") === "1" ? part("/tokens") : Promise.resolve(null),
        ]);
      return json(
        JSON.stringify({
          account,
          tree,
          grant,
          goal,
          sessions,
          budget,
          tokens,
          // ada's agents, read by ada: all hers to steer, fund and revoke; giving is an agent's.
          may: {
            goal: true,
            start: true,
            wake: true,
            stop: true,
            fund: true,
            give: false,
            revoke: true,
          },
        }),
      );
    }
    const runners = await runnerRoutes(this, request.method, path, request);
    if (runners !== undefined) return runners;
    // An administrator signs a person out everywhere (auth's DELETE /credentials).
    if (request.method === "DELETE" && path === "/credentials")
      return json(JSON.stringify({ ended: 2 }));
    const tokens = await tokenRoutes(this, request.method, path, request);
    if (tokens !== undefined) return tokens;
    const agents = await agentRoutes(this, request.method, path, request);
    if (agents !== undefined) return agents;
    const sessions = await sessionRoutes(this, request.method, path, request);
    if (sessions !== undefined) return sessions;
    const plan = planRoutes(this, request.method, path);
    if (plan !== undefined) return plan;
    if (request.method === "GET" && path === "/")
      return json(
        this.name === "a1"
          ? JSON.stringify(ORG)
          : this.name in PUBLIC
            ? JSON.stringify(PUBLIC[this.name])
            : this.env.ACCOUNT,
      );
    if (request.method === "PATCH" && path === "/") {
      // auth's bounds on a profile change (account.ts MAX_BIO), refused as auth refuses them.
      const change = (await request.json()) as { name?: string; bio?: string };
      if (change.bio !== undefined && change.bio.length > 160)
        return new Response(
          JSON.stringify({
            type: "invalid",
            message: "bio: a string of at most 160",
          }),
          { status: 422, headers: { "content-type": "application/json" } },
        );
      return json(
        JSON.stringify({ ...JSON.parse(this.env.ACCOUNT), ...change }),
      );
    }
    if (request.method === "POST" && path === "/sessions")
      return request.headers.get("authorization") === `Bearer ${this.env.TOKEN}`
        ? json(this.env.OPENED)
        : new Response(
            JSON.stringify({
              type: "bad_credentials",
              message: "Bad credentials",
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
    return new Response("not in the mock", { status: 404 });
  }
}

/**
 * Plans and billing, as auth's plan routes answer them: ada (a101) on Free with no subscription,
 * the acceptance org (a1) on Team, subscribed; a checkout for one already subscribed is a 409.
 * Stripe's URLs are stand-ins.
 */
function planRoutes(
  at: { name: string },
  method: string,
  path: string,
): Response | undefined {
  if (at.name !== "a101" && at.name !== "a1") return undefined;
  const org = at.name === "a1";
  const plans = [
    {
      name: "free",
      label: "Free",
      price: "Free",
      description: null,
      purchasable: false,
    },
    {
      name: "team",
      label: "Team",
      price: "$10 a month",
      description: "For a team",
      purchasable: true,
    },
  ];
  if (method === "GET" && path === "/plan/usage") {
    const start = Date.UTC(2026, 11, 1);
    return json(
      JSON.stringify({
        accountId: org ? 1 : 101,
        plan: org
          ? {
              name: "team",
              label: "Team",
              description: "For a team",
              price: "$10 a month",
            }
          : { name: "free", label: "Free", description: null, price: "Free" },
        period: "2026-12",
        periodStart: start,
        periodEnd: Date.UTC(2027, 0, 1),
        ciMinutes: { used: 1700, included: 2000, refusedAt: 2200 },
        storage: { bytes: 120e6, included: 1e9, refusedAt: 1.1e9 },
        repositories: { included: org ? null : 10 },
        agents: { count: org ? 1 : 2, included: null },
        warnings: [
          {
            code: "ci_minutes_warning",
            level: 80,
            planLabel: org ? "Team" : "Free",
            used: 1700,
            included: 2000,
            refusedAt: 2200,
            message: "CI minutes are at 85% of what the plan includes.",
          },
        ],
        engineMinutes: null,
        assignment: null,
      }),
    );
  }
  if (method === "GET" && path === "/billing")
    return json(
      JSON.stringify({
        plan: org ? "team" : "free",
        plans,
        hasCustomer: org,
        subscription: org
          ? {
              status: "active",
              plan: "team",
              cancelAtPeriodEnd: false,
              // Stripe's, and so auth's, in seconds.
              currentPeriodEnd: Date.UTC(2027, 0, 1) / 1000,
            }
          : null,
        paymentFailedAt: null,
      }),
    );
  if (method === "POST" && path === "/billing/checkout")
    return org
      ? new Response(
          JSON.stringify({ type: "conflict", message: "already subscribed" }),
          { status: 409, headers: { "content-type": "application/json" } },
        )
      : json(JSON.stringify({ url: "https://checkout.stripe.test/c/1" }));
  if (method === "POST" && path === "/billing/portal")
    return org
      ? json(JSON.stringify({ url: "https://billing.stripe.test/p/1" }))
      : new Response(
          JSON.stringify({
            type: "conflict",
            message: "no billing account yet: subscribe first",
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
  return undefined;
}

/** A JSON value as an object's fields; anything else, none. */
function record(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? { ...v } : {};
}

/** A runner answer, as auth's runner routes give it, on a101 (r1) and a1 (r2). */
async function runnerRoutes(
  at: AccountDomain,
  method: string,
  path: string,
  request: Request,
): Promise<Response | undefined> {
  if (at.name !== "a101" && at.name !== "a1") return undefined;
  const mine = {
    ...record(JSON.parse(at.env.RUNNER)),
    ...(at.name === "a1"
      ? {
          id: "r2",
          name: "rack",
          // Its key turned up in a push: the page says so, and how to end it.
          keyFound: {
            at: Date.now() - 3_600_000,
            where: "in a push by scout to acme/atlas",
            note: "githost refused the push, so it wasn't published there, but scout had it.",
          },
        }
      : {}),
  };
  // Where agents run asks for the Claude key beside the runners: none given yet, and this
  // instance runs containers, so the page offers to take one.
  // ada's claude.ai sign-in, held by builder-1 for Remote Control: its page says so, with Revoke.
  if (method === "GET" && path === "/claude-login" && at.name === "a101")
    return json(
      JSON.stringify({
        kept: true,
        holder: { agentId: 2 ** 40 + 1, until: Date.now() + 5 * 60_000 },
      }),
    );
  // The start form asks whether the agent could run in a container: no Claude credential is kept.
  if (method === "GET" && path === "/claude")
    return json(
      JSON.stringify({ containers: true, credential: { state: "none" } }),
    );
  if (method === "GET" && path === "/claude-key")
    return json(JSON.stringify({ key: null, containers: true, tokens: false }));
  // ada's old laptop took itself off two hours ago (githostd leave).
  if (method === "GET" && path === "/runners")
    return json(
      JSON.stringify({
        runners: [mine],
        removed:
          at.name === "a101"
            ? [
                {
                  ...mine,
                  id: "r9",
                  name: "old laptop",
                  revokedAt: Date.now() - 2 * 3_600_000,
                  revokedBy: "self",
                },
              ]
            : [],
      }),
    );
  if (method === "POST" && path === "/runners") {
    const b = record(await request.json());
    return json(
      JSON.stringify({
        runner: {
          ...mine,
          id: "r9",
          name: b.name,
          capacity: typeof b.capacity === "number" ? b.capacity : 4,
          lastUsedAt: null,
        },
        token: "ghn_shownonce",
      }),
    );
  }
  if (path === `/runners/${mine.id}`) {
    if (method === "GET") return json(JSON.stringify(mine));
    if (method === "DELETE") return new Response(null, { status: 204 });
  }
  if (method === "PUT" && path === `/runners/${mine.id}/capacity`) {
    const b = record(await request.json());
    return json(JSON.stringify({ ...mine, capacity: b.capacity }));
  }
  // builder-1 may start agents on either; r2 is someone else's machine, so ada can't add to it.
  const allowed = `/runners/${mine.id}/allowed`;
  if (path === allowed || path.startsWith(allowed + "/"))
    return json(
      JSON.stringify({
        createdBy: at.name === "a101" ? 101 : 102,
        allowed:
          method === "DELETE"
            ? []
            : [
                {
                  allowedId: 2 ** 40 + 1,
                  addedBy: 101,
                  addedAt: Date.UTC(2026, 11, 10),
                },
              ],
      }),
    );
  if (path.startsWith("/runners/"))
    return new Response(
      JSON.stringify({ type: "not-found", message: "No such runner" }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
  return undefined;
}

/**
 * A tokens answer, as auth's credential routes give it: ada's own (a101), or her agent
 * builder-1's (she's its person owner); any other account's answer 403, as auth refuses them.
 */
async function tokenRoutes(
  at: AccountDomain,
  method: string,
  path: string,
  request: Request,
): Promise<Response | undefined> {
  if (path !== "/tokens" && !path.startsWith("/tokens/")) return undefined;
  // Her agents whose tokens end soon, and carrying on the ones she picks; or one, at its own Account.
  if (path === "/tokens/ending" && at.name === "a101") {
    if (method === "GET")
      return json(
        JSON.stringify({ agents: endingAt(Date.now()), more: false }),
      );
    const b = record(await request.json());
    return Array.isArray(b.agents) &&
      b.agents.length > 0 &&
      Number(b.expiresAt) > Date.now()
      ? new Response(null, { status: 202 })
      : refused(422, "invalid", "Expected agents and a later end");
  }
  if (method === "PUT" && path === "/tokens/end")
    return json(JSON.stringify(await request.json()));
  // builder-1 signed in as its run does, by its session: auth keeps its own tokens from it.
  if ([...request.headers.values()].some((v) => v.includes("v2.seal.run")))
    return refused(
      403,
      "forbidden",
      "A session's token makes no lasting change to the account or its tokens",
    );
  const fixture = record(JSON.parse(at.env.TOKENS));
  const list = record(record(fixture.lists)[at.name]);
  if (Object.keys(list).length === 0)
    return refused(403, "forbidden", "Not allowed");
  if (method === "GET" && path === "/tokens") return json(JSON.stringify(list));
  if (method === "POST" && path === "/tokens") {
    const b = record(await request.json());
    const created = record(fixture.created);
    return new Response(
      JSON.stringify({
        token: "ghp_tokenonce",
        view: { ...record(created.view), ...b, tokenId: "t9" },
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    );
  }
  // A person's full-access token: only on their session's own text, never a seal or a token.
  if (method === "POST" && path === "/tokens/full") {
    if (request.headers.get("authorization") !== `Bearer ${at.env.SESSION}`)
      return refused(403, "forbidden", "Not a signed-in session");
    const b = record(await request.json());
    return new Response(
      JSON.stringify({
        token: "ghp_fullonce",
        view: {
          ...record(record(fixture.created).view),
          name: b.name,
          full: true,
          tokenId: "t10",
        },
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    );
  }
  // The agents "enroll" made: scout (the org's), and old-bot, revoked since. The others', none.
  if (method === "GET" && /^\/tokens\/[^/]+\/agents$/.test(path))
    return json(
      JSON.stringify({
        agents: path.startsWith("/tokens/t3/")
          ? [2, 3].map((n) => ({
              agentId: 2 ** 40 + n,
              at: Date.UTC(2026, 11, 2),
            }))
          : [],
        next: null,
      }),
    );
  if (method === "DELETE" && path.startsWith("/tokens/"))
    return new Response(null, { status: 204 });
  return undefined;
}

/** A JSON error answer, as auth gives one. */
const refused = (status: number, type: string, message: string): Response =>
  new Response(JSON.stringify({ type, message }), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * An agents answer, as auth's agents routes give it: the owner's, or an agent's own. The caller is
 * always ada (101), and auth's checks hold: an owner's list and create only for the Account itself
 * or an owner of the org (ada owns the acceptance org, a1), revoke and restore only for the agent's
 * person owner or an owner of its org owner; any other owner answers 403.
 */
async function agentRoutes(
  at: AccountDomain,
  method: string,
  path: string,
  request: Request,
): Promise<Response | undefined> {
  const fixture = record(JSON.parse(at.env.AGENTS));
  const owners = record(fixture.owners);
  const created = record(fixture.created);
  const page = record(owners[at.name]);
  const rows: unknown[] = Array.isArray(page.agents) ? page.agents : [];
  const keys = rows.map((r) => record(record(r).key));
  const token = (accountId: unknown) => ({
    token: "ghp_shownonce",
    // auth's first token takes the default lifetime (credential DEFAULT_TOKEN_MS, 90 days).
    view: {
      ...record(record(created.token).view),
      accountId,
      expiresAt: Date.now() + 90 * 86_400_000,
    },
  });
  const forbidden = () => refused(403, "forbidden", "Forbidden");
  if (Object.keys(page).length > 0) {
    // ada's own (the Account itself), or the acceptance org's, which she owns.
    if (path === "/agents" || path.startsWith("/agents/"))
      if (at.name !== "a101" && at.name !== "a1") return forbidden();
    // The tree (?tree=1), or below one agent (?under=): a cursor it didn't give is 400.
    const asked = new URL(request.url).searchParams;
    if (method === "GET" && path === "/agents" && asked.has("tree"))
      return asked.get("after") !== null
        ? refused(400, "invalid", "after: not a cursor")
        : json(
            JSON.stringify(
              record(fixture.trees)[
                asked.has("under")
                  ? `${at.name}:${asked.get("under") ?? ""}`
                  : at.name
              ] ?? { agents: [], next: null },
            ),
          );
    if (method === "GET" && path === "/agents")
      return json(JSON.stringify(page));
    if (method === "POST" && path === "/agents") {
      const b = record(await request.json());
      const name = typeof b.name === "string" ? b.name : "";
      if (name === "taken")
        return refused(422, "already_exists", `${name} already exists`);
      const first = keys[0]?.login;
      const owner = typeof first === "string" ? first.split("/")[0] : "";
      const agent: Record<string, unknown> = {
        ...record(created.agent),
        ownerId: Number(at.name.slice(1)),
        name,
        login: `${owner}/${name}`,
      };
      return new Response(
        JSON.stringify({ agent, token: token(agent.accountId) }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (method === "GET" && path.startsWith("/agents/")) {
      const name = decodeURIComponent(path.slice("/agents/".length));
      const key = keys.find((k) => k.name === name);
      return key === undefined
        ? refused(404, "not-found", "Not Found")
        : json(JSON.stringify(key));
    }
  }
  // An agent's own Account (a<id>, id ≥ 2^40): revoke, and restore with a new token.
  const id = Number(at.name.slice(1));
  // grace's, revoked by an administrator: it leaves quarry, which she owns alone, with no owner.
  if (id === 102 && method === "POST" && path === "/revoke")
    return json(
      JSON.stringify({
        accountId: 102,
        revokedAt: Date.now(),
        withoutOwner: {
          organizations: [{ id: 122, login: "quarry" }],
          more: false,
          complete: true,
        },
      }),
    );
  if (id < 2 ** 40) return undefined;
  const all = Object.values(owners).flatMap((p) => {
    const list: unknown = record(p).agents;
    return Array.isArray(list) ? list.map((r) => record(record(r).key)) : [];
  });
  const key = all.find((k) => k.accountId === id);
  if (key === undefined) return undefined;
  if (key.ownerId !== 101 && key.ownerId !== 1) return forbidden();
  if (method === "POST" && path === "/revoke")
    return json(JSON.stringify({ accountId: id, revokedAt: Date.now() }));
  if (method === "POST" && path === "/restore")
    return json(
      JSON.stringify({ agent: { ...key, revoked: false }, token: token(id) }),
    );
  return undefined;
}

/** Others' accounts as anyone reads them (auth's public view): grace, hopper, and ada's agents. */
const view = (
  accountId: number,
  login: string,
  type: "User" | "Bot",
  name: string,
  more: { ownerId?: number; revokedAt?: number } = {},
) => ({
  accountId,
  login,
  type,
  name,
  bio: type === "User" ? "Compilers, mostly." : "",
  // As the directory has them: people since January 5, agents since November 3.
  createdAt: type === "User" ? Date.UTC(2026, 0, 5) : Date.UTC(2026, 10, 3),
  retiredAt: null,
  ownerId: more.ownerId ?? null,
  revokedAt: more.revokedAt ?? null,
  siteAdmin: false,
});
const PUBLIC: Record<string, ReturnType<typeof view>> = {
  a102: view(102, "grace", "User", "Grace"),
  // hopper has no public repository (only her private diary) and no display name.
  a103: view(103, "hopper", "User", ""),
  [`a${String(2 ** 40 + 1)}`]: view(
    2 ** 40 + 1,
    "ada/builder-1",
    "Bot",
    "Builder",
    {
      ownerId: 101,
    },
  ),
  [`a${String(2 ** 40 + 2)}`]: view(
    2 ** 40 + 2,
    "acceptance/scout",
    "Bot",
    "scout",
    {
      ownerId: 1,
    },
  ),
  [`a${String(2 ** 40 + 3)}`]: view(
    2 ** 40 + 3,
    "ada/old-bot",
    "Bot",
    "old-bot",
    {
      ownerId: 101,
      revokedAt: Date.UTC(2026, 10, 20),
    },
  ),
  [`a${String(2 ** 40 + 9)}`]: view(
    2 ** 40 + 9,
    "ada/x-sync",
    "Bot",
    "x-sync",
    {
      ownerId: 101,
    },
  ),
  // Retired: auth still answers its reads (its tree says who retired it).
  [`a${String(OLD_SCRIBE)}`]: view(
    OLD_SCRIBE,
    "ada/old-scribe",
    "Bot",
    "old-scribe",
    {
      ownerId: 101,
    },
  ),
};

/**
 * ada's agents whose tokens end soon, as auth's GET /tokens/ending lists them: one that ended
 * yesterday; then, in three days, one made with a token since revoked, one never used, two that start
 * ticked, and one whose organization she doesn't own. Made at each call: a Worker has no clock before.
 */
const endingAt = (now: number) => {
  const one = (agentId: number, login: string) => ({
    agentId,
    login,
    endsAt: now + 3 * 86_400_000,
    madeAt: Date.UTC(2026, 11, 1),
    usedAt: now - 3_600_000,
    until: null,
    refused: null,
    madeWith: null,
  });
  return [
    { ...one(2 ** 40 + 9, "ada/x-sync"), endsAt: now - 86_400_000 },
    { ...one(2 ** 40 + 11, "ada/y-sync"), madeWith: "revoked" },
    { ...one(2 ** 40 + 12, "ada/z-sync"), usedAt: null },
    one(2 ** 40 + 2, "acceptance/scout"),
    one(2 ** 40 + 1, "ada/builder-1"),
    one(2 ** 40 + 13, "elsewhere/bot"),
    // More that start ticked than show before the rest fold away.
    ...[1, 2, 3, 4, 5].map((n) =>
      one(2 ** 40 + 20 + n, "ada/worker-" + String(n)),
    ),
  ];
};

/** The acceptance org's profile, as anyone reads it (auth's public view). */
const ORG = {
  accountId: 1,
  login: "acceptance",
  type: "Organization",
  name: "Acceptance",
  bio: "Where the acceptance tests live.",
  createdAt: Date.UTC(2026, 10, 1),
  retiredAt: null,
  ownerId: null,
  revokedAt: null,
};

/** An OAuth request as auth reads it back for /connect: `?req=expired` is gone (410). */
const OAUTH_REQUEST = {
  clientId: "https://app.example/oauth/client.json",
  clientName: "<b>Notes</b> app",
  redirectUri: "https://app.example/callback",
  scopes: ["mcp"],
  resource: "http://127.0.0.1/mcp",
};

/** The one connection the person has: c1, ended by DELETE. */
const CONNECTION = {
  id: "c1",
  clientId: "https://app.example/oauth/client.json",
  clientName: "Notes app",
  redirectUri: "https://app.example/callback",
  scopes: ["mcp"],
  createdAt: Date.UTC(2026, 11, 1),
  lastUsedAt: null,
  endsAt: Date.UTC(2026, 11, 31),
};

/** ada's one linked identity, and the instance's sign-in settings (no invites yet). */
const IDENTITIES = {
  identities: [
    {
      provider: "github",
      issuer: "https://github.com",
      subject: "1001",
      email: "ada@example.com",
      createdAt: Date.UTC(2026, 10, 1),
      lastUsedAt: null,
    },
  ],
};
const SETTINGS = {
  name: "githost",
  join: "invite",
  domains: [],
  verifiedEmail: true,
  claimed: { accountId: 101, at: Date.UTC(2026, 10, 1) },
  invites: [],
  providers: [],
};

/** auth's service routes: sign-in info (joining closed), and OAuth consent's request and answer. */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "GET" && path === "/service/signin/info")
      return json(env.SIGN_IN);
    if (request.method === "GET" && path === "/service/oauth/request")
      return url.searchParams.get("req") === "expired"
        ? new Response(
            JSON.stringify({
              type: "gone",
              message: "That request has expired.",
            }),
            { status: 410, headers: { "content-type": "application/json" } },
          )
        : json(JSON.stringify(OAUTH_REQUEST));
    if (request.method === "GET" && path === "/service/signin/identities")
      return json(JSON.stringify(IDENTITIES));
    // ada, who signs in to these pages, is a site administrator.
    if (request.method === "GET" && path === "/service/site-admin")
      return new Response(null, { status: 204 });
    if (request.method === "GET" && path === "/service/signin/settings")
      return json(JSON.stringify(SETTINGS));
    // An administrator's one-time sign-in link: grace's is made; nobody else is there.
    if (request.method === "POST" && path === "/service/signin/links") {
      const { login, hours } = (await request.json()) as {
        login: string;
        hours: number;
      };
      if (login !== "grace") return refused(404, "not-found", "No such person");
      return new Response(
        JSON.stringify({
          login,
          url: "https://githost.example/signin/link?code=onceonly",
          expiresAt: new Date(Date.now() + hours * 3_600_000).toISOString(),
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (request.method === "DELETE" && path === "/service/signin/links/grace")
      return new Response(null, { status: 204 });
    if (request.method === "PUT" && path === "/service/signin/instance")
      return json(await request.text());
    // A new organization (/organizations/new): lab is made (120), taken is taken, settings reserved.
    if (request.method === "POST" && path === "/service/accounts") {
      const body = (await request.json()) as { login: string; type: string };
      if (body.type !== "Organization") return refused(403, "forbidden", "No");
      if (body.login === "taken")
        return refused(422, "already_exists", "Login is taken");
      if (body.login === "settings")
        return refused(
          422,
          "invalid",
          'login: letters, digits and single hyphens, at most 39, starting and ending with a letter or digit: "settings" is reserved',
        );
      return new Response(
        JSON.stringify({ accountId: 120, login: body.login }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (request.method === "GET" && path === "/service/connections")
      return json(JSON.stringify({ connections: [CONNECTION] }));
    if (request.method === "DELETE" && path === "/service/connections/c1")
      return new Response(null, { status: 204 });
    if (request.method === "POST" && path === "/service/oauth/consent") {
      const body = (await request.json()) as { approve: boolean };
      return json(
        JSON.stringify({
          location: `https://app.example/callback?${body.approve ? "code=c1" : "error=access_denied"}`,
        }),
      );
    }
    return new Response("not in the mock", { status: 404 });
  },
};

/**
 * Agents someone suspended (PUT /stop), by account id, with when and why (auth keeps "" for none):
 * until DELETE /stop lifts it.
 */
const stops = new Map<number, { readonly at: number; readonly why: string }>();

/** An agent's sessions, transcripts and budget (SESSIONS, by its Account): builder-1's and scout's. */
async function sessionRoutes(
  at: AccountDomain,
  method: string,
  path: string,
  request: Request,
): Promise<Response | undefined> {
  // Its tree: made by its owner, whose chain it is (ada's builder-1; the org's scout by ada).
  if (
    Number(at.name.slice(1)) >= 2 ** 40 &&
    method === "GET" &&
    path === "/tree"
  ) {
    const accountId = Number(at.name.slice(1));
    const ownerId = accountId === 2 ** 40 + 2 ? 1 : 101;
    // ada's old-scribe, which builder-1 made: ada retired it, and $3.25 went back to builder-1.
    const scribe = accountId === OLD_SCRIBE;
    return json(
      JSON.stringify({
        accountId,
        creatorId: scribe ? 2 ** 40 + 1 : 101,
        chain: scribe ? [2 ** 40 + 1, 101] : [101],
        ownerId,
        retired: scribe
          ? { at: Date.now() - 30 * 3_600_000, by: "ada", returned: 3_250_000 }
          : null,
        cascade: null,
        stopped: stops.has(accountId)
          ? { reason: "stopped", by: "ada", ...stops.get(accountId) }
          : null,
      }),
    );
  }
  // Stop it, and lift its stop: ada may, for her agents.
  if (Number(at.name.slice(1)) >= 2 ** 40 && path === "/stop") {
    const accountId = Number(at.name.slice(1));
    if (method === "PUT") {
      // auth's body: {why: string | null}; a second suspension keeps the first.
      const body: unknown = await request.json();
      const said: unknown =
        typeof body === "object" && body !== null && "why" in body
          ? body.why
          : null;
      const mark = stops.get(accountId) ?? {
        at: Date.now(),
        why: typeof said === "string" ? said : "",
      };
      stops.set(accountId, mark);
      return json(
        JSON.stringify({ stopped: { by: "ada", ...mark }, session: null }),
      );
    }
    if (method === "DELETE") {
      stops.delete(accountId);
      return new Response(null, { status: 204 });
    }
  }
  const fixture = record(record(JSON.parse(at.env.SESSIONS))[at.name]);
  if (Object.keys(fixture).length === 0) return undefined;
  const byId = record(fixture.byId);
  const notFound = () => refused(404, "no-session", "Not Found");
  // Its sessions, newest first, each with its usage and what renewed it.
  if (method === "GET" && path === "/session/list")
    return json(
      JSON.stringify({
        sessions: Object.values(byId).sort(
          (a, b) => Number(record(b).startedAt) - Number(record(a).startedAt),
        ),
        next: null,
        prunedBefore: null,
      }),
    );
  // What a comment box reads of it: its live session (s2, else its own) and whether it's spent.
  if (method === "GET" && path === "/session/reach") {
    const live = record(byId.s2 ?? Object.values(byId)[0]);
    return json(
      JSON.stringify({
        ownerId: 101,
        creatorId: 101,
        chain: [101],
        grant: null,
        session: { state: live.state, goal: live.goal },
        exhausted: false,
        manage: true,
        sees: true,
      }),
    );
  }
  if (method === "GET" && path.startsWith("/session/")) {
    const one = byId[decodeURIComponent(path.slice("/session/".length))];
    return one === undefined ? notFound() : json(JSON.stringify(one));
  }
  if (method === "GET" && path.startsWith("/transcripts/")) {
    const id = decodeURIComponent(path.slice("/transcripts/".length));
    if (byId[id] === undefined) return notFound();
    // s3's first page is cut mid-line, as auth cuts a page at a character.
    if (id === "s3")
      return json(
        JSON.stringify({
          from: 0,
          text: '{"type":"summary","summary":"Read the issue."}\n{"type":',
          next: 55,
          final: false,
        }),
      );
    return json(
      JSON.stringify({ from: 0, text: "", next: null, final: id === "s1" }),
    );
  }
  if (method === "GET" && path === "/budget")
    return json(JSON.stringify(fixture.budget));
  if (method === "GET" && path === "/usage/goals")
    return json(
      JSON.stringify({
        goals: [
          {
            goal: "acceptance/atlas#3",
            microUsd: 1_250_000,
            firstAt: 1_765_000_000_000,
            lastAt: 1_765_000_600_000,
          },
        ],
        others: 0,
        notSaid: 300_000,
        total: 1_550_000,
      }),
    );
  return undefined;
}
