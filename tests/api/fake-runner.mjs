// A stand-in for crates/runner at RUNNER_URL: it accepts /dispatch and /cancel and records them,
// so the API tests can play the runner's side of the contract (program repo, projects/ci/PLAN.md)
// by calling /internal/ci/* themselves. It learns the gateway's internal secret from the
// `x-githost-secret` header of the first request, as the real runner is given it.
import { createServer } from "node:http";

export async function startFakeRunner() {
  const state = { secret: null, dispatches: [], cancels: [], url: "" };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/health") return res.end("ok");
      state.secret ??= req.headers["x-githost-secret"] ?? null;
      if (req.headers["x-githost-secret"] !== state.secret) return (res.statusCode = 403), res.end();
      const v = body ? JSON.parse(body) : {};
      if (req.method === "POST" && req.url === "/dispatch") {
        state.dispatches.push(v);
        res.statusCode = 202;
        return res.end("{}");
      }
      if (req.method === "POST" && req.url === "/cancel") {
        state.cancels.push(v);
        return res.end("{}");
      }
      res.statusCode = 404;
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => server.close();
  return state;
}
