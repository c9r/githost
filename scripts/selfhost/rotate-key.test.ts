import assert from "node:assert/strict";
import { test } from "node:test";
import { importIssuerKeys, openClaims } from "../../packages/lib/src/claims.ts";
import {
  importSigningKey,
  signClaims,
} from "../../packages/lib/src/claims-sign.ts";
import { makeKeys } from "../../config/keys.ts";
import {
  PUBLISH_WAIT_MS,
  rotateKey,
  type RotatingKeySet,
} from "./rotate-key.ts";

const T0 = Date.UTC(2026, 11, 16);
const HOUR = 3600_000;

/** The kids a public map names. */
function kidsOf(map: unknown): string[] {
  return typeof map === "object" && map !== null ? Object.keys(map) : [];
}

/** A seal `keys`' auth signs at `now`, and the kid it signed with. */
async function authSeal(keys: RotatingKeySet, now: number) {
  const key = await importSigningKey(keys.principal, {
    iss: "auth",
    ring: "principal",
  });
  const seal = await signClaims(
    key,
    {
      sub: {
        kind: "user",
        id: 1,
        login: "ada",
        owner: null,
        chain: [],
        token: null,
        credential: { kind: "signed-in" },
        session: null,
        grantVersion: null,
      },
      aud: ["api"],
      exp: now + 60_000,
      rid: "r1",
    },
    now,
  );
  return { kid: key.kid, seal };
}

async function opens(
  verifier: RotatingKeySet,
  seal: string,
  now: number,
): Promise<boolean> {
  const keys = await importIssuerKeys(
    verifier.principalPublic,
    verifier.servicePublic,
  );
  try {
    await openClaims(seal, { keys, self: "api", now });
    return true;
  } catch {
    return false;
  }
}

void test("publish, switch, retire: each step waits its window, and every seal opens where it should", async () => {
  const k0: RotatingKeySet = makeKeys();
  const published = rotateKey(k0, "principal", T0);
  assert.match(published.did, /published k2/);
  // k1 still signs, and a Worker still on the old keys opens it.
  const before = await authSeal(published.keys, T0);
  assert.equal(before.kid, "k1");
  assert.ok(await opens(k0, before.seal, T0));

  // Too soon to switch: a Durable Object may still hold only k1.
  assert.throws(
    () => rotateKey(published.keys, "principal", T0 + PUBLISH_WAIT_MS - 1),
    /switch not before/,
  );
  const t1 = T0 + PUBLISH_WAIT_MS;
  const switched = rotateKey(published.keys, "principal", t1);
  const after = await authSeal(switched.keys, t1);
  assert.equal(after.kid, "k2");
  // Every Worker on the published keys opens k2's seal; and k1's, made before the switch.
  assert.ok(await opens(published.keys, after.seal, t1));
  assert.ok(await opens(switched.keys, before.seal, T0 + 1000));

  assert.throws(
    () => rotateKey(switched.keys, "principal", t1 + PUBLISH_WAIT_MS),
    /retire it not before/,
  );
  const t2 = t1 + 60_000 + PUBLISH_WAIT_MS;
  const retired = rotateKey(switched.keys, "principal", t2);
  assert.match(retired.did, /retired k1/);
  assert.deepEqual(kidsOf(JSON.parse(retired.keys.principalPublic)), ["k2"]);
  assert.equal(retired.keys.rotations?.principal, undefined);
  assert.ok(
    await opens(retired.keys, (await authSeal(retired.keys, t2)).seal, t2),
  );

  // The next rotation goes on from k2.
  assert.match(rotateKey(retired.keys, "principal", t2).did, /published k3/);
});

void test("repo's service ring waits out its job seals' 24 hours before retiring", () => {
  const p = rotateKey(makeKeys(), "repo", T0);
  const s = rotateKey(p.keys, "repo", T0 + PUBLISH_WAIT_MS);
  const at = T0 + PUBLISH_WAIT_MS;
  assert.throws(() => rotateKey(s.keys, "repo", at + 23 * HOUR), /retire/);
  const r = rotateKey(s.keys, "repo", at + 24 * HOUR + PUBLISH_WAIT_MS);
  const pub: unknown = JSON.parse(r.keys.servicePublic);
  assert.ok(typeof pub === "object" && pub !== null);
  assert.deepEqual(kidsOf(Reflect.get(pub, "repo")), ["k2"]);
  // Other issuers' rings untouched.
  assert.deepEqual(kidsOf(Reflect.get(pub, "api")), ["k1"]);
});

void test("the switch keeps the old key second, retire drops it, and the engine's ring isn't rotated yet", async () => {
  const p = rotateKey(makeKeys(), "api", T0);
  const s = rotateKey(p.keys, "api", T0 + PUBLISH_WAIT_MS);
  const ringKids = (k: RotatingKeySet): string[] => {
    const ring: unknown = JSON.parse(k.service.api ?? "[]");
    return Array.isArray(ring)
      ? ring.map((e: unknown) =>
          typeof e === "object" && e !== null
            ? String(Reflect.get(e, "kid"))
            : "",
        )
      : [];
  };
  assert.deepEqual(ringKids(p.keys), ["k1", "k2"]);
  assert.deepEqual(ringKids(s.keys), ["k2", "k1"]);
  const r = rotateKey(s.keys, "api", T0 + 2 * PUBLISH_WAIT_MS + 60_000);
  assert.deepEqual(ringKids(r.keys), ["k2"]);
  assert.throws(
    () => rotateKey(makeKeys(), "engine", T0),
    /engine can't be rotated yet/,
  );
});
