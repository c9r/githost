// authorizeAll() checks a fixed, small number of repositories per request (charter: no
// subrequests that grow with anything), and every caller's own cap stays within it.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoName } from "../src/accounts/names";
import { authorizeAll, MAX_AUTHORIZE_REPOS } from "../src/auth/authorize";
import { MAX_REPO_QUALIFIERS } from "../src/search/api";

describe("authorizeAll cap", () => {
  it("refuses more than MAX_AUTHORIZE_REPOS repositories, before any call", async () => {
    const req = new Request("http://h/");
    const repos = Array.from({ length: MAX_AUTHORIZE_REPOS + 1 }, (_, i) =>
      repoName("acceptance", `cap${i}`),
    );
    await expect(authorizeAll(env, req, repos)).rejects.toThrow(
      /at most 5 repositories/,
    );
    const ok = await authorizeAll(
      env,
      req,
      repos.slice(0, MAX_AUTHORIZE_REPOS),
    );
    expect(ok).toHaveLength(MAX_AUTHORIZE_REPOS);
  });

  it("search's repo: qualifiers fit within it", () => {
    expect(MAX_REPO_QUALIFIERS).toBeLessThanOrEqual(MAX_AUTHORIZE_REPOS);
  });
});
