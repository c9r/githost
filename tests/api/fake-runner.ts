// A stand-in for crates/runner at RUNNER_URL: it accepts /dispatch and /cancel and records them,
// so the API tests can play the runner's side of the contract (program repo, projects/ci/PLAN.md)
// by calling /internal/ci/* themselves, with the gateway's INTERNAL_SECRET (`secret`): whoever
// starts serve passes it as INTERNAL_SECRET (with RUNNER_URL), and serve gives it to the gateway.
// The runner's own door takes the secret derived from it (`runnerSecret`), as the real runner's;
// each dispatch carries its token (`token`), the real runner's only credential.
import { createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** The runner's side as the tests see it: what it was sent, and switches to steer it. */
export interface FakeRunner<D extends object = Record<string, unknown>> {
  /** The gateway's INTERNAL_SECRET. */
  secret: string;
  /** The secret the runner's own door takes (derived from `secret`). */
  runnerSecret: string;
  /** Each /dispatch body, in order (a job: its token, run, job, attempt, …). */
  dispatches: D[];
  /** Each /cancel body, in order. */
  cancels: Record<string, unknown>[];
  url: string;
  /** Pass a dispatch or cancel on to a real runner at the URL this returns (null: answer here). */
  forward: ((body: Record<string, unknown>) => string | null) | null;
  /** Refuse dispatches (503), as a runner that is still starting. */
  down: boolean;
  /** Take dispatches and never answer, as a runner that hangs (each held until `close`). */
  hang: boolean;
  close: () => void;
}

/** `D`: the dispatch body's shape, as the caller reads it (the runner records the JSON it is sent). */
export async function startFakeRunner<
  D extends object = Record<string, unknown>,
>(): Promise<FakeRunner<D>> {
  const secret = randomBytes(32).toString("hex");
  const runnerSecret = createHmac("sha256", secret)
    .update("githost/ci/runner-inbound/v1")
    .digest("base64url");
  const state: FakeRunner<D> = {
    secret,
    runnerSecret,
    dispatches: [],
    cancels: [],
    url: "",
    forward: null,
    down: false,
    hang: false,
    close: () => {},
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c));
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/health") return res.end("ok");
      if (req.headers["x-githost-secret"] !== runnerSecret)
        return ((res.statusCode = 403), res.end());
      // `down`: refuse dispatches as a runner that is still starting would (the gateway keeps them pending).
      if (state.hang && req.url === "/dispatch") {
        state.dispatches.push(JSON.parse(body) as D);
        return;
      }
      if (state.down && req.url === "/dispatch")
        return ((res.statusCode = 503), res.end("starting"));
      const v = (body !== "" ? JSON.parse(body) : {}) as Record<
        string,
        unknown
      >;
      // A real runner, when a test started one, takes what `forward` picks (end to end).
      const to =
        state.forward !== null &&
        (req.url === "/dispatch" || req.url === "/cancel")
          ? state.forward(v)
          : null;
      if (to !== null) {
        if (req.url === "/dispatch") state.dispatches.push(v as D);
        // Handled to the end here (502 on failure): nothing awaits the forward.
        void fetch(to + req.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-githost-secret": runnerSecret,
          },
          body,
        })
          .then(
            async (r) => ((res.statusCode = r.status), res.end(await r.text())),
          )
          .catch(() => ((res.statusCode = 502), res.end()));
        return;
      }
      if (req.method === "POST" && req.url === "/dispatch") {
        state.dispatches.push(v as D);
        res.statusCode = 202;
        return res.end("{}");
      }
      if (req.method === "POST" && req.url === "/cancel") {
        state.cancels.push(v);
        return res.end("{}");
      }
      res.statusCode = 404;
      return res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = () => (server.closeAllConnections(), server.close());
  return state;
}
