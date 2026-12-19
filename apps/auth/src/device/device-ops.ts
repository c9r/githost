// Approving gh's device flow (device-public.ts made the grant): web's /login/device form, on the
// person's own web session's raw text (Account's POST /device/*, accepts raw), never a token. Looking
// up a code, approving it and denying it are charged to the person (CredentialLimiter), and a code
// that isn't live and pending is only ever "no such code". Approving makes the token here, on this
// person's Account, and holds it sealed in the grant until the client's poll takes it.
import { HttpError } from "@githost/lib/http-error";
import { MAX_TOKEN_NAME } from "@githost/lib/claims";
import { query, reads } from "@githost/directory/d1";
import { write } from "@githost/directory/write";
import type * as Account from "../account/account.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import { seal } from "../signin/seal.ts";
import * as SignInD1 from "../signin/signin-d1.ts";
import * as DeviceD1 from "./device-d1.ts";
import type { DeviceRequest } from "./device.ts";
import {
  DEVICE_SCOPE,
  TOKEN_SEAL,
  normalizeCode,
  shownCode,
} from "./device-public.ts";

/** How long the token lives: 90 days. */
const DEVICE_TOKEN_MS = 90 * 24 * 60 * 60_000;
/** How long a sealed token may wait in its grant for the poll: the grant's own life at most. */
const HELD_MS = 15 * 60_000;
/** gh's client id (public: anyone may send it, so the page says "says it's"). */
const GH_CLIENT_ID = "178c6fc778ccc68e1d6a";

const noSuchCode = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "No such code" });

/** Charge the person one code attempt; 429 past the limit. */
async function charge(context: Account.Context): Promise<void> {
  let ok = true;
  try {
    ok = (
      await context.env.CredentialLimiter.limit({
        key: "device:" + String(context.entity.accountId),
      })
    ).success;
  } catch (error) {
    // Open when the limiter fails: it isn't something a caller can knock over. Said, so it's seen.
    console.error(
      JSON.stringify({ event: "device-limiter-failed", error: String(error) }),
    );
    ok = true;
  }
  if (!ok)
    throw new HttpError({
      status: 429,
      type: "rate-limited",
      message: "Too many codes tried: wait a minute",
      retryAfter: 60,
    });
}

/** The live, pending grant a typed code names, or "no such code". */
async function pending(
  context: Account.Context,
  typed: string,
  now: number,
): Promise<DeviceD1.DeviceGrantRow> {
  const code = normalizeCode(typed);
  if (code.length !== 8) throw noSuchCode();
  const [row] = await query(
    reads(context.env.signin),
    DeviceD1.liveQuery(code, now),
  );
  if (row?.state !== "pending") throw noSuchCode();
  return row;
}

/** POST /device/look {code}: the request a code names, for the page to show before approving. */
async function look(
  access: Account.ContextAccess,
  typed: string,
  now: number,
): Promise<DeviceRequest> {
  await charge(access.context);
  const row = await pending(access.context, typed, now);
  return {
    code: shownCode(row.user_code),
    says: row.client_id === GH_CLIENT_ID ? "GitHub CLI" : row.client_id,
    clientId: row.client_id,
    scope: row.scope,
    requestedAt: row.requested_at,
    ip: row.requested_ip,
    place: row.requested_place,
    agent: row.requested_agent,
    expiresAt: row.expires_at,
    grants: DEVICE_SCOPE,
  };
}

/**
 * POST /device/approve {code, repositories}: the token made on the person's session and held for
 * the poll. A grant taken, denied or expired meanwhile revokes the token just made, and is "no such
 * code".
 */
async function approve(
  access: Account.ContextAccess,
  credential: string,
  typed: string,
  repositories: "all" | readonly number[],
  now: number,
): Promise<{ readonly code: string; readonly tokenName: string }> {
  const { context } = access;
  await charge(context);
  const row = await pending(context, typed, now);
  const day = new Date(now).toISOString().slice(0, 10);
  const from =
    row.requested_place !== "" ? row.requested_place : row.requested_ip;
  const name = ("gh, approved " + day + ", asked from " + from).slice(
    0,
    MAX_TOKEN_NAME,
  );
  const made = await CredentialOps.createDeviceToken(
    context,
    credential,
    { name, repositories, expiresAt: now + DEVICE_TOKEN_MS },
    now,
  );
  const sealed = await seal(
    context.env.AUTH_SEAL_KEYS,
    TOKEN_SEAL,
    { token: made.token },
    HELD_MS,
    now,
  );
  const [approved] = await write(SignInD1.writer(reads(context.env.signin)), [
    DeviceD1.approveQuery(row.user_code, context.entity.accountId, sealed, now),
  ]);
  if (approved.length !== 1) {
    // The approval didn't take: the token goes as it came, the person's own act.
    CredentialOps.revokeToken(
      context,
      made.view.tokenId,
      now,
      AuditActs.selfActor(context.entity),
    );
    throw noSuchCode();
  }
  // What was approved, and where it was asked from: no code, no token.
  console.log(
    JSON.stringify({
      event: "device-approved",
      accountId: context.entity.accountId,
      tokenId: made.view.tokenId,
      client: row.client_id,
      requestedFrom: { ip: row.requested_ip, place: row.requested_place },
      requestedAt: row.requested_at,
    }),
  );
  return { code: shownCode(row.user_code), tokenName: name };
}

/** POST /device/deny {code}: the client's next poll is told access_denied. */
async function deny(
  access: Account.ContextAccess,
  typed: string,
  now: number,
): Promise<{ readonly code: string }> {
  const { context } = access;
  await charge(context);
  const row = await pending(context, typed, now);
  const [denied] = await write(SignInD1.writer(reads(context.env.signin)), [
    DeviceD1.denyQuery(row.user_code, context.entity.accountId, now),
  ]);
  if (denied.length !== 1) throw noSuchCode();
  return { code: shownCode(row.user_code) };
}

export type { DeviceRequest };
export { DEVICE_TOKEN_MS, GH_CLIENT_ID, approve, deny, look };
