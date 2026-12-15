// The agents aspect's service scope (backend-service): POST /service/acceptance/agents, api's
// POST /acceptance/agents after it checked ACCEPTANCE_TOKEN. The acceptance org's Account makes
// the agent (1 subrequest). The org has a directory row from the start (id 1) but no Account until
// its first agent: an answer of 404 constructs it, without an owner, and asks again (3 at most).
import { HttpError } from "@githost/lib/http-error";
import * as AccountClient from "../account/account-client.ts";
import * as AccountOps from "../account/account-ops.ts";
import type { Env } from "../cloudflare.ts";
import type * as Service from "../service/service.ts";
import { signService } from "../sign.ts";
import * as AgentsClient from "./agents-client.ts";
import { ACCEPTANCE_ORG_ID } from "./agents-ops.ts";
import type * as Agents from "./agents.ts";

const ORG = { accountId: ACCEPTANCE_ORG_ID };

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
    ORG,
    body,
  );
}

/** The acceptance org's Account, made once: no owner, its Tenant ownerless. */
async function constructOrg(env: Env, rid: string): Promise<void> {
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "create",
    aud: ["auth"],
    acting: { for: ACCEPTANCE_ORG_ID },
    rid,
  });
  try {
    await AccountClient.createAccount(
      { AccountDomain: env.AccountDomain, token },
      ORG,
      {
        accountId: ACCEPTANCE_ORG_ID,
        login: "acceptance",
        type: "Organization",
        name: "Acceptance",
        firstOwner: null,
      },
    );
  } catch (error) {
    // Another request constructed it meanwhile.
    if (!(error instanceof HttpError && error.status === 409)) throw error;
  }
}

/** POST /service/acceptance/agents: the agent, its id and its first token. */
async function postAcceptanceAgent(
  env: Env,
  request: Request,
  rid: string,
): Promise<Response> {
  const body = parseBody(await AccountOps.readJson(request));
  let made: Agents.Created;
  try {
    made = await makeAgent(env, rid, body);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    if (error.type === "already_exists")
      throw new HttpError({
        status: 409,
        type: "already_exists",
        message: "agent exists",
      });
    if (error.status !== 404) throw error;
    await constructOrg(env, rid);
    made = await makeAgent(env, rid, body);
  }
  const answer: Service.AcceptanceAgent = {
    name: made.agent.name,
    accountId: made.agent.accountId,
    token: made.token.token,
  };
  return AccountOps.json(answer, 201);
}

export { postAcceptanceAgent };
