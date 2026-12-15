// Who may create a repository with the credential they present: main's rule for fine-grained tokens
// (gateway auth/can.ts fineGrainedWrite "create-repository"), for POST /repos and a fork alike. A
// session or a full-access token (no token limits on the seal) may; a fine-grained token only when
// it reaches every repository and holds administration: write, since a new repository is outside any
// list it names.

import { HttpError } from "@githost/lib/http-error";
import type { Token as ClaimsToken } from "@githost/lib/claims";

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

export { requireCreateRepository };
