// A comment edited or deleted before it's heard, on a running githost: whoever still has its line
// reads what it says now (apps/repo/src/inbox/slots/slots-ops.ts rewriteSlot): an agent taking its
// delivery, and a phone whose push waits for quiet hours to end. Nobody is told of the edit itself.
import type { PushService } from "../push/service.ts";
import type { Helpers } from "./types.ts";

interface Taken {
  readonly delivery: {
    readonly id: string;
    readonly lines: readonly {
      readonly reason: string;
      readonly said?: readonly { readonly quote: string }[];
    }[];
  } | null;
}

/** Well past a comment's settle (slots-ops SETTLE_MS) at this host's tenth of production's waits. */
const SETTLED_MS = 4_000;
const rest = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function run(t: Helpers, push: PushService): Promise<void> {
  const { check, ok, eq, bearer, R } = t;
  const as = (a: { token: string }) => ({ auth: bearer(a) });
  const own = await t.mk("ed-own", "user");
  const writer = await t.mk("ed-wr", "user");
  const repo = `${own.name}/ed-${R}`;
  await ok("POST", "/api/v3/user/repos", {
    ...as(own),
    body: { name: `ed-${R}`, private: false },
  });
  const agent = await ok<{ login: string; token: string }>(
    "POST",
    "/api/v3/user/agents",
    { ...as(own), body: { name: `ed-agent-${R}` } },
  );
  const issue = async (): Promise<number> =>
    (
      await ok<{ number: number }>("POST", `/api/v3/repos/${repo}/issues`, {
        ...as(own),
        body: { title: "Where the key lives" },
      })
    ).number;
  const comment = async (n: number, body: string): Promise<string> =>
    `/api/v3/repos/${repo}/issues/comments/${String(
      (
        await ok<{ id: number }>(
          "POST",
          `/api/v3/repos/${repo}/issues/${String(n)}/comments`,
          { ...as(writer), body: { body } },
        )
      ).id,
    )}`;
  /** `turn`: as a turn starts, which also hands over what's said by others where the agent takes part. */
  const take = async (turn = false): Promise<Taken["delivery"]> =>
    (
      await ok<Taken>(
        "GET",
        `/api/v3/notifications?wait=0${turn ? "&turn=true" : ""}`,
        as(agent),
      )
    ).delivery;
  const quotes = (d: Taken["delivery"]): string[] =>
    (d?.lines ?? []).flatMap((l) => (l.said ?? []).map((s) => s.quote));
  const ack = (d: Taken["delivery"]): Promise<unknown> =>
    ok(
      "POST",
      `/api/v3/notifications/deliveries/${String(d?.id)}/ack`,
      as(agent),
    );

  await check(
    "edits: an agent that hasn't heard a comment yet hears what it says now, and nothing more once it has",
    async () => {
      const n = await issue();
      const at = await comment(n, `@${agent.login} the key is OLD-SECRET.`);
      await rest(SETTLED_MS);
      await ok("PATCH", at, {
        ...as(writer),
        body: { body: `@${agent.login} the key is in the vault.` },
      });
      await rest(SETTLED_MS);
      const d = await take();
      eq(
        quotes(d),
        [`@${agent.login} the key is in the vault.`],
        "what the agent hears",
      );
      await ack(d);
      await ok("PATCH", at, {
        ...as(writer),
        body: { body: `@${agent.login} the key is in the other vault.` },
      });
      await rest(SETTLED_MS);
      eq(await take(), null, "an edit after it was heard");
    },
  );

  await check(
    "edits: a comment deleted from a closed issue is taken back from an agent it mentioned",
    async () => {
      const n = await issue();
      const at = await comment(n, `@${agent.login} the key is OLD-SECRET.`);
      await ok("PATCH", `/api/v3/repos/${repo}/issues/${String(n)}`, {
        ...as(own),
        body: { state: "closed" },
      });
      await rest(SETTLED_MS);
      await ok("DELETE", at, as(writer));
      await rest(SETTLED_MS);
      const d = await take();
      eq(quotes(d), [], "what the agent hears");
      if (d !== null) await ack(d);
    },
  );

  await check(
    "edits: the line a reference made follows its sentence, edited and then deleted",
    async () => {
      // The agent is subscribed to it by a mention, heard and done with first.
      const named = (
        await ok<{ number: number }>("POST", `/api/v3/repos/${repo}/issues`, {
          ...as(own),
          body: { title: "The cron", body: `@${agent.login} watch this.` },
        })
      ).number;
      await rest(SETTLED_MS);
      const mentioned = await take();
      if (mentioned !== null) await ack(mentioned);
      const n = String(named);
      const at = await comment(await issue(), `OLD-SECRET breaks #${n}.`);
      await rest(SETTLED_MS);
      await ok("PATCH", at, {
        ...as(writer),
        body: { body: `#${n} is fine now.` },
      });
      await rest(SETTLED_MS);
      // Said by someone outside the agent's tree where it only takes part: it waits for a turn.
      const d = await take(true);
      const said = JSON.stringify(d);
      console.log(`  walk: the agent's turn was handed ${said}`);
      if (d !== null) await ack(d);
      eq(
        [said.includes("OLD-SECRET"), said.includes(`#${n} is fine now.`)],
        [false, true],
        "the old words, the new ones",
      );
      // Named again, then the comment deleted before the agent hears it: nothing of it is left.
      const again = await comment(await issue(), `OLD-SECRET again in #${n}.`);
      await rest(SETTLED_MS / 4);
      await ok("DELETE", again, as(writer));
      await rest(SETTLED_MS);
      const gone = JSON.stringify(await take(true));
      eq(gone.includes("OLD-SECRET"), false, "a deleted sentence, unheard");
    },
  );

  await check(
    "edits: a phone's push that waited out quiet hours says what the comment says now",
    async () => {
      const { application_server_key } = await ok<{
        application_server_key: string;
      }>("GET", "/api/v3/user/push", as(own));
      const subscription = await push.subscribe(application_server_key);
      const hhmm = (ms: number): string =>
        new Date(ms).toISOString().slice(11, 16);
      const device = await ok<{ id: string }>(
        "POST",
        "/api/v3/user/push/devices",
        {
          ...as(own),
          body: {
            subscription,
            name: "Phone",
            quiet_hours: {
              start: hhmm(Date.now() - 600_000),
              end: hhmm(Date.now() + 3_600_000),
              time_zone: "UTC",
            },
          },
        },
      );
      const inbox = async (): Promise<string> =>
        JSON.stringify(
          await (
            await push.handle(
              new Request(
                `${push.origin}/messages/${subscription.endpoint.split("/").at(-1) ?? ""}`,
              ),
            )
          ).json(),
        );
      const at = await comment(await issue(), "The key is OLD-SECRET.");
      await rest(SETTLED_MS);
      eq(await inbox(), "[]", "nothing in quiet hours");
      await ok("PATCH", at, {
        ...as(writer),
        body: { body: "The key is in the vault." },
      });
      await rest(1_000);
      await ok("PATCH", `/api/v3/user/push/devices/${device.id}`, {
        ...as(own),
        body: { quiet_hours: null },
      });
      // What waited goes with the next push, or when the hours would have ended.
      await comment(await issue(), "Something else.");
      for (let i = 0; i < 30 && (await inbox()) === "[]"; i++) await rest(500);
      const got = await inbox();
      console.log(`  walk: the phone shows ${got}`);
      eq(
        [got.includes("OLD-SECRET"), got.includes("in the vault")],
        [false, true],
        "the old words, the new ones",
      );
    },
  );
}
