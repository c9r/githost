// A pull request's reviews through api (rest/reviews-ops.ts): what each route sends the Repo on the
// caller's seal, and what it answers. In the fakes, review 3 is submitted, 4 is the caller's own
// pending one with draft 7, and thread 7 is that comment's.
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const PIN = "/api/v3/repos/acceptance/pin";

/** A world, a caller in it, and what its Repo was sent by writes. */
function signedIn() {
  const w = fakeWorld();
  const auth = "Bearer " + w.accounts.person.token;
  return {
    w,
    ask: (method: string, path: string, body?: unknown) =>
      call(w, method, PIN + path, {
        auth,
        ...(body === undefined ? {} : { body }),
      }),
    writes: () =>
      w.sent
        .filter((s) => s.to === "repo" && s.method !== "GET")
        .map((s) => [s.method, s.path, s.body ?? null]),
  };
}

describe("REST v3 reviews", () => {
  it("submits the caller's pending review with its verdict and body", async () => {
    const { ask, writes } = signedIn();
    const r = await ask("POST", "/pulls/5/reviews/4/events", {
      event: "COMMENT",
      body: "Done.",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ id: 4, body: "Done." });
    expect(writes()).toEqual([
      [
        "POST",
        "/pulls/5/reviews/pending/events",
        { event: "COMMENT", body: "Done.", mentionedTeams: ["drafted"] },
      ],
    ]);
  });

  it("tells the teams a submitted review names, and says who it left out", async () => {
    const { ask, writes } = signedIn();
    const logins = Array.from({ length: 21 }, (_, i) => "u" + String(i));
    const r = await ask("POST", "/pulls/5/reviews/4/events", {
      event: "COMMENT",
      body: "@acceptance/crew " + logins.map((l) => "@" + l).join(" "),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(writes()[0]?.[2]).toMatchObject({
      mentionedTeams: ["crew", "drafted"],
    });
    expect(r.headers.get("x-githost-not-told")).toBe("u20");
    // Ten teams in the summary leave no room for the draft's (fakes.ts): it's reported too.
    const teams = Array.from(
      { length: 10 },
      (_, i) => "@acceptance/t" + String(i),
    );
    const full = await ask("POST", "/pulls/5/reviews/4/events", {
      event: "COMMENT",
      body: teams.join(" "),
    });
    expect(full.headers.get("x-githost-not-told")).toBe("acceptance/drafted");
  });

  it("says why a review can't be sent: submitted 422, not there 404, no event 422, a field it doesn't know 422", async () => {
    const { ask, writes } = signedIn();
    const status = async (id: number, body: unknown) =>
      (await ask("POST", `/pulls/5/reviews/${String(id)}/events`, body)).status;
    expect(await status(3, { event: "COMMENT" })).toBe(422);
    expect(await status(9, { event: "COMMENT" })).toBe(404);
    expect(await status(4, {})).toBe(422);
    expect(await status(4, { event: "COMMENT", comments: [] })).toBe(422);
    // Starting one tells no one yet, so it can't be asked to reach anyone.
    const started = await ask("POST", "/pulls/5/reviews", {
      body: "b",
      reach: { "mona/scout": "now" },
    });
    expect(started.status).toBe(422);
    expect(writes()).toEqual([]);
  });

  it("discards the pending review and answers it; a submitted one is 422 and stays", async () => {
    const { ask, writes } = signedIn();
    expect((await ask("DELETE", "/pulls/5/reviews/3")).status).toBe(422);
    expect(writes()).toEqual([]);
    const r = await ask("DELETE", "/pulls/5/reviews/4");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: 4, state: "PENDING" });
    expect(writes()).toEqual([["DELETE", "/pulls/5/reviews/pending", null]]);
  });

  it("adds a draft, or a reply, to the pending review alone", async () => {
    const { ask, writes } = signedIn();
    const at = "/pulls/5/reviews/4/comments";
    const r = await ask("POST", at, { body: "b", path: "a", line: 1 });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ id: 7 });
    expect(r.headers.get("location")).toContain("/pulls/comments/7");
    expect((await ask("POST", at, { body: "r", in_reply_to: 2 })).status).toBe(
      201,
    );
    expect(writes().map((s) => s[2])).toEqual([
      { path: "a", line: 1, body: "b" },
      { path: "", line: 1, body: "r", inReplyTo: 2 },
    ]);
    const onSubmitted = await ask("POST", "/pulls/5/reviews/3/comments", {
      body: "b",
      path: "a",
      line: 1,
    });
    expect(onSubmitted.status).toBe(422);
    expect(writes().length).toBe(2);
  });

  it("lists the caller's pending review last, on a page of its own after a full one; none for a stranger", async () => {
    const { w, ask } = signedIn();
    const ids = (body: unknown) =>
      (Array.isArray(body) ? body : []).map((v: unknown): unknown =>
        Reflect.get(Object(v), "state"),
      );
    expect(ids((await ask("GET", "/pulls/5/reviews")).body)).toEqual([
      "APPROVED",
      "PENDING",
    ]);
    const full = await ask("GET", "/pulls/5/reviews?per_page=1");
    expect(ids(full.body)).toEqual(["APPROVED"]);
    const next = /<[^>]*(\?[^>]*)>; rel="next"/.exec(
      full.headers.get("link") ?? "",
    );
    const last = await ask("GET", "/pulls/5/reviews" + (next?.[1] ?? "?none"));
    expect(ids(last.body)).toEqual(["PENDING"]);
    expect(last.headers.get("link")).toBeNull();
    const stranger = await call(w, "GET", PIN + "/pulls/5/reviews");
    expect(ids(stranger.body)).toEqual(["APPROVED"]);
  });

  it("edits and dismisses a review, and edits and deletes a line comment", async () => {
    const { ask, writes } = signedIn();
    const edited = await ask("PUT", "/pulls/5/reviews/3", { body: "Better." });
    expect(edited.body).toMatchObject({ id: 3, body: "Better." });
    const at = "/pulls/5/reviews/3/dismissals";
    const gone = await ask("PUT", at, { message: "Stale.", event: "DISMISS" });
    expect(gone.body).toMatchObject({ id: 3, state: "DISMISSED" });
    expect((await ask("PUT", at, {})).status).toBe(422);
    const line = await ask("PATCH", "/pulls/comments/7", { body: "Why not?" });
    expect(line.body).toMatchObject({ id: 7, body: "Why not?" });
    expect((await ask("DELETE", "/pulls/comments/7")).status).toBe(204);
    expect(writes()).toEqual([
      ["PUT", "/pulls/5/reviews/3", { body: "Better." }],
      ["PUT", at, { message: "Stale." }],
      ["PATCH", "/pulls/comments/7", { body: "Why not?" }],
      ["DELETE", "/pulls/comments/7", null],
    ]);
  });

  it("takes back a reaction by the id it was given", async () => {
    const { ask, writes } = signedIn();
    const at = "/pulls/comments/7/reactions";
    const made = await ask("POST", at, { content: "rocket" });
    expect(made.status).toBe(201);
    const id = String(Reflect.get(Object(made.body), "id"));
    expect((await ask("DELETE", at + "/" + id)).status).toBe(204);
    expect(writes().at(-1)).toEqual(["DELETE", at + "/rocket", null]);
    const listed = await ask("GET", at + "?content=heart");
    expect(listed.body).toMatchObject([{ content: "heart" }]);
    expect((await ask("GET", at + "?content=rocket")).body).toEqual([]);
    expect((await ask("GET", at + "?content=meh")).status).toBe(422);
  });

  it("lists threads, and resolves one only on its own pull request", async () => {
    const { ask, writes } = signedIn();
    const threads = await ask("GET", "/pulls/5/threads");
    expect(threads.body).toMatchObject([{ id: 7, is_resolved: false }]);
    expect((await ask("PUT", "/pulls/5/threads/9/resolution")).status).toBe(
      404,
    );
    expect(writes()).toEqual([]);
    for (const method of ["PUT", "DELETE"])
      expect(
        (await ask(method, "/pulls/5/threads/7/resolution")).body,
      ).toMatchObject({ id: 7 });
    expect(writes().map((s) => s[2])).toEqual([
      { resolved: true },
      { resolved: false },
    ]);
  });

  it("applies suggestions, and turns auto-merge on and off", async () => {
    const { ask, writes } = signedIn();
    const applied = await ask("POST", "/pulls/5/suggestions", {
      comments: [7],
      commit_message: "Take it",
    });
    expect([applied.status, applied.body]).toEqual([
      201,
      { sha: "f".repeat(40), applied: [7], revision: 2 },
    ]);
    for (const comments of [undefined, [], ["7"], 7])
      expect(
        (await ask("POST", "/pulls/5/suggestions", { comments })).status,
      ).toBe(422);
    const on = await ask("PUT", "/pulls/5/auto-merge", {
      merge_method: "squash",
      commit_title: "T",
    });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect((await ask("DELETE", "/pulls/5/auto-merge")).status).toBe(204);
    expect(writes()).toEqual([
      [
        "POST",
        "/pulls/5/suggestions",
        { comments: [7], commit_message: "Take it" },
      ],
      ["PUT", "/pulls/5/auto-merge", { method: "squash", commitTitle: "T" }],
      ["DELETE", "/pulls/5/auto-merge", null],
    ]);
  });
});
