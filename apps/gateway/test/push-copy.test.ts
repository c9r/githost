// A push's words (src/push/copy.ts): design-director's rules, on the cases design marked up.
import { describe, expect, it } from "vitest";
import type { Change, Settled } from "../src/events/channels";
import { bodyOf, pushOf, summaryOf, testPush, titleOf } from "../src/push/copy";

const atlas = {
  id: 1,
  full_name: "acme/atlas",
  visibility: "private" as const,
};
const plans = {
  id: 2,
  full_name: "acme/plans",
  visibility: "private" as const,
};

function s(
  over: Partial<Settled> & { items?: Change[]; by?: string[] },
): Settled {
  return {
    thread: 1,
    key: "k",
    repo: atlas,
    subject: {
      type: "Issue",
      number: 12,
      title: "Cache lookups for an hour",
      url: "/acme/atlas/issues/12",
    },
    reason: "mention",
    actor: undefined,
    at: 0,
    ...over,
    change: { by: over.by ?? [], items: over.items ?? [], text: "" },
  };
}

describe("push copy", () => {
  it("the record pass's: you're next said once; a goal closed asks to confirm", () => {
    expect(
      bodyOf(
        s({ reason: "next", items: [{ kind: "next", on: true }], by: ["ana"] }),
      ),
    ).toBe(bodyOf(s({ reason: "next", by: ["ana"] })));
    expect(bodyOf(s({ reason: "next" }))).toMatch(/^You're next/);
    expect(
      bodyOf(
        s({ reason: "goal_closed", items: [{ kind: "state", to: "closed" }] }),
      ),
    ).toMatch(/^Goal closed: confirm it/);
  });

  it("the Inbox row doesn't name its actor twice; a push still names them", () => {
    const next = s({ reason: "next", by: ["Scout"] });
    expect(bodyOf(next)).toBe("You're next · from Scout");
    expect(bodyOf(next, "scout")).toBe("You're next");
    // Someone besides the shown actor: the names stay.
    const two = s({
      reason: "comment",
      by: ["ana", "bo"],
      items: [{ kind: "comments", count: 2 }],
    });
    expect(bodyOf(two, "bo")).toBe(bodyOf(two));
  });

  it("a message: its first line as the title, with no repository; the body names its sender", () => {
    const m = s({
      repo: { id: 0, full_name: "", visibility: "private" },
      subject: {
        type: "Message",
        id: "a1",
        title: "Rebase onto main, please.",
        url: "/agents/notify-lead",
      },
      reason: "message",
      items: [{ kind: "message", text: "Rebase onto main, please." }],
      by: ["notify-lead"],
    });
    expect(titleOf(m)).toBe("Rebase onto main, please.");
    expect(bodyOf(m)).toBe("Message · from notify-lead");
    // Tapped, it opens where it's read whole and answered: its thread in the Inbox, not the sender's page.
    expect(pushOf({ ...m, thread: 41 }).url).toBe("/notifications/41");
    expect(pushOf(s({})).url).toBe("/acme/atlas/issues/12");
  });

  it("a hook's notice: the title is what it said, the body names the hook", () => {
    const notice = s({
      reason: "hook",
      subject: {
        type: "Hook",
        path: "tell|release",
        title: "v2 is out",
        url: "/acme/atlas/commit/abc",
      },
      items: [{ kind: "said", hook: "tell", text: "v2 is out" }],
      by: ["register.ts[hook]"],
    });
    expect(titleOf(notice)).toBe("atlas · v2 is out");
    expect(bodyOf(notice)).toBe("register.ts's hook tell");
    expect(
      bodyOf({
        ...notice,
        actor: { login: "register.ts[hook]", type: "Bot", owner: "builder-1" },
      }),
    ).toBe("register.ts's hook tell, on builder-1's push");
  });

  it("title: the subject as people know it, only the title cut", () => {
    expect(titleOf(s({}))).toBe("atlas #12 Cache lookups for an hour");
    const long = titleOf(
      s({
        subject: {
          type: "Issue",
          number: 1234,
          title: "A very long title that goes well past the limit",
          url: "/x",
        },
      }),
    );
    expect(long.startsWith("atlas #1234 ")).toBe(true);
    expect(long.endsWith("…")).toBe(true);
    expect(long.length).toBeLessThanOrEqual(40);
    expect(
      titleOf(
        s({
          repo: plans,
          subject: { type: "Commit", title: "launch/STATUS.md", url: "/x" },
        }),
      ),
    ).toBe("plans · launch/STATUS.md");
  });

  it("body: why it's yours, then what changed, in GitHub's words", () => {
    expect(
      bodyOf(s({ items: [{ kind: "comments", count: 3 }], by: ["ana", "bo"] })),
    ).toBe("You were mentioned · 3 new comments from ana, bo");
    expect(
      bodyOf(
        s({
          reason: "review_requested",
          items: [
            { kind: "review_requested", on: true },
            { kind: "head", from: "a", to: "b", commits: 2 },
          ],
          by: ["bo"],
        }),
      ),
    ).toBe("Review requested · 2 new commits from bo");
    expect(
      bodyOf(
        s({
          reason: "watch",
          repo: plans,
          items: [
            {
              kind: "range",
              from: "a",
              to: "b",
              paths: ["launch/a.md", "launch/b.md"],
              total: 4,
            },
          ],
        }),
      ),
    ).toBe("Watching launch/ · 4 files changed");
    expect(
      bodyOf(
        s({
          reason: "watch",
          items: [
            {
              kind: "range",
              from: "a",
              to: "b",
              paths: ["launch/x/a.md"],
              total: 1,
              globs: ["launch/**"],
            },
          ],
        }),
      ),
    ).toBe("Watching launch/ · launch/x/a.md changed");
    expect(
      bodyOf(s({ reason: "assign", items: [{ kind: "assigned", on: true }] })),
    ).toBe("Assigned to you");
    expect(bodyOf(s({ reason: "decision", by: ["planner"] }))).toBe(
      "Decision needed · from planner",
    );
    expect(
      bodyOf(
        s({
          reason: "delegated",
          actor: { login: "builder-7", type: "Agent" },
          items: [{ kind: "review_requested", on: true }],
        }),
      ),
    ).toBe("An agent you made · review requested");
    // The agent named, and who made it: the recipient, or someone else.
    expect(
      bodyOf(
        s({
          login: "maya",
          reason: "delegated",
          actor: { login: "builder-7", type: "Bot", owner: "Maya" },
          items: [{ kind: "state", to: "decided" }],
        }),
      ),
    ).toBe("builder-7, an agent you made · decided");
    expect(
      bodyOf(
        s({
          login: "ana",
          reason: "delegated",
          actor: { login: "builder-7", type: "Bot", owner: "maya" },
        }),
      ),
    ).toBe("builder-7, an agent maya made");
    expect(
      bodyOf(
        s({
          reason: "subscribed",
          items: [{ kind: "edited", field: "title" }],
        }),
      ),
    ).toBe("Subscribed · title edited");
    expect(
      bodyOf(
        s({ reason: "subscribed", items: [{ kind: "state", to: "closed" }] }),
      ),
    ).toBe("Subscribed · closed");
    expect(
      bodyOf(
        s({ items: [{ kind: "comments", count: 5 }], by: ["a", "b", "c"] }),
      ),
    ).toBe("You were mentioned · 5 new comments from a, b and others");
    // One comment has one author, whatever else the slot saw.
    expect(
      bodyOf(
        s({ items: [{ kind: "comments", count: 1 }], by: ["a", "b", "c"] }),
      ),
    ).toBe("You were mentioned · 1 new comment from a");
  });

  it("summary and test", () => {
    expect(
      summaryOf(7, ["atlas #20 One", "atlas #19 Two", "atlas #18 Three"]),
    ).toMatchObject({
      title: "7 updates",
      body: "atlas #20 One · atlas #19 Two",
      url: "/notifications",
    });
    expect(testPush("Ana's iPhone", 0)).toMatchObject({
      title: "Test notification",
      body: "Notifications reach Ana's iPhone like this.",
    });
  });
});
