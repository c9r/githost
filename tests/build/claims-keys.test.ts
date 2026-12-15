// The claims keys serve and selfhost make (scripts/claims-keys.ts): secrets.md's shapes, a ring
// per Worker starting at k1, each private ring importing as the library's signing key, its claims
// opening with the public vars made beside it, and no two calls sharing a key.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getAuthClaims,
  importIssuerKeys,
  ISSUER_NAMES,
} from "../../packages/lib/src/claims.ts";
import {
  importSigningKey,
  readPrivateRing,
  signClaims,
} from "../../packages/lib/src/claims-sign.ts";
import {
  claimsKeys,
  FIRST_KID,
  workerClaimsConfig,
} from "../../scripts/claims-keys.ts";

void test("a principal ring and a service ring per Worker, each opening with the public vars made with them", async () => {
  const made = claimsKeys();
  const keys = await importIssuerKeys(
    made.PRINCIPAL_PUBLIC_KEYS,
    made.SERVICE_PUBLIC_KEYS,
  );
  assert.deepEqual([...keys.principal.keys()], [FIRST_KID]);
  assert.deepEqual([...keys.service.keys()], [...ISSUER_NAMES]);
  const [entry] = readPrivateRing("PRINCIPAL_KEYS", made.PRINCIPAL_KEYS);
  assert.equal(entry?.kid, "k1");
  const now = Date.now();
  const auth = await importSigningKey(made.PRINCIPAL_KEYS, {
    iss: "auth",
    ring: "principal",
  });
  const seal = await signClaims(auth, {
    sub: {
      kind: "user",
      id: 5,
      login: "ana",
      owner: null,
      chain: [],
      token: null,
      session: null,
      grantVersion: null,
    },
    aud: [...ISSUER_NAMES],
    exp: now + 60_000,
    rid: "test",
  });
  for (const role of ISSUER_NAMES) {
    const ring = made.SERVICE_KEYS[role];
    assert.ok(ring !== undefined, role);
    const key = await importSigningKey(ring, { iss: role, ring: "service" });
    assert.equal(key.kid, FIRST_KID);
    const claim = await signClaims(key, {
      sub: { kind: "service", purpose: "read", on: seal },
      aud: ["repo"],
      exp: now + 60_000,
      rid: "test",
    });
    const opened = await getAuthClaims(
      new Request("https://repo.local/", {
        headers: { Authorization: "Bearer " + claim },
      }),
      { keys, self: "repo", now },
    );
    assert.equal(opened?.iss, role);
    assert.equal(opened.claims.kind, "service");
  }
  // Fresh each call: a new start's keys are new.
  const again = claimsKeys();
  assert.notEqual(again.PRINCIPAL_PUBLIC_KEYS, made.PRINCIPAL_PUBLIC_KEYS);
  assert.notEqual(again.SERVICE_KEYS.repo, made.SERVICE_KEYS.repo);
});

void test("each Worker is given its own ring, auth the principal ring too, and every Worker both public vars", () => {
  const made = claimsKeys(["auth", "repo"]);
  assert.deepEqual(Object.keys(made.SERVICE_KEYS), ["auth", "repo"]);
  const vars = {
    PRINCIPAL_PUBLIC_KEYS: made.PRINCIPAL_PUBLIC_KEYS,
    SERVICE_PUBLIC_KEYS: made.SERVICE_PUBLIC_KEYS,
  };
  assert.deepEqual(workerClaimsConfig(made, "auth"), {
    secrets: {
      SERVICE_KEYS: made.SERVICE_KEYS.auth,
      PRINCIPAL_KEYS: made.PRINCIPAL_KEYS,
    },
    vars,
  });
  assert.deepEqual(workerClaimsConfig(made, "repo"), {
    secrets: { SERVICE_KEYS: made.SERVICE_KEYS.repo },
    vars,
  });
  assert.deepEqual(workerClaimsConfig(made, "router"), { secrets: {}, vars });
  // The public vars hold no private half.
  assert.ok(!made.PRINCIPAL_PUBLIC_KEYS.includes('"d"'));
  assert.ok(!made.SERVICE_PUBLIC_KEYS.includes('"d"'));
});
