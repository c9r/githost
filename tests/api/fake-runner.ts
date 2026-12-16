// A stand-in for crates/runner at RUNNER_URL, speaking the system's runner protocol: the engine's
// JobDomain (apps/engine/src/job-domain.ts), where no Container runs, POSTs each job, whole, to
// RUNNER_URL/job and a stop to /cancel, with RUNNER_SECRET as x-githost-secret. Whoever starts
// serve:system passes RUNNER_URL and RUNNER_SECRET (`secret`), and serve starts no runner of its own
// (scripts/serve-system.ts). The tests then play the runner's side: each job carries its report
// claims (`reportToken`), the runner's only credential, for /api/runner/ci/jobs/:repoId/:jobId/….
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** The runner's side as the tests see it: what it was sent, and switches to steer it. */
export interface FakeRunner<D extends object = Record<string, unknown>> {
  /** RUNNER_SECRET: what JobDomain sends at the runner's door (and a real runner is started with). */
  secret: string;
  /** Each /job body, in order (crates/runner one.rs JobReq: repoId, jobId, key, reportToken, …). */
  dispatches: D[];
  /** Each /cancel body, in order ({repoId, jobId}). */
  cancels: Record<string, unknown>[];
  /** Each /job body refused while `down`, in order. */
  refused: D[];
  url: string;
  /** Pass a job or cancel on to a real runner at the URL this returns (null: answer here). */
  forward: ((body: Record<string, unknown>) => string | null) | null;
  /** Refuse jobs (503), as a runner that is still starting. */
  down: boolean;
  /** Take jobs and never answer, as a runner that hangs (each held until `close`). */
  hang: boolean;
  close: () => void;
}

/** `D`: the job body's shape, as the caller reads it (the runner records the JSON it is sent). */
export async function startFakeRunner<
  D extends object = Record<string, unknown>,
>(): Promise<FakeRunner<D>> {
  const secret = randomBytes(32).toString("hex");
  const state: FakeRunner<D> = {
    secret,
    dispatches: [],
    cancels: [],
    refused: [],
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
      if (req.headers["x-githost-secret"] !== secret)
        return ((res.statusCode = 403), res.end());
      if (state.hang && req.url === "/job") {
        state.dispatches.push(JSON.parse(body) as D);
        return;
      }
      // `down`: refuse jobs as a runner that is still starting would (JobDomain tries again later).
      if (state.down && req.url === "/job") {
        state.refused.push(JSON.parse(body) as D);
        return ((res.statusCode = 503), res.end("starting"));
      }
      const v = (body !== "" ? JSON.parse(body) : {}) as Record<
        string,
        unknown
      >;
      // A real runner, when a test started one, takes what `forward` picks (end to end).
      const to =
        state.forward !== null && (req.url === "/job" || req.url === "/cancel")
          ? state.forward(v)
          : null;
      if (to !== null) {
        if (req.url === "/job") state.dispatches.push(v as D);
        else state.cancels.push(v);
        // Handled to the end here (502 on failure): nothing awaits the forward.
        void fetch(to + req.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-githost-secret": secret,
          },
          body,
        })
          .then(
            async (r) => ((res.statusCode = r.status), res.end(await r.text())),
          )
          .catch(() => ((res.statusCode = 502), res.end()));
        return;
      }
      if (req.method === "POST" && req.url === "/job") {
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

/** What a job carries that its reports need: where they go, and their only credential. */
export interface Reporting {
  readonly repoId: string | number;
  readonly jobId: string | number;
  readonly reportToken: string;
}

/**
 * One of a job's calls home, as crates/runner makes it (gateway.rs): `${base}/api/runner/ci/jobs/
 * <repoId>/<jobId><sub>` on its report claims. A JSON `body` is sent as JSON; a string or bytes, raw.
 */
export async function reportCall(
  base: string,
  job: Reporting,
  method: string,
  sub: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string; json: unknown }> {
  const raw = typeof body === "string" || body instanceof Uint8Array;
  const res = await fetch(
    `${base}/api/runner/ci/jobs/${String(job.repoId)}/${String(job.jobId)}${sub}`,
    {
      method,
      headers: {
        authorization: `Bearer ${job.reportToken}`,
        ...(body !== undefined && !raw
          ? { "content-type": "application/json" }
          : {}),
        ...headers,
      },
      body: body === undefined ? null : raw ? body : JSON.stringify(body),
    },
  );
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, json };
}
