// REST v3's repository webhooks through api: GitHub's body read into Repo's write (a hook's name
// must be "web", config and its url required to create one, a secret as GitHub takes it), the
// caller's seal on the Repo call, GitHub's shapes (the secret masked, Location, Link), and the
// Repo's Not Found passed through, to a signed-out caller too (G-497). Each route's subrequests
// are routes.test.ts's; what the Repo decides is apps/repo/test/webhooks.test.ts's.
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const PIN = "/api/v3/repos/acceptance/pin";

function field(v: unknown, key: string): unknown {
  return typeof v === "object" && v !== null ? Reflect.get(v, key) : undefined;
}

describe("REST v3 webhooks", () => {
  it("creates a hook from GitHub's body, masks its secret, and says where it is", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const made = await call(w, "POST", PIN + "/hooks", {
      auth,
      body: {
        name: "web",
        active: true,
        events: ["push", "pull_request"],
        config: {
          url: "https://hooks.example.com/githost",
          content_type: "form",
          secret: 12345,
          insecure_ssl: "0",
        },
      },
    });
    expect(made.status).toBe(201);
    expect(made.headers.get("location")).toMatch(
      /\/api\/v3\/repos\/acceptance\/pin\/hooks\/1$/,
    );
    expect(made.body).toMatchObject({
      type: "Repository",
      id: 1,
      name: "web",
      config: {
        url: "https://hooks.example.com/githost",
        content_type: "form",
        insecure_ssl: "0",
        secret: "********",
      },
    });
    expect(field(made.body, "ping_url")).toMatch(/\/hooks\/1\/pings$/);
    expect(field(made.body, "deliveries_url")).toMatch(
      /\/hooks\/1\/deliveries$/,
    );
    const [sent] = w.sent.filter((s) => s.to === "repo");
    expect(sent?.method + " " + sent?.path).toBe("POST /webhooks");
    expect(sent?.authorization).not.toBeNull();
    expect(sent?.body).toEqual({
      url: "https://hooks.example.com/githost",
      contentType: "form",
      insecureSsl: false,
      secret: "12345",
      active: true,
      events: ["push", "pull_request"],
    });
  });

  it("refuses a hook that isn't web, or without config or its url, once the Repo says the caller may (G-499, G-500, G-504)", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const refused: [unknown, string][] = [
      [
        { name: "email", config: { url: "https://x.example.com/" } },
        "name must be web",
      ],
      [{ events: ["push"] }, "config is required"],
      [{ config: { content_type: "json" } }, "config.url is required"],
      [
        { config: { url: "https://x.example.com/", content_type: "xml" } },
        "config.content_type must be json or form",
      ],
      [
        { config: { url: "https://x.example.com/", secret: { a: 1 } } },
        "config.secret must be a string",
      ],
    ];
    for (const [body, message] of refused) {
      const r = await call(w, "POST", PIN + "/hooks", { auth, body });
      expect([r.status, field(r.body, "message")]).toEqual([422, message]);
    }
    // Each refusal asked the Repo for the hooks (hooks:admin, as the write is) and wrote nothing.
    expect(
      w.sent.filter((s) => s.to === "repo").map((s) => s.method + " " + s.path),
    ).toEqual(refused.map(() => "GET /webhooks"));
  });

  it("answers a caller the Repo refuses with its refusal, whatever the body, as GitHub does (401 or 404 before 422)", async () => {
    const w = fakeWorld();
    for (const [method, path, body] of [
      ["POST", "/hooks", {}],
      ["POST", "/hooks", { config: { content_type: "xml" } }],
      ["PATCH", "/hooks/1", { name: "email" }],
      ["PATCH", "/hooks/1/config", { url: 1 }],
    ] as const) {
      const r = await call(w, method, PIN + path, { body });
      expect([method, path, r.status]).toEqual([method, path, 404]);
    }
  });

  it("reads, changes, pings, deletes, and pages the deliveries, on the caller's seal", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    expect((await call(w, "GET", PIN + "/hooks", { auth })).body).toEqual([
      expect.objectContaining({ id: 1 }),
    ]);
    const patched = await call(w, "PATCH", PIN + "/hooks/1", {
      auth,
      body: { add_events: ["issues"], remove_events: ["push"], active: false },
    });
    expect(patched.status).toBe(200);
    const config = await call(w, "PATCH", PIN + "/hooks/1/config", {
      auth,
      body: { url: "https://other.example.com/", secret: "" },
    });
    expect(config.body).toEqual({
      content_type: "json",
      insecure_ssl: "0",
      url: "https://other.example.com/",
    });
    expect(
      (await call(w, "GET", PIN + "/hooks/1/config", { auth })).status,
    ).toBe(200);
    expect(
      (await call(w, "POST", PIN + "/hooks/1/pings", { auth })).status,
    ).toBe(204);
    const page = await call(w, "GET", PIN + "/hooks/1/deliveries?per_page=1", {
      auth,
    });
    expect(page.body).toEqual([
      expect.objectContaining({ id: 1, event: "push", status_code: 200 }),
    ]);
    const link = page.headers.get("link") ?? "";
    expect(link).toMatch(/rel="next"/);
    const one = await call(w, "GET", PIN + "/hooks/1/deliveries/1", { auth });
    expect(one.body).toMatchObject({
      id: 1,
      request: { payload: { ref: "refs/heads/main" } },
      response: { payload: "ok" },
    });
    expect(
      (
        await call(w, "POST", PIN + "/hooks/1/deliveries/1/attempts", {
          auth,
        })
      ).status,
    ).toBe(202);
    expect((await call(w, "DELETE", PIN + "/hooks/1", { auth })).status).toBe(
      204,
    );
    const repo = w.sent.filter((s) => s.to === "repo");
    expect(repo.map((s) => s.method + " " + s.path)).toEqual([
      "GET /webhooks",
      "PATCH /webhooks/1",
      "PATCH /webhooks/1",
      "GET /webhooks/1",
      "POST /webhooks/1/pings",
      "GET /webhooks/1/deliveries?limit=1",
      "GET /webhooks/1/deliveries/1",
      "POST /webhooks/1/deliveries/1/attempts",
      "DELETE /webhooks/1",
    ]);
    expect(repo[1]?.body).toEqual({
      active: false,
      addEvents: ["issues"],
      removeEvents: ["push"],
    });
    expect(repo[2]?.body).toEqual({
      url: "https://other.example.com/",
      secret: null,
    });
  });

  it("answers Not Found for an id that isn't a positive integer before any Domain (G-509), and passes the Repo's Not Found through, signed out too (G-497)", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    for (const id of ["0", "x", "-1", "1e3"])
      expect(
        (await call(w, "GET", PIN + "/hooks/" + id, { auth })).status,
      ).toBe(404);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
    expect((await call(w, "GET", PIN + "/hooks/2", { auth })).status).toBe(404);
    // Signed out: no 401, the Repo's answer.
    expect((await call(w, "GET", PIN + "/hooks/2")).status).toBe(404);
    expect((await call(w, "PUT", PIN + "/hooks/1", { auth })).status).toBe(405);
  });
});
