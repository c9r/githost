// The device aspect's routes on the Account Domain (routes.ts ACCOUNT_ROUTES): web's /login/device
// form, on the person's own web session's raw text (accepts raw), never a token.
import { HttpError } from "@githost/lib/http-error";
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import * as DeviceOps from "./device-ops.ts";

/** The session's text: only a raw credential reaches these routes. */
function credentialOf(access: Account.ContextAccess): string {
  if (access.caller.kind !== "raw")
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Bad credentials",
    });
  return access.caller.credential;
}

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** The body's typed code: a string of at most 32 characters. */
function codeOf(body: unknown): string {
  const code: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "code")
      : undefined;
  if (typeof code !== "string" || code.length > 32)
    throw invalid("code: the code gh showed");
  return code;
}

/** The repositories the token may reach: "all", or at most 100 repository ids. */
function repositoriesOf(body: unknown): "all" | readonly number[] {
  const v: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "repositories")
      : undefined;
  if (v === undefined || v === "all") return "all";
  if (
    Array.isArray(v) &&
    v.length > 0 &&
    v.length <= 100 &&
    v.every(
      (id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0,
    )
  )
    return v.filter((id): id is number => typeof id === "number");
  throw invalid('repositories: "all", or 1 to 100 repository ids');
}

/** POST /device/look */
async function postLook(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  credentialOf(access);
  const body = await AccountOps.readJson(request);
  return AccountOps.json(
    await DeviceOps.look(access, codeOf(body), Date.now()),
  );
}

/** POST /device/approve */
async function postApprove(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const credential = credentialOf(access);
  const body = await AccountOps.readJson(request);
  return AccountOps.json(
    await DeviceOps.approve(
      access,
      credential,
      codeOf(body),
      repositoriesOf(body),
      Date.now(),
    ),
  );
}

/** POST /device/deny */
async function postDeny(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  credentialOf(access);
  const body = await AccountOps.readJson(request);
  return AccountOps.json(
    await DeviceOps.deny(access, codeOf(body), Date.now()),
  );
}

export { postApprove, postDeny, postLook };
