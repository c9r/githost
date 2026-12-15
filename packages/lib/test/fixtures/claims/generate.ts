// Writes the claims contract fixtures (this directory's *.json): one request per kind of claims and
// one per refusal, signed with the test keys (../keys.ts) at a fixed `now`, each with the outcome
// a verifier must reach (test/claims-fixtures.test.ts replays them). They are the start of the
// per-client contract tests (program projects/platform/notebooks/carrier.md, "How a route changes
// shape"): later releases replay these same bytes, so a fixture is never edited, only added.
// Ed25519 signatures are deterministic, so a rerun writes the same files.
//
//   node packages/lib/test/fixtures/claims/generate.ts
//
// It signs around claims-sign.ts's checks on purpose: a refusal fixture is what a holder of a key
// could sign by hand, which only the verifier stands between.
import { writeFileSync } from "node:fs";
import {
  type Claims,
  CLAIMS_MS,
  formatSeal,
  type IssuerName,
  type SealPayload,
  sealSigningInput,
} from "../../../src/claims.ts";
import { TEST_KEYS, type TestKeyName } from "../keys.ts";

/** The time every fixture is opened at, ms since the epoch (2027-01-15). */
const NOW = 1_800_000_000_000;
/** The object every fixture is presented at: a Repo's name. */
const SELF = "r7";

async function sign(name: TestKeyName, payload: unknown): Promise<string> {
  const { jwk } = TEST_KEYS[name];
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: jwk.kty, crv: jwk.crv, d: jwk.d, x: jwk.x },
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  // The format is the library's; the payload is whatever a key holder wrote, a v 3 one included,
  // so it is typed as the format takes it.
  const { encoded, bytes } = sealSigningInput(payload as SealPayload);
  return formatSeal(
    encoded,
    new Uint8Array(await crypto.subtle.sign("Ed25519", key, bytes)),
  );
}

/** A payload as `name`'s key signs it: its issuer and kid, for SELF, good for a request from NOW. */
function payload(
  name: TestKeyName,
  sub: Claims,
  exp = NOW + CLAIMS_MS,
): SealPayload {
  const iss: IssuerName = TEST_KEYS[name].iss;
  return {
    v: 2,
    iss,
    kid: TEST_KEYS[name].jwk.kid,
    sub,
    aud: [SELF],
    exp,
    rid: "fixture-1",
  };
}

const bearer = (token: string) => ({ Authorization: "Bearer " + token });

const session: Claims = {
  kind: "user",
  id: 1,
  login: "root",
  owner: null,
  chain: [],
  token: null,
  siteAdmin: true,
};
const fullToken: Claims = {
  kind: "agent",
  id: 12,
  login: "ana/helper",
  owner: 5,
  chain: [5],
  token: null,
  siteAdmin: false,
  session: "sess-1",
};
const fineGrained: Claims = {
  kind: "connector",
  id: 5,
  login: "ana",
  owner: null,
  chain: [],
  token: {
    id: "tok-2",
    scopes: { contents: "write", issues: "read" },
    repos: [7, 9],
    refs: ["refs/heads/main"],
    paths: ["docs/"],
  },
  siteAdmin: false,
};
const job: Claims = {
  kind: "job",
  r: SELF,
  repo: "ana/site",
  run: 3,
  job: 4,
  att: 1,
  perms: { contents: "read", issues: "write" },
};
const runner: Claims = {
  kind: "runner",
  runner: "0123456789abcdef",
  owner: 5,
  queues: ["default", "gpu"],
};

const opened = (iss: IssuerName, claims: Claims) => ({
  outcome: "opened",
  iss,
  claims,
});
const refused = (type: string) => ({ outcome: "refused", status: 401, type });

const userSeal = await sign("auth", payload("auth", session));
const [prefix, body, signature] = userSeal.split(".");
const flipped =
  (signature ?? "").slice(0, -2) +
  ((signature ?? "").endsWith("AA") ? "AQ" : "AA");

/** One fixture as written, before the time and object every fixture shares. */
interface FixtureCase {
  readonly description: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly expect: unknown;
}

const fixtures: Record<string, FixtureCase> = {
  "principal-session": {
    description:
      "A user signed in with a session: a full credential, so token null, and a site admin",
    headers: bearer(userSeal),
    expect: opened("auth", session),
  },
  "principal-full-token": {
    description: "An agent with a full-access token, in a session: token null",
    headers: bearer(await sign("auth", payload("auth", fullToken))),
    expect: opened("auth", fullToken),
  },
  "principal-fine-grained": {
    description:
      "A connector with a fine-grained token: every narrowing stated",
    headers: bearer(await sign("auth", payload("auth", fineGrained))),
    expect: opened("auth", fineGrained),
  },
  "principal-previous-key": {
    description:
      "A principal signed with auth's previous key, still listed during a rotation",
    headers: bearer(
      await sign("authPrevious", payload("authPrevious", session)),
    ),
    expect: opened("auth", session),
  },
  "job-from-repo": {
    description:
      "A job's claims, repo's to state, living for the job (an hour here)",
    headers: bearer(await sign("repo", payload("repo", job, NOW + 3_600_000))),
    expect: opened("repo", job),
  },
  runner: {
    description: "A registered runner, verified by auth",
    headers: bearer(await sign("auth", payload("auth", runner))),
    expect: opened("auth", runner),
  },
  "service-for": {
    description: "api's code calling a Domain for principal 5",
    headers: bearer(
      await sign(
        "api",
        payload("api", { kind: "service", purpose: "deliver", for: 5 }),
      ),
    ),
    expect: opened("api", { kind: "service", purpose: "deliver", for: 5 }),
  },
  "service-for-no-one": {
    description: "repo's code calling a Domain for no one",
    headers: bearer(
      await sign(
        "repo",
        payload("repo", { kind: "service", purpose: "notify", for: null }),
      ),
    ),
    expect: opened("repo", { kind: "service", purpose: "notify", for: null }),
  },
  anonymous: {
    description: "No Authorization: an anonymous caller",
    headers: {},
    expect: { outcome: "anonymous" },
  },
  "refused-version-prefix": {
    description: "A v1 seal (HMAC, removed): another version's prefix",
    headers: bearer(
      "v1." + (body ?? "") + "." + (signature ?? "").slice(0, 43),
    ),
    expect: refused("claims-version"),
  },
  "refused-version-payload": {
    description: "A v2 prefix over a payload that says v 3, validly signed",
    headers: bearer(await sign("auth", { ...payload("auth", session), v: 3 })),
    expect: refused("claims-version"),
  },
  "refused-invalid-signature": {
    description: "A principal's seal with its signature's last bytes changed",
    headers: bearer([prefix, body, flipped].join(".")),
    expect: refused("claims-invalid"),
  },
  "refused-expired": {
    description: "A principal's seal past its exp and the skew",
    headers: bearer(
      await sign("auth", payload("auth", session, NOW - CLAIMS_MS)),
    ),
    expect: refused("claims-expired"),
  },
  "refused-audience": {
    description: "A principal's seal addressed to another Repo",
    headers: bearer(
      await sign("auth", { ...payload("auth", session), aud: ["r8"] }),
    ),
    expect: refused("claims-audience"),
  },
  "refused-issuer-principal-from-repo": {
    description: "Principal claims signed by repo, which may not state them",
    headers: bearer(await sign("repo", payload("repo", session))),
    expect: refused("claims-issuer"),
  },
  "refused-issuer-job-from-auth": {
    description: "Job claims signed by auth, which may not state them",
    headers: bearer(await sign("auth", payload("auth", job))),
    expect: refused("claims-issuer"),
  },
  "refused-issuer-unlisted-key": {
    description: "Signed as auth with a key CLAIMS_ISSUERS doesn't list",
    headers: bearer(
      await sign("authUnlisted", payload("authUnlisted", session)),
    ),
    expect: refused("claims-issuer"),
  },
  "refused-raw-token": {
    description: "A raw githost token at a non-auth edge",
    headers: bearer("ghp_" + "A".repeat(43) + "ana"),
    expect: refused("raw-token"),
  },
};

for (const [name, fixture] of Object.entries(fixtures))
  writeFileSync(
    new URL(name + ".json", import.meta.url),
    JSON.stringify({ self: SELF, now: NOW, ...fixture }, null, 2) + "\n",
  );
console.log("wrote " + String(Object.keys(fixtures).length) + " fixtures");
