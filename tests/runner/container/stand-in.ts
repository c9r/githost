// A stand-in for Claude's Messages API, so the real Claude Code can run in the agents' container with
// no key and no model. It answers from what the request holds, which is what makes it evidence: a
// session that resumed with its memory sends its earlier messages, and the answer to RECALL lists
// the notes found in them.
//
//   node stand-in.ts <port> [log file]
//
// The last thing the person said decides the answer:
//   RUN <command>    a Bash tool call with that command, then what it printed
//   REMEMBER <note>  noted
//   RECALL           every note in the conversation it was sent
//   anything else    "ok"
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

type Block = { type: string; text?: string; content?: unknown };
type Message = { role: string; content: string | Block[] };
type Body = {
  model: string;
  stream?: boolean;
  messages: Message[];
  tools?: { name: string }[];
};

const blocks = (m: Message): Block[] =>
  typeof m.content === "string"
    ? [{ type: "text", text: m.content }]
    : m.content;
const textOf = (m: Message): string =>
  blocks(m)
    .map((b) => (b.type === "text" ? (b.text ?? "") : ""))
    .join("\n");

function answer(body: Body): { text?: string; command?: string } {
  const last = body.messages.filter((m) => m.role === "user").at(-1);
  if (last === undefined) return { text: "ok" };
  const result = blocks(last).find((b) => b.type === "tool_result");
  if (result !== undefined)
    return { text: `It printed: ${JSON.stringify(result.content)}` };
  const said = textOf(last);
  const run = /^RUN (.+)$/m.exec(said)?.[1];
  if (run !== undefined && body.tools?.some((t) => t.name === "Bash"))
    return { command: run };
  if (/^RECALL$/m.test(said)) {
    const notes = body.messages
      .filter((m) => m.role === "user")
      .flatMap((m) => [...textOf(m).matchAll(/^REMEMBER (.+)$/gm)])
      .map((m) => m[1]);
    return { text: `I remember: ${notes.join("; ") || "nothing"}` };
  }
  return { text: /^REMEMBER /m.test(said) ? "Noted." : "ok" };
}

const [port = "9000", log] = process.argv.slice(2);
let n = 0;
createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const note = (o: object): void => {
      const line = JSON.stringify({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization ?? req.headers["x-api-key"] ?? null,
        ...o,
      });
      if (log !== undefined) appendFileSync(log, line + "\n");
      else console.log(line);
    };
    const path = (req.url ?? "").split("?")[0];
    if (req.method !== "POST" || path !== "/v1/messages") {
      note({});
      res.writeHead(path === "/v1/messages/count_tokens" ? 200 : 404, {
        "content-type": "application/json",
      });
      res.end(
        path === "/v1/messages/count_tokens"
          ? '{"input_tokens":10}'
          : '{"type":"error","error":{"type":"not_found_error","message":"stand-in"}}',
      );
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Body;
    const a = answer(body);
    note({ model: body.model, messages: body.messages.length, answer: a });
    const id = `msg_standin_${String(++n)}`;
    const block =
      a.command === undefined
        ? { type: "text", text: a.text ?? "" }
        : {
            type: "tool_use",
            id: `toolu_standin_${String(n)}`,
            name: "Bash",
            input: { command: a.command, description: "Run it" },
          };
    const stop = a.command === undefined ? "end_turn" : "tool_use";
    const usage = { input_tokens: 10, output_tokens: 5 };
    const base = {
      id,
      type: "message",
      role: "assistant",
      model: body.model,
      stop_sequence: null,
    };
    if (body.stream !== true) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ ...base, content: [block], stop_reason: stop, usage }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, o: object): void =>
      void res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
    send("message_start", {
      message: { ...base, content: [], stop_reason: null, usage },
    });
    const start =
      block.type === "text"
        ? { type: "text", text: "" }
        : { ...block, input: {} };
    const delta =
      a.command === undefined
        ? { type: "text_delta", text: a.text ?? "" }
        : {
            type: "input_json_delta",
            partial_json: JSON.stringify(block.input),
          };
    send("content_block_start", { index: 0, content_block: start });
    send("content_block_delta", { index: 0, delta });
    send("content_block_stop", { index: 0 });
    send("message_delta", {
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: 5 },
    });
    send("message_stop", {});
    res.end();
  });
}).listen(Number(port), "0.0.0.0");
