// A stand-in for Claude's API on loopback, for `serve:system` and what runs on it: it answers the one
// question githost asks of a key as an agent's container starts, GET /v1/models, so that can be walked and
// tested with no network and no real key. It takes a made-up key (sk-ant-stand-in-…), refuses one with
// "refused" in it as Anthropic refuses a key, and answers 529 for one with "away". Any other key is
// refused, so a real one is never taken. Messages aren't answered here: tests/runner/container's
// stand-in does that, for a container.
import { createServer, type Server } from "node:http";

const MADE_UP = /^sk-ant-stand-in-/;

function refused(message: string): string {
  return JSON.stringify({
    type: "error",
    error: { type: "authentication_error", message },
  });
}

/** Start it on 127.0.0.1, on a port of the system's choosing: its origin, and the server to close. */
async function startClaudeKeyStandIn(): Promise<{
  readonly origin: string;
  readonly server: Server;
}> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stand-in");
    const key = String(req.headers["x-api-key"] ?? "");
    const send = (status: number, body: string): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body);
    };
    if (req.method !== "GET" || url.pathname !== "/v1/models")
      return send(404, refused("the stand-in answers GET /v1/models only"));
    if (!MADE_UP.test(key) || key.includes("refused"))
      return send(401, refused("invalid x-api-key"));
    if (key.includes("away"))
      return send(
        529,
        JSON.stringify({
          type: "error",
          error: { type: "overloaded_error", message: "Overloaded" },
        }),
      );
    send(200, JSON.stringify({ data: [], has_more: false }));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("the Claude stand-in has no port");
  return { origin: `http://127.0.0.1:${String(address.port)}`, server };
}

export { startClaudeKeyStandIn };
