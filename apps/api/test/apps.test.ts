// GET /api/v3/apps/:slug (src/rest/apps-ops.ts, githost#112): a person's named token as GitHub's
// app, from auth's app at the person's account under S(api, apps), the owner from the directory.
import { appNodeId, appSlug } from "@githost/github-shapes/ids";
import { describe, expect, it } from "vitest";
import { fakeWorld, openAt, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const PERSON_ID = 101;
const APP_ID = 4_503_599_627_370_449;

function appAccount(s: Sent): Answer | undefined {
  if (!s.path.startsWith("/apps/")) return undefined;
  return s.name === "a" + String(PERSON_ID) &&
    s.path === "/apps/" + String(APP_ID)
    ? { status: 200, body: { appId: APP_ID, name: "Agent Programs" } }
    : {
        status: 404,
        body: { error: { type: "not-found", message: "Not Found" } },
      };
}

const world = () => fakeWorld({ account: appAccount });
const SLUG = appSlug("Agent Programs", PERSON_ID, APP_ID);

describe("REST v3 apps (githost#112)", () => {
  it("answers the object performed_via_github_app carries, to anyone holding the slug", async () => {
    const w = world();
    const r = await call(w, "GET", "/api/v3/apps/" + SLUG);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      id: APP_ID,
      node_id: appNodeId(APP_ID),
      slug: SLUG,
      name: "Agent Programs",
      owner: { login: "mona", id: PERSON_ID, type: "User" },
      permissions: {},
      events: [],
    });
    const asked = w.sent.filter(
      (s) => s.to === "account" && s.path.startsWith("/apps/"),
    );
    expect(asked.map((s) => [s.name, s.path])).toEqual([
      ["a" + String(PERSON_ID), "/apps/" + String(APP_ID)],
    ]);
    const claims = await openAt(asked[0]?.authorization ?? null, "auth");
    expect(claims?.claims).toMatchObject({
      kind: "service",
      purpose: "apps",
      acting: { kind: "anonymous" },
    });
  });

  it("gives every other slug the same 404: another app id, a misspelled or recased name, padding", async () => {
    const w = world();
    const bodies = new Set<string>();
    for (const slug of [
      appSlug("Agent Programs", PERSON_ID, APP_ID + 2),
      appSlug("Agent Program", PERSON_ID, APP_ID),
      SLUG.toUpperCase(),
      SLUG.replace(/-([0-9a-z]+)$/, "-0$1"),
      "agent-programs",
    ]) {
      const r = await call(w, "GET", "/api/v3/apps/" + slug);
      expect(r.status, slug).toBe(404);
      bodies.add(JSON.stringify(r.body));
    }
    expect(bodies.size).toBe(1);
  });
});
