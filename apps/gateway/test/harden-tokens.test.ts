// A fine-grained token can't widen itself: rotation (POST /api/principals/<me>/token) mints a
// full-access token and ends every other credential, so only a session, a full-access token or an
// administrator may ask for it (program repo, projects/managed/notebooks/hardening.md).
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const as = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});
const call = (
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
) =>
  SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

it("a fine-grained token can't rotate itself into a full-access token", async () => {
  const u = (await (
    await call("POST", "/api/users", ADMIN, { login: "narrow-ana" })
  ).json()) as { token: string };
  const minted = await call("POST", "/api/v3/user/tokens", as(u.token), {
    name: "narrow",
    permissions: { metadata: "read" },
  });
  expect(minted.status).toBe(201);
  const narrow = ((await minted.json()) as { token: string }).token;
  expect((await call("GET", "/api/v3/user", as(narrow))).status).toBe(200);

  const r = await call("POST", "/api/principals/narrow-ana/token", as(narrow));
  expect(r.status).toBe(403);
  // Nothing was revoked: the full-access token and the narrow one both still work.
  expect((await call("GET", "/api/v3/user", as(u.token))).status).toBe(200);
  expect((await call("GET", "/api/v3/user", as(narrow))).status).toBe(200);

  // The full-access token still rotates.
  expect(
    (await call("POST", "/api/principals/narrow-ana/token", as(u.token)))
      .status,
  ).toBe(201);
});
