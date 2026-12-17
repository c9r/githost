// GET /api/events (src/rest/repos-ops.ts getFeed, @githost/rest/events feed): the feed a program
// follows its work by. What a reader may see, and the tail itself, are repo's (apps/repo
// reads.test.ts); these hold the answer's shape, its cursors, and what it says when it isn't whole.
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const AT = Date.UTC(2026, 11, 15, 9);

const event = (
  seq: number,
  kind: string,
  payload: Record<string, unknown>,
  subject: { kind: string; id: string } | null = null,
  title: string | null = null,
) => ({
  tenantId: 1,
  seq,
  at: AT + seq * 1000,
  repoId: 501,
  actorId: 101,
  kind,
  payload,
  subject,
  title,
});

/** A world whose merged reads answer each `/reads/events` in turn, and what was asked of them. */
function feedWorld(
  ...answers: readonly { readonly status: number; readonly body: unknown }[]
) {
  const asked: URLSearchParams[] = [];
  const w = fakeWorld({
    service: (s) => {
      if (!s.path.startsWith("/reads/events?")) return undefined;
      asked.push(new URL("https://repo.local" + s.path).searchParams);
      return answers[asked.length - 1];
    },
  });
  return { w, asked, auth: "Bearer " + w.accounts.person.token };
}

const page = (
  events: readonly unknown[],
  more: Record<string, unknown> = {},
) => ({
  status: 200,
  body: { events, cursor: null, tail: "c1.next", ...more },
});

describe("GET /api/events", () => {
  it("answers the newest events oldest first, with the cursor to follow from and the older page's", async () => {
    const { w, asked, auth } = feedWorld(
      page(
        [
          event(4, "issues.comment_created", {
            issue: 3,
            isPull: false,
            excerpt: { text: "Looks right", truncated: true },
          }),
          event(3, "pulls.opened", {}, { kind: "pull", id: "5" }, "Pins"),
        ],
        { cursor: "c1.older" },
      ),
    );
    const r = await call(w, "GET", "/api/events?limit=2", { auth });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      events: [
        {
          id: "1:3",
          type: "PullRequestEvent",
          actor: { login: "mona" },
          repo: { name: "acceptance/pin" },
          payload: { action: "opened", number: 5 },
          created_at: "2026-12-15T09:00:03.000Z",
        },
        {
          id: "1:4",
          type: "IssueCommentEvent",
          payload: { issue: { number: 3 }, comment: { body: "Looks right…" } },
        },
      ],
      cursor: "c1.next",
      older: "c1.older",
    });
    expect(r.body).not.toHaveProperty("omitted");
    expect(r.body).not.toHaveProperty("joined");
    expect(asked[0]?.get("repoId")).toBeNull();
  });

  it("follows one agent in one repository, waiting at most 25 s", async () => {
    const { w, asked, auth } = feedWorld(page([]));
    const r = await call(
      w,
      "GET",
      "/api/events?repo=acceptance/pin&actor=mona/scout&after=c1.here&wait=30",
      { auth },
    );
    expect(r.body).toEqual({ events: [], cursor: "c1.next", older: null });
    expect(Object.fromEntries(asked[0] ?? [])).toMatchObject({
      after: "c1.here",
      wait: "25",
      repoId: "501",
      actorId: String(2 ** 40 + 1025),
    });
  });

  it("gives what GitHub has no event for under githost's name, its named fields only", async () => {
    const { w, auth } = feedWorld(
      page([
        event(
          1,
          "runs.completed",
          { runNumber: 7, headOid: "a".repeat(40), conclusion: "failure" },
          { kind: "run", id: "12" },
        ),
        event(
          2,
          "decisions.decided",
          {
            decision: 4,
            kind: "question",
            outcome: "approved",
            note: "words-of-a-note",
            holder: 101,
            tell: [{ accountId: 101, reason: "asked" }],
          },
          { kind: "issue", id: "3" },
        ),
        // Not everyone who reads a repository may see its drafts, webhooks and rules.
        event(3, "releases.created", { releaseId: 1, tag: "v9-secret" }),
        event(4, "webhooks.created", { url: "https://hooks.example" }),
        event(5, "protection.created", { pattern: "main" }),
        event(
          6,
          "provenance.session_attached",
          { session: "https://claude.ai/code/s-1", commits: ["b".repeat(40)] },
          { kind: "commit", id: "b".repeat(40) },
        ),
      ]),
    );
    const r = await call(w, "GET", "/api/events?after=c1.here", { auth });
    expect(r.body).toMatchObject({
      events: [
        {
          type: "runs.completed",
          payload: {
            workflow_run: { id: 12, run_number: 7, conclusion: "failure" },
          },
        },
        {
          type: "decisions.decided",
          payload: {
            decision: 4,
            kind: "question",
            subject: { kind: "issue", id: "3" },
            outcome: "approved",
          },
        },
        {
          type: "provenance.session_attached",
          payload: {
            session: "https://claude.ai/code/s-1",
            commits: ["b".repeat(40)],
          },
        },
      ],
    });
    const text = JSON.stringify(r.body);
    expect(text).not.toMatch(
      /secret|hooks\.example|protection|tell|holder|note/,
    );
  });

  it("gives a stranger following a public repository a session's attachment as a commit's provenance shows it, no more", async () => {
    // A commit's provenance (docs/api/provenance.md) shows its sessions' URLs to whoever reads the
    // repository, signed in or not: the feed's event carries the same URL and commits, and only them.
    const { w } = feedWorld(
      page([
        event(
          1,
          "provenance.session_attached",
          {
            session: "https://claude.ai/code/s-1",
            commits: ["b".repeat(40)],
            delegated_by: "someone",
            on_behalf_of: "someone",
          },
          { kind: "commit", id: "b".repeat(40) },
        ),
      ]),
    );
    const r = await call(
      w,
      "GET",
      "/api/events?repo=acceptance/pin&after=c1.here",
    );
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      events: [
        {
          type: "provenance.session_attached",
          payload: {
            session: "https://claude.ai/code/s-1",
            commits: ["b".repeat(40)],
          },
        },
      ],
    });
    expect(JSON.stringify(r.body)).not.toMatch(/someone/);
  });

  it("says what it left out: owners, permissions it lacks, and what came before it followed one", async () => {
    const { w, auth } = feedWorld(
      page([], {
        omitted: 3,
        joined: [1],
        // No event is ever given for a webhook, so there's nothing of one's to say is withheld.
        withheld: ["issues", "repository_hooks"],
      }),
    );
    const r = await call(w, "GET", "/api/events?after=c1.here", { auth });
    expect(r.body).toEqual({
      events: [],
      cursor: "c1.next",
      older: null,
      omitted: 3,
      joined: ["acceptance"],
      withheld: ["issues"],
    });
  });

  it("answers a position past the window 410, with the cursor to start again from", async () => {
    const { w, asked, auth } = feedWorld(
      { status: 410, body: { type: "cursor-gone", message: "gone" } },
      page([event(9, "pulls.thread_resolved", { pull: 5 })]),
    );
    const r = await call(w, "GET", "/api/events?after=c1.old&wait=5", { auth });
    expect(r.status).toBe(410);
    expect(r.body).toMatchObject({ type: "cursor-gone", cursor: "c1.next" });
    expect(asked[1]?.get("after")).toBeNull();
    expect(asked[1]?.get("wait")).toBeNull();
  });

  it("refuses a first page with no cursor to follow from, so it's asked again", async () => {
    const { w, auth } = feedWorld(page([], { tail: null }));
    const r = await call(w, "GET", "/api/events", { auth });
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("1");
  });

  it("asks a stranger to sign in unless it names a repository, and refuses what it can't read", async () => {
    const { w, asked, auth } = feedWorld(page([]));
    expect((await call(w, "GET", "/api/events")).status).toBe(401);
    for (const [q, status] of [
      ["repo=pin", 422],
      ["repo=acceptance/nothing", 404],
      ["actor=nobody-here", 404],
      ["limit=101", 422],
      ["wait=x", 422],
      ["after=a&before=b", 422],
    ] as const)
      expect((await call(w, "GET", "/api/events?" + q, { auth })).status).toBe(
        status,
      );
    expect(asked).toEqual([]);
    const open = await call(w, "GET", "/api/events?repo=acceptance/pin");
    expect(open.status).toBe(200);
  });

  it("hides a repository the caller no longer reads, whatever cursor they hold", async () => {
    const w = fakeWorld({ hidden: true });
    const r = await call(
      w,
      "GET",
      "/api/events?repo=acceptance/pin&after=c1.here",
      { auth: "Bearer " + w.accounts.person.token },
    );
    expect(r.status).toBe(404);
    expect(w.sent.some((s) => s.path.startsWith("/reads/events"))).toBe(false);
  });
});
