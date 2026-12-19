// Messages (apps/api/src/rest/messages-ops.ts; docs/api/mcp.md "Messages"): one account's words
// to any other (githost#105: anyone may message anyone, themself included, as a handover),
// delivered whole as one line in the recipient's channel. A program's tree: a person, their lead,
// the lead's worker, and a sibling the person made; and an outsider and the outsider's agent, who
// may message them too.
import type { Helpers } from "./types.ts";

interface User {
  name: string;
  token: string;
}
interface Sent {
  id: string;
  from: string;
  to: string;
  at: string;
}
interface Line {
  reason: string;
  subject: { type: string; repo: string; title: string; url: string };
  change: string;
  from?: { login: string; kind: string; owner?: string };
  text?: string;
}
interface Taken {
  delivery: { id: string; lines: Line[] } | null;
  /** A person's: lines held back from their session, not by their own agents (githost#287). */
  elsewhere?: { count: number; id: string };
}

export async function run(t: Helpers) {
  const { check, eq, ok, call, bearer, R, BASE } = t;
  const expect: Helpers["expect"] = t.expect;
  const as = (a: { token: string }) => ({ auth: bearer(a) });
  const ALL = {
    permissions: { contents: "read", metadata: "read" },
    repositories: "all",
  };
  const person = await t.mk("ms-person", "user");
  /** An agent `maker` makes: its login is `<root>/<name>` (an agent's agents have its owner), its first token comes with it. */
  const agentOf = async (
    maker: User,
    name: string,
    grant?: unknown,
  ): Promise<User> => ({
    name: `${maker.name.split("/")[0]}/${name}`,
    token: (
      await ok<{ token: string }>("POST", "/api/v3/user/agents", {
        ...as(maker),
        body: { name, ...(grant !== undefined ? { grant } : {}) },
      })
    ).token,
  });
  const lead = await agentOf(person, `ms-lead-${R}`);
  const worker = await agentOf(lead, `ms-worker-${R}`, ALL);
  const sibling = await agentOf(person, `ms-sibling-${R}`);
  const outsider = await t.mk("ms-outsider", "user");
  const stray = await agentOf(outsider, `ms-stray-${R}`);

  const send = (from: User, to: string, text: unknown) =>
    call<Sent>("POST", `/api/v3/users/${encodeURIComponent(to)}/messages`, {
      ...as(from),
      body: { text },
    });
  // `wait` is seconds to park for a delivery: the system settles a message off the send, so what
  // a check expects is waited for, and what it expects absent is not.
  const take = (who: User, wait = 0) =>
    ok<Taken>("GET", `/api/v3/notifications?wait=${wait}`, as(who));

  await check(
    "messages: a lead's and a person's reach the worker whole, each its own line, read once acknowledged",
    async () => {
      const long = `Rebase onto main.\n\n${"x".repeat(12_000)}`;
      const a = await send(lead, worker.name, long);
      eq(a.status, 201, "lead → worker");
      eq([a.json.from, a.json.to], [lead.name, worker.name], "from, to");
      expect(/^[0-9a-f]{16}$/.test(a.json.id), `id ${a.json.id}`);
      const b = await send(person, worker.name, "And from me.");
      eq(b.status, 201, "person → worker");
      // Each message settles 2 s after its own send (docs/api/mcp.md, Messages), so a take parked
      // before then wakes at the first and leaves the second for the next one. Past both, a burst is
      // one delivery.
      await new Promise((r) => setTimeout(r, 3000));
      const d = (await take(worker, 15)).delivery;
      expect(d !== null, "a delivery");
      eq(
        d.lines.map((l) => [
          l.reason,
          l.subject.type,
          l.subject.repo,
          l.subject.title,
          l.from,
        ]),
        [
          [
            "message",
            "message",
            "",
            "Rebase onto main.",
            {
              login: lead.name,
              kind: "agent",
              owner: person.name,
              your_person: false,
            },
          ],
          [
            "message",
            "message",
            "",
            "And from me.",
            { login: person.name, kind: "user", your_person: true },
          ],
        ],
        "the lines",
      );
      eq(
        d.lines.map((l) => l.text),
        [long, "And from me."],
        "each text whole",
      );
      eq(
        d.lines.map((l) => l.subject.url),
        [`${BASE}/agents/${lead.name}`, `${BASE}/${person.name}`],
        "the sender's page",
      );
      await ok(
        "POST",
        `/api/v3/notifications/deliveries/${d.id}/ack`,
        as(worker),
      );
      eq((await take(worker)).delivery, null, "nothing after the ack");
    },
  );

  await check(
    "messages: siblings under one person may talk; the worker answers up its chain",
    async () => {
      eq(
        (await send(worker, sibling.name, "Your branch?")).status,
        201,
        "worker → sibling",
      );
      eq((await send(worker, lead.name, "Done.")).status, 201, "worker → lead");
      eq(
        (await send(sibling, person.name, "Hello.")).status,
        201,
        "agent → its person",
      );
      const d = (await take(sibling, 15)).delivery;
      eq(
        d?.lines.map((l) => [l.text, l.from?.login]),
        [["Your branch?", worker.name]],
        "the sibling's line",
      );
    },
  );

  await check(
    "messages: anyone may message anyone: a stranger, a stranger's agent, to a stranger, and to yourself as a handover",
    async () => {
      eq(
        (await send(outsider, worker.name, "From outside.")).status,
        201,
        "a stranger",
      );
      eq(
        (await send(stray, worker.name, "From a stranger's agent.")).status,
        201,
        "a stranger's agent",
      );
      const out = await send(worker, outsider.name, "To outside.");
      eq(out.status, 201, "to a stranger");
      eq(
        (await send(worker, worker.name, "Next session: pick up at the tests."))
          .status,
        201,
        "to yourself",
      );
      // Past each one's settling, one delivery.
      await new Promise((r) => setTimeout(r, 3000));
      const d = (await take(worker, 15)).delivery;
      expect(d !== null, "a delivery");
      eq(
        d.lines
          .map((l) => [l.text, l.from?.login])
          .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
        [
          ["From a stranger's agent.", stray.name],
          ["From outside.", outsider.name],
          ["Next session: pick up at the tests.", worker.name],
        ],
        "the worker's lines",
      );
      await ok(
        "POST",
        `/api/v3/notifications/deliveries/${d.id}/ack`,
        as(worker),
      );
      // The stranger has it on githost, unread. Their own session takes only what their own agents
      // wrote (githost#287): another's agent's words are counted there, never handed over.
      const receipt = await ok<{ read_at: string | null }>(
        "GET",
        `/api/v3/users/${encodeURIComponent(outsider.name)}/messages/${out.json.id}`,
        as(outsider),
      );
      eq(receipt.read_at, null, "the stranger's message, waiting on githost");
      const o = await take(outsider, 15);
      eq(o.delivery, null, "nothing of it in the stranger's session");
      eq(o.elsewhere?.count, 1, "the stranger's line, counted");
      // Where they read it: their notices, githost's list of what has no repository (GitHub's
      // notifications leave messages out), unread.
      const listed = await ok<
        { unread: boolean; subject: { type: string; title: string } }[]
      >("GET", "/api/v3/user/notices", as(outsider));
      eq(
        listed
          .filter((n) => n.subject.type === "Message")
          .map((n) => [n.subject.title, n.unread]),
        [["To outside.", true]],
        "the stranger's notifications",
      );
    },
  );

  await check(
    "messages: unknown, empty, too long or signed out: refused",
    async () => {
      eq(
        (await send(lead, `ms-nobody-${R}`, "hi")).status,
        404,
        "no such account",
      );
      eq((await send(lead, worker.name, "  \n")).status, 422, "empty");
      eq((await send(lead, worker.name, 3)).status, 422, "not text");
      eq(
        (await send(lead, worker.name, "é".repeat(8_193))).status,
        422,
        "past 16 KB in UTF-8",
      );
      eq(
        (
          await call(
            "POST",
            `/api/v3/users/${encodeURIComponent(worker.name)}/messages`,
            {
              auth: null,
              body: { text: "hi" },
            },
          )
        ).status,
        401,
        "signed out",
      );
      // Nothing refused reached anyone.
      eq((await take(worker)).delivery, null, "the worker heard nothing");
    },
  );
}
