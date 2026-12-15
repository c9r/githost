// GitHub sign-in's email: only the addresses GitHub says are verified count, the primary one first;
// an account with none verified comes back with none, which admission refuses as email_unverified
// when the instance asks for a verified email (and always under domains and invite only).
import { afterEach, describe, expect, it, vi } from "vitest";
import { githubCallback } from "../src/signin/oidc";
import { admit } from "../src/signin/signin-ops";
import type { GitHubProvider } from "../src/signin/providers";

const GITHUB: GitHubProvider = {
  kind: "github",
  id: "github",
  name: "GitHub",
  clientId: "client",
  clientSecret: "secret",
  web: "https://github.example",
  api: "https://api.github.example",
};

type Listed = { email: string; verified: boolean; primary: boolean };

/** GitHub as fetch sees it: the token exchange, the user, and `emails`. */
function stubGitHub(emails: readonly Listed[]): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/login/oauth/access_token")
      return Response.json({ access_token: "gho_test" });
    if (url.pathname === "/user")
      return Response.json({ id: 42, login: "octo", name: "Octo" });
    if (url.pathname === "/user/emails") return Response.json(emails);
    return new Response("not found", { status: 404 });
  });
}

const callback = () =>
  githubCallback(GITHUB, {
    code: "code",
    redirectUri: "https://githost.example/signin/github/callback",
    verifier: "verifier",
  });

const VERIFIED_OPEN = {
  join: "open" as const,
  domains: [],
  verifiedEmail: true,
  claimed: { login: "owner", at: 1 },
  name: "githost",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GitHub sign-in's email", () => {
  it("is the primary verified address, and lists only verified ones", async () => {
    stubGitHub([
      { email: "Other@Example.com", verified: true, primary: false },
      { email: "Main@Example.com", verified: true, primary: true },
      { email: "unconfirmed@example.com", verified: false, primary: false },
    ]);
    const ext = await callback();
    expect(ext.email).toBe("main@example.com");
    expect([...ext.emails].sort()).toEqual([
      "main@example.com",
      "other@example.com",
    ]);
    expect(ext.unverifiedEmail).toBe(false);
  });

  it("never takes an unverified primary address", async () => {
    stubGitHub([
      { email: "main@example.com", verified: false, primary: true },
      { email: "work@example.com", verified: true, primary: false },
    ]);
    const ext = await callback();
    expect(ext.email).toBe("work@example.com");
    expect(ext.emails).toEqual(["work@example.com"]);
  });

  it("has none when GitHub verified none, and joining is refused for it", async () => {
    stubGitHub([{ email: "main@example.com", verified: false, primary: true }]);
    const ext = await callback();
    expect(ext.email).toBeNull();
    expect(ext.emails).toEqual([]);
    expect(ext.unverifiedEmail).toBe(true);
    expect(admit(VERIFIED_OPEN, ext, false, false, undefined)).toEqual({
      ok: false,
      reason: "email_unverified",
    });
    // An instance that doesn't ask lets them join without one (self-hosted, the setting off).
    expect(
      admit(
        { ...VERIFIED_OPEN, verifiedEmail: false },
        ext,
        false,
        false,
        undefined,
      ),
    ).toEqual({ ok: true, email: null });
  });
});
