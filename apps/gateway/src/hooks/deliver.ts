// Webhook fan-out and delivery (MODEL.md §5, `hooks`).
//
// `hooks` consumer: each event → one `hook-deliveries` message per subscribed hook. One Repo DO
// call per repository in the batch (batch ≤ 5), then one sendBatch.
// `hook-deliveries` consumer (batch ≤ 4): per message, one Repo DO call to build the request,
// one fetch, one Repo DO call to record the attempt: at most 12 subrequests. 5xx, timeouts and
// network errors retry with backoff (1 m, 5 m, 30 m, 2 h, 6 h; HOOK_BACKOFF overrides), then
// the delivery gives up; the log keeps every attempt.

import { cutText } from "../text-cut";
import type { Env } from "../env";
import { repoStub } from "../env";
import type { QueueBody, RepoEvent } from "../events/emit";
import { sameShard } from "../events/shards";
import { type DeliveryMessage, deliveryGuid } from "./store";
import { hookTargetRefusal } from "./target";

export const DEFAULT_BACKOFF = [60, 300, 1800, 7200, 21600];
const TIMEOUT_MS = 10_000;
const RESPONSE_EXCERPT = 4096;

export function backoff(env: Env): number[] {
  const v = env.HOOK_BACKOFF?.split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return v !== undefined && v.length > 0 ? v : DEFAULT_BACKOFF;
}

/** `X-Hub-Signature-256`: `sha256=` + hex HMAC-SHA256 of the body with the hook's secret. */
export async function sign(
  secret: string,
  body: string,
  alg: "SHA-256" | "SHA-1" = "SHA-256",
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: alg },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
  );
  return `${alg === "SHA-256" ? "sha256" : "sha1"}=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Events that never go to hooks: internal review refs are not branches anyone subscribes to. */
function deliverable(ev: RepoEvent): boolean {
  if (
    ev.type === "push" &&
    String((ev.payload as { ref?: string }).ref ?? "").startsWith(
      "refs/reviews/",
    )
  )
    return false;
  return true;
}

/**
 * Events per `hooks` invocation, whatever the batch size: at most this many Repo DO calls
 * (one per repository), and with MAX_HOOKS each, ⌈5 × 20 / 100⌉ = 1 sendBatch.
 */
export const HOOK_EVENTS = 5;

export async function hooksConsumer(
  batch: MessageBatch<QueueBody>,
  env: Env,
): Promise<void> {
  const byRepo = new Map<string, RepoEvent[]>();
  // Past the cap (a batch larger than configured): come back for the rest.
  for (const m of batch.messages.slice(HOOK_EVENTS)) m.retry();
  for (const m of batch.messages.slice(0, HOOK_EVENTS)) {
    const ev = m.body as RepoEvent;
    if (ev.type === "githost.state" || !deliverable(ev)) continue;
    const list = byRepo.get(ev.repo.full_name) ?? [];
    list.push(ev);
    byRepo.set(ev.repo.full_name, list);
  }
  const out: DeliveryMessage[] = [];
  for (const [repo, evs] of byRepo) {
    const targets = (await repoStub(env, repo).hookTargets(
      evs.map((e) => ({ seq: e.seq, type: e.type })),
    )) as Record<number, number[]>;
    for (const ev of evs)
      for (const hook of targets[ev.seq] ?? [])
        out.push({
          repo,
          hook,
          seq: ev.seq,
          event: ev.type,
          action: ev.action,
          guid: await deliveryGuid(ev.id, hook),
        });
  }
  const queue = sameShard(env, "HOOK_DELIVERIES", batch.queue);
  if (queue !== undefined)
    for (let i = 0; i < out.length; i += 100)
      await queue.sendBatch(
        out
          .slice(i, i + 100)
          .map((body) => ({ body, contentType: "json" as const })),
      );
}

export interface PreparedDelivery {
  url: string;
  contentType: "json" | "form";
  secret: string | null;
  body: string;
  hookId: number;
  /** Absent for a repository whose DO predates stored ids: the target-id header is left out. */
  repoId: number | undefined;
}

/** Deliver one message: build, sign, send, record. Returns whether to retry. */
export async function deliverOne(
  env: Env,
  m: DeliveryMessage,
  attempt: number,
  send: typeof fetch = (i, o) => fetch(i, o),
): Promise<"done" | "retry"> {
  const stub = repoStub(env, m.repo);
  const p = await stub.prepareDelivery(m);
  if (p === null) return "done"; // hook deleted or deactivated, or event gone
  const headers: Record<string, string> = {
    "content-type":
      p.contentType === "form"
        ? "application/x-www-form-urlencoded"
        : "application/json",
    "user-agent": "GitHub-Hookshot/githost",
    "x-github-event": m.event,
    "x-github-delivery": m.guid,
    "x-github-hook-id": String(p.hookId),
    "x-github-hook-installation-target-type": "repository",
    ...(p.repoId !== undefined
      ? { "x-github-hook-installation-target-id": String(p.repoId) }
      : {}),
  };
  const sent =
    p.contentType === "form" ? `payload=${encodeURIComponent(p.body)}` : p.body;
  if (p.secret !== null) {
    headers["x-hub-signature-256"] = await sign(p.secret, sent);
    headers["x-hub-signature"] = await sign(p.secret, sent, "SHA-1");
  }
  const t0 = Date.now();
  let status = 0;
  let statusText = "";
  let resHeaders: Record<string, string> = {};
  let resBody: string | null = null;
  // Saved before the target check, or the operator's setting changed: refused, not retried.
  let target: URL | undefined;
  try {
    target = new URL(p.url);
  } catch {
    // refused below
  }
  const refused =
    target !== undefined ? hookTargetRefusal(target, env) : "is not a URL";
  try {
    if (refused !== null) statusText = `refused: the URL ${refused}`;
    else {
      const res = await send(p.url, {
        method: "POST",
        headers,
        body: sent,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = res.status;
      statusText =
        res.statusText !== ""
          ? res.statusText
          : res.ok
            ? "OK"
            : `HTTP ${res.status}`;
      resHeaders = Object.fromEntries(res.headers);
      resBody = await excerpt(res);
    }
  } catch (e) {
    // No error detail: it would tell an open port from a closed one, or name an inside host.
    statusText =
      (e as Error).name === "TimeoutError" ? "timed out" : "failed to connect";
  }
  const duration = (Date.now() - t0) / 1000;
  const retry = refused === null && (status === 0 || status >= 500);
  await stub.recordDelivery({
    guid: m.guid,
    hook_id: m.hook,
    event: m.event,
    action: m.action,
    event_seq: m.seq,
    redelivery: m.redeliver !== undefined,
    status_code: status,
    status: statusText,
    duration,
    delivered_at: Date.now(),
    attempt,
    request: { headers, payload: p.body },
    response: { headers: resHeaders, payload: resBody },
  });
  return retry ? "retry" : "done";
}

/** At most RESPONSE_EXCERPT characters of the response (ending in "…" when cut), reading no more than that from it. */
async function excerpt(res: Response): Promise<string> {
  if (res.body === null) return "";
  // A Response body is bytes (workers-types leaves the chunk type `any`).
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  // UTF-8 is at most 4 bytes a character: this many bytes always hold RESPONSE_EXCERPT of them.
  while (n < RESPONSE_EXCERPT * 4) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    n += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  const bytes = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    bytes.set(c, o);
    o += c.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  return cutText(text, RESPONSE_EXCERPT);
}

/** Deliveries per invocation (its max_batch_size): prepare + POST + record each. */
export const HOOK_DELIVERY_BATCH = 4;

export async function deliveryConsumer(
  batch: MessageBatch<DeliveryMessage>,
  env: Env,
  send?: typeof fetch,
): Promise<void> {
  const delays = backoff(env);
  for (const msg of batch.messages.slice(0, HOOK_DELIVERY_BATCH)) {
    const r = await deliverOne(env, msg.body, msg.attempts, send);
    // attempts counts from 1, so it indexes the delay for this retry.
    const delay = delays[msg.attempts - 1];
    if (r === "retry" && msg.attempts <= delays.length)
      msg.retry(delay !== undefined ? { delaySeconds: delay } : {});
    else msg.ack();
  }
  // Past the cap (a misconfigured batch size): come back for the rest.
  for (const msg of batch.messages.slice(HOOK_DELIVERY_BATCH)) msg.retry();
}
