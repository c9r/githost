// githost's Claude Code plugin against this githost (plugins/githost/test/live.ts): an issue
// assigned to an agent reaches its session as one labeled message through take_delivery, is
// acknowledged, and nothing is left to take; and a session a runner started gives the plugin its
// goal, titled, through the `session` tool. The plugin's own tests run the rest against a stub
// (gate suite `plugin`); this holds the stub's wire to the real one.
import assert from "node:assert/strict";
import {
  Courier,
  goalSection,
  port,
} from "../../plugins/githost/hooks/register.ts";
import { live, session } from "../../plugins/githost/test/live.ts";
import type { Helpers } from "./types.ts";

type Session = {
  id: string;
  started_at: string;
  started_by: string;
  goal: { repo: string; number: number; title: string; url: string };
  goal_set_at: string;
  goal_set_by: string;
  goal_version?: number;
  message: string;
};

export async function run(t: Helpers): Promise<void> {
  const { check, ok, bearer, R } = t;
  await check(
    "plugin: an assigned issue reaches the agent's session once, labeled, through take_delivery",
    async () => {
      await live(t.BASE, t.TOKEN);
    },
  );

  await check(
    "plugin: a session a runner started gives the plugin its goal, titled, and its starter's words",
    async () => {
      // maya, her agent, a repository with an issue for its goal, and her runner.
      const maya = await ok<{ name: string; token: string }>(
        "POST",
        "/api/users",
        {
          body: { login: `pl-maya-${R}` },
        },
      );
      const scribe = `pl-scribe-${R}`;
      await ok("POST", "/api/v3/user/agents", {
        auth: bearer(maya),
        body: { login: scribe },
      });
      const name = `pl-${R}`;
      const repo = `acceptance/${name}`;
      await ok("POST", "/api/repos", {
        body: { name, writers: [maya.name, scribe], readers: [] },
      });
      const issue = await ok<{ number: number }>(
        "POST",
        `/api/v3/repos/${repo}/issues`,
        {
          auth: bearer(maya),
          body: { title: "Index the field notes" },
        },
      );
      const runner = await ok<{ id: string }>("POST", "/api/v3/user/runners", {
        auth: bearer(maya),
        body: { name: `pl-${R}`, capacity: 1 },
      });
      // The agent's own token, narrowed as a program narrows its workers'.
      const minted = await ok<{ token: string }>(
        "POST",
        `/api/v3/users/${scribe}/tokens`,
        {
          auth: bearer(maya),
          body: {
            name: "pl",
            permissions: {
              contents: "write",
              issues: "write",
              metadata: "read",
            },
            repositories: [repo],
            expires_at: null,
          },
        },
      );
      const s = await session(t.BASE, minted.token);
      try {
        const none = await s.client.callTool({
          name: "session",
          arguments: {},
        });
        assert.deepEqual(
          none.structuredContent,
          { session: null },
          "no session yet",
        );

        const started = await ok<{ id: string }>(
          "POST",
          `/api/v3/users/${scribe}/sessions`,
          {
            auth: bearer(maya),
            body: {
              runner: runner.id,
              goal: { repo, number: issue.number },
              message: "Start with the index.",
            },
          },
        );
        const read = await s.client.callTool({
          name: "session",
          arguments: {},
        });
        const got = (read.structuredContent as { session: Session }).session;
        assert.equal(got.id, started.id, "the live session");
        assert.deepEqual(
          [got.goal.repo, got.goal.number, got.goal.title, got.started_by],
          [repo, issue.number, "Index the field notes", maya.name],
        );
        assert.match(
          got.goal.url,
          new RegExp(`/${repo}/issues/${issue.number}$`),
        );
        assert.equal(got.goal_set_at, got.started_at, "set when it started");
        assert.equal(got.message, "Start with the index.");

        // The plugin keeps the goal in context, and says nothing: the runner's first prompt did.
        const c = new Courier(port(s.host));
        assert.equal(await c.begin(), true);
        assert.equal(s.transcript.length, 0, "nothing said");
        assert.match(
          goalSection(c.session) ?? "",
          /your goal is acceptance\/pl-.+#\d+ "Index the field notes", set by pl-maya-/,
        );

        // maya gives the session a new goal: the plugin, as it wakes, says it once, first. Where
        // githost doesn't count goals, only goal_set_at (whole seconds) tells a change: a second on.
        if (got.goal_version === undefined)
          await new Promise((r) => setTimeout(r, 1100));
        const next = await ok<{ number: number }>(
          "POST",
          `/api/v3/repos/${repo}/issues`,
          { auth: bearer(maya), body: { title: "Write the summary" } },
        );
        await ok("PATCH", `/api/v3/users/${scribe}/sessions/${started.id}`, {
          auth: bearer(maya),
          body: {
            goal: { repo, number: next.number },
            message: "The index can wait.",
          },
        });
        const woken = new Courier(port(s.host));
        assert.equal(await woken.begin(), true);
        assert.equal(s.transcript.length, 1, "the new goal, once");
        assert.match(
          s.transcript[0] ?? "",
          new RegExp(
            `githost goal ${started.id}[@#]\\S+: your goal is now ${repo}#${next.number} "Write the summary", set by ${maya.name}\\. Read: \\S+/issues/${next.number}\\nFrom ${maya.name}:\\n> The index can wait\\.`,
          ),
        );
        assert.equal(await new Courier(port(s.host)).begin(), true);
        assert.equal(s.transcript.length, 1, "a restart doesn't say it again");

        // Cleared: said once, by whom.
        if (got.goal_version === undefined)
          await new Promise((r) => setTimeout(r, 1100));
        await ok("PATCH", `/api/v3/users/${scribe}/sessions/${started.id}`, {
          auth: bearer(maya),
          body: { goal: null },
        });
        assert.equal(await new Courier(port(s.host)).begin(), true);
        assert.equal(s.transcript.length, 2);
        assert.match(
          s.transcript[1] ?? "",
          new RegExp(`your session's goal was cleared by ${maya.name}$`),
        );
      } finally {
        await s.client.close();
      }
    },
  );
}
