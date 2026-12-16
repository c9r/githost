// A deploy token that may not list the account's queues (`GET /accounts/<id>/queues`) can't deploy a
// queue consumer either: `cf deploy` finds each consumed queue's id by that list, by name. Each
// Worker's own consumers name their queues' ids (`GET …/workers/scripts/<name>/queue-consumers`), so
// for a deploy over a live instance (--keep-live) this stands in front of Cloudflare's API on loopback:
// it answers the list from those, and passes every other request through as it came. A queue no live
// Worker consumes isn't in it, so a consumer this commit adds fails its upload, as one on a missing
// queue would. The fix upstream is the token's: the bare `/queues` beside `/queues/**`.
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

/** One of a Worker's queue consumers, as Cloudflare lists them. */
export interface Consumer {
  type?: string;
  script?: string;
  consumer_id?: string;
  queue_id?: string;
  queue_name?: string;
}

/**
 * A queue as the list answers it, as far as `cf deploy` reads it: its id, and its consumers, which
 * decide whether a Worker's consumer is updated (PUT) or made (POST).
 */
export interface QueueEntry {
  queue_id: string;
  queue_name: string;
  consumers: Consumer[];
}

/** Every queue the Workers consume, by name, from their consumers. */
export async function consumedQueues(
  accountId: string,
  workers: readonly string[],
  get: (path: string) => Promise<Response> = (path) =>
    fetch(`${CLOUDFLARE_API}${path}`, {
      headers: {
        authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN ?? ""}`,
      },
    }),
): Promise<Map<string, QueueEntry>> {
  const queues = new Map<string, QueueEntry>();
  for (const w of workers) {
    const r = await get(
      `/accounts/${accountId}/workers/scripts/${w}/queue-consumers`,
    );
    if (r.status === 404) continue;
    if (!r.ok)
      throw new Error(`${w}'s queue consumers: ${r.status} ${await r.text()}`);
    const body = (await r.json()) as { result?: Consumer[] | null };
    for (const c of body.result ?? []) {
      if (c.queue_id === undefined || c.queue_name === undefined) continue;
      const q = queues.get(c.queue_name) ?? {
        queue_id: c.queue_id,
        queue_name: c.queue_name,
        consumers: [],
      };
      q.consumers.push(c);
      queues.set(c.queue_name, q);
    }
  }
  return queues;
}

/**
 * The list's answer for `search` from `queues`, in the API's envelope: `name` (cf deploy asks for all
 * a Worker consumes at once, `name=a&name=b`) and `page`.
 */
export function queueListAnswer(
  queues: Map<string, QueueEntry>,
  search: URLSearchParams,
): unknown {
  const names = new Set(search.getAll("name"));
  const page = Number(search.get("page") ?? "1");
  const all =
    names.size > 0
      ? [...queues.values()].filter((q) => names.has(q.queue_name))
      : [...queues.values()];
  const result = page === 1 ? all : [];
  return {
    success: true,
    errors: [],
    messages: [],
    result,
    result_info: {
      page,
      per_page: Math.max(all.length, 1),
      count: result.length,
      total_count: all.length,
      total_pages: 1,
    },
  };
}

const readBody = (req: IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    req.on("data", (d: Buffer) => parts.push(d));
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });

/** The stand-in, on loopback: its base URL (for CLOUDFLARE_API_BASE_URL) and how to stop it. */
export async function startQueueNames(
  accountId: string,
  queues: Map<string, QueueEntry>,
): Promise<{ base: string; close: () => Promise<void> }> {
  const listPath = `/client/v4/accounts/${accountId}/queues`;
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://loopback");
      if (req.method === "GET" && url.pathname === listPath) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(queueListAnswer(queues, url.searchParams)));
        return;
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (k !== "host" && k !== "connection" && typeof v === "string")
          headers.set(k, v);
      const body =
        req.method === "GET" || req.method === "HEAD"
          ? undefined
          : await readBody(req);
      const target = `${CLOUDFLARE_API}${url.pathname.replace(/^\/client\/v4/, "")}${url.search}`;
      const method = req.method ?? "GET";
      const r = await fetch(
        target,
        body !== undefined
          ? { method, headers, body: new Uint8Array(body) }
          : { method, headers },
      );
      const out: Record<string, string> = {};
      // fetch has decoded the body, so its framing headers no longer describe it.
      r.headers.forEach((v, k) => {
        if (
          !["content-encoding", "content-length", "transfer-encoding"].includes(
            k,
          )
        )
          out[k] = v;
      });
      res.writeHead(r.status, out);
      res.end(Buffer.from(await r.arrayBuffer()));
    })().catch((e: unknown) => {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          success: false,
          errors: [{ code: 502, message: `queue-names: ${String(e)}` }],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}/client/v4`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
