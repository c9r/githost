// githost's Claude Code plugin against this githost (plugins/githost/test/live.ts): an issue
// assigned to an agent reaches its session as one labeled message through take_delivery, is
// acknowledged, and nothing is left to take; and a session a runner started gives the plugin its
// goal, titled, through the `session` tool. The plugin's own tests run the rest against a stub
// (gate suite `plugin`); this holds the stub's wire to the real one.
import assert from "node:assert/strict";
import {
  Courier,
  Meter,
  goalSection,
  guideSection,
  port,
  reporter,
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
  role: string | null;
  guide: { role: string; program: string; text: string } | null;
};

export async function run(t: Helpers): Promise<void> {
  const { check, ok, bearer, R } = t;
  await check(
    "plugin: an assigned issue reaches the agent's session once, labeled, through take_delivery",
    async () => {
      await live(t.BASE, t.ACCEPTANCE_TOKEN);
    },
  );

  await check(
    "plugin: a session a runner started gives the plugin its goal, titled, and its starter's words",
    async () => {
      // maya, her agent, a repository with an issue for its goal, and her runner.
      const maya = await t.mk("pl-maya", "user");
      // maya's agent: `maya-…/pl-scribe-…` (scoped agents).
      const scribe = `${maya.name}/pl-scribe-${R}`;
      await ok("POST", "/api/v3/user/agents", {
        auth: bearer(maya),
        body: { name: `pl-scribe-${R}` },
      });
      const name = `pl-${R}`;
      const repo = await t.mkRepo(name, { writers: [maya.name, scribe] });
      const issue = await ok<{ number: number }>(
        "POST",
        `/api/v3/repos/${repo}/issues`,
        {
          auth: bearer(maya),
          body: { title: "Index the field notes" },
        },
      );
      // The program is the goal's repository: a role's file and its AGENTS.md, in one commit.
      await ok("POST", `/api/v3/repos/${repo}/files`, {
        auth: bearer(maya),
        body: {
          branch: "main",
          expect: null,
          message: "Roles",
          edits: [
            {
              path: "roles/scribe.md",
              content: "# Scribe\n\nIndex carefully; cite the page.\n",
            },
            {
              path: "roles/editor.md",
              content: "# Editor\n\nCut what repeats.\n",
            },
            {
              path: "AGENTS.md",
              content: "# Field notes\n\nAmerican English.\n",
            },
          ],
        },
      });
      const runner = await ok<{ id: string; token: string }>(
        "POST",
        "/api/v3/user/runners",
        {
          auth: bearer(maya),
          body: { name: `pl-${R}`, capacity: 1 },
        },
      );
      // The agent's own token, narrowed as a program narrows its workers'.
      const minted = await ok<{ token: string }>(
        "POST",
        `/api/v3/users/${encodeURIComponent(scribe)}/tokens`,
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
          `/api/v3/users/${encodeURIComponent(scribe)}/sessions`,
          {
            auth: bearer(maya),
            body: {
              runner: runner.id,
              goal: { repo, number: issue.number },
              message: "Start with the index.",
              role: "scribe",
            },
          },
        );
        // githost reads the role's guide after the start answers (202 with `pending`), so ask until
        // it has.
        let read = await s.client.callTool({ name: "session", arguments: {} });
        for (
          let i = 0;
          i < 80 &&
          (read.structuredContent as { session: Session }).session.guide ===
            null;
          i++
        ) {
          await new Promise((res) => setTimeout(res, 250));
          read = await s.client.callTool({ name: "session", arguments: {} });
        }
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
        // The guide: the role's file, githost's section, the program's AGENTS.md; its text in
        // the structured content only.
        assert.equal(got.role, "scribe");
        assert.ok(got.guide !== null);
        assert.equal(got.guide.program, repo);
        const guided = got.guide.text;
        assert.ok(guided.includes("Index carefully; cite the page."), guided);
        assert.ok(guided.includes("American English."), guided);
        const said = read.content as { type: string; text: string }[];
        assert.ok(!(said[0]?.text ?? "").includes("Index carefully"));

        // The plugin keeps the goal in context, and says nothing: the runner's first prompt did.
        const c = new Courier(port(s.host));
        assert.equal(await c.begin(), true);
        assert.equal(s.transcript.length, 0, "nothing said");
        assert.match(
          goalSection(c.session) ?? "",
          /your goal is acceptance\/pl-.+#\d+ "Index the field notes", set by pl-maya-/,
        );
        const prompt = guideSection(c.session) ?? "";
        assert.ok(
          prompt.startsWith(
            `githost: your role is scribe, set by ${maya.name}. Its guide, from ${repo} at `,
          ),
          prompt,
        );
        assert.ok(prompt.includes("Index carefully; cite the page."));

        // maya gives the session a new goal: the plugin, as it wakes, says it once, first. Where
        // githost doesn't count goals, only goal_set_at (whole seconds) tells a change: a second on.
        if (got.goal_version === undefined)
          await new Promise((r) => setTimeout(r, 1100));
        const next = await ok<{ number: number }>(
          "POST",
          `/api/v3/repos/${repo}/issues`,
          { auth: bearer(maya), body: { title: "Write the summary" } },
        );
        await ok(
          "PATCH",
          `/api/v3/users/${encodeURIComponent(scribe)}/sessions/${started.id}`,
          {
            auth: bearer(maya),
            body: {
              goal: { repo, number: next.number },
              message: "The index can wait.",
            },
          },
        );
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
        await ok(
          "PATCH",
          `/api/v3/users/${encodeURIComponent(scribe)}/sessions/${started.id}`,
          {
            auth: bearer(maya),
            body: { goal: null },
          },
        );
        assert.equal(await new Courier(port(s.host)).begin(), true);
        assert.equal(s.transcript.length, 2);
        assert.match(
          s.transcript[1] ?? "",
          new RegExp(`your session's goal was cleared by ${maya.name}$`),
        );

        // A new role: said once as the session wakes, its guide in the system prompt.
        await ok(
          "PATCH",
          `/api/v3/users/${encodeURIComponent(scribe)}/sessions/${started.id}`,
          {
            auth: bearer(maya),
            body: { role: "editor" },
          },
        );
        // Read after it answers (202 with `pending`): wait for the new guide before the wake.
        for (let i = 0; i < 80; i++) {
          const r = await s.client.callTool({ name: "session", arguments: {} });
          if (
            (r.structuredContent as { session: Session }).session.guide
              ?.role === "editor"
          )
            break;
          await new Promise((res) => setTimeout(res, 250));
        }
        const recast = new Courier(port(s.host));
        assert.equal(await recast.begin(), true);
        assert.equal(s.transcript.length, 3, "the role, once");
        assert.match(
          s.transcript[2] ?? "",
          new RegExp(
            `githost role ${started.id}@\\S+:editor: your role is now editor, set by ${maya.name}\\. Its guide, from ${repo} at [0-9a-f]{12}, is in your system prompt`,
          ),
        );
        assert.ok(
          (guideSection(recast.session) ?? "").includes("Cut what repeats."),
        );
        assert.equal(await new Courier(port(s.host)).begin(), true);
        assert.equal(s.transcript.length, 3, "a restart doesn't say it again");
        // Recast again at once, well within the same second: said again all the same.
        await ok(
          "PATCH",
          `/api/v3/users/${encodeURIComponent(scribe)}/sessions/${started.id}`,
          {
            auth: bearer(maya),
            body: { role: "editor" },
          },
        );
        // Its guide is read after the PATCH answers: wake until the recast has been said.
        for (let i = 0; i < 40 && s.transcript.length < 4; i++) {
          assert.equal(await new Courier(port(s.host)).begin(), true);
          if (s.transcript.length < 4)
            await new Promise((res) => setTimeout(res, 250));
        }
        assert.equal(
          s.transcript.length,
          4,
          "a recast in the same second, said",
        );
        assert.notEqual(s.transcript[3], s.transcript[2]);

        // Metering, as a runner's session does it: the runner takes the start, and the session's
        // own token (all a runner session's MCP connection holds) reports what each turn used.
        const job = await ok<{ job: { id: string } }>(
          "POST",
          "/api/runner/jobs/take",
          { auth: bearer(runner), body: { wait: 0 } },
        );
        await ok("POST", `/api/runner/jobs/${job.job.id}/ack`, {
          auth: bearer(runner),
          body: { ok: true },
        });
        const minted2 = await ok<{ token: string }>(
          "POST",
          `/api/runner/sessions/${started.id}/token`,
          { auth: bearer(runner) },
        );
        const own = await session(t.BASE, minted2.token);
        const report = reporter(own.host);
        const sends: Parameters<typeof report>[1][] = [];
        const meter = new Meter(
          async (session, turns) => {
            sends.push(turns);
            await report(session, turns);
          },
          () => started.id,
        );
        await meter.started();
        meter.add(
          {
            model: "claude-opus-5-5",
            input_tokens: 1000,
            output_tokens: 50,
            cache_read_input_tokens: 5000,
            cache_creation_input_tokens: 300,
          },
          undefined,
        );
        await meter.completed();
        assert.equal(
          meter.waiting.length,
          0,
          `every turn reported: ${await report(started.id, [
            ...meter.waiting,
          ]).then(
            () => "",
            (e: unknown) => String(e),
          )}`,
        );
        await report(started.id, sends.flat()); // a resumed plugin sending them again
        const listed = await ok<{
          sessions: {
            id: string;
            reported_usage: {
              activity: string;
              models: {
                model: string;
                uncached_input_tokens: number;
                cached_input_tokens: number;
              }[];
            } | null;
          }[];
        }>("GET", `/api/v3/users/${encodeURIComponent(scribe)}/sessions`, {
          auth: bearer(maya),
        });
        const mine = listed.sessions.find((x) => x.id === started.id);
        assert.ok(mine !== undefined);
        const opus = mine.reported_usage?.models.find(
          (m) => m.model === "claude-opus-5-5",
        );
        assert.equal(mine.reported_usage?.activity, "idle");
        assert.deepEqual(
          [opus?.uncached_input_tokens, opus?.cached_input_tokens],
          [1300, 5000],
          "counted once",
        );
        await own.client.close();
      } finally {
        await s.client.close();
      }
    },
  );

  await check(
    "plugin: a message sent with MCP send reaches the recipient's session whole, labeled as its sender's",
    async () => {
      // A person, two of her agents (one root), an outsider, and a login nobody has.
      const ada = await t.mk("pl-ada", "user");
      // Her agents' logins are `ada…/name` (scoped agents); the first token comes with each.
      const agent = async (bare: string, grant?: unknown) => {
        const made = await ok<{ login?: string; token: string }>(
          "POST",
          "/api/v3/user/agents",
          {
            auth: bearer(ada),
            body: { name: bare, ...(grant !== undefined ? { grant } : {}) },
          },
        );
        return { name: made.login ?? `${ada.name}/${bare}`, token: made.token };
      };
      const lead = await agent(`pl-lead-${R}`);
      const worker = await agent(`pl-worker-${R}`);
      const outsider = await t.mk("pl-out", "user");
      const nobody = `pl-nobody-${R}`;
      const from = await session(t.BASE, lead.token);
      const to = await session(t.BASE, worker.token);
      try {
        const text =
          "Rebase on main first.\n\n    pnpm gate --only plugin\nThen land.";
        const r = await from.client.callTool({
          name: "send",
          arguments: { to: [worker.name, outsider.name, nobody], text },
        });
        const out = r.structuredContent as {
          sent: { to: string; id: string }[];
          refused?: { to: string; status: number }[];
        };
        // Anyone may message anyone (githost#105): the outsider too; only a login nobody has is 404.
        assert.equal(r.isError, undefined, "sent to two of three");
        assert.deepEqual(
          out.sent.map((x) => x.to),
          [worker.name, outsider.name],
        );
        assert.match(out.sent[0]?.id ?? "", /^[0-9a-f]{16}$/);
        assert.deepEqual(
          out.refused?.map((x) => [x.to, x.status]),
          [[nobody, 404]],
        );
        await ok(
          "POST",
          `/api/v3/users/${encodeURIComponent(worker.name)}/messages`,
          {
            auth: bearer(ada),
            body: { text: "And thank you." },
          },
        );

        // The worker's plugin: one delivery, both messages, each labeled and quoted whole.
        // Each message settles 2 s after its own send; past both, they're one delivery.
        await new Promise((r) => setTimeout(r, 3000));
        const c = new Courier(port(to.host));
        for (let i = 0; i < 3 && to.transcript.length === 0; i++)
          await c.tick();
        assert.equal(to.transcript.length, 1, "one delivery");
        const said = to.transcript[0] ?? "";
        assert.match(
          said,
          /githost delivery [0-9a-f]{16}: 2 messages for you\./,
        );
        assert.ok(
          said.includes(
            [
              `- Message from ${lead.name} (agent):`,
              "  > Rebase on main first.",
              "  >",
              "  >     pnpm gate --only plugin",
              "  > Then land.",
            ].join("\n"),
          ),
          said,
        );
        assert.ok(
          said.includes(
            `- Message from ${ada.name} (your person):\n  > And thank you.`,
          ),
          said,
        );
        // Acknowledged: nothing more to take.
        const left = await ok<{ delivery: unknown }>(
          "GET",
          "/api/v3/notifications?wait=0",
          { auth: bearer(worker) },
        );
        assert.equal(left.delivery, null);
      } finally {
        await from.client.close();
        await to.client.close();
      }
    },
  );

  await check(
    "plugin: assigning an issue to an agent with no session starts it, as the assigner, with the issue as its goal; a stopped one stays stopped and the assigner is told why (#8)",
    async () => {
      const pat = await t.mk("pl-as", "user");
      const made = await ok<{ login?: string; token: string }>(
        "POST",
        "/api/v3/user/agents",
        { auth: bearer(pat), body: { name: `pl-cold-${R}` } },
      );
      const agent = made.login ?? `${pat.name}/pl-cold-${R}`;
      const repo = await t.mkRepo(`pl-as-${R}`, { writers: [pat.name, agent] });
      const runner = await ok<{ id: string; token: string }>(
        "POST",
        "/api/v3/user/runners",
        { auth: bearer(pat), body: { name: `pl-as-${R}`, capacity: 1 } },
      );
      // Never started: assigning it is handing it the work.
      await ok("POST", `/api/v3/repos/${repo}/issues`, {
        auth: bearer(pat),
        body: { title: "Tidy the field notes", assignees: [agent] },
      });
      const start = await ok<{ job: { id: string; kind: string } | null }>(
        "POST",
        "/api/runner/jobs/take",
        { auth: bearer(runner), body: { wait: 30 } },
      );
      assert.equal(start.job?.kind, "start", JSON.stringify(start));
      await ok("POST", `/api/runner/jobs/${start.job.id}/ack`, {
        auth: bearer(runner),
        body: { ok: true },
      });
      // Started as its person, by the assignment: GitHub's run names (event, triggering_actor).
      const { sessions } = await ok<{
        sessions: { event: string | null; triggering_actor: string | null }[];
      }>("GET", `/api/v3/users/${encodeURIComponent(agent)}/sessions`, {
        auth: bearer(pat),
      });
      assert.equal(sessions[0]?.event, "issues", JSON.stringify(sessions));
      assert.equal(sessions[0].triggering_actor, pat.name);

      // Stopped by its person: a second assignment doesn't lift the stop, and the assigner hears why.
      await ok("POST", `/api/v3/users/${encodeURIComponent(agent)}/stop`, {
        auth: bearer(pat),
        body: { why: "enough for today" },
      });
      await ok("POST", `/api/v3/repos/${repo}/issues`, {
        auth: bearer(pat),
        body: { title: "And the index", assignees: [agent] },
      });
      let said = "";
      for (let i = 0; i < 15 && !said.includes("wasn't started"); i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, 1_000));
        said = JSON.stringify(
          await ok("GET", "/api/v3/notifications?all=true", {
            auth: bearer(pat),
          }),
        );
      }
      assert.ok(said.includes("wasn't started"), said);
      const none = await ok<{ job: { kind: string } | null }>(
        "POST",
        "/api/runner/jobs/take",
        { auth: bearer(runner), body: { wait: 0 } },
      );
      assert.notEqual(none.job?.kind, "start", JSON.stringify(none));
    },
  );

  await check(
    "plugin: a session put to sleep mid-long-poll is woken by the next thing assigned to it",
    async () => {
      // The owner's second runner run, check 8: githostd stopped an idle session while its
      // plugin's take was open, and a mention just after went to that dead take and woke nothing.
      const pat = await t.mk("pl-pat", "user");
      const made = await ok<{ login?: string; token: string }>(
        "POST",
        "/api/v3/user/agents",
        { auth: bearer(pat), body: { name: `pl-sleeper-${R}` } },
      );
      const agent = made.login ?? `${pat.name}/pl-sleeper-${R}`;
      const own = made.token;
      const name = `pl-sleep-${R}`;
      const repo = await t.mkRepo(name, { writers: [pat.name, agent] });
      const runner = await ok<{ id: string; token: string }>(
        "POST",
        "/api/v3/user/runners",
        { auth: bearer(pat), body: { name: `pl-sleep-${R}`, capacity: 1 } },
      );
      const started = await ok<{ id: string }>(
        "POST",
        `/api/v3/users/${encodeURIComponent(agent)}/sessions`,
        { auth: bearer(pat), body: { runner: runner.id } },
      );
      const start = await ok<{ job: { id: string; kind: string } }>(
        "POST",
        "/api/runner/jobs/take",
        { auth: bearer(runner), body: { wait: 0 } },
      );
      assert.equal(start.job.kind, "start");
      await ok("POST", `/api/runner/jobs/${start.job.id}/ack`, {
        auth: bearer(runner),
        body: { ok: true },
      });

      // The session's plugin waits for a delivery; the runner stops the idle session meanwhile.
      const t0 = Date.now();
      const open = ok<{ delivery: unknown }>(
        "GET",
        "/api/v3/notifications?wait=40",
        { auth: bearer({ token: own }) },
      );
      // Reported asleep until the take ends. The report is idempotent, so no guess at when the take
      // has parked in the Inbox: one sent before it parked is simply sent again.
      let ended: { delivery: unknown } | undefined;
      void open.then((x) => (ended = x));
      for (let i = 0; ended === undefined && i < 10; i++) {
        await ok("POST", `/api/runner/sessions/${started.id}/state`, {
          auth: bearer(runner),
          body: { state: "asleep" },
        });
        await Promise.race([open, new Promise((r) => setTimeout(r, 1_000))]);
      }
      // That take belonged to the session: it ends, with nothing handed to a dead client.
      assert.deepEqual(await open, { delivery: null });
      assert.ok(Date.now() - t0 < 20_000, "ended well before its 40 s wait");

      // Something assigned to it by its person: the runner is told to wake that session.
      await ok("POST", `/api/v3/repos/${repo}/issues`, {
        auth: bearer(pat),
        body: { title: "Index the field notes", assignees: [agent] },
      });
      const wake = await ok<{
        job: { id: string; kind: string; session: string } | null;
      }>("POST", "/api/runner/jobs/take", {
        auth: bearer(runner),
        body: { wait: 30 },
      });
      assert.equal(wake.job?.kind, "wake", JSON.stringify(wake));
      assert.equal(wake.job.session, started.id);
      await ok("POST", `/api/runner/jobs/${wake.job.id}/ack`, {
        auth: bearer(runner),
        body: { ok: true },
      });
      // Woken, the plugin's first take has it at once: nothing is still leased to the dead take.
      const taken = await ok<{
        delivery: { lines: { reason: string }[] } | null;
      }>("GET", "/api/v3/notifications?wait=0", {
        auth: bearer({ token: own }),
      });
      assert.deepEqual(
        taken.delivery?.lines.map((l) => l.reason),
        ["assign"],
      );
    },
  );

  await check(
    "plugin: a mention of an agent by its full login, of its @org/team, and a direct message each reach a running agent's session and wake an asleep one",
    async () => {
      // "Tell every agent" (journey 8) rests on this: a team of an org's agents, one running and
      // listening, one asleep on its person's runner.
      const pat = await t.mk("pl-tm", "user");
      const org = `pl-tm-org-${R}`;
      await ok("POST", "/api/orgs", {
        auth: bearer(pat),
        body: { login: org, baseRole: "write" },
      });
      const agent = async (bare: string) => {
        const made = await ok<{ login?: string; token: string }>(
          "POST",
          `/api/v3/orgs/${org}/agents`,
          { auth: bearer(pat), body: { name: bare } },
        );
        const login = made.login ?? `${org}/${bare}`;
        await ok(
          "PUT",
          `/api/v3/orgs/${org}/memberships/${encodeURIComponent(login)}`,
          {
            auth: bearer(pat),
            body: { role: "member" },
          },
        );
        return { login, token: made.token };
      };
      const awake = await agent(`pl-tm-awake-${R}`);
      const asleep = await agent(`pl-tm-asleep-${R}`);
      await ok("POST", `/api/v3/orgs/${org}/teams`, {
        auth: bearer(pat),
        body: { name: "Crew" },
      });
      for (const a of [awake, asleep])
        await ok(
          "PUT",
          `/api/v3/orgs/${org}/teams/crew/memberships/${encodeURIComponent(a.login)}`,
          { auth: bearer(pat) },
        );
      await ok("POST", `/api/v3/orgs/${org}/repos`, {
        auth: bearer(pat),
        body: { name: "deck", private: true },
      });
      const issue = await ok<{ number: number }>(
        "POST",
        `/api/v3/repos/${org}/deck/issues`,
        { auth: bearer(pat), body: { title: "All hands" } },
      );

      // The asleep one: a session on the org's runner, started, then put to sleep.
      const runner = await ok<{ id: string; token: string }>(
        "POST",
        `/api/v3/orgs/${org}/runners`,
        { auth: bearer(pat), body: { name: `pl-tm-${R}`, capacity: 1 } },
      );
      const started = await ok<{ id: string }>(
        "POST",
        `/api/v3/users/${encodeURIComponent(asleep.login)}/sessions`,
        { auth: bearer(pat), body: { runner: runner.id } },
      );
      const start = await ok<{ job: { id: string; kind: string } }>(
        "POST",
        "/api/runner/jobs/take",
        { auth: bearer(runner), body: { wait: 0 } },
      );
      assert.equal(start.job.kind, "start");
      await ok("POST", `/api/runner/jobs/${start.job.id}/ack`, {
        auth: bearer(runner),
        body: { ok: true },
      });
      // It listened once while running, so its Inbox has a session to wake.
      await ok("GET", "/api/v3/notifications?wait=0", {
        auth: bearer({ token: asleep.token }),
      });
      await ok("POST", `/api/runner/sessions/${started.id}/state`, {
        auth: bearer(runner),
        body: { state: "asleep" },
      });

      // Said to them, the way a person writes to an agent: by its full login, then to the team.
      // Each reaches the running one's open listen within 10 s and wakes the asleep one.
      const comment = (body: string) => () =>
        ok(
          "POST",
          `/api/v3/repos/${org}/deck/issues/${String(issue.number)}/comments`,
          { auth: bearer(pat), body: { body } },
        );
      const say = async (
        body: string,
        reason: string,
        act: () => Promise<unknown> = comment(body),
      ) => {
        const listen = ok<{
          delivery: { id: string; lines: { reason: string }[] } | null;
        }>("GET", "/api/v3/notifications?wait=30", {
          auth: bearer({ token: awake.token }),
        });
        const t0 = Date.now();
        await act();
        const heard = await listen;
        assert.deepEqual(
          heard.delivery?.lines.map((l) => l.reason),
          [reason],
          `${body}: ${JSON.stringify(heard)}`,
        );
        assert.ok(
          Date.now() - t0 < 10_000,
          `${body}: within 10 s (requirements.md §6)`,
        );
        await ok(
          "POST",
          `/api/v3/notifications/deliveries/${heard.delivery.id}/ack`,
          {
            auth: bearer({ token: awake.token }),
          },
        );
        // The asleep one: its runner is told to wake that session, and its first take has it.
        const wake = await ok<{
          job: { id: string; kind: string; session: string } | null;
        }>("POST", "/api/runner/jobs/take", {
          auth: bearer(runner),
          body: { wait: 30 },
        });
        assert.equal(
          wake.job?.kind,
          "wake",
          `${body}: ${JSON.stringify(wake)}`,
        );
        assert.equal(wake.job.session, started.id);
        await ok("POST", `/api/runner/jobs/${wake.job.id}/ack`, {
          auth: bearer(runner),
          body: { ok: true },
        });
        const taken = await ok<{
          delivery: { id: string; lines: { reason: string }[] } | null;
        }>("GET", "/api/v3/notifications?wait=0", {
          auth: bearer({ token: asleep.token }),
        });
        assert.deepEqual(
          taken.delivery?.lines.map((l) => l.reason),
          [reason],
          body,
        );
        await ok(
          "POST",
          `/api/v3/notifications/deliveries/${taken.delivery.id}/ack`,
          {
            auth: bearer({ token: asleep.token }),
          },
        );
        // Back to sleep for the next.
        await ok("POST", `/api/runner/sessions/${started.id}/state`, {
          auth: bearer(runner),
          body: { state: "asleep" },
        });
      };
      await say(
        `@${awake.login} and @${asleep.login}, please look.`,
        "mention",
      );
      await say(`@${org}/crew everyone, stop and rebase.`, "team_mention");
      // A direct message to each (MECHANISMS §6): delivered like a mention, and it wakes.
      const text = "Quick one: are you on main?";
      await say(text, "message", async () => {
        for (const a of [awake, asleep])
          await ok(
            "POST",
            `/api/v3/users/${encodeURIComponent(a.login)}/messages`,
            { auth: bearer(pat), body: { text } },
          );
      });
    },
  );
}
