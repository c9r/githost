// auth's own service claims (design/lib.md, system-design.md "Claims"): what auth signs to call
// repo's Domains and its own Accounts, from its SERVICE_KEYS ring. Each seal lives as long as the
// request that signs it (lib's CLAIMS_MS), names its callee Workers, and says whom it acts for:
// a principal's seal verbatim (`on`), a principal by id (`for`), or no one (`anonymous`).
import { CLAIMS_MS, type IssuerName } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";

/** Whom a service claim acts for. */
type Acting =
  | { readonly on: string }
  | { readonly for: number }
  | { readonly anonymous: true };

/** What signing one takes: the ring, the purpose, the callee Workers, the acting principal and the request. */
interface ServiceSeal {
  readonly keys: string;
  readonly purpose: string;
  readonly aud: readonly IssuerName[];
  readonly acting: Acting;
  readonly rid: string;
}

/** A service claim from auth, signed now. */
async function signService(seal: ServiceSeal): Promise<string> {
  const key = await importSigningKey(seal.keys, {
    iss: "auth",
    ring: "service",
  });
  const now = Date.now();
  return await signClaims(
    key,
    {
      sub: { kind: "service", purpose: seal.purpose, ...seal.acting },
      aud: seal.aud,
      exp: now + CLAIMS_MS,
      rid: seal.rid,
    },
    now,
  );
}

export type { Acting, ServiceSeal };
export { signService };
