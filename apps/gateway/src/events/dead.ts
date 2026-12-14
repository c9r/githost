// `dead`: what the platform's queues gave up on (each one's dead_letter_queue, githost-dead). An
// event the index never applied is a fact a tenant holds stale: a removal it never saw keeps
// someone reading. Each dead event is noted as lost in its tenant (Tenant.noteLost), which resyncs
// that repository or org from its source on its next alarm, so every real loss is repaired at a
// cost proportional to losses. Other bodies (deliveries, webhooks, CI, wakes) are only logged. The
// messages are acked: the log line is what's kept of them.
import type { MessageBatch } from "@cloudflare/workers-types";
import type { Env } from "../env";
import { tenantStub } from "../env";
import {
  isOrgEvent,
  isRepoEvent,
  type QueueBody,
  type RepoEvent,
} from "./emit";

/** Dead messages one invocation takes: at most one Tenant call each, so ≤ DEAD_BATCH subrequests. */
export const DEAD_BATCH = 8;

/** A lost event as its tenant notes it: a repository's (`org` false, `id` its id) or an org's own. */
export interface Lost {
  org: boolean;
  id: number;
  seq: number;
  /** An org event's account: its login, and its type where the envelope carries it. */
  login?: string | undefined;
  type?: string | undefined;
}

/** The tenant and the lost seq a dead body names, or undefined for anything else. */
export function lostOf(
  body: unknown,
): { tenant: number; lost: Lost } | undefined {
  if (typeof body !== "object" || body === null || !("type" in body))
    return undefined;
  const b = body as QueueBody;
  if (b.type === "githost.state") return undefined;
  const seq = (b as RepoEvent).seq;
  if (typeof seq !== "number") return undefined;
  if (isRepoEvent(b)) {
    const { id, tenant } = b.repo;
    return id === undefined || tenant === undefined
      ? undefined
      : { tenant, lost: { org: false, id, seq } };
  }
  if (isOrgEvent(b)) {
    const { id, tenant } = b.organization;
    if (id === undefined || tenant === undefined) return undefined;
    const { login, type } = b.organization;
    return { tenant, lost: { org: true, id, seq, login, type } };
  }
  return undefined;
}

/** A dead body, for the log: its kind and what it was about. */
function describe(body: unknown): string {
  if (typeof body !== "object" || body === null)
    return "a body that isn't an object";
  const b = body as Record<string, unknown>;
  // The wake queue's (src/runners/wake-consumer.ts): an agent left asleep with deliveries waiting.
  if (typeof b.agent === "string")
    return `${b.took === true ? "took" : "wake"} ${b.agent}`;
  const kind = [b.type, b.action]
    .filter((x) => typeof x === "string")
    .join(".");
  const about =
    (b.repo as { full_name?: unknown } | null | undefined)?.full_name ??
    (b.organization as { login?: unknown } | undefined)?.login;
  return `${kind === "" ? "unknown" : kind}${typeof about === "string" ? ` ${about}` : ""}${typeof b.seq === "number" ? ` seq ${b.seq}` : ""}`;
}

export async function deadConsumer(
  batch: MessageBatch<QueueBody>,
  env: Env,
): Promise<void> {
  const byTenant = new Map<number, Lost[]>();
  for (const [i, m] of batch.messages.entries()) {
    // A batch larger than configured: the rest come back.
    if (i >= DEAD_BATCH) {
      m.retry();
      continue;
    }
    console.error(`dead letter: ${describe(m.body)}`);
    const l = lostOf(m.body);
    if (l !== undefined)
      byTenant.set(l.tenant, [...(byTenant.get(l.tenant) ?? []), l.lost]);
  }
  await Promise.all(
    [...byTenant].map(([t, lost]) => tenantStub(env, t).noteLost(lost)),
  );
}
