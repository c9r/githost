// test/mock's stand-in for auth as a Worker, as ui.test runs it beside web: the two calls a served
// page makes of auth, answered from auth's own fixtures. Its types are stripped before Miniflare
// loads it, so it imports nothing but the runtime; the fixed answers come in as text bindings
// (ui.test builds them from @githost/auth/fixtures/credential): VERIFIED for verify, SIGN_IN for the
// sign-in info, TOKEN, the one personal token POST /sessions takes, opening OPENED, and ACCOUNT,
// ada's Account as she reads it herself (GET /; PATCH / answers it changed, bounded as auth). The
// Account is a plain class, as the runtime takes a Durable Object: (state, env), and a fetch.

interface Env {
  readonly VERIFIED: string;
  readonly SIGN_IN: string;
  readonly TOKEN: string;
  readonly OPENED: string;
  readonly ACCOUNT: string;
}

const json = (body: string): Response =>
  new Response(body, { headers: { "content-type": "application/json" } });

/** An Account: POST /verify answers every session with the one fixture Verified; POST /sessions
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
    if (request.method === "POST" && path === "/verify")
      return json(this.env.VERIFIED);
    if (request.method === "GET" && path === "/")
      return json(this.name === "a1" ? JSON.stringify(ORG) : this.env.ACCOUNT);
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

/** The acceptance org's profile, as anyone reads it (auth's public view). */
const ORG = {
  accountId: 1,
  login: "acceptance",
  type: "Organization",
  name: "Acceptance",
  bio: "",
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
    if (request.method === "GET" && path === "/service/signin/settings")
      return json(JSON.stringify(SETTINGS));
    if (request.method === "PUT" && path === "/service/signin/instance")
      return json(await request.text());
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
