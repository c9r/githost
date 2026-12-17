import assert from "node:assert/strict";
import { test } from "node:test";
import { importIssuerKeys, openClaims } from "../../packages/lib/src/claims.ts";
import {
  importSigningKey,
  signClaims,
} from "../../packages/lib/src/claims-sign.ts";
import { makeKeys, sealKid } from "../../config/keys.ts";
import {
  confirmRotations,
  nextKid,
  PUBLISH_WAIT_MS,
  retireWait,
  rotateKey,
  type RotatingKeySet,
} from "./rotate-key.ts";

const T0 = Date.UTC(2026, 11, 16);

/** A step, deployed and confirmed at once (as a run whose end check passes). */
function step(
  keys: RotatingKeySet,
  ring: Parameters<typeof rotateKey>[1],
  now: number,
) {
  const taken = rotateKey(keys, ring, now);
  return { ...taken, keys: confirmRotations(taken.keys, now).keys };
}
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
  const published = step(k0, "principal", T0);
  assert.match(published.did, /published k2/);
  // k1 still signs, and a Worker still on the old keys opens it.
  const before = await authSeal(published.keys, T0);
  assert.equal(before.kid, "k1");
  assert.ok(await opens(k0, before.seal, T0));

  // Too soon to switch: a Durable Object may still hold only k1.
  assert.throws(
    () => step(published.keys, "principal", T0 + PUBLISH_WAIT_MS - 1),
    /switch not before/,
  );
  const t1 = T0 + PUBLISH_WAIT_MS;
  const switched = step(published.keys, "principal", t1);
  const after = await authSeal(switched.keys, t1);
  assert.equal(after.kid, "k2");
  // Every Worker on the published keys opens k2's seal; and k1's, made before the switch.
  assert.ok(await opens(published.keys, after.seal, t1));
  assert.ok(await opens(switched.keys, before.seal, T0 + 1000));

  assert.throws(
    () => step(switched.keys, "principal", t1 + PUBLISH_WAIT_MS),
    /retire it not before/,
  );
  const t2 = t1 + 60_000 + PUBLISH_WAIT_MS;
  const retired = step(switched.keys, "principal", t2);
  assert.match(retired.did, /retired k1/);
  assert.deepEqual(kidsOf(JSON.parse(retired.keys.principalPublic)), ["k2"]);
  assert.equal(retired.keys.rotations?.principal, undefined);
  assert.ok(
    await opens(retired.keys, (await authSeal(retired.keys, t2)).seal, t2),
  );

  // The next rotation goes on from k2.
  assert.match(step(retired.keys, "principal", t2).did, /published k3/);
});

void test("repo's service ring waits out its job seals' 24 hours before retiring", () => {
  const p = step(makeKeys(), "repo", T0);
  const s = step(p.keys, "repo", T0 + PUBLISH_WAIT_MS);
  const at = T0 + PUBLISH_WAIT_MS;
  assert.throws(() => step(s.keys, "repo", at + 23 * HOUR), /retire/);
  const r = step(s.keys, "repo", at + 24 * HOUR + PUBLISH_WAIT_MS);
  const pub: unknown = JSON.parse(r.keys.servicePublic);
  assert.ok(typeof pub === "object" && pub !== null);
  assert.deepEqual(kidsOf(Reflect.get(pub, "repo")), ["k2"]);
  // Other issuers' rings untouched.
  assert.deepEqual(kidsOf(Reflect.get(pub, "api")), ["k1"]);
});

void test("the switch keeps the old key second, retire drops it, and the engine's ring waits out its egress tokens", async () => {
  const p = step(makeKeys(), "api", T0);
  const s = step(p.keys, "api", T0 + PUBLISH_WAIT_MS);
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
  const r = step(s.keys, "api", T0 + 2 * PUBLISH_WAIT_MS + 60_000);
  assert.deepEqual(ringKids(r.keys), ["k2"]);
  // The engine's ring waits out its egress tokens' 6 hours too, or its seals' longest life if
  // that's longer: never just a minute.
  const wait = retireWait("engine");
  assert.ok(wait >= 6 * HOUR + PUBLISH_WAIT_MS);
  const ep = step(makeKeys(), "engine", T0);
  const es = step(ep.keys, "engine", T0 + PUBLISH_WAIT_MS);
  assert.throws(
    () => step(es.keys, "engine", T0 + PUBLISH_WAIT_MS + wait - 1),
    /retire it not before/,
  );
  assert.match(
    step(es.keys, "engine", T0 + PUBLISH_WAIT_MS + wait).did,
    /retired k1/,
  );
});

void test("a step waits from its confirmed deploy, and a pending one blocks the next", () => {
  const kept = rotateKey(makeKeys(), "principal", T0);
  // The run failed after keeping it: no Worker may have k2 yet.
  assert.throws(
    () => rotateKey(kept.keys, "principal", T0 + 2 * PUBLISH_WAIT_MS),
    /isn't confirmed deployed/,
  );
  // A later run's end check passes: the wait starts then.
  const confirmed = confirmRotations(kept.keys, T0 + HOUR);
  assert.deepEqual(confirmed.confirmed, ["principal"]);
  assert.throws(
    () =>
      rotateKey(confirmed.keys, "principal", T0 + HOUR + PUBLISH_WAIT_MS - 1),
    /switch not before/,
  );
  assert.match(
    rotateKey(confirmed.keys, "principal", T0 + HOUR + PUBLISH_WAIT_MS).did,
    /k2 signs/,
  );
  // Nothing pending: nothing confirmed.
  assert.deepEqual(confirmRotations(confirmed.keys, T0).confirmed, []);
});

void test("an instance's seal kids name it, and a rotation keeps the name with a new generation", () => {
  const first = sealKid(1, "githost.ai");
  assert.match(first, /^k1_githost\.ai_[0-9a-f]{8}$/);
  assert.match(first, /^[A-Za-z0-9._-]{1,64}$/);
  const next = nextKid([first]);
  assert.match(next, /^k2_githost\.ai_[0-9a-f]{8}$/);
  assert.notEqual(next.slice(-8), first.slice(-8));
  assert.equal(nextKid(["k1"]), "k2");
  assert.equal(sealKid(1), "k1");
});

void test("a long instance name is cut so the kid stays within 64", () => {
  const host = `${"very-long-subdomain-name.".repeat(4)}example.com`;
  const kid = sealKid(12, host);
  assert.ok(kid.length <= 64, kid);
  assert.match(
    kid,
    /^k12_very-long-subdomain-name\.[A-Za-z0-9.-]*_[0-9a-f]{8}$/,
  );
  assert.match(nextKid([kid]), /^k13_/);
});
