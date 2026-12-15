// repo's githost-pack-jobs consumer (backend-queue): each engine report goes to its repository's
// RepoDomain, POST /packs/jobs/:job_id, under repo's own service claim (jobs.ts's PACK_JOBS). One
// subrequest per message. Acked once the Domain answers: recorded, or refused for good (a 4xx: a job
// it never started, a malformed report, a deleted repository), which a retry wouldn't change.
// Anything else (the Domain unreachable, a 5xx) is retried, then dead-lettered.
import type { Message, MessageBatch } from "@cloudflare/workers-types";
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
      body: JSON.stringify(body),
    },
  );
  const text = await res.text();
  if (res.ok) message.ack();
  else if (res.status >= 400 && res.status < 500) {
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
