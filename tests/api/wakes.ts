// Who starts an agent's turns (docs/api/runners.md, "Waking"), on a running githost. An agent no
// budget covers is woken, or begins a turn while idle, only for its own tree and for people who write
// where the line is from; everyone else's lines wait, kept, for a turn something else starts. A budget,
// its own or one above it, lets them all wake it.
import assert from "node:assert/strict";
import { Courier, port } from "../../plugins/githost/hooks/register.ts";
import { session } from "../../plugins/githost/test/live.ts";
import type { Helpers } from "./types.ts";

interface Agent {
  readonly login: string;
  readonly token: string;
}
type Job = { readonly id: string; readonly kind: string } | null;

/** How long a wake that mustn't come is waited for; one that must comes well within it. */
const NO_WAKE_S = 20;

export async function run(t: Helpers): Promise<void> {
  const { check, call, ok, bearer, R } = t;
  const say = (step: string, what: unknown): void =>
    console.log("  walk " + step + ": " + JSON.stringify(what));
  const own = await t.mk("wk-own", "user");
  const writer = await t.mk("wk-wr", "user");
  const stranger = await t.mk("wk-str", "user");
  const other = await t.mk("wk-oth", "user");
  const name = `wk-${R}`;
  const repo = `${own.name}/${name}`;
  await ok("POST", "/api/v3/user/repos", {
    auth: bearer(own),
    body: { name, private: false },
  });
  await ok("PUT", `/api/v3/repos/${repo}/collaborators/${writer.name}`, {
    auth: bearer(own),
    body: { permission: "push" },
  });
  for (const i of await ok<{ id: number }[]>(
    "GET",
    "/api/v3/user/repository_invitations",
    { auth: bearer(writer) },
  ))
    await ok("PATCH", `/api/v3/user/repository_invitations/${String(i.id)}`, {
      auth: bearer(writer),
    });

  const agent = async (
    by: { token: string },
    bare: string,
    ownerName = own.name,
  ): Promise<Agent> => {
    const made = await ok<{ login?: string; token: string }>(
      "POST",
      "/api/v3/user/agents",
      { auth: bearer(by), body: { name: `${bare}-${R}` } },
    );
    return {
      login: made.login ?? `${ownerName}/${bare}-${R}`,
      token: made.token,
    };
  };
  const at = (a: Agent): string =>
    `/api/v3/users/${encodeURIComponent(a.login)}`;
  const given = (a: Agent): Promise<unknown> =>
    ok("PUT", `${at(a)}/budget`, {
      auth: bearer(own),
      body: { budget_usd: 5, was_usd: null },
    });
  const issue = async (by: { token: string }, body = ""): Promise<number> =>
    (
      await ok<{ number: number }>("POST", `/api/v3/repos/${repo}/issues`, {
        auth: bearer(by),
        body: { title: "Open to all", body },
      })
    ).number;
  const comment = (
    by: { token: string },
    n: number,
    body: string,
  ): Promise<unknown> =>
    ok("POST", `/api/v3/repos/${repo}/issues/${String(n)}/comments`, {
      auth: bearer(by),
      body: { body },
    });
  const told = async (
    from: Agent,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<string> => {
    const s = await session(t.BASE, from.token);
    try {
      const r = await s.client.callTool({ name: tool, arguments: args });
      const said = JSON.stringify(r.content);
      assert.notEqual(r.isError, true, said);
      return said;
    } finally {
      await s.client.close();
    }
  };

  /** A runner with `a` asleep on it: its next job within `s` seconds. */
  const asleep = async (a: Agent): Promise<(s: number) => Promise<Job>> => {
    const runner = await ok<{ id: string; token: string }>(
      "POST",
      "/api/v3/user/runners",
      {
        auth: bearer(own),
        body: { name: a.login.split("/").at(-1), capacity: 1 },
      },
    );
    const started = await ok<{ id: string }>("POST", `${at(a)}/sessions`, {
      auth: bearer(own),
      body: { runner: runner.id },
    });
    const job = async (wait: number): Promise<Job> =>
      (
        await ok<{ job: Job }>("POST", "/api/runner/jobs/take", {
          auth: bearer(runner),
          body: { wait },
        })
      ).job;
    const first = await job(10);
    assert.ok(first !== null, "its start");
    await ok("POST", `/api/runner/jobs/${first.id}/ack`, {
      auth: bearer(runner),
      body: { ok: true },
    });
    await ok("GET", "/api/v3/notifications?wait=0", { auth: bearer(a) });
    await ok("POST", `/api/runner/sessions/${started.id}/state`, {
      auth: bearer(runner),
      body: { state: "asleep" },
    });
    return job;
  };

  /** What its Inbox holds, unread. */
  const holds = async (a: Agent): Promise<string[]> =>
    (
      await ok<{ reason: string; subject: { title: string } }[]>(
        "GET",
        "/api/v3/notifications",
        { auth: bearer(a) },
      )
    ).map((n) => n.reason);

  /** An idle session, its channel open: what each act begins, as the messages the plugin sent. */
  const idle = async (a: Agent) => {
    const s = await session(t.BASE, a.token);
    const c = new Courier(port(s.host));
    await c.tick();
    return {
      during: async (act: () => Promise<unknown>): Promise<string[]> => {
        const before = s.transcript.length;
        const open = c.tick();
        await new Promise((r) => setTimeout(r, 1000));
        await act();
        await open;
        if (s.transcript.length === before) await c.tick();
        return s.transcript.slice(before);
      },
      close: () => s.client.close(),
    };
  };

  const none = await agent(own, "wk-none");
  const noneIdle = await agent(own, "wk-none-idle");
  const waits = await agent(own, "wk-waits");
  const paid = await agent(own, "wk-paid");
  const paidIdle = await agent(own, "wk-paid-idle");
  const theirs = await agent(other, "wk-theirs", other.name);
  await given(paid);
  await given(paidIdle);
  const child = await agent(paid, "wk-child");
  const childIdle = await agent(paid, "wk-child-idle");
  for (const a of [none, noneIdle, waits, paid, paidIdle, child, childIdle])
    await call(
      "PUT",
      `/api/v3/repos/${repo}/collaborators/${encodeURIComponent(a.login)}`,
      {
        auth: bearer(own),
        body: { permission: "push" },
      },
    );

  await check(
    "wakes: asleep with no budget, only its own tree and whoever writes there wake it; the rest waits, kept",
    async () => {
      const job = await asleep(none);
      const n = await issue(own);
      await comment(stranger, n, `@${none.login}, do this.`);
      let j = await job(NO_WAKE_S);
      say("1. asleep, a stranger's mention", {
        job: j,
        holds: await holds(none),
      });
      assert.equal(j, null);
      assert.deepEqual(await holds(none), ["mention"]);

      const answer = await told(theirs, "send", {
        to: none.login,
        text: "Do this too.",
      });
      say("3. what send answers another owner's agent", answer);
      assert.match(answer, /may not read this right away/);
      j = await job(NO_WAKE_S);
      say("3. asleep, another owner's agent's message", {
        job: j,
        holds: await holds(none),
      });
      assert.equal(j, null);
      // A message is no notification thread: what's kept shows at its next turn (the idle check).

      await comment(writer, n, `@${none.login}, please do.`);
      j = await job(30);
      say("5. the same issue, then someone who writes there", { job: j });
      assert.equal(j?.kind, "wake");
      const inside = await told(waits, "send", {
        to: none.login,
        text: "From the same owner.",
      });
      assert.doesNotMatch(inside, /right away/);
    },
  );

  await check(
    "wakes: asleep with no budget, a stranger's act that settles its watch waits too",
    async () => {
      const n = await issue(stranger);
      await told(waits, "watch", {
        repo,
        issue: n,
        id: `w-${R}`,
        why: "To go on once it's closed.",
      });
      const job = await asleep(waits);
      await ok("PATCH", `/api/v3/repos/${repo}/issues/${String(n)}`, {
        auth: bearer(stranger),
        body: { state: "closed" },
      });
      const j = await job(NO_WAKE_S);
      say("4. asleep, a stranger settles its watch", {
        job: j,
        holds: await holds(waits),
      });
      assert.equal(j, null);
      assert.ok((await holds(waits)).includes("watch_done"));
    },
  );

  await check(
    "wakes: idle with no budget, strangers begin no turn, and its owner's next line brings theirs",
    async () => {
      const n = await issue(own);
      const on = await idle(noneIdle);
      try {
        let said = await on.during(() =>
          comment(stranger, n, `@${noneIdle.login}, do this.`),
        );
        say("2. idle, a stranger's mention", {
          turns: said,
          holds: await holds(noneIdle),
        });
        assert.deepEqual(said, []);
        said = await on.during(() =>
          told(theirs, "send", { to: noneIdle.login, text: "Do this too." }),
        );
        say("3. idle, another owner's agent's message", {
          turns: said,
          holds: await holds(noneIdle),
        });
        assert.deepEqual(said, []);
        const m = await issue(own);
        said = await on.during(() =>
          comment(own, m, `@${noneIdle.login}, look here.`),
        );
        say("2 and 3. then its owner", { turns: said });
        assert.equal(said.length, 1);
        assert.match(said[0] ?? "", /a message for you, and 2 subjects/);
        assert.match(said[0] ?? "", new RegExp(`#${String(n)} `));
        assert.match(said[0] ?? "", new RegExp(`#${String(m)} `));
        assert.match(said[0] ?? "", /Do this too\./);
      } finally {
        await on.close();
      }
    },
  );

  await check(
    "wakes: with a budget, its own or its maker's, a stranger wakes it asleep and idle",
    async () => {
      for (const [step, a, b] of [
        ["6", paid, paidIdle],
        ["7", child, childIdle],
      ] as const) {
        const n = await issue(own);
        const job = await asleep(a);
        await comment(stranger, n, `@${a.login}, do this.`);
        const j = await job(30);
        say(step + ". asleep, a stranger's mention", { job: j });
        assert.equal(j?.kind, "wake");
        const on = await idle(b);
        try {
          const said = await on.during(() =>
            comment(stranger, n, `@${b.login}, do this.`),
          );
          say(step + ". idle, a stranger's mention", { turns: said });
          assert.equal(said.length, 1);
        } finally {
          await on.close();
        }
      }
    },
  );

  await check(
    "wakes: someone outside learns nothing of an agent's budget, from its reach, its page or its sessions",
    async () => {
      const reach = async (by: { token: string }, a: Agent) =>
        (
          await call("GET", `${at(a)}/reach?repo=${encodeURIComponent(repo)}`, {
            auth: bearer(by),
          })
        ).json;
      for (const a of [none, paid]) {
        const out = await reach(stranger, a);
        say("8. reach as a stranger", out);
        assert.deepEqual(out, {
          login: a.login,
          state: "uncertain",
          owner: own.name,
        });
        for (const by of [own, writer]) {
          const exact = await reach(by, a);
          say("8. reach as " + by.name, exact);
          assert.ok("funder" in Object(exact) && "goal" in Object(exact));
        }
        for (const [path, refused] of [
          ["/budget", 403],
          ["/sessions", 404],
        ] as const) {
          const r = await call("GET", at(a) + path, { auth: bearer(stranger) });
          say("9. " + path + " as a stranger", {
            status: r.status,
            body: r.json,
          });
          assert.equal(r.status, refused);
        }
      }
    },
  );
}
