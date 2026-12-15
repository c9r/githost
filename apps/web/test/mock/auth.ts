// test/mock's stand-in for auth as a Worker, as ui.test runs it beside web: the two calls a served
// page makes of auth, answered from auth's own fixtures. Its types are stripped before Miniflare
// loads it, so it imports nothing but the runtime; the fixed answers come in as text bindings
// (ui.test builds them from @githost/auth/fixtures/credential): VERIFIED for verify, SIGN_IN for the
// sign-in info, and TOKEN, the one personal token POST /sessions takes, opening OPENED. The
// Account is a plain class, as the runtime takes a Durable Object: (state, env), and a fetch.

interface Env {
  readonly VERIFIED: string;
  readonly SIGN_IN: string;
  readonly TOKEN: string;
  readonly OPENED: string;
}

const json = (body: string): Response =>
  new Response(body, { headers: { "content-type": "application/json" } });

/** An Account: POST /verify answers every session with the one fixture Verified; POST /sessions
 * opens a session for TOKEN and refuses any other. */
export class AccountDomain {
  readonly env: Env;
  constructor(_state: unknown, env: Env) {
    this.env = env;
  }
  fetch(request: Request): Response {
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path === "/verify")
      return json(this.env.VERIFIED);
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
