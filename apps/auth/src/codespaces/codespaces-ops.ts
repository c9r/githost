// The codespaces aspect, at an account (program projects/keys/notebooks/codespace-secrets.md): auth decides
// who may read or change an account's Codespaces secrets, and signs the one claim the account's keys object
// (repo's `a<id>`) takes for them, for this account only. The secrets themselves are kept there, sealed to the
// engine; nothing here sees a value.
//
// Who may: the person itself, or an organization's owner, on a full credential (RunnerOps.requireRole
// "owner"): never an agent, a connector or a fine-grained token, since a user secret reaches every machine
// of the agents that person answers for, and an org's every agent of the org. Two names take more:
// - CLAUDE_CODE_OAUTH_TOKEN, a subscription's setup-token, and REMOTE_CONTROL_CREDENTIALS_JSON, a
//   subscriber's claude.ai sign-in, only from a site administrator: Anthropic's terms let only the
//   instance's own administrators keep a subscriber's credentials.
// - REMOTE_CONTROL_CREDENTIALS_JSON only at a person's own account: it's one person's sign-in.
import { HttpError } from "@githost/lib/http-error";
import * as SecretNames from "@githost/lib/secret-names";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import { signService } from "../sign.ts";
import type { ClaimAnswer, ClaimBody } from "./codespaces.ts";

/** The names only a site administrator sets (lib's subscription rule). */
const SUBSCRIPTION_NAMES: readonly string[] = [
  ...SecretNames.SUBSCRIPTION_NAMES,
];
/** The login a person's Remote Control sessions hold: a person's own only. */
const LOGIN_NAME = SecretNames.LOGIN_NAME;

function parseClaim(body: unknown): ClaimBody {
  const get = (k: string): unknown =>
    typeof body === "object" && body !== null
      ? Reflect.get(body, k)
      : undefined;
  const name = get("name");
  const write = get("write");
  if (typeof write !== "boolean")
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "write is true or false",
    });
  if (name !== undefined && typeof name !== "string")
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "name is a string",
    });
  return { write, ...(name === undefined ? {} : { name: name.toUpperCase() }) };
}

const refused = (message: string): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

/**
 * Who manages an account's Codespaces secrets, said in their words before RunnerOps.requireRole decides
 * (whose refusals speak of runners): a person, on a full credential, for their own account or an
 * organization they own. An agent's machine gets them; an agent never sets them (keys-run).
 */
function requireManager(access: Account.ContextAccess): void {
  const principal = AccountOps.principalOf(access);
  if (access.context.entity.type === "Bot")
    throw refused(
      "An agent's account keeps no Codespaces secrets: its person's reach its machine",
    );
  if (principal === undefined)
    throw refused("Codespaces secrets are managed signed in");
  if (principal.kind !== "user")
    throw refused(
      "Codespaces secrets are managed by a person, not an agent or a connector: an agent's machine gets them",
    );
  if (access.context.entity.type === "User" && !AccountOps.isSelf(access))
    throw refused("A person's Codespaces secrets are theirs alone to manage");
}

/** POST /codespaces/claim: may the caller do this to this account's secrets; if so, the claim to do it with. */
async function claim(
  access: Account.ContextAccess,
  body: ClaimBody,
): Promise<ClaimAnswer> {
  const { context } = access;
  requireManager(access);
  const by = await RunnerOps.requireRole(access, "owner");
  if (body.write && body.name !== undefined) {
    // lib's one rule, at this account's own level: the login only at a person's, the subscription's two
    // names only from a site administrator.
    const needs = SecretNames.nameAt(
      body.name,
      "codespaces",
      context.entity.type === "User" ? "user" : "organization",
    );
    // A name the rest of the rule refuses is the keys object's to refuse as a value is set; here only the
    // account-level part of it.
    if ("refused" in needs) {
      if (body.name === LOGIN_NAME)
        throw new HttpError({
          status: 422,
          type: "validation",
          message: needs.refused,
        });
    } else if (needs.siteAdmin && !(await AccountOps.isSiteAdmin(access)))
      throw new HttpError({
        status: 403,
        type: "subscription-token",
        message: SecretNames.siteAdminOnly(body.name),
      });
  }
  RunnerOps.requireLiveOwner(context);
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    // A person's own account says so: the keys object holds every secret there "selected", as GitHub does.
    purpose: context.entity.type === "User" ? "codespaces-user" : "codespaces",
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid: access.rid,
  });
  return { token, by };
}

export { LOGIN_NAME, SUBSCRIPTION_NAMES, claim, parseClaim };
