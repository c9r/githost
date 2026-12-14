// GET /api/user/decisions looks in the repositories the Inbox says hold open decisions asked of
// the caller (Inbox.decisionRepos), at most MAX_DECISION_REPOS of them, and says when there are
// more (incomplete_results) instead of leaving them out without a word.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Inbox } from "../src/events/inbox";
import { MAX_DECISION_REPOS } from "../src/api/user-decisions";

const inbox = (login: string) => env.INBOX.get(env.INBOX.idFromName(login));

/** Open decisions in `n` repositories (ids 1..n), and a closed one in repository n + 1. */
async function seed(login: string, n: number): Promise<void> {
  await runInDurableObject(inbox(login), (_: Inbox, state) => {
    for (let id = 1; id <= n; id++)
      state.storage.sql.exec(
        "INSERT INTO decisions (repo_id, path, v, open, asked_at, card) VALUES (?, 'decisions/a.md', 1, 1, ?, '{}')",
        id,
        id,
      );
    state.storage.sql.exec(
      "INSERT INTO decisions (repo_id, path, v, open, asked_at, card) VALUES (?, 'decisions/a.md', 1, 0, 0, NULL)",
      n + 1,
    );
  });
}

describe("Inbox.decisionRepos", () => {
  it("names every repository with an open decision, and no more, within the limit", async () => {
    await seed("dr-few", 3);
    const r = await inbox("dr-few").decisionRepos(MAX_DECISION_REPOS);
    expect(r).toEqual({ ids: [1, 2, 3], more: false });
  });

  it("past the limit, names the first and says there are more", async () => {
    await seed("dr-many", MAX_DECISION_REPOS + 1);
    const r = await inbox("dr-many").decisionRepos(MAX_DECISION_REPOS);
    expect(r.ids).toHaveLength(MAX_DECISION_REPOS);
    expect(r.ids[0]).toBe(1);
    expect(r.more).toBe(true);
  });
});
