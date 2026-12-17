// The session aspect's consumer of githost-mod-start (backend-queue): a repository's mod asked to
// start an agent (register.ts's `$.start`; lib's Inbound, since repo never calls auth). Per message,
// 2 calls: the agent's Account starts it or says why not (POST /session/mod), and the answer goes to
// the repository, which records it on the hook's run (POST /push-hooks/start-answer). Acked once the
// answer has gone; a repeat is answered as the first was, so a retry starts nothing twice. Retried
// and dead-lettered as session-queue.ts's consumers are. An assign-start (program#393 J4) is 1: the
// agent's Account starts it or tells the assigner why not (POST /session/assign), answering no one.
import type { MessageBatch } from "@cloudflare/workers-types";
import * as Inbound from "@githost/lib/inbound";
import * as PushHooksClient from "@githost/repo/pushhooks-client";
import type { Env } from "../cloudflare.ts";
import { signService } from "../sign.ts";
import { consume } from "./session-queue.ts";
import * as SessionClient from "./session-client.ts";

/** One githost-mod-start message: started or refused at the agent, then answered on the run. */
async function modStartOne(
  env: Env,
  message: Inbound.ModStartMessage,
): Promise<void> {
  const rid = crypto.randomUUID();
  const asked = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "mod-start",
    aud: ["auth"],
    acting: { for: message.agentId },
    rid,
  });
  const answer = await SessionClient.startByMod(
    { AccountDomain: env.AccountDomain, token: asked },
    { accountId: message.agentId },
    message,
  );
  const told = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "pushhooks/start",
    aud: ["repo"],
    acting: { for: message.agentId },
    rid,
  });
  await PushHooksClient.startAnswer(
    { RepoDomain: env.RepoDomain, token: told },
    message.repo.repoId,
    answer,
  );
}

/** One assign-start: started or refused at the agent, which tells the assigner if it can't (program#393 J4). */
async function assignStartOne(
  env: Env,
  message: Inbound.AssignStartMessage,
): Promise<void> {
  const asked = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "assign-start",
    aud: ["auth"],
    acting: { for: message.agentId },
    rid: crypto.randomUUID(),
  });
  await SessionClient.startByAssign(
    { AccountDomain: env.AccountDomain, token: asked },
    { accountId: message.agentId },
    message,
  );
}

/** githost-mod-start's batch. */
async function consumeModStarts(
  env: Env,
  batch: MessageBatch<unknown>,
): Promise<void> {
  await consume(
    env,
    batch,
    (v): v is Inbound.ModStartMessage | Inbound.AssignStartMessage =>
      Inbound.isModStartMessage(v) || Inbound.isAssignStartMessage(v),
    (e, m) =>
      m.kind === "assign-start" ? assignStartOne(e, m) : modStartOne(e, m),
  );
}

export { assignStartOne, consumeModStarts, modStartOne };
