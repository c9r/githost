// Who assigned each assignee (src/repo/record.ts assignedBy; docs/api/record.md "Assigned by"),
// recorded as the index sees the assignee appear: a new file's adding commit's pusher; else the one
// agent that pushed between the index's last tip and this one; else unknown (null). A login
// already assigned keeps its pusher, a rebuild knows no new one, and githost's own commit records
// its caller.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import {
  applyIssues,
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

const file = (front: Front, sha: string): RawIssueFile => ({
  path: "issues/a.md",
  project: "",
  kind: "issue",
  title: "A",
  front,
  body: "",
  body_truncated: false,
  added_by: {
    sha,
    subject: "",
    at: 1,
    author: { name: "x", email: "x@example.com" },
  },
});

describe("assigned by", () => {
  it("is the pusher that added each assignee, or unknown", async () => {
    const stub = await constructed(repoStub(env, `assigned-by-${Date.now()}`));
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
      const pushed = (agent: string, old: string, tip: string) =>
        sql.exec(
          "INSERT INTO ref_log (agent, ref, old, new, at) VALUES (?, 'refs/heads/main', ?, ?, 0)",
          agent,
          old,
          tip,
        );
      const diff = (tip: string, f: RawIssueFile) =>
        applyIssues(
          sql,
          {},
          {
            mode: "diff",
            sig: "s",
            built_from: tip,
            sources: {},
            at: 1,
            files: [f],
          },
          who,
        );
      const by = () =>
        JSON.parse(
          sql
            .exec<{ assigned_by: string | null }>(
              "SELECT assigned_by FROM record_issues WHERE path = 'issues/a.md'",
            )
            .one().assigned_by ?? "null",
        ) as unknown;

      // A new file: its adding commit's pusher, whatever the log says.
      pushed("ana", "0", "c1");
      sql.exec(
        "INSERT INTO commit_pushes (oid, agent, seq, at) VALUES ('c1', 'ana', 1, 0)",
      );
      diff("c1", file({ assignees: ["@Bo"] }, "c1"));
      expect(by(), "a new file's assignee").toEqual({ bo: "ana" });

      // One agent pushed since the index's last tip: that agent added the new login.
      pushed("cy", "c1", "c2");
      diff("c2", file({ assignees: ["bo", "cy"] }, "c1"));
      expect(by(), "one pusher between two tips").toEqual({
        bo: "ana",
        cy: "cy",
      });

      // Two agents pushed between the index's tips: unknown, never guessed.
      pushed("ana", "c2", "c3");
      pushed("cy", "c3", "c4");
      diff("c4", file({ assignees: ["bo", "cy", "dee"] }, "c1"));
      expect(by(), "two pushers between two tips").toEqual({
        bo: "ana",
        cy: "cy",
        dee: null,
      });

      // Unassigned, then assigned again: by whoever assigned it again.
      pushed("ana", "c4", "c5");
      diff("c5", file({ assignees: ["cy", "dee"] }, "c1"));
      pushed("eve", "c5", "c6");
      diff("c6", file({ assignees: ["cy", "dee", "bo"] }, "c1"));
      expect(by(), "reassigned").toEqual({ cy: "cy", dee: null, bo: "eve" });

      // githost's own commit: its caller.
      noteCommitted(sql, {
        sha: "c7",
        at: 2,
        author: {
          login: "fay",
          name: "fay",
          email: "fay@githost",
          kind: "agent",
          owner: null,
        },
        branch: null,
        files: [
          {
            path: "issues/a.md",
            text: "---\nassignees: [cy, dee, bo, gus]\n---\n# A\n",
          },
        ],
      });
      expect(by(), "noted: the caller").toEqual({
        cy: "cy",
        dee: null,
        bo: "eve",
        gus: "fay",
      });

      // A rebuild carries over what the index knew; a login it sees first is unknown.
      applyIssues(
        sql,
        {},
        {
          mode: "page",
          next: null,
          truncated: false,
          sig: "s2",
          built_from: "c8",
          sources: {},
          at: 3,
          files: [file({ assignees: ["cy", "gus", "hal"] }, "c1")],
        },
        who,
      );
      expect(by(), "rebuilt").toEqual({ cy: "cy", gus: "fay", hal: null });
    });
  });
});
