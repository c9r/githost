// What a container's deploy token can't reach, for a deploy over a live instance (--keep-live): this
// stands in front of Cloudflare's API on loopback for the few calls `cf deploy` makes that the token
// refuses, and passes every other request through as it came. Each is a gap in the token's calls
// (projects/selfhost/notebooks/deps.md), and goes once the token has it:
//
//   - `GET /accounts/<id>/queues?name=…`: cf finds each consumed queue's id, and its consumers, by
//     name. Each live Worker's own consumers name them (`…/workers/scripts/<name>/queue-consumers`),
//     so the list is answered from those. A queue no live Worker consumes isn't in it, so a consumer
//     this commit adds on a new queue fails, as one on a missing queue would.
//   - `GET /zones?name=…`: the zone of a Worker's routes, answered from --zone-id.
//   - `GET /zones/<zone>/workers/routes`: when the token may not set a Worker's routes in one call
//     (`PUT …/workers/scripts/<name>/routes`, refused for want of zone permission), cf sets them one
//     by one, skipping each one the zone already routes to that Worker. The routes a live Worker asks
//     for are answered as its own, since the deploy that made it set them: `assumed` names each, so
//     the deploy says so. A route this commit adds isn't made; the deploy's end check finds it.
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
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

/** Whether the token may list the account's queues itself, so that gap is closed. */
export async function tokenListsQueues(
  accountId: string,
  get: (path: string) => Promise<Response> = (path) =>
    fetch(`${CLOUDFLARE_API}${path}`, {
      headers: {
        authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN ?? ""}`,
      },
    }),
): Promise<boolean> {
  const r = await get(`/accounts/${accountId}/queues?per_page=1`);
  await r.body?.cancel();
  return r.ok;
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
/** A zone, as far as cf reads it in a lookup by name. */
export interface ZoneRef {
  id: string;
  name: string;
}

/** The patterns a `PUT …/routes` body names. */
export function routePatterns(body: string): string[] {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((r: unknown) =>
      typeof r === "string"
        ? [r]
        : typeof r === "object" &&
            r !== null &&
            "pattern" in r &&
            typeof r.pattern === "string"
          ? [r.pattern]
          : [],
    );
  } catch {
    return [];
  }
}

/** The stand-in, on loopback: its base URL (for CLOUDFLARE_API_BASE_URL), what it assumed, and how to stop it. */
export async function startApiGaps({
  accountId,
  queues,
  zone,
}: {
  accountId: string;
  /** Left out once the token can list queues itself: then its own answers pass through. */
  queues?: Map<string, QueueEntry> | undefined;
  zone?: ZoneRef | undefined;
}): Promise<{
  base: string;
  /** Each route answered as in place without being read: `<pattern> → <worker>`. */
  assumed: string[];
  close: () => Promise<void>;
}> {
  const listPath = `/client/v4/accounts/${accountId}/queues`;
  const routesPut = new RegExp(
    `^/client/v4/accounts/${accountId}/workers/scripts/([^/]+)/routes$`,
  );
  /** The routes each Worker asked for, as cf asked to set them. */
  const asked = new Map<string, string[]>();
  const assumed: string[] = [];
  const json = (res: ServerResponse, v: unknown) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(v));
  };
  const envelope = (result: unknown) => ({
    success: true,
    errors: [],
    messages: [],
    result,
  });
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://loopback");
      if (
        req.method === "GET" &&
        url.pathname === listPath &&
        queues !== undefined
      ) {
        json(res, queueListAnswer(queues, url.searchParams));
        return;
      }
      if (
        req.method === "GET" &&
        url.pathname === "/client/v4/zones" &&
        zone !== undefined
      ) {
        const name = url.searchParams.get("name");
        json(
          res,
          envelope(
            name === zone.name
              ? [{ id: zone.id, name: zone.name, account: { id: accountId } }]
              : [],
          ),
        );
        return;
      }
      if (
        req.method === "GET" &&
        zone !== undefined &&
        url.pathname === `/client/v4/zones/${zone.id}/workers/routes`
      ) {
        const routes = [...asked].flatMap(([script, patterns]) =>
          patterns.map((pattern, i) => {
            const line = `${pattern} → ${script}`;
            if (!assumed.includes(line)) assumed.push(line);
            return { id: `${script}-${i}`, pattern, script };
          }),
        );
        json(res, envelope(routes));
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
      const put = req.method === "PUT" ? routesPut.exec(url.pathname) : null;
      if (put !== null && body !== undefined)
        asked.set(put[1]!, routePatterns(body.toString("utf8")));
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
          errors: [{ code: 502, message: `api-gaps: ${String(e)}` }],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // It serves cf's calls only while the deploy waits on them: it never keeps the deploy running.
  server.unref();
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}/client/v4`,
    assumed,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
