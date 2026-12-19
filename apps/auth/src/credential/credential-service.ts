// The credential aspect's service scope (backend-service): POST /service/credentials/verify. A
// front hands auth a raw credential; the token's tail names the account, and that Account verifies
// it and mints the seal (1 subrequest), called at POST /verify/front with auth's own service claim
// and the front's iss as `via`. The service scope never reads a token's row itself.
import { HttpError } from "@githost/lib/http-error";
import * as AccountOps from "../account/account-ops.ts";
import type { Env } from "../cloudflare.ts";
import { bearerOf, type Caller } from "../route-guard.ts";
import * as Credential from "./credential.ts";
import * as CredentialClient from "./credential-client.ts";
import * as CredentialOps from "./credential-ops.ts";
import { signService } from "../sign.ts";

const badCredentials = (): HttpError =>
  new HttpError({ status: 401, ...Credential.BAD_CREDENTIALS });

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
  const body = CredentialOps.parseServiceVerifyBody(
    await AccountOps.readJson(request),
  );
  const parsed = Credential.verifiable(body.credential);
  if (parsed === null) throw badCredentials();
  // auth's own claim to its Account: only this scope reaches /verify/front, so `via` is the
  // front's claim's iss and no Worker's JSON. Signing is local: no subrequest.
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "verify",
    aud: ["auth"],
    acting: { anonymous: true },
    rid: body.rid,
  });
  try {
    const verified = await CredentialClient.verifyForFront(
      { AccountDomain: env.AccountDomain, token },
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

/**
 * `POST /service/credential/leaked {hashes, where}`: repo's claim (S(repo, leaked) for the account
 * the credentials belong to) passed on as it came to that Account's POST /credential/leaked (1):
 * auth adds no authority of its own.
 */
async function postServiceLeaked(
  env: Env,
  request: Request,
  caller: Caller,
): Promise<Response> {
  const accountId =
    caller.kind === "claims" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.acting.kind === "for"
      ? caller.opened.claims.acting.id
      : undefined;
  const token = bearerOf(request);
  if (accountId === undefined || token === undefined)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Leaked credentials are ended for the account they belong to",
    });
  const body = await AccountOps.readJson(request);
  const result = await CredentialClient.postLeaked(
    { AccountDomain: env.AccountDomain, token },
    { accountId },
    {
      hashes:
        AccountOps.isRecord(body) && Array.isArray(body["hashes"])
          ? body["hashes"].filter((h): h is string => typeof h === "string")
          : [],
      where:
        AccountOps.isRecord(body) && typeof body["where"] === "string"
          ? body["where"]
          : "",
      note:
        AccountOps.isRecord(body) && typeof body["note"] === "string"
          ? body["note"]
          : null,
    },
  );
  return AccountOps.json(result);
}

export { postServiceLeaked, postServiceVerify };
