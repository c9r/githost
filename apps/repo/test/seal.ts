// Seals for tests, signed with the fixed test rings (test/keys.ts) through lib's claims-sign, as
// their issuer signs them: principal and runner claims on auth's principal ring, everything else
// on the issuer's own service ring. So a test seal is held to every rule a real one is.
import {
  CLAIMS_MS,
  type IssuerName,
  type Principal,
  type Runner,
  type Sub,
} from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";

interface TestSeal {
  readonly iss: IssuerName;
  /** The issuer's private ring (TEST_KEYS). */
  readonly key: string;
  readonly sub: Sub;
  /** The Workers it may be presented at; the repo Worker by default. */
  readonly aud?: readonly IssuerName[] | undefined;
  /** How long it lives from now, in ms; negative for one already expired. */
  readonly expMs?: number | undefined;
}

const isSealedKind = (sub: Sub): sub is Principal | Runner =>
  sub.kind === "user" ||
  sub.kind === "agent" ||
  sub.kind === "connector" ||
  sub.kind === "runner";

async function testSeal(s: TestSeal): Promise<string> {
  const key = await importSigningKey(s.key, {
    iss: s.iss,
    ring: isSealedKind(s.sub) ? "principal" : "service",
  });
  const now = Date.now();
  const expMs = s.expMs ?? CLAIMS_MS;
  // An expired seal is signed as if at a time it was fresh, so the signer's own lifetime check
  // passes and only the callee's clock refuses it.
  const at = expMs > 0 ? now : now + expMs - 1_000;
  return signClaims(
    key,
    { sub: s.sub, aud: s.aud ?? ["repo"], exp: now + expMs, rid: "test" },
    at,
  );
}

export { testSeal };
