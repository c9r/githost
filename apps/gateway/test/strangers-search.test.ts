// A stranger (no credential) searches one public repository as they read its pages: repo:
// qualifiers that all name public repositories are searched, the answer goes through the
// stranger scrub, and each search is charged to the client's anonymous limit. A private or
// missing repository answers 404, as on its pages; a search without repo: asks for one, as today.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const as = (t: string) => ({
  authorization: `Bearer ${t}`,
  "content-type": "application/json",
});

async function ok(
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<Record<string, unknown>> {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  expect(r.status, `${method} ${path}: ${r.status} ${text}`).toBeLessThan(300);
  return text !== "" ? (JSON.parse(text) as Record<string, unknown>) : {};
}
const stranger = (path: string, ip = "198.51.100.7") =>
  SELF.fetch(`http://h${path}`, { headers: { "cf-connecting-ip": ip } });

describe("a stranger's search, scoped to public repositories", () => {
  it("searches a public repository's issues and commits, scrubbed; a private or missing one is 404; unscoped asks for repo:", async () => {
    const ann = String(
      (await ok("POST", "/api/users", { login: "ss-ann" }, ADMIN)).token,
    );
    await ok(
      "POST",
      "/api/repos",
      { owner: "ss-ann", name: "open", visibility: "public" },
      as(ann),
    );
    await ok(
      "POST",
      "/api/repos",
      { owner: "ss-ann", name: "shut", visibility: "private" },
      as(ann),
    );
    for (const r of ["open", "shut"])
      await ok(
        "POST",
        `/api/v3/repos/ss-ann/${r}/issues`,
        { title: "Quokka sighting" },
        as(ann),
      );

    const found = await stranger(
      "/api/v3/search/issues?q=quokka+repo:ss-ann/open",
    );
    const body = await found.text();
    expect(found.status, body).toBe(200);
    const json = JSON.parse(body) as {
      total_count: number;
      items: { title: string; repository?: { full_name: string } }[];
    };
    expect(json.total_count).toBe(1);
    expect(json.items[0]?.title).toBe("Quokka sighting");
    // The scrub: nothing about who owns an agent, delegated, or holds a role.
    expect(body).not.toMatch(/agent_owner|on_behalf_of|delegated_by|"chain"/);

    const commits = await stranger(
      "/api/v3/search/commits?q=init+repo:ss-ann/open",
    );
    expect(commits.status, await commits.text()).toBe(200);

    // Private and missing answer alike, as a repository's pages do; so does a mix.
    for (const q of [
      "quokka+repo:ss-ann/shut",
      "quokka+repo:ss-ann/nowhere",
      "quokka+repo:ss-ann/open+repo:ss-ann/shut",
    ]) {
      const r = await stranger(`/api/v3/search/issues?q=${q}`);
      expect(r.status, `${q}: ${await r.text()}`).toBe(404);
    }
    // Without repo:, as today: a scope is asked for.
    expect((await stranger("/api/v3/search/issues?q=quokka")).status).toBe(422);
    // Signed in, an outsider still gets GitHub's 422 for an unreadable repository.
    const otto = String(
      (await ok("POST", "/api/users", { login: "ss-otto" }, ADMIN)).token,
    );
    expect(
      (
        await SELF.fetch(
          "http://h/api/v3/search/issues?q=quokka+repo:ss-ann/shut",
          {
            headers: as(otto),
          },
        )
      ).status,
    ).toBe(422);
    // A public repository answers them as it answers a stranger: signing in takes nothing away.
    const otto200 = await SELF.fetch(
      "http://h/api/v3/search/issues?q=quokka+repo:ss-ann/open",
      { headers: as(otto) },
    );
    expect(otto200.status).toBe(200);
    expect((await otto200.json<{ total_count: number }>()).total_count).toBe(1);

    // Each search counts against the address's anonymous limit (60 a minute in tests). The limiter's
    // window is a fixed minute, so a run that straddles its boundary starts a fresh 60: the refusal
    // comes by the 121st request whatever the clock, never sooner than the 61st.
    let last: Response | null = null;
    let served = 0;
    for (let i = 0; i < 121; i++) {
      last = await stranger(
        "/api/v3/search/issues?q=quokka+repo:ss-ann/open",
        "198.51.100.99",
      );
      if (last.status !== 200) break;
      served++;
      await last.body?.cancel();
    }
    expect(served).toBeGreaterThanOrEqual(60);
    expect(last?.status).toBe(403);
    expect(await last?.text()).toMatch(
      /rate limit exceeded for your IP address/,
    );
  });
});
