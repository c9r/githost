// A stand-in for crates/runner at RUNNER_URL, as JobDomain (apps/engine) sends it jobs: it takes
// POST /job and POST /cancel at its door's secret and records them, and runs nothing, so a test
// plays each job by calling home itself (`says`), on the claims that came with the job.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** A job as JobDomain hands it over (crates/runner one.rs JobReq), as far as the tests read it. */
export interface FakeJob {
  readonly repoId: string;
  readonly jobId: number;
  readonly repo: string;
  readonly sha: string;
  /** Its id in the workflow file. */
  readonly job: string;
  readonly workflow: { readonly path: string };
  readonly github: { readonly run_id: string; readonly run_attempt: string };
  /** The job's own report claims: no other job's calls pass on them. */
  readonly reportToken: string;
}

export interface FakeRunner {
  /** What its door takes (RUNNER_SECRET). */
  readonly secret: string;
  readonly url: string;
  /** Each job it took, in order. */
  readonly jobs: FakeJob[];
  /** Each job it was told to cancel, in order. */
  readonly cancels: number[];
  close: () => void;
}

export async function startFakeRunner(): Promise<FakeRunner> {
  const secret = randomBytes(32).toString("hex");
  const jobs: FakeJob[] = [];
  const cancels: number[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => {
      const end = (status: number): void => {
        res.writeHead(status, { "content-type": "application/json" }).end("{}");
      };
      if (req.headers["x-githost-secret"] !== secret) return end(403);
      if (req.method !== "POST") return end(405);
      if (req.url === "/job") {
        jobs.push(JSON.parse(body) as FakeJob);
        return end(202);
      }
      if (req.url === "/cancel") {
        cancels.push((JSON.parse(body) as { jobId: number }).jobId);
        return end(202);
      }
      end(404);
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return {
    secret,
    url: `http://127.0.0.1:${String(port)}`,
    jobs,
    cancels,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
