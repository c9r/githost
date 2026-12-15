// GitHub as the workerd suite's sign-ins reach it: the pool's outbound service answers github.com's
// token exchange and api.github.com's user and emails here, so tests reach no network. A code says
// who signs in, `fixture:<id>:<login>:<email>` (email `-` for none verified); the access token is the
// code again, and the API reads the person back from it. Any other code is refused as GitHub does,
// with a 200 and an `error`.

const CODE = /^fixture:(\d+):([A-Za-z0-9-]+):([^:]+)$/;

/** A code that signs in as this person. */
function fixtureCode(id: number, login: string, email: string | null): string {
  return "fixture:" + String(id) + ":" + login + ":" + (email ?? "-");
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/json" },
  });
}

/** github.com's and api.github.com's answers; undefined for any other host. */
async function fakeGitHub(request: Request): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (
    url.host === "github.com" &&
    url.pathname === "/login/oauth/access_token"
  ) {
    const code = new URLSearchParams(await request.text()).get("code") ?? "";
    return json(
      CODE.test(code)
        ? { access_token: code, token_type: "bearer" }
        : { error: "bad_verification_code" },
    );
  }
  if (url.host !== "api.github.com") return undefined;
  const token = (request.headers.get("Authorization") ?? "").replace(
    /^Bearer /,
    "",
  );
  const [, id = "", login = "", email = "-"] = CODE.exec(token) ?? [];
  if (id === "") return new Response("Bad credentials", { status: 401 });
  if (url.pathname === "/user")
    return json({ id: Number(id), login, name: login + " Fixture" });
  if (url.pathname === "/user/emails")
    return json(
      email === "-" ? [] : [{ email, verified: true, primary: true }],
    );
  return new Response("Not Found", { status: 404 });
}

export { fakeGitHub, fixtureCode };
