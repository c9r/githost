// The claims contract fixtures (fixtures/claims/*.json, written by its generate.ts): each request,
// presented at its Worker at its time, opens to its claims or is refused for its reason, with the
// test keys (fixtures/keys.ts) as every Worker would hold them. A fixture is never edited: a change
// that breaks one changed the contract.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  checkGrantVersion,
  getAuthClaims,
  requireJobFor,
  importIssuerKeys,
  type IssuerName,
  isIssuerName,
  packsDigest,
  type PacksScope,
} from "../src/claims.ts";
import { HttpError } from "../src/http-error.ts";
import {
  TEST_PRINCIPAL_PUBLIC_KEYS,
  TEST_SERVICE_PUBLIC_KEYS,
} from "./fixtures/keys.ts";

const DIR = new URL("./fixtures/claims/", import.meta.url);

/** A fixture as stored: a request (its headers) at a Worker at a time, and what must happen. */
interface ClaimsFixture {
  readonly name: string;
  readonly self: IssuerName;
  readonly now: number;
  readonly headers: Readonly<Record<string, string>>;
  /** The agent's home Tenant's grant version, when the fixture checks it. */
  readonly grantCurrent: number | undefined;
  /** The repository the callee resolved, when the fixture checks a job's. */
  readonly jobRepo: number | undefined;
  /** A pack grant's body lists, when the fixture ties its digest to them. */
  readonly packsScope: PacksScope | undefined;
  readonly expect: Readonly<Record<string, unknown>>;
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((s) => typeof s === "string");
}

function packsScopeOf(value: unknown): PacksScope | undefined {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    !isStrings(value.read) ||
    !isStrings(value.keys) ||
    !isStrings(value.forget)
  )
    throw new Error("packsScope isn't {read, keys, forget}");
  return { read: value.read, keys: value.keys, forget: value.forget };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fixture(name: string): ClaimsFixture {
  const value: unknown = JSON.parse(
    readFileSync(new URL(name + ".json", DIR), "utf8"),
  );
  if (
    !isRecord(value) ||
    !isIssuerName(value.self) ||
    typeof value.now !== "number" ||
    !isRecord(value.headers) ||
    !isRecord(value.expect) ||
    !(
      value.grantCurrent === undefined || typeof value.grantCurrent === "number"
    ) ||
    !(value.jobRepo === undefined || typeof value.jobRepo === "number")
  )
    throw new Error(name + " isn't a fixture");
  const headers: Record<string, string> = {};
  for (const [header, text] of Object.entries(value.headers))
    if (typeof text === "string") headers[header] = text;
  return {
    name,
    self: value.self,
    now: value.now,
    headers,
    grantCurrent: value.grantCurrent,
    jobRepo: value.jobRepo,
    packsScope: packsScopeOf(value.packsScope),
    expect: value.expect,
  };
}

/** What presenting `f` did: opened, no claims, or refused. */
async function outcomeOf(f: ClaimsFixture): Promise<Record<string, unknown>> {
  const keys = await importIssuerKeys(
    TEST_PRINCIPAL_PUBLIC_KEYS,
    TEST_SERVICE_PUBLIC_KEYS,
  );
  try {
    const opened = await getAuthClaims(
      new Request("https://repo.local/", { headers: f.headers }),
      { keys, self: f.self, now: f.now },
    );
    if (opened !== undefined && f.grantCurrent !== undefined)
      checkGrantVersion(opened.claims, f.grantCurrent);
    if (f.jobRepo !== undefined) requireJobFor(opened, f.jobRepo);
    return opened === undefined
      ? { outcome: "none" }
      : { outcome: "opened", iss: opened.iss, claims: opened.claims };
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return { outcome: "refused", status: error.status, type: error.type };
  }
}

const names = readdirSync(DIR)
  .filter((file) => file.endsWith(".json"))
  .map((file) => file.slice(0, -".json".length))
  .sort();

void describe("the claims contract fixtures", () => {
  void it("cover every kind and every refusal", () => {
    const outcomes = names.map((name) => fixture(name).expect);
    for (const kind of [
      "user",
      "agent",
      "connector",
      "job",
      "runner",
      "packs",
      "service",
    ])
      assert.ok(
        outcomes.some((e) => isRecord(e.claims) && e.claims.kind === kind),
        kind,
      );
    for (const type of [
      "claims-version",
      "claims-invalid",
      "claims-expired",
      "claims-audience",
      "claims-issuer",
      "raw-token",
      "grant-stale",
      "job-repo",
    ])
      assert.ok(
        outcomes.some((e) => e.type === type),
        type,
      );
    assert.ok(outcomes.some((e) => e.outcome === "none"));
    // Each way a service claim acts.
    for (const acting of ["on", "anonymous", "for"])
      assert.ok(
        outcomes.some(
          (e) =>
            isRecord(e.claims) &&
            isRecord(e.claims.acting) &&
            e.claims.acting.kind === acting,
        ),
        acting,
      );
  });

  for (const name of names)
    void it(name, async () => {
      const f = fixture(name);
      assert.deepEqual(await outcomeOf(f), f.expect);
      if (f.packsScope !== undefined) {
        const claims = f.expect.claims;
        assert.ok(isRecord(claims));
        assert.equal(await packsDigest(f.packsScope), claims.digest);
      }
    });
});
