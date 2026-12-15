// repo's githost-hook-deliveries consumer (backend-queue). Per message, three subrequests: the
// repository's RepoDomain prepares the request (built and signed there, so the secret never leaves
// it), the POST to the hook's URL, and the RepoDomain records what it saw. Before each send the
// URL is checked again (webhooks-target.ts): a refused one is recorded and never retried. The POST
// follows no redirect and gives up after TIMEOUT_MS; a failure's detail is withheld, since it would
// tell an open port from a closed one. 5xx, timeouts and network errors retry with BACKOFF, at most
// that many times; then the delivery gives up, and the log keeps every attempt. At most
// DELIVERY_BATCH messages run per invocation; a larger batch's rest comes back.
import type { Message, MessageBatch } from "@cloudflare/workers-types";
import type { Env } from "../cloudflare.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Webhooks from "./webhooks.ts";
import type * as WebhooksOps from "./webhooks-ops.ts";
import { DELIVERY_BATCH, HOOK_DELIVERIES } from "./webhooks-routes.ts";
import { targetRefusal } from "./webhooks-target.ts";

/** Seconds before each retry (main's 1 m, 5 m, 30 m, 2 h, 6 h): at most this many retries. */
const BACKOFF: readonly number[] = [60, 300, 1800, 7200, 21600];
const TIMEOUT_MS = 10_000;
/** Characters of a response kept, read as at most four times as many bytes. */
const RESPONSE_EXCERPT = 4096;

/** The RepoDomain a delivery goes through, and the send: the Worker's own unless a test gives fakes. */
interface DeliveryPorts {
  readonly domain: (repoId: number) => {
    fetch(input: string, init: RequestInit): Promise<Response>;
  };
  readonly send: (url: string, init: RequestInit) => Promise<Response>;
  readonly now: () => number;
}

function portsFromEnv(env: Env): DeliveryPorts {
  return {
    domain: (repoId) => env.RepoDomain.getByName("r" + String(repoId)),
    send: (url, init) => fetch(url, init),
    now: () => Date.now(),
  };
}

function isMessage(v: unknown): v is Webhooks.DeliveryMessage {
  if (typeof v !== "object" || v === null) return false;
  const n = (k: string) => typeof Reflect.get(v, k) === "number";
  const s = (k: string) => typeof Reflect.get(v, k) === "string";
  const orNull = (k: string, t: "number" | "string") =>
    Reflect.get(v, k) === null || typeof Reflect.get(v, k) === t;
  return (
    n("repoId") &&
    n("webhookId") &&
    s("event") &&
    s("guid") &&
    orNull("action", "string") &&
    orNull("eventSeq", "number") &&
    orNull("redeliver", "number")
  );
}

async function domainCall(
  env: Env,
  ports: DeliveryPorts,
  m: Webhooks.DeliveryMessage,
  path: string,
  body: unknown,
): Promise<Response> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: {
      kind: "service",
      purpose: HOOK_DELIVERIES.purpose,
      anonymous: true,
    },
    rid: m.guid,
  });
  return ports
    .domain(m.repoId)
    .fetch("https://repo.local/webhooks/" + String(m.webhookId) + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
}

/** At most RESPONSE_EXCERPT characters of the body, reading no more than four bytes a character. */
async function excerpt(res: Response): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  while (n < RESPONSE_EXCERPT * 4) {
    // A byte stream's chunks are Uint8Array (as ci-http.ts reads them); done, there's none.
    const read: unknown = await reader.read();
    const value: unknown =
      typeof read === "object" && read !== null
        ? Reflect.get(read, "value")
        : undefined;
    if (!(value instanceof Uint8Array)) break;
    chunks.push(value);
    n += value.byteLength;
  }
  await reader.cancel().catch(() => undefined);
  const bytes = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    bytes.set(c, o);
    o += c.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  return text.length > RESPONSE_EXCERPT
    ? text.slice(0, RESPONSE_EXCERPT) + "…"
    : text;
}

interface Sent {
  readonly statusCode: number;
  readonly status: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly payload: string | null;
  /** Whether another attempt could go differently: no response, or a 5xx. */
  readonly retry: boolean;
}

/** Send the prepared request, if its URL is still one a hook may deliver to. */
async function send(
  ports: DeliveryPorts,
  p: Extract<WebhooksOps.Prepared, { kind: "send" }>,
): Promise<Sent> {
  const refused = targetRefusal(p.url);
  if (refused !== null)
    return {
      statusCode: 0,
      status: "refused: the URL " + refused,
      headers: {},
      payload: null,
      retry: false,
    };
  try {
    const res = await ports.send(p.url, {
      method: "POST",
      headers: p.headers,
      body: p.body,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return {
      statusCode: res.status,
      status:
        res.statusText !== ""
          ? res.statusText
          : res.ok
            ? "OK"
            : "HTTP " + String(res.status),
      headers: Object.fromEntries(res.headers),
      payload: await excerpt(res),
      retry: res.status >= 500,
    };
  } catch (error) {
    // No detail: it would tell an open port from a closed one, or name a host inside.
    return {
      statusCode: 0,
      status:
        error instanceof Error && error.name === "TimeoutError"
          ? "timed out"
          : "failed to connect",
      headers: {},
      payload: null,
      retry: true,
    };
  }
}

function isPrepared(v: unknown): v is WebhooksOps.Prepared {
  if (typeof v !== "object" || v === null) return false;
  const kind: unknown = Reflect.get(v, "kind");
  return (
    ((kind === "send" &&
      typeof Reflect.get(v, "url") === "string" &&
      typeof Reflect.get(v, "body") === "string") ||
      (kind === "refused" && typeof Reflect.get(v, "status") === "string")) &&
    typeof Reflect.get(v, "payload") === "string"
  );
}

/** One delivery: prepare, send, record. Whether to retry it. */
async function deliver(
  env: Env,
  ports: DeliveryPorts,
  m: Webhooks.DeliveryMessage,
  attempt: number,
): Promise<"done" | "retry"> {
  const prepared = await domainCall(env, ports, m, "/prepare", m);
  if (prepared.status === 204) {
    await prepared.body?.cancel();
    return "done";
  }
  if (!prepared.ok) {
    await prepared.body?.cancel();
    // The Domain refused the message (4xx): another attempt wouldn't change it.
    return prepared.status >= 500 ? "retry" : "done";
  }
  const p: unknown = await prepared.json();
  if (!isPrepared(p)) return "done";
  const t0 = ports.now();
  const sent: Sent =
    p.kind === "send"
      ? await send(ports, p)
      : {
          statusCode: 0,
          status: p.status,
          headers: {},
          payload: null,
          retry: false,
        };
  const result: Webhooks.DeliveryResult = {
    message: m,
    attempt,
    statusCode: sent.statusCode,
    status: sent.status,
    durationMs: Math.max(0, Math.round(ports.now() - t0)),
    request: { headers: p.headers, payload: p.payload },
    response: { headers: sent.headers, payload: sent.payload },
  };
  const recorded = await domainCall(env, ports, m, "/deliveries", result);
  await recorded.body?.cancel();
  return sent.retry ? "retry" : "done";
}

/** One batch: each delivery acked or retried on its own, with its backoff. */
async function processBatch(
  env: Env,
  batch: MessageBatch<unknown>,
  ports: DeliveryPorts = portsFromEnv(env),
): Promise<void> {
  for (const message of batch.messages.slice(0, DELIVERY_BATCH))
    await one(env, ports, message);
  // Past the cap (a misconfigured batch size): come back for the rest.
  for (const message of batch.messages.slice(DELIVERY_BATCH)) message.retry();
}

async function one(
  env: Env,
  ports: DeliveryPorts,
  message: Message<unknown>,
): Promise<void> {
  const body = message.body;
  if (!isMessage(body)) {
    console.warn(
      "githost-hook-deliveries: a message this deploy can't read, dropped",
    );
    message.ack();
    return;
  }
  let r: "done" | "retry";
  try {
    r = await deliver(env, ports, body, message.attempts);
  } catch (error) {
    console.error("githost-hook-deliveries:", error);
    r = "retry";
  }
  // attempts counts from 1, so it indexes this retry's delay.
  const delay = BACKOFF[message.attempts - 1];
  if (r === "retry" && delay !== undefined)
    message.retry({ delaySeconds: delay });
  else message.ack();
}

export type { DeliveryPorts };
export { BACKOFF, RESPONSE_EXCERPT, TIMEOUT_MS, processBatch };
