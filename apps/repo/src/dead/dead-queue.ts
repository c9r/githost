// repo's githost-dead consumer (backend-queue): the dead-letter queue every other queue ends in. A
// message arrives once its own consumer has failed it on every attempt, so it's work that will not
// happen: a webhook never delivered, an agent never woken. Each is logged as one error line, saying
// what it was and whose, then acked. Nothing is sent again: what failed every attempt needs someone
// to look, and the ids say where.
//
// What a line may hold: what kind of message it was, ids (accounts, repositories, webhooks, jobs), and
// GitHub's event names. Never the message itself: a session's move carries paths on a person's
// machine, and a pack job's report an error's text. So each shape names the fields it logs, each
// checked for its form, and a message of no known shape is logged by its own id alone.
//
// Cloudflare doesn't say which queue a message came from, so its shape tells. A consumer added to
// any Worker whose queue ends here adds its shape to `describe`.
import type { Message, MessageBatch } from "@cloudflare/workers-types";

const STORAGE_KEY = /^r[0-9]+$/;
/** An id or name of ours, or a GitHub event's: nothing that could carry a sentence, a path or a URL. */
const NAME = /^[A-Za-z0-9_-]{1,80}$/;

/** What a dead message was, in one line: its kind and its ids. */
function describe(body: unknown): string {
  const get = (key: string): unknown =>
    typeof body === "object" && body !== null
      ? Reflect.get(body, key)
      : undefined;
  const id = (key: string): string => {
    const v = get(key);
    return typeof v === "number" && Number.isSafeInteger(v) ? String(v) : "?";
  };
  const name = (key: string): string => {
    const v = get(key);
    return typeof v === "string" && NAME.test(v) ? v : "?";
  };
  switch (get("kind")) {
    case "wake":
      return `a wake: agent ${id("agentId")}`;
    case "gone":
      return `word that nothing listens: agent ${id("agentId")}`;
    case "took":
      return `a wake's answer: agent ${id("agentId")}`;
    case "session/moved":
      return `a session's move to ${name("state")}: agent ${id("agentId")}`;
    case "member-left":
      return `a member's leaving: organization ${id("orgId")}, member ${id("memberId")}`;
    case "usage-notice":
      return `a usage notice: account ${id("tenantId")}, ${name("metric")} ${id("level")}%`;
    case "credential-leaked": {
      // Never ended: live tokens someone handled. Their hashes (never a token) say which, so an
      // operator can end them by hand at the account (POST /credential/leaked).
      const hashes = get("hashes");
      const listed = Array.isArray(hashes)
        ? hashes.map((h: unknown) =>
            typeof h === "string" && /^[0-9a-f]{64}$/.test(h) ? h : "?",
          )
        : [];
      return `githost credentials NOT ENDED: account ${id("accountId")}, hashes ${listed.join(",")}`;
    }
  }
  if (typeof get("webhookId") === "number")
    return `a webhook delivery: repository ${id("repoId")}, webhook ${id("webhookId")}, ${name("event")}, delivery ${name("guid")}`;
  const repo = get("repo");
  if (
    typeof repo === "string" &&
    STORAGE_KEY.test(repo) &&
    get("job_id") !== undefined
  )
    return `a pack job's report: repository ${repo.slice(1)}, job ${name("job_id")}`;
  return "a message of no known shape";
}

function log(message: Message<unknown>): void {
  console.error(
    `githost-dead: ${describe(message.body)} (message ${message.id}, sent ${message.timestamp.toISOString()})`,
  );
}

/** One batch: each message logged, and all acked as it returns. */
function processBatch(batch: MessageBatch<unknown>): void {
  for (const message of batch.messages) log(message);
}

export { describe, processBatch };
