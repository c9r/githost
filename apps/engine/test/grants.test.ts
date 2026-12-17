// Pack grants as EngineDomain verifies them (src/grants.ts), and the Container's egress tokens
// (src/egress-auth.ts): what opens, and each way a call is refused.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { importIssuerKeys } from "@githost/lib/claims";
import type { Packs } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { HttpError } from "@githost/lib/http-error";
import { makeKeys } from "../../../config/keys.ts";
import type { GrantScope, Purpose } from "../src/engine.ts";
import { CALL_GRANT_MS, scopeDigest, verifyGranted } from "../src/grants.ts";
import { FOLLOW_CAP_MS } from "../src/flight-bounds.ts";
import {
  mintEgress,
  mintKeyGrants,
  verifyEgressToken,
  verifyGrant,
  verifyKeyGrant,
} from "../src/egress-auth.ts";

const keys = makeKeys();
const issuer = await importIssuerKeys(keys.principalPublic, keys.servicePublic);
const NOW = 1_800_000_000_000;

const scope: GrantScope = {
  read: ["r7", "r3"],
  keys: ["r7/1-a.pack", "r3/2-b.pack"],
  forget: [],
};

async function grantFrom(
  sub: Partial<Packs>,
  s: GrantScope = scope,
  exp = NOW + 5 * 60_000,
): Promise<string> {
  const ring = keys.service.repo;
  assert.ok(ring !== undefined);
  const key = await importSigningKey(ring, { iss: "repo", ring: "service" });
  const packs: Packs = {
    kind: "packs",
    purpose: "fetch",
    for: 5,
    repo: "r7",
    write: null,
    digest: await scopeDigest(s),
    ...sub,
  };
  return signClaims(key, { sub: packs, aud: ["engine"], exp, rid: "t" }, NOW);
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpError) return `${e.status} ${e.type ?? ""}`;
    throw e;
  }
  return "opened";
}

const fetchOnly: Purpose[] = ["fetch"];

void describe("pack grants", () => {
  void it("digests a scope as repo does (lib's packsDigest vectors)", async () => {
    assert.equal(
      await scopeDigest({ read: [], keys: [], forget: [] }),
      "c57q2Tf4CgWlRr2lnup99tqqgl90XPTG68scPlAV88k",
    );
    assert.equal(
      await scopeDigest({
        read: ["r7/a.pack", "r7/b.pack"],
        keys: ["r7/a.pack"],
        forget: ["r7/old.pack"],
      }),
      "E2kO24vgkoscsfNZBS1hlmeuX5k_7GZZPZgLHFfDqcc",
    );
  });

  void it("opens repo's grant with the scope it was issued for", async () => {
    const grant = await grantFrom({});
    const v = await verifyGranted({ grant, scope }, issuer, fetchOnly, NOW);
    assert.equal(v.claim.repo, "r7");
    assert.deepEqual(v.scope, scope);
  });

  void it("refuses a scope other than the one granted", async () => {
    const grant = await grantFrom({});
    const wider = { ...scope, read: [...scope.read, "r9"] };
    assert.equal(
      await refusal(
        verifyGranted({ grant, scope: wider }, issuer, fetchOnly, NOW),
      ),
      "401 grant-invalid",
    );
  });

  void it("refuses a grant signed by a key repo doesn't hold", async () => {
    const other = makeKeys().service.repo;
    assert.ok(other !== undefined);
    const key = await importSigningKey(other, { iss: "repo", ring: "service" });
    const grant = await signClaims(
      key,
      {
        sub: {
          kind: "packs",
          purpose: "fetch",
          for: 5,
          repo: "r7",
          write: null,
          digest: await scopeDigest(scope),
        },
        aud: ["engine"],
        exp: NOW + 60_000,
        rid: "t",
      },
      NOW,
    );
    assert.match(
      await refusal(verifyGranted({ grant, scope }, issuer, fetchOnly, NOW)),
      /^401 claims-/,
    );
  });

  void it("refuses a purpose the route doesn't take", async () => {
    const grant = await grantFrom({ purpose: "code" });
    assert.equal(
      await refusal(verifyGranted({ grant, scope }, issuer, fetchOnly, NOW)),
      "403 grant-purpose",
    );
  });

  void it("holds a call's grant to 10 minutes, and lets a job's run longer", async () => {
    const long = NOW + CALL_GRANT_MS + 60_000;
    const call = await grantFrom({}, scope, long);
    assert.equal(
      await refusal(
        verifyGranted({ grant: call, scope }, issuer, fetchOnly, NOW),
      ),
      "401 grant-invalid",
    );
    const job = await grantFrom({ purpose: "job", for: null }, scope, long);
    const v = await verifyGranted({ grant: job, scope }, issuer, ["job"], NOW);
    assert.equal(v.claim.purpose, "job");
  });

  void it("lets a follow's grant live for the follow, only where a follow is taken", async () => {
    // Past a call's 10 minutes, within FOLLOW_CAP_MS: a reopen late in a long build.
    const late = NOW + CALL_GRANT_MS + 60_000;
    const follow = await grantFrom({ purpose: "follow" }, scope, late);
    const v = await verifyGranted(
      { grant: follow, scope },
      issuer,
      ["fetch", "follow"],
      NOW,
    );
    assert.equal(v.claim.purpose, "follow");
    // Never past the follow's own end.
    const past = await grantFrom(
      { purpose: "follow" },
      scope,
      NOW + FOLLOW_CAP_MS + 60_000,
    );
    assert.equal(
      await refusal(
        verifyGranted({ grant: past, scope }, issuer, ["fetch", "follow"], NOW),
      ),
      "401 grant-invalid",
    );
    // And never on a route that builds or reads packs: an upload-pack takes a fetch grant only.
    assert.equal(
      await refusal(
        verifyGranted({ grant: follow, scope }, issuer, fetchOnly, NOW),
      ),
      "403 grant-purpose",
    );
  });

  void it("refuses an expired grant and a missing one", async () => {
    const grant = await grantFrom({});
    assert.match(
      await refusal(
        verifyGranted({ grant, scope }, issuer, fetchOnly, NOW + 3_600_000),
      ),
      /^401 claims-expired/,
    );
    assert.equal(
      await refusal(verifyGranted({ scope }, issuer, fetchOnly, NOW)),
      "401 grant-invalid",
    );
  });
});

void describe("egress tokens", () => {
  const ring = ["k1:aaaa", "k0:bbbb"];

  void it("mints a token for the repository and a grant for each other prefix it reads", async () => {
    const e = await mintEgress(ring, "r7", ["r7", "r3"], false, NOW);
    assert.ok(e !== undefined);
    assert.deepEqual([...e.grants.keys()], ["r3"]);
    const claims = await verifyEgressToken(ring, e.token, NOW);
    assert.ok(claims !== undefined);
    assert.equal(claims.w, "r7");
    assert.equal(claims.p, false);
    const writes = await mintEgress(ring, "r7", [], true, NOW);
    assert.equal(
      writes === undefined
        ? undefined
        : (await verifyEgressToken(ring, writes.token, NOW))?.p,
      true,
    );
    assert.equal(
      await verifyGrant(ring, claims, "r3", e.grants.get("r3") ?? ""),
      true,
    );
    assert.equal(
      await verifyGrant(ring, claims, "r9", e.grants.get("r3") ?? ""),
      false,
    );
  });

  void it("grants whole CI keys one by one, for the call its token is, never as a prefix", async () => {
    const e = await mintEgress(ring, "r7", [], true, NOW);
    assert.ok(e !== undefined);
    const log = "ci/r7/logs/42";
    const zip = "ci/r7/logs-zip/5/1";
    const g = await mintKeyGrants(ring, e.token, [log, zip, "r3"], NOW);
    // A prefix (no slash) gets no key grant.
    assert.deepEqual([...g.keys()], [log, zip]);
    const claims = await verifyEgressToken(ring, e.token, NOW);
    assert.ok(claims !== undefined);
    assert.equal(
      await verifyKeyGrant(ring, claims, log, g.get(log) ?? ""),
      true,
    );
    assert.equal(
      await verifyKeyGrant(ring, claims, zip, g.get(log) ?? ""),
      false,
    );
    assert.equal(await verifyKeyGrant(ring, claims, log, ""), false);
    // Another call's token: its grants open nothing of this one's.
    const other = await mintEgress(ring, "r7", [], true, NOW);
    assert.ok(other !== undefined);
    const otherClaims = await verifyEgressToken(ring, other.token, NOW);
    assert.ok(otherClaims !== undefined);
    assert.equal(
      await verifyKeyGrant(ring, otherClaims, log, g.get(log) ?? ""),
      false,
    );
    // A token that doesn't verify gets no grants.
    assert.equal((await mintKeyGrants(ring, "gee_x.y", [log], NOW)).size, 0);
  });

  void it("still opens after a rotation puts a new key first, and not past its expiry", async () => {
    const e = await mintEgress(ring, "r7", [], false, NOW);
    assert.ok(e !== undefined);
    const rotated = ["k2:cccc", ...ring];
    assert.equal((await verifyEgressToken(rotated, e.token, NOW))?.w, "r7");
    assert.equal(await verifyEgressToken(["k2:cccc"], e.token, NOW), undefined);
    assert.equal(
      await verifyEgressToken(ring, e.token, NOW + 7 * 3_600_000),
      undefined,
    );
  });
});
