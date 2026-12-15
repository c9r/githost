// test/mock's stand-in for auth as a Worker, as ui.test runs it beside web: the two calls a served
// page makes of auth, answered from auth's own fixtures. Its types are stripped before Miniflare
// loads it, so it imports nothing but the runtime; the fixed answers come in as the VERIFIED and
// SIGN_IN text bindings (ui.test builds them from @githost/auth/fixtures/credential). The Account is
// a plain class, as the runtime takes a Durable Object: (state, env), and a fetch.

interface Env {
  readonly VERIFIED: string;
  readonly SIGN_IN: string;
}

const json = (body: string): Response =>
  new Response(body, { headers: { "content-type": "application/json" } });

/** An Account: POST /verify answers every session with the one fixture Verified. */
export class AccountDomain {
  readonly env: Env;
  constructor(_state: unknown, env: Env) {
    this.env = env;
  }
  fetch(request: Request): Response {
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path === "/verify")
      return json(this.env.VERIFIED);
    return new Response("not in the mock", { status: 404 });
  }
}

/** auth's service routes: GET /service/signin/info, joining closed. */
export default {
  fetch(request: Request, env: Env): Response {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/service/signin/info")
      return json(env.SIGN_IN);
    return new Response("not in the mock", { status: 404 });
  },
};
