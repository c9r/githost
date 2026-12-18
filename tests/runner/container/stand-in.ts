// A stand-in for Claude's Messages API, so the real Claude Code can run in the agents' container with
// no key and no model. It answers from what the request holds, which is what makes it evidence: a
// session that resumed with its memory sends its earlier messages, and the answer to RECALL lists
// the notes found in them.
//
// The last thing the person said decides the answer:
//   RUN <command>    a Bash tool call with that command, then what it printed
//   REMEMBER <note>  noted
//   RECALL           every note in the conversation it was sent
//   anything else    "ok"
// Each may be quoted ("  > RUN …"), as githost delivers a message to an agent that's running.
// and a line SPEND <n> in it makes each answer of that turn report n output tokens, to reach a budget.
import type { IncomingMessage, ServerResponse } from "node:http";

type Block = { type: string; text?: string; content?: unknown };
type Message = { role: string; content: string | Block[] };
type Body = {
  output_config?: { effort?: string };
  system?: unknown;
  model: string;
  stream?: boolean;
  messages: Message[];
  tools?: { name: string }[];
};
type Answer = { text: string } | { command: string };

const blocks = (m: Message): Block[] =>
  typeof m.content === "string"
    ? [{ type: "text", text: m.content }]
    : m.content;
const textOf = (m: Message): string =>
  blocks(m)
    .map((b) => (b.type === "text" ? (b.text ?? "") : ""))
    .join("\n");

function answer(body: Body): Answer {
  const last = body.messages.filter((m) => m.role === "user").at(-1);
  if (last === undefined) return { text: "ok" };
  const result = blocks(last).find((b) => b.type === "tool_result");
  if (result !== undefined)
    return { text: `It printed: ${JSON.stringify(result.content)}` };
  const said = textOf(last);
  // Claude Code asks what state the session is in after each turn, and wants JSON.
  if (JSON.stringify(body.system ?? "").includes("which of four states"))
    return {
      text: '{"state":"done","detail":"answered","tempo":"idle","output":{}}',
    };
  const run = /^(?: *> )?RUN (.+)$/m.exec(said)?.[1];
  if (run !== undefined && body.tools?.some((t) => t.name === "Bash") === true)
    return { command: run };
  if (/^(?: *> )?RECALL$/m.test(said)) {
    const notes = body.messages
      .filter((m) => m.role === "user")
      .flatMap((m) => [...textOf(m).matchAll(/^(?: *> )?REMEMBER (.+)$/gm)])
      .map((m) => m[1]);
    return {
      text: `I remember: ${notes.length > 0 ? notes.join("; ") : "nothing"}`,
    };
  }
  return { text: /^(?: *> )?REMEMBER /m.test(said) ? "Noted." : "ok" };
}

/** The output tokens to report: what the person's latest message says to spend. */
function spend(body: Body): number {
  const asked = body.messages
    .filter(
      (m) =>
        m.role === "user" && !blocks(m).some((b) => b.type === "tool_result"),
    )
    .at(-1);
  return Number(
    /^(?: *> )?SPEND (\d+)$/m.exec(
      asked === undefined ? "" : textOf(asked),
    )?.[1] ?? 5,
  );
}

const answers: (Answer & {
  model: string;
  messages: number;
  tools: string[];
  said: string;
})[] = [];
let n = 0;
/** A model nobody has: a person's slip for claude-opus-5-5. */
const NO_SUCH_MODEL = "claude-opus-55";

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (req.method !== "POST" || path !== "/v1/messages") {
    const counts = path === "/v1/messages/count_tokens";
    res.writeHead(counts ? 200 : 404, { "content-type": "application/json" });
    res.end(
      counts
        ? '{"input_tokens":10}'
        : '{"type":"error","error":{"type":"not_found_error","message":"stand-in"}}',
    );
    return;
  }
  const body = JSON.parse(Buffer.concat(chunks).toString()) as Body;
  // As Claude's API answers a model there isn't.
  if (body.model === NO_SUCH_MODEL) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        type: "error",
        error: { type: "not_found_error", message: `model: ${body.model}` },
      }),
    );
    return;
  }
  const a = answer(body);
  answers.push({
    ...a,
    model: `${body.model} ${body.output_config?.effort ?? "none"}`,
    messages: body.messages.length,
    tools: (body.tools ?? []).map((t) => t.name),
    said: textOf(
      body.messages.filter((m) => m.role === "user").at(-1) ?? {
        role: "user",
        content: "",
      },
    ).slice(0, 300),
  });
  n++;
  const tool = "command" in a;
  const block = tool
    ? {
        type: "tool_use",
        id: `toolu_standin_${String(n)}`,
        name: "Bash",
        input: { command: a.command, description: "Run it" },
      }
    : { type: "text", text: a.text };
  const stop_reason = tool ? "tool_use" : "end_turn";
  const usage = { input_tokens: 10, output_tokens: spend(body) };
  const base = {
    id: `msg_standin_${String(n)}`,
    type: "message",
    role: "assistant",
    model: body.model,
    stop_sequence: null,
  };
  if (body.stream !== true) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...base, content: [block], stop_reason, usage }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type: string, o: object): void =>
    void res.write(
      `event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`,
    );
  send("message_start", {
    message: { ...base, content: [], stop_reason: null, usage },
  });
  send("content_block_start", {
    index: 0,
    content_block: tool ? { ...block, input: {} } : { type: "text", text: "" },
  });
  send("content_block_delta", {
    index: 0,
    delta: tool
      ? {
          type: "input_json_delta",
          partial_json: JSON.stringify({
            command: a.command,
            description: "Run it",
          }),
        }
      : { type: "text_delta", text: a.text },
  });
  send("content_block_stop", { index: 0 });
  send("message_delta", {
    delta: { stop_reason, stop_sequence: null },
    usage: { output_tokens: usage.output_tokens },
  });
  send("message_stop", {});
  res.end();
}

export const standIn = { answers, handle };
