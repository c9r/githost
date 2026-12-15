// The credential aspect's service scope (backend-service): POST /service/credentials/verify. A
// front hands auth a raw credential; the token's tail names the account, and that Account verifies
// it and mints the seal (1 subrequest). The service scope never reads a token's row itself.
import { HttpError } from "@githost/lib/http-error";
import * as AccountOps from "../account/account-ops.ts";
import type { Env } from "../cloudflare.ts";
import type { Caller } from "../route-guard.ts";
import * as Credential from "./credential.ts";
import * as CredentialClient from "./credential-client.ts";
import * as CredentialOps from "./credential-ops.ts";

/** A credential's text is at most this long: a token is far shorter, and anything longer is junk. */
const MAX_CREDENTIAL_LENGTH = 256;

const badCredentials = (): HttpError =>
  new HttpError({ status: 401, ...Credential.BAD_CREDENTIALS });

function parseServiceVerifyBody(body: unknown): Credential.ServiceVerifyBody {
  if (!AccountOps.isRecord(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "Expected an object",
    });
  const { credential } = body;
  if (
    typeof credential !== "string" ||
    credential.length === 0 ||
    credential.length > MAX_CREDENTIAL_LENGTH
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "credential: the raw token",
    });
  return { ...CredentialOps.parseVerifyBody(body), credential };
}

/**
 * Verify at the account the credential's tail names. Every refusal is the one 401, an account
 * never made included, so the answer says nothing about which accounts exist.
 */
async function postServiceVerify(
  env: Env,
  request: Request,
  caller: Caller,
): Promise<Response> {
  // The front that asked, from its service claim (the route accepts nothing else): never from
  // its JSON, so no front can say it's mcp.
  if (caller.kind !== "claims") throw badCredentials();
  const via = caller.opened.iss;
  const { credential, ...body } = parseServiceVerifyBody(
    await AccountOps.readJson(request),
  );
  const parsed = Credential.verifiable(credential);
  if (parsed === null) throw badCredentials();
  try {
    const verified = await CredentialClient.verifyCredential(
      { AccountDomain: env.AccountDomain, token: credential },
      { accountId: parsed.accountId },
      { ...body, via },
    );
    return AccountOps.json(verified);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      throw badCredentials();
    throw error;
  }
}

export { parseServiceVerifyBody, postServiceVerify };
