// The one error a Domain's routes throw and its clients receive (the owner's backend-routing: "every
// non-2xx outcome throws HttpError({ status, type?, message })"). A Domain's fetch handler turns it
// into a response (toHttpErrorResponse, in the server-only http-error-response) and logs what isn't a
// client error; its clients turn the response back into it (fromHttpErrorResponse), so it
// round-trips whole. Anything else thrown is a 500 that says nothing more: one error model.
//
// A client module: it reads a response structurally (DomainResponse) and constructs none, so it
// compiles under the DOM lib as under Workers' types.
//
// This is the Domains' error. The v3 API has its own HttpError (api's http.ts), which answers outside callers in GitHub's shapes and doesn't cross a Domain's edge.
import type { DomainResponse } from "./domain-fetch.ts";

type PlanLimitCode =
  | "storage_limit"
  | "ci_minutes_limit"
  | "repositories_limit"
  | "agents_limit";

/**
 * Why someone was refused, for a program that must choose what to do next: one fixed word, the same
 * over REST (`code`) and git (a `remote:` line). docs/api/v3.md (Refusals) says what each asks for.
 */
type RefusalCode =
  | PlanLimitCode
  // Ask for access.
  | "role_required"
  | "token_limit"
  | "agent_grant"
  | "ref_limit"
  | "path_limit"
  | "grant_expired"
  | "agent_stopped"
  // Ask for money.
  | "budget_spent"
  | "budget_limit"
  // Ask the instance's operator: one of its fixed caps, the same on every plan.
  | "instance_limit"
  // Change the request.
  | "branch_protected"
  | "ref_reserved"
  // Wait.
  | "grant_pending"
  | "rate_limited";

/** The codes as a program may meet them: every one is here, or the build fails. */
const REFUSAL_CODES: Readonly<Record<RefusalCode, true>> = {
  storage_limit: true,
  ci_minutes_limit: true,
  repositories_limit: true,
  agents_limit: true,
  role_required: true,
  token_limit: true,
  agent_grant: true,
  ref_limit: true,
  path_limit: true,
  grant_expired: true,
  agent_stopped: true,
  budget_spent: true,
  budget_limit: true,
  instance_limit: true,
  branch_protected: true,
  ref_reserved: true,
  grant_pending: true,
  rate_limited: true,
};

const isRefusalCode = (v: unknown): v is RefusalCode =>
  typeof v === "string" && Object.hasOwn(REFUSAL_CODES, v);

/** The types that are one refusal each, wherever they're thrown. */
const CODE_OF_TYPE: ReadonlyMap<string, RefusalCode> = new Map([
  ["agent-stopped", "agent_stopped"],
  ["grant-expired", "grant_expired"],
  ["grant-pending", "grant_pending"],
  ["no-grant", "grant_pending"],
  ["budget", "budget_spent"],
  ["paths", "path_limit"],
  ["agent-out-of-reach", "token_limit"],
  ["too_many_tokens", "instance_limit"],
  ["too_many_runners", "instance_limit"],
  ["too_many_agents", "instance_limit"],
  ["too_many_organizations", "instance_limit"],
  ["too_many_repositories", "instance_limit"],
]);

/**
 * What a payer's plan refused, so whoever was refused can act on it without reading the sentence:
 * which limit, whose, its numbers (bytes of storage, minutes of CI, or a count), and the page where
 * the plan is raised. The API answers it as `plan_limit` (docs/api/billing.md).
 */
interface PlanLimit {
  readonly code: PlanLimitCode;
  /** The payer's login: the person or organization whose plan it is. */
  readonly account: string;
  /** The plan's name in the operator's configuration. */
  readonly plan: string;
  readonly used: number;
  readonly included: number;
  /** Where refusing starts: the limit and its grace, or the count itself. */
  readonly refusedAt: number;
  /** The payer's plan page, whole. */
  readonly page: string;
}

const PLAN_LIMIT_CODES: readonly unknown[] = [
  "storage_limit",
  "ci_minutes_limit",
  "repositories_limit",
  "agents_limit",
];

function isPlanLimit(v: unknown): v is PlanLimit {
  if (typeof v !== "object" || v === null) return false;
  const at = (k: keyof PlanLimit): unknown => Reflect.get(v, k);
  return (
    PLAN_LIMIT_CODES.includes(at("code")) &&
    typeof at("account") === "string" &&
    typeof at("plan") === "string" &&
    typeof at("used") === "number" &&
    typeof at("included") === "number" &&
    typeof at("refusedAt") === "number" &&
    typeof at("page") === "string"
  );
}

/**
 * One of GitHub's validation errors (`errors[]` in a 422's body): what was wrong, with which field
 * of which resource. `code` is GitHub's word (`missing`, `missing_field`, `invalid`, `already_exists`,
 * `custom`); `message` says it in a sentence.
 */
interface FieldError {
  readonly resource: string;
  readonly field: string;
  readonly code: string;
  readonly message?: string | undefined;
}

/** At most this many field errors cross a Domain's edge: a body that says what's wrong, never a list. */
const MAX_FIELD_ERRORS = 20;

function isFieldError(v: unknown): v is FieldError {
  if (typeof v !== "object" || v === null) return false;
  const at = (k: keyof FieldError): unknown => Reflect.get(v, k);
  const message = at("message");
  return (
    typeof at("resource") === "string" &&
    typeof at("field") === "string" &&
    typeof at("code") === "string" &&
    (message === undefined || typeof message === "string")
  );
}

/** The field errors a body carries, or undefined when it carries none in GitHub's shape. */
function fieldErrorsOf(v: unknown): readonly FieldError[] | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined;
  const errors = v.slice(0, MAX_FIELD_ERRORS).filter(isFieldError);
  return errors.length === 0 ? undefined : errors;
}

interface HttpErrorInit {
  readonly status: number;
  /** A stable name the contracts list and callers match (`no-runner`, `unavailable`); undefined when the status says it all. */
  readonly type?: string | undefined;
  readonly message: string;
  /**
   * Seconds until a retry may succeed, sent as `Retry-After`: for a refusal that ends on its own (503
   * `grant-pending` while a delivery catches up). Undefined for everything else.
   */
  readonly retryAfter?: number | undefined;
  /** Set when a plan's limit refused it. */
  readonly planLimit?: PlanLimit | undefined;
  /** Which refusal it is, where `type` or `planLimit` doesn't say already. */
  readonly code?: RefusalCode | undefined;
  /**
   * What the route would have taken, for a refusal by a token's, a job's or an agent's grant's
   * permissions: GitHub's `X-Accepted-GitHub-Permissions` value (acceptedPermissions), sent as that
   * header at every hop. Undefined for every other error.
   */
  readonly accepted?: string | undefined;
  /** GitHub's `errors[]`, for a validation failure that names what was wrong. */
  readonly errors?: readonly FieldError[] | undefined;
}

/** The header GitHub names what a refused request needed in, for a fine-grained token or an app. */
const ACCEPTED_HEADER = "X-Accepted-GitHub-Permissions";

/** One set of permissions that together suffice: `[name, level]`, GitHub's names. */
type PermissionSet = readonly (readonly [string, "read" | "write"])[];

/** A permission's name as GitHub spells them: lowercase words joined by `_`. */
const PERMISSION_NAME = /^[a-z][a-z_]{0,63}$/;
/** GitHub's value: `name=level` joined by `,` within a set, sets joined by `; `. */
const ACCEPTED_VALUE =
  /^[a-z][a-z_]{0,63}=(read|write)(,[a-z][a-z_]{0,63}=(read|write))*(; [a-z][a-z_]{0,63}=(read|write)(,[a-z][a-z_]{0,63}=(read|write))*)*$/;
/** At most this many characters of the header: a few sets of a few permissions each. */
const MAX_ACCEPTED = 512;

/**
 * GitHub's `X-Accepted-GitHub-Permissions` value for these alternative sets, any one of which
 * suffices: `pull_requests=read,contents=read; issues=read,contents=read`. Undefined for no sets,
 * an empty set (which would say nothing is needed), or a name outside GitHub's spelling.
 */
function acceptedPermissions(
  sets: readonly PermissionSet[],
): string | undefined {
  if (sets.length === 0) return undefined;
  const parts: string[] = [];
  for (const set of sets) {
    if (set.length === 0) return undefined;
    for (const [name] of set) if (!PERMISSION_NAME.test(name)) return undefined;
    parts.push(set.map(([name, level]) => name + "=" + level).join(","));
  }
  const value = parts.join("; ");
  return value.length > MAX_ACCEPTED ? undefined : value;
}

/** The error's body on the wire. */
interface HttpErrorBody {
  readonly type?: string | undefined;
  readonly message: string;
  readonly code?: RefusalCode | undefined;
  readonly planLimit?: PlanLimit | undefined;
  readonly errors?: readonly FieldError[] | undefined;
}

class HttpError extends Error {
  readonly status: number;
  readonly type: string | undefined;
  readonly retryAfter: number | undefined;
  readonly planLimit: PlanLimit | undefined;
  readonly code: RefusalCode | undefined;
  readonly accepted: string | undefined;
  readonly errors: readonly FieldError[] | undefined;
  constructor(init: HttpErrorInit) {
    super(init.message);
    this.name = "HttpError";
    this.status = init.status;
    this.type = init.type;
    this.retryAfter = init.retryAfter;
    this.planLimit = init.planLimit;
    this.accepted = init.accepted;
    this.errors = init.errors?.slice(0, MAX_FIELD_ERRORS);
    this.code =
      init.code ??
      init.planLimit?.code ??
      (init.type === undefined ? undefined : CODE_OF_TYPE.get(init.type));
  }
}

/**
 * What fromHttpErrorResponse reads: any DomainResponse, and Node's Response too, whose types give
 * `json()` as `Promise<unknown>` rather than DomainResponse's generic. It reads the body as unknown
 * and checks it either way.
 */
type HttpErrorResponse = Pick<DomainResponse, "status"> & {
  json(): Promise<unknown>;
  /** Optional so Node's and test doubles' responses still fit; a real response always has it. */
  readonly headers?: { get(name: string): string | null } | undefined;
};

/** `Retry-After` as whole seconds, or undefined when absent or not a delay in seconds (an HTTP date isn't sent by githost). */
function retryAfterOf(response: HttpErrorResponse): number | undefined {
  const value = response.headers?.get("Retry-After");
  if (value === null || value === undefined || !/^[0-9]{1,9}$/.test(value))
    return undefined;
  return Number(value);
}

/** The response's `X-Accepted-GitHub-Permissions`, if it has one in GitHub's form. */
function acceptedOf(response: HttpErrorResponse): string | undefined {
  const value = response.headers?.get(ACCEPTED_HEADER);
  if (
    value === null ||
    value === undefined ||
    value.length > MAX_ACCEPTED ||
    !ACCEPTED_VALUE.test(value)
  )
    return undefined;
  return value;
}

/** The HttpError a non-2xx response stands for (the client side of toHttpErrorResponse). */
async function fromHttpErrorResponse(
  response: HttpErrorResponse,
): Promise<HttpError> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (
    typeof body === "object" &&
    body !== null &&
    "message" in body &&
    typeof body.message === "string"
  )
    return new HttpError({
      status: response.status,
      type:
        "type" in body && typeof body.type === "string" ? body.type : undefined,
      message: body.message,
      retryAfter: retryAfterOf(response),
      planLimit:
        "planLimit" in body && isPlanLimit(body.planLimit)
          ? body.planLimit
          : undefined,
      code: "code" in body && isRefusalCode(body.code) ? body.code : undefined,
      accepted: acceptedOf(response),
      errors: "errors" in body ? fieldErrorsOf(body.errors) : undefined,
    });
  // Not our error's body (a platform error page, an empty 502): the status is all there is.
  // DomainResponse has no statusText, which HTTP/2 doesn't carry anyway.
  return new HttpError({
    status: response.status,
    message: "Status " + String(response.status),
    retryAfter: retryAfterOf(response),
  });
}

/**
 * Whatever was thrown, as one line a log keeps whole: its kind, its message and its causes. Logging
 * the value itself let Workers Logs keep only the stack, which says where but never what (#349's
 * row on r24, 2026-12-16: five 500s and a hand-back loop nobody could read the cause of).
 */
function errorText(e: unknown, depth = 0): string {
  if (!(e instanceof Error)) {
    let text: string;
    try {
      // An object's own fields as JSON; anything else (undefined, a function, a symbol) as itself.
      text =
        typeof e === "object" && e !== null ? JSON.stringify(e) : String(e);
    } catch {
      text = String(e);
    }
    return `(a ${e === null ? "null" : typeof e}, not an Error) ${text}`;
  }
  const kind =
    e.constructor.name === e.name ? e.name : `${e.constructor.name} ${e.name}`;
  const status =
    e instanceof HttpError
      ? ` ${String(e.status)}${e.type === undefined ? "" : ` ${e.type}`}`
      : "";
  const message = e.message === "" ? "(no message)" : e.message;
  const cause: unknown = e.cause;
  return (
    `${kind}${status}: ${message}` +
    (cause === undefined || depth >= 3
      ? ""
      : `; cause: ${errorText(cause, depth + 1)}`)
  );
}

export type {
  FieldError,
  HttpErrorInit,
  HttpErrorBody,
  HttpErrorResponse,
  PermissionSet,
  PlanLimit,
  RefusalCode,
};
export {
  ACCEPTED_HEADER,
  HttpError,
  acceptedPermissions,
  errorText,
  fromHttpErrorResponse,
  isPlanLimit,
};
