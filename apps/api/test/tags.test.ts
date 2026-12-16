// REST v3's tag reads through api (rest/tags.ts): the Repo's refs under refs/tags/ on the caller's
// seal, paged by cursor; one tag ref exactly; a tag object from the code read, 404 for anything but
// 40 hex before any call.
import { describe, expect, it } from "vitest";
import { fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const PIN = "/api/v3/repos/acceptance/pin";
const A = "a".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const REFS = [
  { name: "refs/tags/v1", oid: A, peeled: C },
  { name: "refs/tags/v1.1", oid: D, peeled: null },
  { name: "refs/tags/v2", oid: D, peeled: null },
];

/** The Repo's GET /refs over REFS: by prefix, after, limit, with `next` when the page is full. */
function refs(s: Sent): Answer | undefined {
  if (s.method !== "GET" || !s.path.startsWith("/refs?")) return undefined;
  const q = new URL("https://x" + s.path).searchParams;
  const prefix = q.get("prefix") ?? "";
  const after = q.get("after") ?? "";
  const limit = Number(q.get("limit") ?? 100);
  const descending = q.get("order") === "desc";
  const under = REFS.filter((r) => r.name.startsWith(prefix));
  const items = (
    descending
      ? under
          .filter((r) => after === "" || r.name < after)
          .sort((a, b) => (a.name < b.name ? 1 : -1))
      : under.filter((r) => r.name > after)
  ).slice(0, limit);
  const last = items.at(-1);
  return {
    status: 200,
    body: {
      items,
      next: items.length === limit && last !== undefined ? last.name : null,
    },
  };
}

describe("REST v3 tags", () => {
  it("lists tags by name descending, each with the commit it names, paged by cursor", async () => {
    const w = fakeWorld({ repo: refs });
    const auth = "Bearer " + w.accounts.person.token;
    const first = await call(w, "GET", PIN + "/tags?per_page=2", { auth });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject([
      { name: "v2" },
      { name: "v1.1", commit: { sha: D } },
    ]);
    const link = first.headers.get("link") ?? "";
    expect(link).toMatch(/rel="next"/);
    const next = new URL(/<([^>]+)>/.exec(link)?.[1] ?? "");
    const second = await call(w, "GET", next.pathname + next.search, { auth });
    expect(second.body).toMatchObject([{ name: "v1", commit: { sha: C } }]);
    expect(second.headers.get("link")).toBeNull();
    // per_page past 100 is GitHub's most, 100.
    const many = await call(w, "GET", PIN + "/tags?per_page=500", { auth });
    expect(many.status).toBe(200);
    expect(w.sent.at(-1)?.path).toContain("limit=100");
  });

  it("answers git refs three ways: one exactly, those starting with a name, and 404 for none", async () => {
    const w = fakeWorld({ repo: refs });
    const auth = "Bearer " + w.accounts.person.token;
    const one = await call(w, "GET", PIN + "/git/ref/tags/v1", { auth });
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({
      ref: "refs/tags/v1",
      object: { sha: A, type: "tag" },
    });
    expect(
      (await call(w, "GET", PIN + "/git/ref/tags/v9", { auth })).status,
    ).toBe(404);
    const exact = await call(w, "GET", PIN + "/git/refs/tags/v2", { auth });
    expect(exact.body).toMatchObject({
      ref: "refs/tags/v2",
      object: { type: "commit" },
    });
    const starting = await call(w, "GET", PIN + "/git/refs/tags/v1.", {
      auth,
    });
    expect(starting.body).toMatchObject([{ ref: "refs/tags/v1.1" }]);
    expect(
      (await call(w, "GET", PIN + "/git/refs/tags/x", { auth })).status,
    ).toBe(404);
    const none = await call(w, "GET", PIN + "/git/matching-refs/tags/x", {
      auth,
    });
    expect(none.status).toBe(200);
    expect(none.body).toEqual([]);
    const all = await call(w, "GET", PIN + "/git/matching-refs/tags", {
      auth,
    });
    expect(all.body).toHaveLength(3);
  });

  it("answers a tag object, and 404 for an id that isn't 40 hex or isn't a tag", async () => {
    const w = fakeWorld({ repo: refs });
    const auth = "Bearer " + w.accounts.person.token;
    const t = await call(w, "GET", PIN + "/git/tags/" + A, { auth });
    expect(t.status).toBe(200);
    expect(t.body).toMatchObject({
      tag: "v1",
      sha: A,
      tagger: { name: "Mona", date: "1970-01-01T00:00:00Z" },
      object: { sha: C, type: "commit" },
      verification: { verified: false, reason: "unsigned" },
    });
    expect(
      (await call(w, "GET", PIN + "/git/tags/" + D, { auth })).status,
    ).toBe(404);
    const n = w.sent.length;
    expect((await call(w, "GET", PIN + "/git/tags/v1", { auth })).status).toBe(
      404,
    );
    expect(w.sent.slice(n).filter((s) => s.path.startsWith("/code/"))).toEqual(
      [],
    );
  });
});
