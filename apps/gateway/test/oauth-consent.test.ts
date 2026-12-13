// POST /api/oauth/consent reads the person's {req, approve}: a body that isn't a JSON object is a 400.
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

const ADMIN = { authorization: "Bearer test-admin" };

it("answers 400 to a consent body that is JSON but not an object (null, a list)", async () => {
  const p = await SELF.fetch("http://h/api/principals", {
    method: "POST",
    headers: { ...ADMIN, "content-type": "application/json" },
    body: JSON.stringify({ name: "oc-hana", kind: "human" }),
  });
  expect(p.status).toBe(201);
  const { token } = await p.json<{ token: string }>();
  const s = await SELF.fetch("http://h/api/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "oc-hana", token }),
  });
  expect(s.status).toBe(201);
  const { session } = await s.json<{ session: string }>();
  for (const body of ["null", "[]", "{"]) {
    const r = await SELF.fetch("http://h/api/oauth/consent", {
      method: "POST",
      headers: {
        cookie: `githost_session=${session}`,
        "content-type": "application/json",
      },
      body,
    });
    expect(r.status, body).toBe(400);
  }
});
