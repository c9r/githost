// After /clear the same Claude Code process goes on in another conversation, with no session.start:
// the plugin begins that one's run too, and sends its transcript. A file of its own, as the plugin
// keeps one session's state in its module.
//
//   node --test plugins/githost/test/follow.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { type Host, register } from "../hooks/register.ts";

const ONE = "11111111-1111-4111-8111-111111111111";
const TWO = "22222222-2222-4222-8222-222222222222";
const THREE = "33333333-3333-4333-8333-333333333333";

type Hook = (
  $: Host,
  e: unknown,
  next: (e: unknown) => Promise<unknown>,
) => Promise<unknown>;

void test("a conversation opened with /clear has its own run and transcript, the one before is ended, and a run githost couldn't be reached for begins at a later turn's end", async () => {
  const hooks = new Map<string, Hook>();
  const on = (event: string, a: unknown, b?: unknown): void =>
    void hooks.set(event, (b ?? a) as Hook);
  register(on);
  const files = new Map<string, string>();
  const store = new Map<string, unknown>();
  const held = new Map<string, string>();
  const closed = new Set<string>();
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const waits: Promise<unknown>[] = [];
  let id = ONE;
  let reached = true;
  const logged: string[] = [];
  const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
  const answer = (tool: string, args: Record<string, unknown>): unknown => {
    if (tool === "begin_session")
      return {
        session: `run-${String(args.native_id)}`,
        transcripts: "githost",
        agent_id: 7,
        origin: "http://localhost",
      };
    if (tool === "append_transcript") {
      const s = String(args.session);
      held.set(s, (held.get(s) ?? "") + String(args.text));
      if (args.last === true) closed.add(s);
      return { bytes: bytes(held.get(s) ?? "").byteLength, final: false };
    }
    if (tool === "session") return { session: null };
    return tool === "take_delivery" ? { delivery: null } : {};
  };
  const path = (): string => `/${id}.jsonl`;
  const text = (p: string): string => {
    const t = files.get(p);
    if (t === undefined) throw new Error("no such file");
    return t;
  };
  const $: Host = {
    fs: {
      write: async () => undefined,
      rename: async () => undefined,
      stat: async (p: string) => ({ size: bytes(text(p)).byteLength }),
      read: async (p: string, o: { offset?: number; length?: number }) => ({
        base64: Buffer.from(bytes(text(p)))
          .subarray(o.offset ?? 0, (o.offset ?? 0) + (o.length ?? Infinity))
          .toString("base64"),
      }),
    },
    process: { run: async () => ({ exitCode: 0, stdout: "laptop\n" }) },
    mcp: {
      connect: async () => ({ isConnected: true }),
      call: async (
        _s: string,
        tool: string,
        args: Record<string, unknown> = {},
      ) => {
        calls.push({ tool, args });
        if (!reached) throw new Error("no connection");
        return {
          content: [],
          isError: false,
          structuredContent: answer(tool, args),
        };
      },
    },
    prompt: { submit: async () => ({}) },
    session: {
      id: async () => id,
      info: async () => ({ transcriptPath: path(), dataRules: [] }),
      messages: async () => [],
      redact: async (t: string) => t,
      waitUntil: (p: Promise<unknown>) => void waits.push(p),
    },
    env: { get: async () => undefined },
    clock: {
      every: () => undefined,
      sleep: (ms: number) => new Promise((ok) => setTimeout(ok, ms).unref()),
    },
    ui: {
      log: (text: string) => void logged.push(text),
      status: () => undefined,
    },
    store: {
      get: async (k: string) => store.get(k),
      set: async (k: string, v: unknown) => void store.set(k, v),
      delete: async (k: string) => void store.delete(k),
      keys: async () => [...store.keys()],
    },
  };
  const fire = async (event: string, e: unknown = {}): Promise<unknown> =>
    await hooks.get(event)?.($, e, (x) => Promise.resolve(x));
  const turn = async (said: string): Promise<void> => {
    await fire("prompt.submit", { text: said });
    // The run begins beside the prompt.
    await new Promise((ok) => setTimeout(ok, 20));
    files.set(
      path(),
      (files.get(path()) ?? "") +
        JSON.stringify({
          type: "user",
          message: { content: said },
          timestamp: new Date().toISOString(),
        }) +
        "\n",
    );
    await fire("turn.complete");
    await Promise.all(waits);
  };

  await fire("session.start");
  await turn("first");
  // /clear: the conversation ends, and the process goes on under another id.
  await fire("session.end", { reason: "clear", sessionId: ONE });
  // Ended, it's closed on githost then, not only once a later session here catches up.
  assert.ok(closed.has(`run-${ONE}`));
  id = TWO;
  // What Claude Code has in the new file by then: /clear's own lines.
  const own = [
    { type: "derived-from", sessionId: TWO, sessions: [ONE] },
    { type: "system", subtype: "local_command" },
    { type: "user", message: { content: "<command-name>/clear" } },
    { type: "user", message: { content: "said at once" } },
  ];
  files.set(
    path(),
    own
      .map((l) => ({ ...l, timestamp: new Date().toISOString() }))
      .map((l) => JSON.stringify(l) + "\n")
      .join(""),
  );
  await turn("second");
  await turn("third");

  assert.deepEqual(
    calls
      .filter((c) => c.tool === "begin_session")
      .map((c) => c.args.native_id),
    [ONE, TWO],
  );
  assert.match(held.get(`run-${ONE}`) ?? "", /first/);
  assert.doesNotMatch(held.get(`run-${ONE}`) ?? "", /second|third/);
  assert.match(held.get(`run-${TWO}`) ?? "", /said at once[^]*second[^]*third/);
  assert.doesNotMatch(
    held.get(`run-${TWO}`) ?? "",
    /derived-from|local_command|command-name/,
  );
  assert.equal(
    (store.get(`transcript/${ONE} http://localhost 7`) as { ended: boolean })
      .ended,
    true,
  );

  // githost out of reach as the next one starts: said in the log, and all of it goes once it's back.
  await fire("session.end", { reason: "clear", sessionId: TWO });
  id = THREE;
  reached = false;
  await turn("fourth");
  assert.equal(held.get(`run-${THREE}`), undefined);
  assert.ok(logged.some((l) => l.includes("couldn't begin on githost")));
  reached = true;
  await turn("fifth");
  assert.match(held.get(`run-${THREE}`) ?? "", /fourth[^]*fifth/);

  // Quit: Claude Code has closed its connection to githost by then, so nothing is asked of it. The
  // conversation is marked ended, for the next session here to close.
  // What the turn before set going in the background has settled first.
  await new Promise((done) => setTimeout(done, 200));
  const asked = calls.length;
  await fire("session.end", { reason: "prompt_input_exit", sessionId: THREE });
  assert.deepEqual(
    calls
      .slice(asked)
      .filter((c) => ["append_transcript", "end_session"].includes(c.tool))
      .map((c) => `${c.tool} ${String(c.args.session)} ${String(c.args.last)}`),
    [],
  );
  assert.equal(
    (store.get(`transcript/${THREE} http://localhost 7`) as { ended: boolean })
      .ended,
    true,
  );
});
