// An agent's goal (docs/api/accounts.md, "An agent's goal"), walked by a person, the lead they made
// and the worker it made: set with no session, read by each, claimed by the worker with its evidence,
// heard by the lead, called not yet and then done, and the lead's call overruled by the person.
import type { Helpers } from "./types.ts";

interface Goal {
  goal: {
    sentence: string;
    body: string;
    state: string;
    set_by: string | null;
    version: number;
    claim: { at: string; evidence: { ref: string }[] } | null;
  } | null;
  last_call: {
    verdict: string;
    reason: string;
    by: string | null;
    overrules: number | null;
  } | null;
  may_call: boolean;
}

export async function run(t: Helpers): Promise<void> {
  const expect: Helpers["expect"] = t.expect;
  const { check, eq, ok, call, mk, bearer, R } = t;
  const as = (token: string) => ({ auth: bearer({ token }) });
  const person = await mk("goal-person", "user");
  const stranger = await mk("goal-stranger", "user");
  const made = (by: string, name: string) =>
    ok<{ login: string; token: string }>("POST", "/api/v3/user/agents", {
      ...as(by),
      body: {
        name: `${name}-${R}`,
        grant: {
          permissions: { metadata: "read", agents: "write" },
          repositories: "all",
        },
      },
    });
  const lead = await made(person.token, "goal-lead");
  const worker = await made(lead.token, "goal-worker");
  const G = `/api/v3/users/${worker.login}/goal`;
  const read = (token: string) => ok<Goal>("GET", G, as(token));
  const judge = (token: string, verdict: string, reason: string) =>
    call<Goal>("POST", `${G}/calls`, {
      ...as(token),
      body: { verdict, reason },
    });
  /** What `token`'s account was told, once a message says `words`. */
  const hears = async (token: string, words: string): Promise<void> => {
    const from = Date.now();
    for (;;) {
      const text = JSON.stringify(
        await ok("GET", "/api/v3/user/notices?all=true", as(token)),
      );
      if (text.includes(words)) return;
      if (Date.now() - from > 20_000)
        throw new Error(`not told "${words}" in 20 s: ${text.slice(0, 800)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  /** When the worker's row in its owner's listing last changed (its home hears from its stream). */
  const changedAt = async (): Promise<string | null> =>
    (
      await ok<{ login: string; changed_at: string | null }[]>(
        "GET",
        "/api/v3/user/agents?sort=changed&per_page=100",
        as(person.token),
      )
    ).find((a) => a.login === worker.login)?.changed_at ?? null;

  await check(
    "goal: its lead sets it with no session, and each reads what's theirs",
    async () => {
      eq((await read(person.token)).goal, null, "none yet");
      const set = await ok<Goal>("PUT", G, {
        ...as(lead.token),
        body: { sentence: "Keep main green", body: "Every red is yours." },
      });
      eq(
        [set.goal?.sentence, set.goal?.state, set.goal?.set_by, set.may_call],
        ["Keep main green", "working", lead.login, true],
        "as set",
      );
      const own = await read(worker.token);
      eq(
        [own.goal?.body, own.may_call],
        ["Every red is yours.", false],
        "the worker reads its brief, and doesn't judge itself",
      );
      eq((await call("GET", G, as(stranger.token))).status, 404, "a stranger");
      eq(
        (
          await call("PUT", G, {
            ...as(worker.token),
            body: { sentence: "Rest" },
          })
        ).status,
        404,
        "the worker can't set its own",
      );
    },
  );

  await check(
    "goal: the worker says it's done, the lead hears what shows it, and calls it not yet",
    async () => {
      const said = await ok<Goal>("POST", `${G}/claim`, {
        ...as(worker.token),
        body: { evidence: [{ kind: "pull_request", ref: "acme/site#12" }] },
      });
      eq(said.goal?.state, "says_done", "state");
      // With no session, its goal alone moves the row.
      const at = said.goal?.claim?.at ?? "";
      const from = Date.now();
      while (((await changedAt()) ?? "") < at) {
        if (Date.now() - from > 20_000)
          throw new Error("its owner's listing didn't hear of the claim");
        await new Promise((r) => setTimeout(r, 100));
      }
      await hears(lead.token, "says its goal is done");
      const called = await judge(lead.token, "not_yet", "The nightly is red.");
      eq(
        [called.status, called.json.goal?.state, called.json.last_call?.reason],
        [201, "working", "The nightly is red."],
        "not yet keeps it",
      );
    },
  );

  await check(
    "goal: the lead calls it done, and the person above overrules that",
    async () => {
      const done = await judge(lead.token, "done", "Green all week.");
      eq([done.status, done.json.goal], [201, null], "done leaves none");
      const over = await judge(
        person.token,
        "not_yet",
        "It went red on Sunday.",
      );
      eq(
        [over.json.goal?.sentence, over.json.last_call?.by],
        ["Keep main green", person.name],
        "the goal is back",
      );
      expect(
        over.json.last_call?.overrules !== null,
        "it names what it overruled",
      );
      await hears(lead.token, "was overruled");
      eq(
        (await judge(lead.token, "done", "It is.")).status,
        403,
        "the lead can't call it back",
      );
    },
  );

  await check(
    "goal: its history has every act, a page at a time, and a clear ends it",
    async () => {
      const r = await call<{ event: string; by: string }[]>(
        "GET",
        `${G}/history?per_page=2`,
        as(person.token),
      );
      eq(
        r.json.map((a) => [a.event, a.by]),
        [
          ["call", person.name],
          ["call", lead.login],
        ],
        "the newest two",
      );
      const next = /<([^>]+)>; rel="next"/.exec(
        r.headers.get("link") ?? "",
      )?.[1];
      if (next === undefined) throw new Error("no next page");
      const { pathname, search } = new URL(next);
      const rest = await ok<{ event: string }[]>(
        "GET",
        pathname + search,
        as(person.token),
      );
      eq(
        rest.map((a) => a.event),
        ["call", "claim"],
        "the next two",
      );
      eq((await call("DELETE", G, as(person.token))).status, 204, "cleared");
      eq((await read(worker.token)).goal, null, "none now");
    },
  );
}
