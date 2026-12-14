// A fine-grained token can't widen itself: rotation (POST /api/principals/<me>/token) mints a
// full-access token and ends every other credential, so only a session, a full-access token or an
// administrator may ask for it (program repo, projects/managed/notebooks/hardening.md).
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { MAX_GRANT_REFS, MAX_GRANT_REPOS } from "../src/accounts/grant";
import { MAX_GRANT_PATHS, MAX_PATH } from "../src/auth/paths";
import { MAX_PATTERN } from "../src/patterns";
import { utf8Length } from "../src/util/utf8";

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
    body: body === undefined ? null : JSON.stringify(body),
  });

it("a fine-grained token can't rotate itself into a full-access token", async () => {
  const u = await (
    await call("POST", "/api/users", ADMIN, { login: "narrow-ana" })
  ).json<{ token: string }>();
  const minted = await call("POST", "/api/v3/user/tokens", as(u.token), {
    name: "narrow",
    permissions: { metadata: "read" },
  });
  expect(minted.status).toBe(201);
  const narrow = (await minted.json<{ token: string }>()).token;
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

it("refuses at creation a token past any cap its claims seal's bound assumes (auth/claims.ts MAX_SEAL_BYTES)", async () => {
  const u = await (
    await call("POST", "/api/users", ADMIN, { login: "capped-ana" })
  ).json<{ token: string }>();
  const mint = (fields: Record<string, unknown>) =>
    call("POST", "/api/v3/user/tokens", as(u.token), {
      name: "capped",
      permissions: { contents: "write" },
      ...fields,
    });
  // `n` entries of exactly `bytes` bytes of UTF-8, multi-byte: 4-, 3- and 2-byte characters. Caps
  // count bytes, as the seal's bound does, not characters.
  const exactly = (prefix: string, bytes: number) => {
    let text = prefix + "😀";
    while (utf8Length(text) + 3 <= bytes) text += "€";
    if (utf8Length(text) + 2 <= bytes) text += "é";
    if (utf8Length(text) < bytes) text += "a";
    return text;
  };
  const many = (n: number, bytes: number) =>
    Array.from({ length: n }, (_, i) => exactly(String(i) + "/", bytes));
  expect(many(2, MAX_PATH).map(utf8Length)).toEqual([MAX_PATH, MAX_PATH]);
  expect(utf8Length(exactly("main/", MAX_PATTERN + 1))).toBe(MAX_PATTERN + 1);
  // At every cap: made.
  expect(
    (
      await mint({
        paths: many(MAX_GRANT_PATHS, MAX_PATH),
        refs: many(MAX_GRANT_REFS, MAX_PATTERN),
      })
    ).status,
  ).toBe(201);
  // One past each: refused, 400 for a ref pattern no API takes and 422 for the rest.
  for (const [fields, status] of [
    [{ paths: many(MAX_GRANT_PATHS + 1, 8) }, 422],
    [{ paths: many(1, MAX_PATH + 1) }, 422],
    // 400 characters, 1200 bytes: under the cap as characters, over it as bytes.
    [{ paths: ["€".repeat(MAX_PATH)] }, 422],
    [{ paths: ["docs/\ud800"] }, 422],
    [{ paths: ["docs/\u0001.md"] }, 422],
    [{ paths: ["docs/\u007f.md"] }, 422],
    [{ refs: many(MAX_GRANT_REFS + 1, 8) }, 422],
    [{ refs: many(1, MAX_PATTERN + 1) }, 400],
    [{ refs: ["€".repeat(MAX_PATTERN)] }, 400],
    [{ refs: ["main\u0001"] }, 422],
    [{ refs: ["main\u007f"] }, 422],
    [{ refs: ["main\ud800"] }, 422],
    [
      {
        repositories: Array.from(
          { length: MAX_GRANT_REPOS + 1 },
          (_, i) => "capped-ana/r" + String(i),
        ),
      },
      422,
    ],
  ] as const)
    expect(
      (await mint(fields)).status,
      JSON.stringify(fields).slice(0, 80),
    ).toBe(status);
});
