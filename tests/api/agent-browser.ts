// An agent's own browser (docs/api/runners.md, "An agent's own browser"), walked as the agent would:
// its own token asks for a one-time link, a browser opens it and reads githost's pages as the agent,
// with a line naming it on each, and a fine-grained token's repositories narrow its pages exactly as
// they narrow the API. The link signs in once; the browser's cookie is no credential for the API.
import type { Helpers } from "./types.ts";

export async function run(t: Helpers): Promise<void> {
  const expect: Helpers["expect"] = t.expect;
  const { check, eq, ok, call, mk, bearer, BASE, R } = t;
  const as = (token: string) => ({ auth: bearer({ token }) });

  /** A page as a browser with `cookie` reads it: its status and words, following no redirect. */
  const page = async (
    path: string,
    cookie: string,
  ): Promise<{ status: number; html: string; location: string | null }> => {
    const res = await fetch(BASE + path, {
      headers: { cookie },
      redirect: "manual",
    });
    return {
      status: res.status,
      html: await res.text(),
      location: res.headers.get("location"),
    };
  };

  /** The link's sign-in as a browser does it: its page, then the form that page posts. */
  const open = async (
    url: string,
  ): Promise<{ cookie: string; location: string | null }> => {
    const form = await fetch(url, { redirect: "manual" });
    const html = await form.text();
    const code = /name="code" value="([^"]+)"/.exec(html)?.[1];
    if (code === undefined)
      return { cookie: "", location: form.headers.get("location") };
    const posted = await fetch(BASE + "/signin/session", {
      method: "POST",
      body: new URLSearchParams({ code: code.replaceAll("&amp;", "&") }),
      headers: {
        origin: BASE,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    const set = posted.headers.get("set-cookie") ?? "";
    const value = /githost_session=([^;]*)/.exec(set)?.[1] ?? "";
    return {
      cookie: value === "" ? "" : `githost_session=${value}`,
      location: posted.headers.get("location"),
    };
  };

  /** A link from `token`, as its agent asks: POST /api/v3/user/web-session. */
  const link = (token: string) =>
    call<{ url: string; expires_at: string }>(
      "POST",
      "/api/v3/user/web-session",
      { ...as(token), body: { next: "/" } },
    );

  await check(
    "a person's fine-grained token gets no link: the API refuses it before auth is asked, and auth would too",
    async () => {
      const person = await mk("ab-narrow", "user");
      const narrow = await ok<{ token: string }>(
        "POST",
        "/api/v3/user/tokens",
        {
          auth: `Bearer ${person.session ?? person.token}`,
          body: {
            name: "narrow",
            permissions: { contents: "read", metadata: "read" },
            repositories: "all",
          },
        },
      );
      const refused = await link(narrow.token);
      eq(refused.status, 403, `a person's fine-grained link: ${refused.text}`);
      // The API's own words: auth's ("Only a person's own full personal token…") would mean it was asked.
      expect(
        refused.text.includes("fine-grained tokens can't change accounts"),
        `refused past the API: ${refused.text}`,
      );
    },
  );

  await check(
    "an agent's own link: one browser, once, the agent on every page; a fine-grained token's repositories narrow its pages as they narrow the API",
    async () => {
      const person = await mk("ab-person", "user");
      const inside = `ab-in-${R}`;
      const outside = `ab-out-${R}`;
      for (const name of [inside, outside])
        await ok("POST", "/api/v3/user/repos", {
          ...as(person.token),
          body: { name, private: true },
        });
      const agent = await ok<{ login: string; token: string }>(
        "POST",
        "/api/v3/user/agents",
        {
          ...as(person.token),
          body: {
            name: `ab-agent-${R}`,
            // A repository's Overview reads its issues and pull requests too, and refuses whole without them.
            grant: {
              permissions: {
                contents: "read",
                metadata: "read",
                issues: "read",
                pull_requests: "read",
              },
              repositories: "all",
            },
          },
        },
      );
      // An agent its person made holds only the roles it's given (docs/api/accounts.md): a reader of both.
      for (const name of [inside, outside])
        await ok(
          "PUT",
          `/api/v3/repos/${person.name}/${name}/collaborators/${encodeURIComponent(agent.login)}`,
          { ...as(person.token), body: { permission: "pull" } },
        );
      const narrow = await ok<{ token: string }>(
        "POST",
        `/api/v3/users/${encodeURIComponent(agent.login)}/tokens`,
        {
          // A person signed in mints a token for their agent.
          auth: `Bearer ${person.session ?? person.token}`,
          body: {
            name: "one repository",
            permissions: {
              contents: "read",
              metadata: "read",
              issues: "read",
              pull_requests: "read",
            },
            repositories: [`${person.name}/${inside}`],
            expires_at: null,
          },
        },
      );
      const repo = (name: string) => `/${person.name}/${name}`;
      const api = (name: string) => `/api/v3/repos/${person.name}/${name}`;

      // The agent's full token: a link, a browser, both repositories, its name on the page.
      const asked = await link(agent.token);
      eq(asked.status, 201, `the agent's link: ${asked.text}`);
      expect(
        asked.json.url.startsWith(BASE + "/signin/session?code=ghb_"),
        `the link's address: ${asked.json.url.slice(0, BASE.length + 30)}`,
      );
      expect(!asked.json.url.includes(agent.token), "the token is in the link");
      const full = await open(asked.json.url);
      expect(full.cookie !== "", `no browser session: ${full.location ?? ""}`);
      for (const name of [inside, outside]) {
        const read = await page(repo(name), full.cookie);
        eq(read.status, 200, `the full token's browser reads ${name}`);
        expect(
          read.html.includes("Signed in as the agent") &&
            read.html.includes(agent.login),
          `${name}'s page doesn't name the agent`,
        );
      }
      // Once: the same link again signs nothing in.
      const again = await open(asked.json.url);
      eq(again.cookie, "", "a used link signed a browser in");
      // The cookie is for pages: the API doesn't take it.
      const byCookie = await fetch(BASE + "/api/v3/user", {
        headers: { cookie: full.cookie },
      });
      expect(
        byCookie.status === 401 || byCookie.status === 403,
        `the API took the browser's cookie: ${byCookie.status}`,
      );

      // The fine-grained token: its one repository, and nothing else, on pages as at the API.
      eq(
        (await call("GET", api(inside), as(narrow.token))).status,
        200,
        "API: inside",
      );
      const apiOutside = (await call("GET", api(outside), as(narrow.token)))
        .status;
      expect(apiOutside >= 400, `API: outside answered ${apiOutside}`);
      const narrowed = await open(
        (
          await ok<{ url: string }>("POST", "/api/v3/user/web-session", {
            ...as(narrow.token),
            body: {},
          })
        ).url,
      );
      expect(
        narrowed.cookie !== "",
        `no narrow browser: ${narrowed.location ?? ""}`,
      );
      eq(
        (await page(repo(inside), narrowed.cookie)).status,
        200,
        "page: inside",
      );
      const pageOutside = await page(repo(outside), narrowed.cookie);
      expect(
        pageOutside.status >= 400 && !pageOutside.html.includes(outside + "</"),
        `page: outside answered ${pageOutside.status}`,
      );

      // Revoked, the browser ends at its next page.
      const tokens = await ok<{ id: number | string; name: string }[]>(
        "GET",
        `/api/v3/users/${encodeURIComponent(agent.login)}/tokens`,
        { auth: `Bearer ${person.session ?? person.token}` },
      );
      const one = tokens.find((tk) => tk.name === "one repository");
      expect(one !== undefined, "the narrow token isn't listed");
      const revoked = await call(
        "DELETE",
        `/api/v3/users/${encodeURIComponent(agent.login)}/tokens/${String(one.id)}`,
        { auth: `Bearer ${person.session ?? person.token}` },
      );
      expect(revoked.status < 300, `revoke: ${revoked.status}`);
      const after = await page(repo(inside), narrowed.cookie);
      expect(
        !after.html.includes("Signed in as the agent"),
        "a revoked token's browser still reads as the agent",
      );

      // Its person's token makes the person's link, never the agent's: the link signs in its own account.
      const persons = await link(person.token);
      if (persons.status === 201) {
        const theirs = await open(persons.json.url);
        const home = await page("/", theirs.cookie);
        expect(
          !home.html.includes("Signed in as the agent"),
          "a person's link opened an agent's browser",
        );
      }
    },
  );
}
