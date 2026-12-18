// What answers http://gateway.internal in run.ts: the runner protocol with a scripted queue, the
// agent's saved memory, and the stand-in for Claude. It runs in a container of its own beside the
// agent's and keeps everything in memory, so it outlives the agent's containers as githost does.
//
//   POST /test/job {…}     queue a job
//   POST /test/away {away, status?}   what starts with this path answers 503, or `status`; null, and
//                          nothing does
//   GET  /test/state       what it has been told and holds
import { createServer, type IncomingMessage } from "node:http";
import { startStub } from "../../../plugins/githost/test/stub.ts";
import { standIn } from "./stand-in.ts";

// githost's own tools, as the plugin asks for them. Without an answer about the budget the plugin
// sends nothing to the model, as it should.
const mcp = await startStub();
mcp.setBudget({ budget_usd: 25, spent_usd: 0, headroom_usd: 25 });

type Job = { id: string; kind: string; session: string } & Record<
  string,
  unknown
>;

const jobs: Job[] = [];
const acks: Record<string, unknown> = {};
const states: {
  session: string;
  state: string;
  why?: string;
  saves: number;
}[] = [];
const reports: unknown[] = [];
const disk = new Map<string, Buffer>();
/** Paths that answer 503, as while githost is away: "/disk/", "/" for all of it. */
let away: string | null = null;
let awayStatus = 503;
const transcripts = new Map<string, Buffer>();
/** Every credential the container sent, by where it sent it. */
const sent = {
  runner: new Set<string>(),
  claude: new Set<string>(),
  disk: new Set<string>(),
};
/** When each session started. */
const started = new Map<string, string>();
let saves = 0;
/** What was asked while away, and when. */
const refused: string[] = [];

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? "/", "http://gateway.internal");
    const path = url.pathname;
    const json = (v: unknown, status = 200): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(v));
    };
    const cred = req.headers.authorization ?? "none";
    if (path === "/test/transcript") {
      const t = transcripts.get(url.searchParams.get("session") ?? "");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(t ?? "");
      return;
    }
    if (path === "/test/state")
      return json({
        acks,
        states,
        saves,
        waiting: jobs.length,
        reports: reports.at(-1) ?? null,
        warnings: reports.flatMap(
          (r) => (r as { warnings?: string[] }).warnings ?? [],
        ),
        disk: Object.fromEntries([...disk].map(([k, v]) => [k, v.length])),
        transcripts: Object.fromEntries(
          [...transcripts].map(([k, v]) => [k, v.length]),
        ),
        answers: standIn.answers,
        refused,
        usage: mcp.usage.length,
        sent: {
          runner: [...sent.runner],
          claude: [...sent.claude],
          disk: [...sent.disk],
        },
      });
    if (path === "/test/away") {
      const asked = JSON.parse((await body(req)).toString()) as {
        away: string | null;
        status?: number;
      };
      away = asked.away;
      awayStatus = asked.status ?? 503;
      return json({});
    }
    if (away !== null && !path.startsWith("/test/") && path.startsWith(away)) {
      refused.push(`${new Date().toISOString().slice(11, 19)} ${path}`);
      return json(
        { type: "error", error: { type: "api_error", message: "away" } },
        awayStatus,
      );
    }
    if (path === "/test/job") {
      jobs.push(JSON.parse((await body(req)).toString()) as Job);
      return json({});
    }
    if (path === "/mcp" && req.headers.host !== "mcp.githost.internal") {
      // A deployed githost sends this to its sign-in page: MCP has a host of its own.
      res.writeHead(303, { location: "/signin" });
      res.end();
      return;
    }
    if (path === "/mcp") {
      const answer = await fetch(mcp.url, {
        method: req.method ?? "POST",
        ...(req.method === "POST"
          ? { body: new Uint8Array(await body(req)) }
          : {}),
      });
      res.writeHead(answer.status, {
        "content-type":
          answer.headers.get("content-type") ?? "application/json",
      });
      res.end(Buffer.from(await answer.arrayBuffer()));
      return;
    }
    if (path.startsWith("/claude/")) {
      sent.claude.add(
        `authorization=${cred} x-api-key=${String(req.headers["x-api-key"] ?? "none")}`,
      );
      return standIn.handle(req, res, path.slice("/claude".length));
    }
    if (path.startsWith("/disk/")) {
      sent.disk.add(cred);
      const name = path.slice("/disk/".length);
      // What's saved, all on one page: what githostd sweeps against its manifest.
      if (name === "" && req.method === "GET")
        return json({ names: [...disk.keys()], cursor: null });
      if (req.method === "PUT") {
        disk.set(name, await body(req));
        if (name === "manifest") saves++;
        return json({});
      }
      if (req.method === "DELETE") return json({ deleted: disk.delete(name) });
      const found = disk.get(name);
      if (found === undefined) return json({}, 404);
      res.writeHead(200);
      res.end(found);
      return;
    }
    if (!path.startsWith("/api/runner"))
      return json({ error: "stand-in" }, 404);
    sent.runner.add(cred);
    if (path === "/api/runner")
      return json({
        ...{ id: "r1", name: "a1", capacity: 1, sessions: [] },
        mcp_url: "http://mcp.githost.internal/mcp",
      });
    if (path === "/api/runner/jobs/take") {
      const { wait } = JSON.parse((await body(req)).toString()) as {
        wait: number;
      };
      for (
        let i = 0;
        i < Math.min(wait, 5) * 10 && jobs.length === 0 && !res.destroyed;
        i++
      )
        await new Promise((r) => setTimeout(r, 100));
      // A killed container's call stays here a moment; it mustn't take the next one's job.
      const job = res.destroyed ? null : (jobs.shift() ?? null);
      // The agent's live session, as githost's `session` tool tells the plugin.
      if (job !== null && job.kind !== "stop") {
        if (!started.has(job.session))
          started.set(job.session, new Date().toISOString());
        mcp.setSession({
          id: job.session,
          state: "working",
          started_at: started.get(job.session),
          started_by: "maya",
        });
      }
      return json({ job });
    }
    const ack = /^\/api\/runner\/jobs\/([^/]+)\/ack$/.exec(path)?.[1];
    if (ack !== undefined) {
      acks[ack] = JSON.parse((await body(req)).toString());
      return json({});
    }
    const [, session = "", what] =
      /^\/api\/runner\/sessions\/([^/]+)\/(\w+)$/.exec(path) ?? [];
    if (what === "token")
      return json({
        token: "gha_for-this-session",
        expires_at: Math.floor(Date.now() / 1000) + 3600,
      });
    if (what === "state") {
      const { state, why } = JSON.parse((await body(req)).toString()) as {
        state: string;
        why?: string;
      };
      states.push({
        session,
        state,
        ...(why === undefined ? {} : { why }),
        saves,
      });
      return json({});
    }
    if (what === "transcript") {
      const have = transcripts.get(session) ?? Buffer.alloc(0);
      if (Number(url.searchParams.get("offset")) !== have.length)
        return json({ have: have.length }, 409);
      transcripts.set(session, Buffer.concat([have, await body(req)]));
      return json({});
    }
    if (path === "/api/runner/report") {
      reports.push(JSON.parse((await body(req)).toString()));
      return json({ stop: [], unknown: [] });
    }
    return json({ error: "stand-in" }, 404);
  })().catch((e: unknown) => {
    res.writeHead(500);
    res.end(String(e));
  });
}).listen(80, "0.0.0.0", () => console.log("gateway ready"));
