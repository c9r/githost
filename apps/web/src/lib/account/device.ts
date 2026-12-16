// gh's device flow as /login/device reads and answers it: auth's device client at the viewer's own
// Account, on their web session's own text (Astro.locals.session), as a full-access token is made.
// A seal won't do: auth takes an approval only from a session the person signed in to themselves,
// never from one a token opened, and only the session's text says which it is.
//
// Bounds, in subrequests: lookCode 2 (the address's charge on the AnonLimiter, then auth's look);
// approveCode 1, plus 1 for named repositories (repo's readable read, as tokenRepositories);
// denyCode 1.

import * as DeviceClient from "@githost/auth/device-client";
import type { DeviceRequest } from "@githost/auth/device-client";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { tokenRepositories } from "./tokens";

export type { DeviceRequest };

/** The viewer's Account and their session's text: 401 for a stranger. */
const access = async (s: Services, session: string | null) => {
  if (s.viewerId === null || session === null)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  return {
    access: { AccountDomain: (await s.env()).AccountDomain, token: session },
    ref: { accountId: s.viewerId },
  };
};

/**
 * The request a typed code names. Each look is charged to the caller's address as well as to the
 * person (auth's own limit), so neither many people nor many addresses guess codes quickly: 429 once
 * the address is over.
 */
export async function lookCode(
  s: Services,
  session: string | null,
  code: string,
): Promise<DeviceRequest> {
  const at = await access(s, session);
  if (!(await s.chargeAddress()))
    throw new HttpError({
      status: 429,
      type: "rate-limited",
      message: "Too many codes tried from here. Wait a minute and try again.",
    });
  s.budget.spend("auth device look");
  return DeviceClient.lookDevice(at.access, at.ref, code);
}

/**
 * Approves the code for the repositories asked (`owner/name`, or "all"): the token's name, or the
 * form's error (tokenRepositories). auth's own refusals throw, for the page to show.
 */
export async function approveCode(
  s: Services,
  session: string | null,
  code: string,
  asked: "all" | readonly string[],
): Promise<{ tokenName: string } | { formError: string }> {
  const at = await access(s, session);
  const repos = await tokenRepositories(s, asked);
  if ("formError" in repos) return repos;
  s.budget.spend("auth device approve");
  const made = await DeviceClient.approveDevice(
    at.access,
    at.ref,
    code,
    repos.ids,
  );
  return { tokenName: made.tokenName };
}

/** Denies the code: the client is told access_denied. */
export async function denyCode(
  s: Services,
  session: string | null,
  code: string,
): Promise<void> {
  const at = await access(s, session);
  s.budget.spend("auth device deny");
  await DeviceClient.denyDevice(at.access, at.ref, code);
}
