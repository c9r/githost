// Where the Inbox Domain's edge learns who is calling (carrier.md, "Revised after reading the
// skills"). This file holds the seam until plat-record's verifier lands (src/auth/claims.ts and claims-auth.ts
// `getAuthClaims`, the same signature and shapes). Until then the seam verifies no seal, so every
// caller with a credential is refused (401) and only anonymous reads reach a route, which keeps the
// class unreachable for writes while nothing calls it. Swapping in the verifier is this import.
import type { Env } from "../env";
import { HttpError } from "../util/http-error";

/** A Domain calling another, for a purpose, on behalf of a principal or none (minted by sender code only). */
interface InboxServiceClaims {
  readonly kind: "service";
  /** The calling Domain's object name. */
  readonly from: string;
  readonly purpose: string;
  /** The principal acted for, or null. */
  readonly for: number | null;
}

/** A person, agent or connector, verified by its owning Domain before the seal was issued. */
interface InboxPrincipalClaims {
  readonly kind: "user" | "agent" | "connector";
  readonly id: number;
  readonly login: string;
  /** The account that owns an agent or connector; null for a person. */
  readonly owner: number | null;
}

/** Who a request comes from: undefined when anonymous. */
type InboxClaims = InboxServiceClaims | InboxPrincipalClaims;

/**
 * The caller's claims for a request to the object named `self`: undefined without credentials;
 * HttpError 401 for a credential that can't be verified. The seam refuses every credential until
 * the verifier lands.
 */
async function getAuthClaims(
  _env: Env,
  request: Request,
  self: string,
): Promise<InboxClaims | undefined> {
  if (request.headers.get("Authorization") === null) return undefined;
  throw new HttpError({
    status: 401,
    type: "unverified",
    message: "No verifier for credentials to " + self + " yet",
  });
}

export type {
  InboxClaims as Claims,
  InboxServiceClaims as ServiceClaims,
  InboxPrincipalClaims as PrincipalClaims,
};
export { getAuthClaims };
