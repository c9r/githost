// stand-in.ts as a Worker, for a deployed githost's CLAUDE_API: agents in real containers, with no key
// and no model. It answers only a made-up key or token (stand-in-…, as the engine sends to anywhere but
// Anthropic), and logs nothing. For a test instance; it comes down after.
//
//   npx wrangler deploy tests/runner/container/stand-in-worker.ts --name <prefix>-claude-stand-in \
//     --compatibility-date 2026-12-01 --compatibility-flags nodejs_compat
import { createServer } from "node:http";
import { httpServerHandler } from "cloudflare:node";
import { standIn } from "./stand-in.ts";

const PORT = 8080;
createServer((req, res) => {
  const { pathname } = new URL(req.url ?? "/", "http://stand-in");
  const { authorization, "x-api-key": key } = req.headers;
  if (
    !/^(?:Bearer )?(?:sk-ant-)?stand-in-/.test(authorization ?? String(key))
  ) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(
      '{"type":"error","error":{"type":"authentication_error","message":"A stand-in, for made-up keys"}}',
    );
    return;
  }
  void standIn.handle(req, res, pathname);
}).listen(PORT);

export default httpServerHandler({ port: PORT });
