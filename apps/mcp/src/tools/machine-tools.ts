// githost's plugin's tools for an agent run on a person's own machine with no runner (requirements
// §7): its run begun and ended there, and its transcript appended by offset once the person has said
// that machine's transcripts go to githost. The plugin hides them from the model: they're the
// plugin's, not the agent's. Each is one call to the agent's own Account, through auth's routes.
import * as MachineClient from "@githost/auth/machine-client";
import type * as Machine from "@githost/auth/machine";
import * as SessionClient from "@githost/auth/session-client";
import { badArguments, object, toolResult, type Tool } from "./tool.ts";

/** One piece at most, in bytes: small beside the 4 MiB request cap, however JSON escapes it. */
const MAX_PIECE = 1 << 20;
/** A machine id or Claude Code session id: what the plugin makes, or anything as plain. */
const ID = /^[A-Za-z0-9-]{8,64}$/;
/** A githost session id. */
const SESSION_ID = /^[0-9a-f]{20}$/;

const PURPOSE = "session";

const PLUGIN = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const beginSession: Tool = {
  name: "begin_session",
  title: "Begin your session on this machine",
  description:
    "For githost's plugin, on a person's own machine with no runner: your run for this Claude Code session, begun the first time and found again after (the same native_id is the same run). `transcripts` says whether its transcript may go up: `githost` once your person said so for this machine, else `unasked` or `machine`, and then it stays on the machine. `agent_id` and `origin` say whose run it is, on which githost.",
  inputSchema: object(
    {
      native_id: { type: "string", description: "Claude Code's session id." },
      machine_id: {
        type: "string",
        description: "This machine's id, as the plugin keeps it.",
      },
      machine_name: {
        type: "string",
        description: "The machine's name, as its person knows it.",
      },
    },
    ["native_id", "machine_id", "machine_name"],
  ),
  annotations: { title: "Begin your session on this machine", ...PLUGIN },
  purpose: PURPOSE,
  bound: 1,
  write: true,
  async handler(a, ctx) {
    const { native_id: nativeId, machine_id: id, machine_name: name } = a;
    if (typeof nativeId !== "string" || !ID.test(nativeId))
      return badArguments("native_id is Claude Code's session id");
    if (typeof id !== "string" || !ID.test(id))
      return badArguments("machine_id is 8 to 64 letters, digits or dashes");
    if (typeof name !== "string" || name.trim() === "")
      return badArguments("machine_name is the machine's name");
    const begun: Machine.Begun = await ctx.call("auth", (token) =>
      MachineClient.beginOnMachine(
        { AccountDomain: ctx.bindings.AccountDomain, token },
        { accountId: ctx.principal.id },
        { nativeId, machine: { id, name } },
      ),
    );
    return toolResult(false, {
      session: begun.session,
      transcripts: begun.transcripts,
      again: begun.again,
      // Whose run it is and on which githost: the plugin keeps what several agents' sessions on one
      // machine have left to send, and sends each agent's as that agent only.
      agent_id: ctx.principal.id,
      origin: ctx.links,
    });
  },
};

const endSession: Tool = {
  name: "end_session",
  title: "End your session on this machine",
  description:
    "For githost's plugin: your session on this machine ended (`ended`), or the plugin is going away without an end (`away`: asleep, and resuming the conversation wakes it).",
  inputSchema: object(
    {
      session: { type: "string", description: "Your session's id." },
      how: { type: "string", enum: ["ended", "away"] },
    },
    ["session", "how"],
  ),
  annotations: { title: "End your session on this machine", ...PLUGIN },
  purpose: PURPOSE,
  bound: 1,
  write: true,
  async handler(a, ctx) {
    const { session, how } = a;
    if (typeof session !== "string" || !SESSION_ID.test(session))
      return badArguments("session is your session's id");
    if (how !== "ended" && how !== "away")
      return badArguments('how is "ended" or "away"');
    await ctx.call("auth", (token) =>
      MachineClient.endOnMachine(
        { AccountDomain: ctx.bindings.AccountDomain, token },
        { accountId: ctx.principal.id },
        { session, how },
      ),
    );
    return toolResult(false, { session, how });
  },
};

const appendTranscript: Tool = {
  name: "append_transcript",
  title: "Append to your transcript",
  description:
    "For githost's plugin: the next piece of your session's transcript (whole JSON lines, scrubbed on the machine), at `offset`, the bytes githost has. Answers `bytes` (now held), `have` (githost holds a different amount: send from there), or `refused`: `not-chosen` (your person hasn't said this machine's transcripts go to githost: keep it on the machine), `closed`, `too-big`, `no-session`. At most 1 MiB a piece; empty `text` asks how much githost has.",
  inputSchema: object(
    {
      session: { type: "string", description: "Your session's id." },
      offset: { type: "integer", minimum: 0 },
      text: { type: "string" },
      last: {
        type: "boolean",
        description: "The session has ended and this is its last piece.",
      },
    },
    ["session", "offset", "text"],
  ),
  annotations: { title: "Append to your transcript", ...PLUGIN },
  purpose: PURPOSE,
  bound: 1,
  write: true,
  async handler(a, ctx) {
    const { session, offset, text } = a;
    if (typeof session !== "string" || !SESSION_ID.test(session))
      return badArguments("session is your session's id");
    if (
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    )
      return badArguments("offset is the byte githost's copy ends at");
    if (typeof text !== "string")
      return badArguments("text is whole JSON lines");
    if (new TextEncoder().encode(text).byteLength > MAX_PIECE)
      return badArguments("text is at most " + String(MAX_PIECE) + " bytes");
    // A question, not an append: where githost's copy ends, and whether it may take more (0 W).
    if (text === "" && a.last !== true) {
      const checked = await ctx.call("auth", (token) =>
        SessionClient.checkTranscript(
          { AccountDomain: ctx.bindings.AccountDomain, token },
          { accountId: ctx.principal.id },
          session,
          { start: offset, length: 0 },
        ),
      );
      return toolResult(
        false,
        "ok" in checked ? { bytes: offset, final: false } : checked,
      );
    }
    const appended = await ctx.call("auth", (token) =>
      SessionClient.appendTranscriptText(
        { AccountDomain: ctx.bindings.AccountDomain, token },
        { accountId: ctx.principal.id },
        session,
        text,
        { start: offset, final: a.last === true },
      ),
    );
    return toolResult(false, appended);
  },
};

export { appendTranscript, beginSession, endSession };
