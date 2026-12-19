// The credential aspect's Workers Queue consumer (backend-queue): githost-credential-leaked, the githost
// tokens a push held (program projects/platform/issues/secret-scanning.md). The engine refused the push
// by their form alone and stored nothing; repo put their hashes here, since repo never calls auth. Per
// message the holder's Account ends each live credential a hash names (POST /credential/leaked, 1 call)
// and tells its people where. Only an exact hash of a stored credential ends anything, and ending one
// twice ends it once, so the queue's at-least-once delivery is harmless. Acked, retried and
// dead-lettered as session-queue.ts's consumers are: a lost message is a live token someone handled.
import type { MessageBatch } from "@cloudflare/workers-types";
import * as Inbound from "@githost/lib/inbound";
import type { Env } from "../cloudflare.ts";
import { consume } from "../session/session-queue.ts";
import { signService } from "../sign.ts";
import type * as Credential from "./credential.ts";
import * as CredentialClient from "./credential-client.ts";

/** One githost-credential-leaked message: its holder's Account ends what the hashes name, and says which. */
async function leakedOne(
  env: Env,
  message: Inbound.CredentialLeakedMessage,
): Promise<Credential.LeakedResult> {
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "leaked",
    aud: ["auth"],
    acting: { for: message.accountId },
    rid: crypto.randomUUID(),
  });
  return await CredentialClient.postLeaked(
    { AccountDomain: env.AccountDomain, token },
    { accountId: message.accountId },
    {
      hashes: [...message.hashes],
      where: message.where,
      note: message.note ?? null,
    },
  );
}

/** githost-credential-leaked's batch. */
async function consumeCredentialLeaked(
  env: Env,
  batch: MessageBatch<unknown>,
): Promise<void> {
  await consume(env, batch, Inbound.isCredentialLeakedMessage, leakedOne);
}

export { consumeCredentialLeaked, leakedOne };
