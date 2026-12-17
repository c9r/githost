// repo's githost-pack-jobs consumer (backend-queue): each engine report goes to its repository's
// RepoDomain, POST /packs/jobs/:job_id, under repo's own service claim (jobs.ts's PACK_JOBS). One
// subrequest per message. Acked once the Domain answers: recorded, or refused for good (a 4xx: a job
// it never started, a malformed report, a deleted repository), which a retry wouldn't change.
// Anything else (the Domain unreachable, a 5xx) is retried, then dead-lettered. A report too large
// for a message (engine.ts REPORT_INLINE_MAX) comes as where it's stored: read back first, and
// deleted once delivered, so a message is at most three subrequests.
import type { Message, MessageBatch } from "@cloudflare/workers-types";
import { reportKey } from "@githost/engine/contract";
import type { Env } from "../cloudflare.ts";
import { mintRepoSeal } from "../repo/mint.ts";

/** A report's repository: a storage key, which names its RepoDomain. */
const STORAGE_KEY = /^r[0-9]+$/;

async function deliver(env: Env, message: Message<unknown>): Promise<void> {
  const body = message.body;
  const repo: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "repo")
      : undefined;
  const jobId: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "job_id")
      : undefined;
  if (
    typeof repo !== "string" ||
    !STORAGE_KEY.test(repo) ||
    typeof jobId !== "string"
  ) {
    console.warn(
      `githost-pack-jobs: a report without its repository or job, dropped`,
    );
    message.ack();
    return;
  }
  const stored: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "stored")
      : undefined;
  let report: unknown = body;
  if (stored !== undefined) {
    // Only where this job's report goes: a message names no other object.
    if (stored !== reportKey(repo, jobId)) {
      console.warn(
        `githost-pack-jobs: ${repo} job ${jobId}: a stored report elsewhere (${typeof stored === "string" ? stored : typeof stored}), dropped`,
      );
      message.ack();
      return;
    }
    const object = await env.packs.get(stored);
    if (object === null) {
      // Delivered and deleted already (a retry), or expired: the job's deadline refuses it if not.
      console.warn(
        `githost-pack-jobs: ${repo} job ${jobId}: its stored report is gone, dropped`,
      );
      message.ack();
      return;
    }
    report = await object.json();
  }
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "pack-jobs", anonymous: true },
    rid: crypto.randomUUID(),
  });
  const res = await env.RepoDomain.getByName(repo).fetch(
    `https://repo/packs/jobs/${encodeURIComponent(jobId)}`,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(report),
    },
  );
  const text = await res.text();
  if (res.ok) {
    if (typeof stored === "string") await env.packs.delete(stored);
    message.ack();
  } else if (res.status >= 400 && res.status < 500) {
    console.warn(
      `githost-pack-jobs: ${repo} job ${jobId}: ${String(res.status)} ${text}`,
    );
    message.ack();
  } else {
    console.warn(
      `githost-pack-jobs: ${repo} job ${jobId}: ${String(res.status)}, retried`,
    );
    message.retry();
  }
}

/** One batch: each report delivered, acked or retried on its own. */
async function processBatch(
  env: Env,
  batch: MessageBatch<unknown>,
): Promise<void> {
  for (const message of batch.messages) {
    try {
      await deliver(env, message);
    } catch (error) {
      console.error("githost-pack-jobs:", error);
      message.retry();
    }
  }
}

export { processBatch };
