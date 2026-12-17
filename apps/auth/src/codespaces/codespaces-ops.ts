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
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import { signService } from "../sign.ts";

/** The names only a site administrator sets, at any level. */
const SUBSCRIPTION_NAMES: readonly string[] = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "REMOTE_CONTROL_CREDENTIALS_JSON",
];
/** The login a person's Remote Control sessions hold: a person's own only. */
const LOGIN_NAME = "REMOTE_CONTROL_CREDENTIALS_JSON";

interface ClaimBody {
  /** The secret a write is of, upper-cased; absent for a read or a change of no one secret's value. */
  readonly name?: string;
  readonly write: boolean;
}

interface ClaimAnswer {
  /** auth's `codespaces` claim for this account, for its keys object: as long-lived as this request. */
  readonly token: string;
  /** Who it's for: the person deciding, recorded as the secret's setter. */
  readonly by: number;
}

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

/** POST /codespaces/claim: may the caller do this to this account's secrets; if so, the claim to do it with. */
async function claim(
  access: Account.ContextAccess,
  body: ClaimBody,
): Promise<ClaimAnswer> {
  const { context } = access;
  const by = await RunnerOps.requireRole(access, "owner");
  if (body.write && body.name !== undefined) {
    if (body.name === LOGIN_NAME && context.entity.type !== "User")
      throw new HttpError({
        status: 422,
        type: "validation",
        message:
          LOGIN_NAME +
          " is a person's own claude.ai sign-in: set it at your own account (/user/codespaces/secrets)",
      });
    if (
      SUBSCRIPTION_NAMES.includes(body.name) &&
      !(await AccountOps.isSiteAdmin(access))
    )
      throw new HttpError({
        status: 403,
        type: "subscription-token",
        message:
          body.name +
          " holds a Claude subscription's credentials, which only this githost's site administrators may keep (Anthropic's terms). An API key goes in ANTHROPIC_API_KEY.",
      });
  }
  RunnerOps.requireLiveOwner(context);
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "codespaces",
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid: access.rid,
  });
  return { token, by };
}

export type { ClaimAnswer, ClaimBody };
export { LOGIN_NAME, SUBSCRIPTION_NAMES, claim, parseClaim };
