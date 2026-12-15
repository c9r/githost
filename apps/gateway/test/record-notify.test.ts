// What the record pass tells people about issue files (src/repo/record-notify.ts; docs/api/record.md
// "Notifications from issue files"): diffs folded in by applyIssues, the outbox read back.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import {
  applyIssues,
  commentFileId,
  type Front,
  noteCommitted,
  type RawIssueFile,
} from "../src/repo/record";

const who = (a: { name: string; email: string }) => ({
  login: null,
  name: a.name,
  email: a.email,
  kind: "unknown" as const,
  owner: null,
});

const issue = (
  path: string,
  front: Front,
  body = "",
  sha = "c1",
): RawIssueFile => ({
  path,
  project: "",
  kind: "issue",
  title: path,
  front,
  body,
  body_truncated: false,
  added_by: {
    sha,
    subject: "",
    at: 1,
    author: { name: "x", email: "x@example.com" },
  },
});

type Told = {
  type: string;
  action: string | null;
  actor: { login: string };
  payload: Record<string, unknown>;
  notify: {
    subject: { type: string; path?: string; url?: string };
    participants: {
      login: string;
      reason: string;
      state?: { now: Record<string, string>; was: Record<string, string> };
      reach?: "now" | "send";
    }[];
    state?: { now: Record<string, string>; was: Record<string, string> };
  } | null;
};

describe("the record pass's notifications", () => {
  it("tells assignees, confirmers and the top of a column; sums the push", async () => {
    const stub = await constructed(
      repoStub(env, `record-notify-${Date.now()}`),
    );
    await stub.state(); // schema
    await runInDurableObject(stub, (_: Repo, s) => {
      const sql = s.storage.sql;
      sql.exec(
        "INSERT OR REPLACE INTO record_summary (id, githost, config_tree, config, body, tips, gen, computed_at) VALUES (1, 1, NULL, ?, '{}', '[]', 0, 0)",
        JSON.stringify({ keys: { issues: "issues/" }, warnings: [] }),
      );
      sql.exec(
        "INSERT OR REPLACE INTO record_projects (path, parent, last_at, body, doc) VALUES ('', NULL, 0, '{}', NULL)",
      );
      // The index was last built from c0 (a rebuild): the diffs start there.
      sql.exec("INSERT OR REPLACE INTO meta VALUES ('issues_from', 'c0')");
      let tip = 0;
      // One push by `agent`, then the pass's diff of `files`; the events it appended.
      const push = (
        agent: string,
        files: RawIssueFile[],
        notes?: { count: number; paths: string[]; truncated: boolean },
      ): Told[] => {
        const [old, now] = [`c${tip}`, `c${++tip}`];
        sql.exec(
          "INSERT INTO ref_log (agent, ref, old, new, at) VALUES (?, 'refs/heads/main', ?, ?, 0)",
          agent,
          old,
          now,
        );
        sql.exec(
          "INSERT OR IGNORE INTO commit_pushes (oid, agent, seq, at) VALUES (?, ?, 1, 0)",
          now,
          agent,
        );
        const seen = sql
          .exec<{ n: number | null }>("SELECT MAX(seq) AS n FROM repo_events")
          .one().n;
        applyIssues(
          sql,
          {},
          {
            mode: "diff",
            sig: "s",
            built_from: now,
            sources: {},
            at: 1,
            files,
            ...(notes !== undefined ? { notes } : {}),
          },
          who,
        );
        return sql
          .exec<{
            type: string;
            action: string | null;
            actor: string;
            payload: string;
            notify: string | null;
          }>(
            "SELECT type, action, actor, payload, notify FROM repo_events WHERE seq > ? ORDER BY seq",
            seen ?? 0,
          )
          .toArray()
          .map((r) => ({
            type: r.type,
            action: r.action,
            actor: JSON.parse(r.actor) as { login: string },
            payload: JSON.parse(r.payload) as Record<string, unknown>,
            notify:
              r.notify === null
                ? null
                : (JSON.parse(r.notify) as Told["notify"]),
          }));
      };
      const people = (t: Told | undefined) =>
        t?.notify?.participants.map((p) => [p.login, p.reason, p.state?.now]);

      // ana files two issues: bo assigned to the goal by ana; the goal tops "todo" (rank 1).
      sql.exec(
        "INSERT INTO ref_log (agent, ref, old, new, at) VALUES ('ana', 'refs/heads/main', '0', 'c0', 0)",
      );
      let out = push("ana", [
        issue(
          "issues/goal.md",
          { state: "todo", rank: "1", assignees: ["bo"] },
          "",
          "c1",
        ),
        issue(
          "issues/next.md",
          { state: "todo", rank: "2", assignees: ["cy"] },
          "",
          "c1",
        ),
      ]);
      const goal = out.find((e) => e.notify?.subject.path === "issues/goal.md");
      // An issue file is an issue: its subject opens the issue page, by its number.
      expect(
        goal?.notify?.subject.url,
        "an issue file opens as its issue",
      ).toMatch(/\/issues\/\d+$/);
      expect(
        [
          goal?.type,
          goal?.action,
          goal?.actor.login,
          goal?.notify?.subject.type,
          people(goal),
        ],
        "a new issue: its assignee told, reason assign",
      ).toEqual([
        "githost.issue_file",
        "opened",
        "ana",
        "File",
        [["bo", "assign", { assigned: "1" }]],
      ]);
      expect(
        out.find((e) => e.type === "githost.record")?.payload,
        "the push in sum",
      ).toEqual({
        issues: { opened: 2, moved: 0, closed: 0, assigned: 2, commented: 0 },
        decisions: { asked: 0, answered: 0 },
        notes: 0,
        paths: ["issues/goal.md", "issues/next.md"],
      });

      // bo closes the goal: ana (who assigned bo) confirms; next.md now tops "todo", so cy is next.
      out = push(
        "bo",
        [
          issue("issues/goal.md", {
            state: "done",
            rank: "1",
            assignees: ["bo"],
          }),
        ],
        {
          count: 3,
          paths: ["docs/a.md", "docs/b.md", "docs/c.md"],
          truncated: false,
        },
      );
      expect(
        people(
          out.find(
            (e) =>
              e.notify?.subject.path === "issues/goal.md" &&
              e.action === "changed",
          ),
        ),
        "closed: the confirmer, never the assignee",
      ).toEqual([["ana", "goal_closed", { state: "closed" }]]);
      expect(
        people(out.find((e) => e.action === "next")),
        "the new top's assignee",
      ).toEqual([["cy", "next", { top: "1" }]]);
      expect(
        out.find((e) => e.type === "githost.record")?.payload,
        "closed, and the notes",
      ).toEqual({
        issues: { opened: 0, moved: 0, closed: 1, assigned: 0, commented: 0 },
        decisions: { asked: 0, answered: 0 },
        notes: 3,
        paths: ["issues/goal.md", "docs/a.md", "docs/b.md", "docs/c.md"],
      });

      // cy edits its own issue, then closes it: an assignee who filed nothing confirms nothing;
      // the filer (ana) does.
      out = push("cy", [
        issue(
          "issues/next.md",
          { state: "todo", rank: "2", assignees: ["cy"] },
          "Now with a plan.",
        ),
      ]);
      expect(
        [
          people(out[0]),
          out[0]?.notify?.state?.now.body === out[0]?.notify?.state?.was.body,
        ],
        "an edit: the assignee told, the body digest moved",
      ).toEqual([[["cy", "assign", undefined]], false]);
      out = push("cy", [
        issue(
          "issues/next.md",
          { state: "done", rank: "2", assignees: ["cy"] },
          "Now with a plan.",
        ),
      ]);
      expect(
        people(out.find((e) => e.notify?.subject.path === "issues/next.md")),
        "a self-assigned close: the filer confirms",
      ).toEqual([["ana", "goal_closed", { state: "closed" }]]);

      // Nothing that concerns anyone: no event, and no tallies.
      out = push("cy", [
        issue(
          "issues/next.md",
          { state: "done", rank: "2", assignees: ["cy"], labels: ["x"] },
          "Now with a plan.",
        ),
      ]);
      expect(out, "a label alone tells no one").toEqual([]);

      // githost's own commit (an API write) is in the index at once; the diff that reads it later
      // still tells: eve assigned by dee, and a comment for bo.
      noteCommitted(sql, {
        sha: `c${tip + 1}`,
        at: 2,
        author: {
          login: "dee",
          name: "dee",
          email: "dee@githost",
          kind: "agent",
          owner: null,
        },
        branch: null,
        files: [
          {
            path: "issues/goal.md",
            text: '---\nstate: todo\nrank: "1"\nassignees: [bo, eve]\n---\n# issues/goal.md\n',
          },
          { path: "issues/goal/2026-12-13-dee.md", text: "Reopened.\n" },
        ],
      });
      out = push("dee", [
        issue(
          "issues/goal.md",
          { state: "todo", rank: "1", assignees: ["bo", "eve"] },
          "# issues/goal.md\n",
        ),
        {
          path: "issues/goal/2026-12-13-dee.md",
          project: "",
          kind: "comment",
          issue: "issues/goal.md",
          title: "",
          front: {},
          body: "Reopened.\n",
          body_truncated: false,
          added_by: null,
        },
      ]);
      const noted = out.find(
        (e) => e.notify?.subject.path === "issues/goal.md",
      );
      expect(
        [noted?.actor.login, people(noted), noted?.notify?.state?.now.comments],
        "noted, then diffed: told as any push",
      ).toEqual([
        "dee",
        [
          ["eve", "assign", { assigned: "1" }],
          ["bo", "comment", undefined],
          ["ana", "state_change", { state: "open" }],
          // eve's confirmer is dee, who assigned eve; the actor's own change is dropped downstream.
          ["dee", "state_change", { state: "open" }],
        ],
        "1",
      ]);

      // Decision files: ana asks bo; rewords it; bo leaves feedback; bo decides.
      const commit = (sha: string, name = "x") => ({
        sha,
        subject: "",
        at: 1,
        author: { name, email: `${name}@example.com` },
      });
      const decision = (
        front: Front,
        body: string,
        extra: Partial<Extract<RawIssueFile, { kind: "decision" }>> = {},
      ): RawIssueFile => ({
        path: "decisions/cache.md",
        project: "",
        kind: "decision",
        title: "Cache the tiles?",
        front,
        oid: `o-${body.length}`,
        body,
        body_truncated: false,
        decided_by: null,
        known: true,
        ...extra,
      });
      const about = (es: Told[]) =>
        es.find((e) => e.notify?.subject.path === "decisions/cache.md");
      out = push("ana", [
        decision({ for: ["bo"] }, "Cache?\n", {
          asked_by: commit(`c${tip + 1}`),
        }),
      ]);
      // A decision file has no number: it opens as the file.
      expect(about(out)?.notify?.subject.url).toContain(
        "/blob?path=decisions%2Fcache.md",
      );
      expect(people(about(out)), "asked: bo, reason decision").toEqual([
        ["bo", "decision", { asked: "1" }],
      ]);
      out = push("ana", [decision({ for: ["bo"] }, "Cache the tiles?\n")]);
      expect(
        [people(about(out)), about(out)?.notify?.state?.now.body !== undefined],
        "reworded: bo again, on the text",
      ).toEqual([[["bo", "decision", undefined]], true]);
      out = push("bo", [
        decision(
          { for: ["bo"] },
          "Cache the tiles?\n\n## Feedback\n\nWhich ones?\n",
          { feedback_added: true, feedback_by: commit(`c${tip + 1}`, "bo") },
        ),
      ]);
      expect(
        people(about(out)),
        "feedback: its asker, ana (bo, the actor, drops downstream)",
      ).toEqual([
        ["bo", "decision", undefined],
        ["ana", "comment", { feedback: `c${tip}` }],
      ]);
      out = push("bo", [
        decision(
          { for: ["bo"], decided: "yes" },
          "Cache the tiles?\n\n## Feedback\n\nWhich ones?\n",
        ),
      ]);
      expect(people(about(out)), "decided: the asker hears it").toEqual([
        ["bo", "decision", { asked: "0" }],
        ["ana", "state_change", { state: "decided" }],
      ]);

      // Past the old cap of 50: a push of 120 new issues tells every assignee.
      const many = Array.from({ length: 120 }, (_, i) =>
        issue(`issues/many-${String(i).padStart(3, "0")}.md`, {
          state: "todo",
          assignees: [`p${i}`],
        }),
      );
      out = push("ana", many);
      expect(
        out
          .filter(
            (e) =>
              e.type === "githost.issue_file" &&
              e.notify?.subject.path?.startsWith("issues/many-") === true,
          )
          .map((e) => e.notify?.participants[0]?.login),
        "every new issue's assignee told",
      ).toEqual(many.map((_, i) => `p${i}`));
    });
  });

  it("tells whom an issue file's body or comments newly mention, as a database issue does", async () => {
    const stub = await constructed(
      repoStub(env, `record-mentions-${Date.now()}`),
    );
    await stub.state(); // schema
    await runInDurableObject(stub, (_: Repo, s) => {
      const sql = s.storage.sql;
      sql.exec(
        "INSERT OR REPLACE INTO record_summary (id, githost, config_tree, config, body, tips, gen, computed_at) VALUES (1, 1, NULL, ?, '{}', '[]', 0, 0)",
        JSON.stringify({ keys: { issues: "issues/" }, warnings: [] }),
      );
      sql.exec(
        "INSERT OR REPLACE INTO record_projects (path, parent, last_at, body, doc) VALUES ('', NULL, 0, '{}', NULL)",
      );
      sql.exec("INSERT OR REPLACE INTO meta VALUES ('issues_from', 'c0')");
      let tip = 0;
      const push = (files: RawIssueFile[]): Told["notify"] => {
        const [old, now] = [`c${tip}`, `c${++tip}`];
        sql.exec(
          "INSERT INTO ref_log (agent, ref, old, new, at) VALUES ('ana', 'refs/heads/main', ?, ?, 0)",
          old,
          now,
        );
        const seen = sql
          .exec<{ n: number | null }>("SELECT MAX(seq) AS n FROM repo_events")
          .one().n;
        applyIssues(
          sql,
          {},
          {
            mode: "diff",
            sig: "s",
            built_from: now,
            sources: {},
            at: 1,
            files,
          },
          who,
        );
        const row = sql
          .exec<{ notify: string | null }>(
            "SELECT notify FROM repo_events WHERE seq > ? AND type = 'githost.issue_file' ORDER BY seq",
            seen ?? 0,
          )
          .toArray()[0];
        return row?.notify === null || row?.notify === undefined
          ? null
          : (JSON.parse(row.notify) as Told["notify"]);
      };
      const people = (n: Told["notify"]) =>
        n?.participants.map((p) => [p.login, p.reason]);
      const path = "issues/mentions.md";

      // Opened: bo assigned (and mentioned: assign wins), kin and a team mentioned; ana's own push.
      expect(
        people(
          push([
            issue(
              path,
              { state: "todo", assignees: ["bo"] },
              "For @kin, @bo and @acme/devs; not `@code` or me@example.com.\n",
            ),
          ]),
        ),
        "opened: each mention",
      ).toEqual([
        ["bo", "assign"],
        ["kin", "mention"],
        ["acme/devs", "team_mention"],
      ]);
      // Edited: only the login it didn't name before.
      expect(
        people(
          push([
            issue(
              path,
              { state: "todo", assignees: ["bo"] },
              "For @KIN, @bo, @zed and @acme/devs.\n",
            ),
          ]),
        ),
        "edited: the new mention alone, beside the assignee's",
      ).toEqual([
        ["bo", "assign"],
        ["zed", "mention"],
      ]);
      // A comment file: whom it names, though the body named them already.
      expect(
        people(
          push([
            {
              path: "issues/mentions/2026-12-14-ana.md",
              project: "",
              kind: "comment",
              issue: path,
              title: "",
              front: {},
              body: "@kin, and @yo?\n",
              body_truncated: false,
              added_by: null,
            },
          ]),
        ),
        "a comment's mentions",
      ).toEqual([
        ["bo", "comment"],
        ["kin", "mention"],
        ["yo", "mention"],
      ]);
      // A comment written through githost keeps its judged reach with its id (issues/reach.ts): each
      // mention it chose for carries the choice to notify; one it didn't carries none.
      const reached = "issues/mentions/2026-12-14-ana-2.md";
      commentFileId(sql, reached, { kin: "now", yo: "send" });
      const comment = (body: string): RawIssueFile => ({
        path: reached,
        project: "",
        kind: "comment",
        issue: path,
        title: "",
        front: {},
        body,
        body_truncated: false,
        added_by: null,
      });
      const reachOf = (n: Told["notify"]) =>
        n?.participants.map((p) => [p.login, p.reason, p.reach]);
      expect(
        reachOf(push([comment("@kin, @yo and @zed: look.\n")])),
        "a new comment's reach",
      ).toEqual([
        ["bo", "comment", undefined],
        ["kin", "mention", "now"],
        ["yo", "mention", "send"],
        ["zed", "mention", undefined],
      ]);
      // An edited comment file tells no one, so its reach is never said again: edits never wake.
      expect(
        push([comment("@kin, @yo, @zed and @kin2: look.\n")]),
        "an edited comment",
      ).toBeNull();
    });
  });
});
