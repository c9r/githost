// The claims contract fixtures (fixtures/claims/*.json, written by its generate.ts): each request,
// presented at its Worker at its time, opens to its claims or is refused for its reason, with the
// test keys (fixtures/keys.ts) as every Worker would hold them. A fixture's request is never remade:
// a change that breaks one changed the contract. frozen.json holds each released fixture's digest
// (its request, and the claims it opens to), so a remade one fails here before it ships.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

/**
 * What of fixture `name` is frozen once released, as a SHA-256 in hex: its request (Worker, time,
 * headers and what the callee resolved) and, when it opens, the claims it opens to. A refusal's
 * status and type may change with the reader, as a changeover's 401 became 503.
 */
function frozenDigest(name: string): string {
  const f = fixture(name);
  const frozen = {
    self: f.self,
    now: f.now,
    headers: f.headers,
    grantCurrent: f.grantCurrent ?? null,
    jobRepo: f.jobRepo ?? null,
    packsScope: f.packsScope ?? null,
    opens: f.expect.outcome === "refused" ? null : f.expect,
  };
  return createHash("sha256").update(JSON.stringify(frozen)).digest("hex");
}

/** frozen.json: each released fixture's name and frozenDigest. */
function frozenList(): ReadonlyMap<string, string> {
  const value: unknown = JSON.parse(
    readFileSync(new URL("frozen.json", DIR), "utf8"),
  );
  if (!isRecord(value)) throw new Error("frozen.json isn't an object");
  const list = new Map<string, string>();
  for (const [name, digest] of Object.entries(value))
    if (typeof digest === "string") list.set(name, digest);
  return list;
}

const names = readdirSync(DIR)
  .filter((file) => file.endsWith(".json") && file !== "frozen.json")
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

  void it("keep every released request as it was made", () => {
    const frozen = frozenList();
    for (const [name, digest] of frozen) {
      assert.ok(names.includes(name), name + " was released and is gone");
      assert.equal(frozenDigest(name), digest, name + " was remade");
    }
    for (const name of names)
      assert.ok(frozen.has(name), name + " isn't in frozen.json yet");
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
