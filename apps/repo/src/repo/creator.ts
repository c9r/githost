// Who may create a repository with the credential they present: main's rule for fine-grained tokens
// (gateway auth/can.ts fineGrainedWrite "create-repository"), for POST /repos and a fork alike. A
// session or a full-access token (no token limits on the seal) may; a fine-grained token only when
// it reaches every repository and holds administration: write, since a new repository is outside any
// list it names.

import { HttpError } from "@githost/lib/http-error";
import * as Audit from "@githost/lib/audit";
import type { Principal, Token as ClaimsToken } from "@githost/lib/claims";
import type * as Usage from "../tenant/usage/usage.ts";

/** 403 unless `token` (the seal's limits; null for a full credential) may create a repository. */
function requireCreateRepository(token: ClaimsToken | null): void {
  if (
    token === null ||
    (token.repos === "all" && token.scopes.administration === "write")
  )
    return;
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message:
      'fine-grained tokens can\'t create repositories without repositories "all" and administration: write; use a session or a full-access token',
  });
}

/** Who makes a repository: what the owner's Tenant checks as it reserves the slot, and who holds it after. */
interface Making {
  /** Who's making it and how, for the audit log. */
  readonly cause: Audit.Cause;
  /** Whom the Tenant lets in only where it may create (an org's owner); undefined: no one to check. */
  readonly creator: number | undefined;
  /** An owned agent creating under its owner, whose grant and chain the Tenant checks. */
  readonly agent: Usage.MakingAgent | undefined;
  /**
   * An agent making it, then its whole chain as its seal has it (creator first, up to the person). The
   * new repository's Tenant makes its own agents among them admins as it lists it, and records all.
   */
  readonly makers: readonly number[];
  /** The site administrator restoring a backup under its owner: who `repo.created` says made it. */
  readonly restorer?: number | undefined;
}

/** An acceptance administrator's create, or an owner's own: nothing to check, no one to add. */
const OWN_MAKING: Omit<Making, "cause"> = {
  creator: undefined,
  agent: undefined,
  makers: [],
};

/**
 * How `caller` makes a repository under `ownerId`. Under its own account, nothing is checked and no
 * one added: ownership is the role. An owned agent owns no repositories and creates in its owner's
 * account (main's rule), where ownership gives an agent nothing, so it's made the repository's
 * admin. So is each agent of its chain: an agent's role is the lowest over its chain, so without
 * them an agent started by an agent couldn't read what it made, and each could have made it itself.
 * Anyone else is the Tenant's to let in.
 */
function makingUnder(caller: Principal, ownerId: number): Making {
  const cause = Audit.causeOf(caller);
  if (caller.id === ownerId) return { ...OWN_MAKING, cause };
  if (caller.owner === ownerId)
    return {
      creator: undefined,
      agent: {
        id: caller.id,
        grantVersion: caller.grantVersion,
        chain: caller.chain,
      },
      makers: [caller.id, ...caller.chain],
      cause,
    };
  return { creator: caller.id, agent: undefined, makers: [], cause };
}

export type { Making };
export { OWN_MAKING, makingUnder, requireCreateRepository };
