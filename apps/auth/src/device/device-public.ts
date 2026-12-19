// gh's device flow on the apex (routes.ts PUBLIC_ROUTES; GitHub's device flow, whose wire gh speaks):
// POST /login/device/code makes a grant a signed-in person approves on web's /login/device, and POST
// /login/oauth/access_token is the client's poll, which takes the token once. Errors are GitHub's: a
// 200 with `{error}`. Both are shed per address before they run (public.ts), so a poll with a wrong
// secret costs its caller as much as a right one. Approval is never here: only web's form, on a
// person's own session (device-service.ts), so no token can mint one.
import { b64url } from "@githost/lib/bytes";
import { reads } from "@githost/directory/d1";
import { write } from "@githost/directory/write";
import { query } from "@githost/directory/d1";
import type { Env } from "../cloudflare.ts";
import { sha256b64url, unseal } from "../signin/seal.ts";
import type { FlowAccess } from "../signin/signin-flow.ts";
import * as SignInD1 from "../signin/signin-d1.ts";
import * as DeviceD1 from "./device-d1.ts";

/** How long a code lasts: 15 minutes, as GitHub's. */
const DEVICE_TTL_MS = 15 * 60_000;
/** The poll interval a grant starts at, and what slow_down adds to it, in seconds. */
const INTERVAL_S = 5;
/** The user code's letters: no vowels (no words) and none that read alike (as GitHub's). */
const ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
/** The user code's letters, shown as two halves of four. */
const CODE_LETTERS = 8;
/** How many codes a request draws before it gives up on a collision (20^8 codes: never, in practice). */
const DRAWS = 4;
/** The form's most bytes, and each field's. */
const MAX_FORM = 4_096;
const MAX_FIELD = 512;
/** The device code's prefix ends here: `<user code>.<secret>`. */
const SEPARATOR = ".";
/** The seal's use for a token held between approval and the poll (device-service.ts). */
const TOKEN_SEAL = "device-token";
/** What the token can do, in GitHub's classic scope names (gh reads these). */
const DEVICE_SCOPE = "repo,read:org,workflow";
/** The grant type the poll names. */
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

const json = (
  body: Readonly<Record<string, unknown>>,
  status = 200,
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });

/** GitHub's device-flow error: a 200 that names it. */
const deviceError = (error: string, description: string): Response =>
  json({ error, error_description: description });

/** The form gh sends, or undefined when it's too large or not one. */
async function form(request: Request): Promise<URLSearchParams | undefined> {
  const text = await request.text();
  if (text.length > MAX_FORM) return undefined;
  const fields = new URLSearchParams(text);
  for (const value of fields.values())
    if (value.length > MAX_FIELD) return undefined;
  return fields;
}

/** A user code drawn without bias: 8 letters of ALPHABET. */
function drawCode(): string {
  const out: string[] = [];
  while (out.length < CODE_LETTERS) {
    for (const byte of crypto.getRandomValues(new Uint8Array(CODE_LETTERS))) {
      // 240 is the largest multiple of 20 under 256: past it, a byte would favor the first letters.
      if (byte < 240 && out.length < CODE_LETTERS)
        out.push(ALPHABET.charAt(byte % ALPHABET.length));
    }
  }
  return out.join("");
}

/** A typed code as stored: its letters, upper case, without the hyphen or spaces. */
function normalizeCode(typed: string): string {
  return typed.toUpperCase().replace(/[^A-Z]/g, "");
}

/** The code as a person reads it: XXXX-XXXX. */
const shownCode = (code: string): string =>
  code.slice(0, CODE_LETTERS / 2) + "-" + code.slice(CODE_LETTERS / 2);

/** Where a request came from, as Cloudflare says: its address, rough place and user-agent. */
function requester(request: Request): {
  ip: string;
  place: string;
  agent: string;
} {
  const cf: unknown = Reflect.get(request, "cf");
  const field = (name: string): string => {
    const v: unknown =
      typeof cf === "object" && cf !== null ? Reflect.get(cf, name) : undefined;
    return typeof v === "string" ? v : "";
  };
  const place = [field("city"), field("region"), field("country")]
    .filter((p) => p !== "")
    .join(", ");
  return {
    ip: request.headers.get("CF-Connecting-IP") ?? "",
    place,
    agent: (request.headers.get("User-Agent") ?? "").slice(0, 256),
  };
}

/** @route POST /login/device/code */
async function code(access: FlowAccess, request: Request): Promise<Response> {
  const fields = await form(request);
  if (fields === undefined)
    return json(
      {
        error: "invalid_request",
        error_description: "send a form of at most 4 KB",
      },
      400,
    );
  const clientId = fields.get("client_id") ?? "";
  if (clientId === "")
    return json(
      { error: "invalid_request", error_description: "client_id is required" },
      400,
    );
  const from = requester(request);
  const secret = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const secretHash = await sha256b64url(secret);
  const w = SignInD1.writer(reads(access.env.signin));
  for (let draw = 0; draw < DRAWS; draw++) {
    const userCode = drawCode();
    const [, inserted] = await write(
      w,
      DeviceD1.insertQueries({
        user_code: userCode,
        secret_hash: secretHash,
        client_id: clientId,
        scope: fields.get("scope") ?? "",
        requested_at: access.now,
        requested_ip: from.ip,
        requested_place: from.place,
        requested_agent: from.agent,
        expires_at: access.now + DEVICE_TTL_MS,
        interval_s: INTERVAL_S,
        polled_at: null,
        state: "pending",
        account_id: null,
        sealed_token: null,
      }),
    );
    if (inserted.length === 1)
      return json({
        device_code: userCode + SEPARATOR + secret,
        user_code: shownCode(userCode),
        verification_uri: originOf(access.env) + "/login/device",
        expires_in: DEVICE_TTL_MS / 1000,
        interval: INTERVAL_S,
      });
  }
  return json(
    {
      error: "temporarily_unavailable",
      error_description: "no code free just now: try again",
    },
    503,
  );
}

const originOf = (env: Env): string => env.PUBLIC_ORIGIN.replace(/\/+$/, "");

/** Two strings equal, compared in time that doesn't depend on where they differ. */
function sameText(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** @route POST /login/oauth/access_token */
async function token(access: FlowAccess, request: Request): Promise<Response> {
  const fields = await form(request);
  if (fields === undefined)
    return json(
      {
        error: "invalid_request",
        error_description: "send a form of at most 4 KB",
      },
      400,
    );
  if (fields.get("grant_type") !== DEVICE_GRANT)
    return deviceError(
      "unsupported_grant_type",
      "grant_type must be " + DEVICE_GRANT,
    );
  const presented = fields.get("device_code") ?? "";
  const at = presented.indexOf(SEPARATOR);
  const userCode = at > 0 ? presented.slice(0, at) : "";
  const secret = at > 0 ? presented.slice(at + 1) : "";
  const unknown = (): Response =>
    deviceError("incorrect_device_code", "the device_code isn't one");
  if (userCode === "" || secret === "") return unknown();
  const r = reads(access.env.signin);
  const [row] = await query(r, DeviceD1.liveQuery(userCode, access.now));
  if (row === undefined) {
    // An expired one is the same answer as one never made: nothing says which codes existed.
    return deviceError(
      "expired_token",
      "the device code has expired: run gh auth login again",
    );
  }
  if (!sameText(await sha256b64url(secret), row.secret_hash)) return unknown();
  const w = SignInD1.writer(r);
  if (row.state === "denied") {
    await write(w, [DeviceD1.deleteQuery(userCode)]);
    return deviceError("access_denied", "the request was denied");
  }
  if (row.state === "approved") {
    const [taken] = await write(w, [DeviceD1.takeQuery(userCode, access.now)]);
    const held = taken[0]?.sealed_token ?? null;
    const opened =
      held === null
        ? undefined
        : await unseal(access.env.AUTH_SEAL_KEYS, TOKEN_SEAL, held, access.now);
    const value: unknown = opened?.["token"];
    // Taken by a poll an instant before this one, or its seal lapsed: this client gets nothing.
    if (typeof value !== "string")
      return deviceError(
        "expired_token",
        "the device code has expired: run gh auth login again",
      );
    return json({
      access_token: value,
      token_type: "bearer",
      scope: DEVICE_SCOPE,
    });
  }
  const early =
    row.polled_at !== null &&
    access.now - row.polled_at < row.interval_s * 1000;
  const interval = early ? row.interval_s + INTERVAL_S : row.interval_s;
  await write(w, [DeviceD1.stampQuery(userCode, access.now, interval)]);
  return early
    ? json({
        error: "slow_down",
        error_description: "polled too soon",
        interval,
      })
    : deviceError(
        "authorization_pending",
        "waiting for the code to be approved at " +
          originOf(access.env) +
          "/login/device",
      );
}

export {
  DEVICE_SCOPE,
  DEVICE_TTL_MS,
  TOKEN_SEAL,
  code,
  drawCode,
  normalizeCode,
  sameText,
  shownCode,
  token,
};
