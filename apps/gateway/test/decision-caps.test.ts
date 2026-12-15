// Caps that a decision reads past (the t500 sweep): each is either read whole or refused where it
// is written, so no row a decision depends on is silently left out. Branch protection's rules
// (pulls/protection.ts listRules), the reviewers whose verdicts the gate reads (pulls/gate.ts
// MAX_REVIEWERS), the pull requests a push to their branch moves (issues/store.ts MAX_TRACKING),
// and a holder's open review decisions (repo/decisions.ts withdrawReview).
import type { SqlStorage } from "@cloudflare/workers-types";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { MAX_REVIEWERS } from "../src/pulls/gate";
import { MAX_RULES } from "../src/pulls/protection";
import { MAX_TRACKING } from "../src/issues/store";
import { MAX_REVIEW_REQUESTS } from "../src/pulls/store";

const ADMIN = { authorization: "Bearer test-admin" };

async function call<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = ADMIN,
) {
  const res = await SELF.fetch(`http://h${path}`, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  return {
    status: res.status,
    json: (text !== "" ? JSON.parse(text) : null) as T,
  };
}

async function user(login: string) {
  const r = await call<{ token: string }>("POST", "/api/users", { login });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return { login, auth: { authorization: `Bearer ${r.json.token}` } };
}

/** Rows 1..k for an INSERT … SELECT. */
const upTo = (k: number, sel: string) =>
  `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${k}) ${sel}`;

const sha = (c: string) => c.repeat(40).slice(0, 40);

/** An org's private repository, made over HTTP by its owner (an admin there). */
async function repoOf(org: string) {
  const owner = await user(`${org}-owner`);
  for (const [path, body] of [
    ["/api/orgs", { login: org }],
    ["/api/repos", { owner: org, name: "svc", visibility: "private" }],
  ] as const) {
    const r = await call("POST", path, body, owner.auth);
    expect(r.status, JSON.stringify(r.json)).toBe(201);
  }
  return { owner, full: `${org}/svc`, stub: repoStub(env, `${org}/svc`) };
}

/** Pull requests 1..k from `refs/heads/f` (each to its own base), open, by "worker". */
const pulls = (sql: SqlStorage, k: number, state: "open" | "closed") => {
  const now = Date.now();
  sql.exec(
    `INSERT INTO issues (number, pull, title, author, author_kind, state, created_at, updated_at) ${upTo(k, `SELECT i, 1, 'change', 'worker', 'agent', '${state}', ${now}, ${now} FROM c`)}`,
  );
  sql.exec(
    `INSERT INTO reviews (id, title, target, author, author_kind, state, head, revision, created_at, updated_at, head_ref) ${upTo(k, `SELECT i, 'change', printf('refs/heads/base%04d', i), 'worker', 'agent', '${state}', '${sha("a")}', 1, ${now}, ${now}, 'refs/heads/f' FROM c`)}`,
  );
};

describe("caps a decision reads past", () => {
  it("every protected pattern's rule reaches can(), and a list past MAX_RULES is refused where it's written", async () => {
    const { owner, full, stub } = await repoOf("dc-prot");
    // A repository that already holds MAX_RULES + 1 patterns (from before the write refused
    // them): the last one locked. Its rule is read by key, not cut at MAX_RULES.
    const pats = Array.from(
      { length: MAX_RULES + 1 },
      (_, i) => `refs/heads/p${String(i).padStart(4, "0")}`,
    );
    const last = pats.at(-1)!;
    await runInDurableObject(stub, (_r, s) => {
      s.storage.sql.exec(
        "UPDATE access_meta SET protected = ?",
        JSON.stringify(pats),
      );
      s.storage.sql.exec(
        "INSERT INTO protection (pattern, rule, updated_by, updated_at) VALUES (?, ?, 'x', 1)",
        last,
        JSON.stringify({ lock: true }),
      );
    });
    const p = await stub.policy(owner.login);
    expect(p?.protection).toHaveLength(MAX_RULES + 1);
    expect(p?.protection?.at(-1)).toMatchObject({ pattern: last, lock: true });

    // Written: PUT /protected and a new repository refuse more than MAX_RULES.
    const put = await call(
      "PUT",
      `/api/repos/${encodeURIComponent(full)}/protected`,
      { patterns: pats },
      owner.auth,
    );
    expect(put.status).toBe(422);
    const made = await call(
      "POST",
      "/api/repos",
      { owner: "dc-prot", name: "more", protected: pats },
      owner.auth,
    );
    expect(made.status).toBe(422);
    // At the cap, and unprotecting: fine; rules of dropped patterns go (by key, every one).
    expect(
      (
        await call(
          "PUT",
          `/api/repos/${encodeURIComponent(full)}/protected`,
          { patterns: pats.slice(0, MAX_RULES) },
          owner.auth,
        )
      ).status,
    ).toBe(200);
    await runInDurableObject(stub, (_r, s) => {
      expect(
        s.storage.sql
          .exec("SELECT pattern FROM protection WHERE pattern = ?", last)
          .toArray(),
      ).toEqual([]);
    });
  });

  it("a new reviewer past MAX_REVIEWERS is refused; one who already reviewed may again", async () => {
    const { owner, full, stub } = await repoOf("dc-rev");
    await runInDurableObject(stub, (_r, s) => {
      const sql = s.storage.sql;
      pulls(sql, 1, "open");
      sql.exec(
        `INSERT INTO verdicts (review, by, by_kind, verdict, body, revision, at, state) ${upTo(MAX_REVIEWERS - 1, "SELECT 1, printf('r%03d', i), 'user', 'reject', '', 1, 1, 'CHANGES_REQUESTED' FROM c")}`,
      );
    });
    const review = (event: string) =>
      call(
        "POST",
        `/api/v3/repos/${full}/pulls/1/reviews`,
        { event, body: "looked" },
        owner.auth,
      );
    // The MAX_REVIEWERS-th: allowed.
    const first = await review("APPROVE");
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    // The next one: refused.
    const other = await user("dc-rev-other");
    await runInDurableObject(stub, (_r, s) => {
      s.storage.sql.exec(
        "INSERT INTO collaborators (login_lc, login, type, role, refs) VALUES (?, ?, 'User', 'write', NULL)",
        other.login,
        other.login,
      );
    });
    const refused = await call<{ message: string }>(
      "POST",
      `/api/v3/repos/${full}/pulls/1/reviews`,
      { event: "REQUEST_CHANGES", body: "no" },
      other.auth,
    );
    expect(refused.status).toBe(422);
    expect(refused.json.message).toContain(`at most ${MAX_REVIEWERS}`);
    // A comment isn't a verdict: still fine. And the owner, a reviewer already, changes theirs.
    expect(
      (
        await call(
          "POST",
          `/api/v3/repos/${full}/pulls/1/reviews`,
          { event: "COMMENT", body: "a note" },
          other.auth,
        )
      ).status,
    ).toBe(200);
    const again = await review("REQUEST_CHANGES");
    expect(again.status, JSON.stringify(again.json)).toBe(200);
  });

  it("reopening a pull request past MAX_TRACKING from one branch is refused, so a push moves every one", async () => {
    const { owner, full, stub } = await repoOf("dc-track");
    await runInDurableObject(stub, (_r, s) => {
      const sql = s.storage.sql;
      pulls(sql, MAX_TRACKING + 1, "open");
      sql.exec(
        "UPDATE issues SET state = 'closed' WHERE number = ?",
        MAX_TRACKING + 1,
      );
      sql.exec(
        "UPDATE reviews SET state = 'closed' WHERE id = ?",
        MAX_TRACKING + 1,
      );
    });
    const reopen = await call<{ message: string }>(
      "PATCH",
      `/api/v3/repos/${full}/issues/${MAX_TRACKING + 1}`,
      { state: "open" },
      owner.auth,
    );
    expect(reopen.status).toBe(422);
    expect(reopen.json.message).toContain(`at most ${MAX_TRACKING}`);
    // One closed: room for it.
    await call(
      "PATCH",
      `/api/v3/repos/${full}/issues/1`,
      { state: "closed" },
      owner.auth,
    );
    expect(
      (
        await call(
          "PATCH",
          `/api/v3/repos/${full}/issues/${MAX_TRACKING + 1}`,
          { state: "open" },
          owner.auth,
        )
      ).status,
    ).toBe(200);
  });

  it("removing a reviewer takes back every review decision they hold on it, not the first 10", async () => {
    const { owner, full, stub } = await repoOf("dc-hold");
    await runInDurableObject(stub, (_r, s) => {
      const sql = s.storage.sql;
      pulls(sql, 1, "open");
      sql.exec(
        "INSERT INTO pull_reviewers (pull, login, kind) VALUES (1, 'holder', 'user')",
      );
      sql.exec(
        `INSERT INTO decisions (kind, subject, asked_by_id, asked_by_login, asked_of_id, asked_of_login, holder_id, holder_login, created_at, updated_at) ${upTo(12, "SELECT 'review', 1, 1, 'worker', 2, 'holder', 2, 'holder', 1, 1 FROM c")}`,
      );
    });
    const r = await call(
      "DELETE",
      `/api/v3/repos/${full}/pulls/1/requested_reviewers`,
      { reviewers: ["holder"] },
      owner.auth,
    );
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    await runInDurableObject(stub, (_r, s) => {
      expect(
        s.storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM decisions WHERE state = 'open'",
          )
          .one().n,
      ).toBe(0);
    });
  });

  it("a pull request holds at most MAX_REVIEW_REQUESTS review requests: refused past it, all of them read", async () => {
    const { owner, full, stub } = await repoOf("dc-rr");
    await runInDurableObject(stub, (_r, s) => {
      const sql = s.storage.sql;
      pulls(sql, 1, "open");
      for (let i = 0; i < MAX_REVIEW_REQUESTS; i++)
        sql.exec(
          "INSERT INTO pull_reviewers (pull, login, kind) VALUES (1, ?, 'user')",
          `r${String(i).padStart(3, "0")}`,
        );
    });
    const path = `/api/v3/repos/${full}/pulls/1/requested_reviewers`;
    const ask = () =>
      call<{ message: string }>(
        "POST",
        path,
        { reviewers: [owner.login] },
        owner.auth,
      );
    const refused = await ask();
    expect(refused.status).toBe(422);
    expect(refused.json.message).toContain(
      `at most ${MAX_REVIEW_REQUESTS} requested reviewers`,
    );
    const listed = await call<{ users: { login: string }[] }>(
      "GET",
      path,
      undefined,
      owner.auth,
    );
    expect(listed.json.users).toHaveLength(MAX_REVIEW_REQUESTS);
    // One removed: room for the one refused.
    expect(
      (await call("DELETE", path, { reviewers: ["r000"] }, owner.auth)).status,
    ).toBe(200);
    expect((await ask()).status).toBe(201);
    const after = await call<{ users: { login: string }[] }>(
      "GET",
      path,
      undefined,
      owner.auth,
    );
    expect(after.json.users).toHaveLength(MAX_REVIEW_REQUESTS);
    expect(after.json.users.map((u) => u.login)).toContain(owner.login);
  });
});
