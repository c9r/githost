// A stand-in for crates/runner at RUNNER_URL: it accepts /dispatch and /cancel and records them,
// so the API tests can play the runner's side of the contract (program repo, projects/ci/PLAN.md)
// by calling /internal/ci/* themselves, with the gateway's INTERNAL_SECRET (`secret`): whoever
// starts serve passes it as INTERNAL_SECRET (with RUNNER_URL), and serve gives it to the gateway.
// The runner's own door takes the secret derived from it (`runnerSecret`), as the real runner's;
// each dispatch carries its token (`token`), the real runner's only credential.
import { createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";

export async function startFakeRunner() {
  const secret = randomBytes(32).toString("hex");
  const runnerSecret = createHmac("sha256", secret).update("githost/ci/runner-inbound/v1").digest("base64url");
  const state = { secret, runnerSecret, dispatches: [], cancels: [], url: "", forward: null, down: false };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/health") return res.end("ok");
      if (req.headers["x-githost-secret"] !== runnerSecret) return (res.statusCode = 403), res.end();
      // `down`: refuse dispatches as a runner that is still starting would (the gateway keeps them pending).
      if (state.down && req.url === "/dispatch") return (res.statusCode = 503), res.end("starting");
      const v = body ? JSON.parse(body) : {};
      // A real runner, when a test started one, takes what `forward` picks (end to end).
      const to = state.forward && (req.url === "/dispatch" || req.url === "/cancel") ? state.forward(v) : null;
      if (to) {
        if (req.url === "/dispatch") state.dispatches.push(v);
        return fetch(to + req.url, { method: "POST", headers: { "content-type": "application/json", "x-githost-secret": runnerSecret }, body })
          .then(async (r) => ((res.statusCode = r.status), res.end(await r.text())))
          .catch(() => ((res.statusCode = 502), res.end()));
      }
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
