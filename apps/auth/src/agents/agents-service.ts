// The agents aspect's service scope (backend-service): POST /service/acceptance/agents, api's
// POST /acceptance/agents after it checked ACCEPTANCE_TOKEN. The acceptance interface's agents are
// held by a person nobody signs in as, `acceptance-agents`, who owns no repository: repo's reach
// gives an owner's agents the owner's standing, so agents of the acceptance org (which owns the
// battery's repositories) would reach every one of them, and an outsider must reach none
// (plat-git). The holder's Account makes the agent; the directory names the holder (1) and the
// holder makes the agent (1). On first use the holder has no directory row (claimed here, 1, and
// read again on a race, 1) and no Account: an answer of 404 constructs it and the acceptance org
// (whose Tenant holds the repositories), then asks again (3). At most 7.
import { Conflict, reads } from "@githost/directory/d1";
import { createAccount } from "@githost/directory/accounts";
import { accountByLogin } from "@githost/directory/read";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import { HttpError } from "@githost/lib/http-error";
import * as AccountClient from "../account/account-client.ts";
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import { ACCEPTANCE_AGENTS } from "../account/names.ts";
import type { Env } from "../cloudflare.ts";
import type * as Service from "../service/service.ts";
import { signService } from "../sign.ts";
import * as AgentsClient from "./agents-client.ts";
import { ACCEPTANCE_ORG_ID } from "./agents-ops.ts";
import type * as Agents from "./agents.ts";

function parseBody(body: unknown): Service.AcceptanceAgentBody {
  const name = AccountOps.isRecord(body) ? body["name"] : undefined;
  if (typeof name !== "string")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "name: a string",
    });
  return { name };
}

async function makeAgent(
  env: Env,
  rid: string,
  holder: Account.Ref,
  body: Service.AcceptanceAgentBody,
): Promise<Agents.Created> {
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "acceptance",
    aud: ["auth"],
    acting: { anonymous: true },
    rid,
  });
  return await AgentsClient.createAcceptanceAgent(
    { AccountDomain: env.AccountDomain, token },
    holder,
    body,
  );
}

/** An Account made once, by auth: a retry finds it made. */
async function construct(
  env: Env,
  rid: string,
  body: Account.CreateBody,
): Promise<void> {
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "create",
    aud: ["auth"],
    acting: { for: body.accountId },
    rid,
  });
  try {
    await AccountClient.createAccount(
      { AccountDomain: env.AccountDomain, token },
      { accountId: body.accountId },
      body,
    );
  } catch (error) {
    // Another request constructed it meanwhile.
    if (!(error instanceof HttpError && error.status === 409)) throw error;
  }
}

/** The holder's id: its directory row, claimed on first use (a race claims it once). */
async function holderOf(env: Env): Promise<Account.Ref> {
  const r = reads(env.directory);
  const found = await accountByLogin(r, ACCEPTANCE_AGENTS);
  if (found !== undefined) return { accountId: found.id };
  try {
    const made = await createAccount(
      { reads: r, expected: DIRECTORY_MIGRATIONS.length },
      { login: ACCEPTANCE_AGENTS, type: "User" },
    );
    return { accountId: made.id };
  } catch (error) {
    if (!(error instanceof Conflict)) throw error;
    const raced = await accountByLogin(r, ACCEPTANCE_AGENTS);
    if (raced === undefined) throw error;
    return { accountId: raced.id };
  }
}

/** POST /service/acceptance/agents: the agent, its id and its first token. */
async function postAcceptanceAgent(
  env: Env,
  request: Request,
  rid: string,
): Promise<Response> {
  const body = parseBody(await AccountOps.readJson(request));
  const holder = await holderOf(env);
  let made: Agents.Created;
  try {
    made = await makeAgent(env, rid, holder, body);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    if (error.type === "already_exists")
      throw new HttpError({
        status: 409,
        type: "already_exists",
        message: "agent exists",
      });
    if (error.status !== 404) throw error;
    await construct(env, rid, {
      accountId: holder.accountId,
      login: ACCEPTANCE_AGENTS,
      type: "User",
      name: "Acceptance agents",
    });
    // The acceptance org holds the battery's repositories, and the holder owns it: an agent's role
    // is the lowest over it and its chain (the holder, its creator), so the holder's must never be
    // the lower, and only the agent's own grant decides what it reaches.
    await construct(env, rid, {
      accountId: ACCEPTANCE_ORG_ID,
      login: "acceptance",
      type: "Organization",
      name: "Acceptance",
      firstOwner: holder.accountId,
    });
    made = await makeAgent(env, rid, holder, body);
  }
  const answer: Service.AcceptanceAgent = {
    name: made.agent.name,
    accountId: made.agent.accountId,
    token: made.token.token,
  };
  return AccountOps.json(answer, 201);
}

export { postAcceptanceAgent };
