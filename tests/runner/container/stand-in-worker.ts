// stand-in.ts as a Worker, for a deployed githost's CLAUDE_API: agents in real containers, with no key
// and no model. It answers anyone and keeps nothing, so it's for a test instance and comes down after.
//
//   npx wrangler deploy tests/runner/container/stand-in-worker.ts --name <prefix>-claude-stand-in \
//     --compatibility-date 2026-12-01 --compatibility-flags nodejs_compat
import { createServer } from "node:http";
import { httpServerHandler } from "cloudflare:node";
import { standIn } from "./stand-in.ts";

const PORT = 8080;
createServer((req, res) => {
  const { pathname } = new URL(req.url ?? "/", "http://stand-in");
  void standIn.handle(req, res, pathname);
}).listen(PORT);

export default httpServerHandler({ port: PORT });
