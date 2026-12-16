// Writes the claims contract fixtures (this directory's *.json): one request per kind of claims and
// one per refusal, signed with the test keys (../keys.ts) at a fixed `now`, each with the Worker
// it's presented at and the outcome a verifier must reach (test/claims-fixtures.test.ts replays
// them). They are the start of the per-client contract tests (program
// projects/platform/notebooks/carrier.md, "How a route changes shape"): later releases replay these
// same bytes, so once released a fixture's request is never remade, only added to. Ed25519 signatures are
// deterministic and the payload's JSON canonical, so a rerun writes the same files.
//
//   node packages/lib/test/fixtures/claims/generate.ts
//
// It signs around claims-sign.ts's checks on purpose: a refusal fixture is what a holder of a key
// could sign by hand, which only the verifier stands between.
import { existsSync, writeFileSync } from "node:fs";
import { b64url } from "../../../src/bytes.ts";
import {
  canonicalJson,
  type Claims,
  CLAIMS_MS,
  type IssuerName,
  MAX_PACKS_CLAIMS_MS,
  packsDigest,
  type PacksScope,
  SEAL_PREFIX,
  type Sub,
} from "../../../src/claims.ts";
import { importSigningKey, type SigningKey } from "../../../src/claims-sign.ts";
import {
  TEST_PRINCIPAL_KEYS,
  TEST_PRINCIPAL_KEYS_PREVIOUS,
  TEST_UNLISTED_KEYS,
  testServiceKeys,
} from "../keys.ts";

/** The time every fixture is opened at, ms since the epoch (2027-01-15). */
const NOW = 1_800_000_000_000;

const encoder = new TextEncoder();

/** `payload` signed with `key`, whatever it says. */
async function sign(key: SigningKey, payload: unknown): Promise<string> {
  const encoded = SEAL_PREFIX + b64url(encoder.encode(canonicalJson(payload)));
  const signature = new Uint8Array(
    await crypto.subtle.sign("Ed25519", key.key, encoder.encode(encoded)),
  );
  return encoded + "." + b64url(signature);
}

/** What a fixture's payload may differ in. */
interface PayloadOptions {
  readonly aud?: readonly string[];
  readonly exp?: number;
}

/** A payload as `key` signs it: its issuer and kid, for repo, good for a request from NOW. */
function payload(
  key: SigningKey,
  sub: unknown,
  options: PayloadOptions = {},
): Record<string, unknown> {
  return {
    v: 2,
    iss: key.iss,
    kid: key.kid,
    sub,
    aud: options.aud ?? ["repo"],
    exp: options.exp ?? NOW + CLAIMS_MS,
    rid: "fixture-1",
  };
}

const principal = await importSigningKey(TEST_PRINCIPAL_KEYS, {
  iss: "auth",
  ring: "principal",
});
const principalPrevious = await importSigningKey(TEST_PRINCIPAL_KEYS_PREVIOUS, {
  iss: "auth",
  ring: "principal",
});
const unlisted = await importSigningKey(TEST_UNLISTED_KEYS, {
  iss: "auth",
  ring: "principal",
});
const service = (role: IssuerName): Promise<SigningKey> =>
  importSigningKey(testServiceKeys(role), { iss: role, ring: "service" });
const authService = await service("auth");
const repo = await service("repo");
const api = await service("api");
const git = await service("git");
const web = await service("web");

const bearer = (token: string) => ({ Authorization: "Bearer " + token });

const session: Sub = {
  kind: "user",
  id: 1,
  login: "root",
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
};
const fullToken: Sub = {
  kind: "agent",
  id: 12,
  login: "ana/helper",
  owner: 5,
  chain: [5],
  token: null,
  credential: { kind: "session" },
  session: "sess-1",
  grantVersion: 3,
};
const fineGrained: Sub = {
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
    expiresAt: NOW + 86_400_000,
    agentsOrg: 21,
  },
  credential: { kind: "connector", app: "Claude" },
  session: null,
  grantVersion: null,
};
/** An agent with no grant (unrestricted), signed in with its full token, whose version auth bumped to 1 when an earlier token was revoked. */
const unrestricted: Sub = {
  kind: "agent",
  id: 13,
  login: "ana/runner-bot",
  owner: 5,
  chain: [5],
  token: null,
  credential: { kind: "token", id: "tok-3", expiresAt: null },
  session: null,
  grantVersion: 1,
};
const job: Sub = {
  kind: "job",
  repoId: 7,
  run: 3,
  job: 4,
  attempt: 1,
  perms: { contents: "read", issues: "write" },
};
const runner: Sub = {
  kind: "runner",
  runner: "0123456789abcdef",
  owner: 5,
  queues: ["default", "gpu"],
};
const packs: Sub = {
  kind: "packs",
  purpose: "fetch",
  for: 5,
  repo: "r7",
  write: null,
  digest: b64url(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", encoder.encode('{"keys":[]}')),
    ),
  ),
};

/** A push's lists, as repo would send them beside its grant. */
const pushScope: PacksScope = {
  read: ["r7/1700000100000-a1.pack", "r7/1700000150000-b2.pack"],
  keys: ["r7/1700000100000-a1.pack", "r7/1700000150000-b2.pack"],
  forget: ["r7/1699999000000-old.pack"],
};
const packsPush: Sub = {
  kind: "packs",
  purpose: "push",
  for: 5,
  repo: "r7",
  write: "r7/",
  digest: await packsDigest(pushScope),
};

const opened = (iss: IssuerName, claims: Claims) => ({
  outcome: "opened",
  iss,
  claims,
});
const refused = (type: string, status = 401) => ({
  outcome: "refused",
  status,
  type,
});

const sessionSeal = await sign(principal, payload(principal, session));
const [prefix, body, signature] = sessionSeal.split(".");
/** A job token as repo mints it: for every Worker a runner presents it at, living an hour here. */
const JOB_AUD = ["git", "api", "repo"];
const jobToken = await sign(
  repo,
  payload(repo, job, { aud: JOB_AUD, exp: NOW + 3_600_000 }),
);
/** git's service claim to repo to fetch, on `seal`. */
const gitOn = async (seal: string) =>
  await sign(
    git,
    payload(git, { kind: "service", purpose: "fetch", on: seal }),
  );

const flipped =
  (signature ?? "").slice(0, -2) +
  ((signature ?? "").endsWith("AA") ? "AQ" : "AA");

/** One fixture as written, before the time every fixture shares. */
interface FixtureCase {
  readonly description: string;
  /** The Worker it's presented at. */
  readonly self: IssuerName;
  readonly headers: Readonly<Record<string, string>>;
  /**
   * The grant version the agent's home Tenant answers, when the fixture is about it: the verifier
   * then also calls checkGrantVersion with it.
   */
  readonly grantCurrent?: number;
  /**
   * The repository the callee resolved, when the fixture is about a job's: the verifier then also
   * calls requireJobFor with it.
   */
  readonly jobRepo?: number;
  /** The body's lists, when the fixture is a pack grant tied to them: its digest is theirs. */
  readonly packsScope?: PacksScope;
  readonly expect: unknown;
}

const fixtures: Record<string, FixtureCase> = {
  "principal-session": {
    description:
      "A user signed in with a session: a full credential, so token null. No authority rides in it",
    self: "repo",
    headers: bearer(sessionSeal),
    expect: opened("auth", session),
  },
  "principal-full-token": {
    description: "An agent with a full-access token, in a session: token null",
    self: "repo",
    headers: bearer(await sign(principal, payload(principal, fullToken))),
    expect: opened("auth", fullToken),
  },
  "principal-fine-grained": {
    description:
      "A connector with a fine-grained token: every narrowing stated",
    self: "repo",
    headers: bearer(await sign(principal, payload(principal, fineGrained))),
    expect: opened("auth", fineGrained),
  },
  "principal-previous-key": {
    description:
      "A principal signed with the principal ring's previous key (k1), still listed during a rotation",
    self: "repo",
    headers: bearer(
      await sign(principalPrevious, payload(principalPrevious, session)),
    ),
    expect: opened("auth", session),
  },
  runner: {
    description:
      "A registered runner, verified by auth, from the principal ring",
    self: "repo",
    headers: bearer(await sign(principal, payload(principal, runner))),
    expect: opened("auth", runner),
  },
  "job-from-repo": {
    description:
      "A job's claims, repo's service ring's to state, living for the job (an hour here)",
    self: "api",
    headers: bearer(
      await sign(
        repo,
        payload(repo, job, { aud: ["api"], exp: NOW + 3_600_000 }),
      ),
    ),
    expect: opened("repo", job),
  },
  "packs-from-repo": {
    description:
      "A pack grant from repo's service ring, for the engine alone, living for a job (6 h)",
    self: "engine",
    headers: bearer(
      await sign(
        repo,
        payload(repo, packs, {
          aud: ["engine"],
          exp: NOW + MAX_PACKS_CLAIMS_MS,
        }),
      ),
    ),
    expect: opened("repo", packs),
  },
  "packs-push-scope": {
    description:
      "A push grant whose digest is its body's lists' (packsDigest): repo and the engine pin this vector",
    self: "engine",
    packsScope: pushScope,
    headers: bearer(
      await sign(
        repo,
        payload(repo, packsPush, { aud: ["engine"], exp: NOW + 600_000 }),
      ),
    ),
    expect: opened("repo", packsPush),
  },
  "service-on-seal": {
    description:
      "git calling repo to fetch, on the principal's seal (nested verbatim, addressed to repo)",
    self: "repo",
    headers: bearer(
      await sign(
        git,
        payload(git, { kind: "service", purpose: "fetch", on: sessionSeal }),
      ),
    ),
    expect: opened("git", {
      kind: "service",
      purpose: "fetch",
      acting: { kind: "on", claims: session, seal: sessionSeal },
    }),
  },
  "job-at-git": {
    description:
      "A runner's GITHUB_TOKEN at git: repo's job claims, addressed to git, api and repo, opened by the front itself",
    self: "git",
    headers: bearer(jobToken),
    jobRepo: 7,
    expect: opened("repo", job),
  },
  "service-on-job": {
    description:
      "git calling repo to fetch, on the same job token (nested verbatim; repo is in its aud)",
    self: "repo",
    headers: bearer(await gitOn(jobToken)),
    jobRepo: 7,
    expect: opened("git", {
      kind: "service",
      purpose: "fetch",
      acting: { kind: "on", claims: job, seal: jobToken },
    }),
  },
  "refused-job-repo": {
    description:
      "The same job, nested at repo, for a repository other than the one repo resolved (9)",
    self: "repo",
    headers: bearer(await gitOn(jobToken)),
    jobRepo: 9,
    expect: refused("job-repo", 403),
  },
  "refused-job-audience": {
    description: "A job token addressed to repo alone, presented at git",
    self: "git",
    headers: bearer(
      await sign(
        repo,
        payload(repo, job, { aud: ["repo"], exp: NOW + 3_600_000 }),
      ),
    ),
    expect: refused("claims-audience"),
  },
  "refused-service-on-job-from-auth": {
    description:
      "Job claims signed by auth's principal ring, nested on git's claim to repo: only repo's service ring states them",
    self: "repo",
    headers: bearer(
      await gitOn(
        await sign(
          principal,
          payload(principal, job, { aud: JOB_AUD, exp: NOW + 3_600_000 }),
        ),
      ),
    ),
    expect: refused("claims-issuer"),
  },
  "refused-service-on-job-expired": {
    description:
      "A fresh claim from git to repo on a job token past its exp: the job ended",
    self: "repo",
    headers: bearer(
      await gitOn(
        await sign(
          repo,
          payload(repo, job, { aud: JOB_AUD, exp: NOW - CLAIMS_MS }),
        ),
      ),
    ),
    expect: refused("claims-expired"),
  },
  "service-anonymous": {
    description: "web calling repo to read for a signed-out visitor",
    self: "repo",
    headers: bearer(
      await sign(
        web,
        payload(web, { kind: "service", purpose: "read", anonymous: true }),
      ),
    ),
    expect: opened("web", {
      kind: "service",
      purpose: "read",
      acting: { kind: "anonymous" },
    }),
  },
  "service-for": {
    description: "auth's background work calling repo for principal 5",
    self: "repo",
    headers: bearer(
      await sign(
        authService,
        payload(authService, { kind: "service", purpose: "account", for: 5 }),
      ),
    ),
    expect: opened("auth", {
      kind: "service",
      purpose: "account",
      acting: { kind: "for", id: 5 },
    }),
  },
  "agent-grant-current": {
    description:
      "An unrestricted agent whose token was revoked (version 0 to 1) gets a fresh seal at version 1: accepted at the Tenant's 1",
    self: "repo",
    headers: bearer(await sign(principal, payload(principal, unrestricted))),
    grantCurrent: 1,
    expect: opened("auth", unrestricted),
  },
  "refused-grant-stale": {
    description:
      "The same agent's seal from before the revocation, at version 0, against the Tenant's 1",
    self: "repo",
    headers: bearer(
      await sign(
        principal,
        payload(principal, { ...unrestricted, grantVersion: 0 }),
      ),
    ),
    grantCurrent: 1,
    expect: refused("grant-stale"),
  },
  "refused-grant-pending": {
    description:
      "An undelivered narrowing: auth's seal at version 2, the home Tenant still at 1 with the wider grant",
    self: "repo",
    headers: bearer(
      await sign(
        principal,
        payload(principal, { ...unrestricted, grantVersion: 2 }),
      ),
    ),
    grantCurrent: 1,
    expect: refused("grant-pending", 503),
  },
  "refused-agent-without-grant-version": {
    description:
      "An agent's seal with no grantVersion: every agent's carries one, grant or none",
    self: "repo",
    headers: bearer(
      await sign(
        principal,
        payload(principal, {
          kind: "agent",
          id: 13,
          login: "ana/runner-bot",
          owner: 5,
          chain: [5],
          token: null,
          session: null,
        }),
      ),
    ),
    expect: refused("claims-invalid", 503),
  },
  "refused-user-grant-version": {
    description: "A user's seal with a grantVersion: only an agent's has one",
    self: "repo",
    headers: bearer(
      await sign(
        principal,
        payload(principal, { ...session, grantVersion: 2 }),
      ),
    ),
    expect: refused("claims-invalid", 503),
  },
  "no-claims": {
    description: "No Authorization: a caller with no claims",
    self: "repo",
    headers: {},
    expect: { outcome: "none" },
  },
  "refused-version-prefix": {
    description: "A v1 seal (HMAC, removed): another version's prefix",
    self: "repo",
    headers: bearer(
      "v1." + (body ?? "") + "." + (signature ?? "").slice(0, 43),
    ),
    expect: refused("claims-version", 503),
  },
  "refused-version-payload": {
    description: "A v2 prefix over a payload that says v 3, validly signed",
    self: "repo",
    headers: bearer(
      await sign(principal, { ...payload(principal, session), v: 3 }),
    ),
    expect: refused("claims-version", 503),
  },
  "refused-invalid-signature": {
    description: "A principal's seal with its signature's last bytes changed",
    self: "repo",
    headers: bearer([prefix, body, flipped].join(".")),
    expect: refused("claims-invalid"),
  },
  "refused-expired": {
    description: "A principal's seal past its exp and the skew",
    self: "repo",
    headers: bearer(
      await sign(
        principal,
        payload(principal, session, { exp: NOW - CLAIMS_MS }),
      ),
    ),
    expect: refused("claims-expired"),
  },
  "refused-audience": {
    description: "A principal's seal addressed to api, presented at repo",
    self: "repo",
    headers: bearer(
      await sign(principal, payload(principal, session, { aud: ["api"] })),
    ),
    expect: refused("claims-audience"),
  },
  "refused-audience-object": {
    description:
      "A principal's seal addressed to an object (r7), as the HMAC version did: aud names Workers",
    self: "repo",
    headers: bearer(
      await sign(principal, payload(principal, session, { aud: ["r7"] })),
    ),
    expect: refused("claims-invalid", 503),
  },
  "refused-principal-from-service-ring": {
    description:
      "A principal signed with auth's service key: its kid k1 picks the principal ring's k1, and the signature fails",
    self: "repo",
    headers: bearer(await sign(authService, payload(authService, session))),
    expect: refused("claims-invalid"),
  },
  "refused-issuer-principal-from-repo": {
    description: "Principal claims signed by repo, which may not state them",
    self: "repo",
    headers: bearer(await sign(repo, payload(repo, session))),
    expect: refused("claims-issuer"),
  },
  "refused-issuer-job-from-auth": {
    description:
      "Job claims signed by auth's service key: only repo's states them",
    self: "api",
    headers: bearer(
      await sign(authService, payload(authService, job, { aud: ["api"] })),
    ),
    expect: refused("claims-issuer"),
  },
  "refused-issuer-packs-from-api": {
    description:
      "A pack grant signed by api: only repo's service ring states them",
    self: "engine",
    headers: bearer(await sign(api, payload(api, packs, { aud: ["engine"] }))),
    expect: refused("claims-issuer"),
  },
  "refused-issuer-unlisted-key": {
    description: "Signed as auth with a key PRINCIPAL_PUBLIC_KEYS doesn't list",
    self: "repo",
    headers: bearer(await sign(unlisted, payload(unlisted, session))),
    expect: refused("claims-issuer", 503),
  },
  "refused-service-two-actings": {
    description:
      "A service claim with both `on` and `anonymous`: exactly one is the shape",
    self: "repo",
    headers: bearer(
      await sign(
        git,
        payload(git, {
          kind: "service",
          purpose: "fetch",
          on: sessionSeal,
          anonymous: true,
        }),
      ),
    ),
    expect: refused("claims-invalid", 503),
  },
  "refused-service-inner-expired": {
    description: "A fresh service claim on a principal seal past its exp",
    self: "repo",
    headers: bearer(
      await sign(
        git,
        payload(git, {
          kind: "service",
          purpose: "fetch",
          on: await sign(
            principal,
            payload(principal, session, { exp: NOW - CLAIMS_MS }),
          ),
        }),
      ),
    ),
    expect: refused("claims-expired"),
  },
  "refused-service-inner-audience": {
    description:
      "A service claim to repo on a seal addressed to api alone: lifted from another call",
    self: "repo",
    headers: bearer(
      await sign(
        git,
        payload(git, {
          kind: "service",
          purpose: "fetch",
          on: await sign(
            principal,
            payload(principal, session, { aud: ["api"] }),
          ),
        }),
      ),
    ),
    expect: refused("claims-audience"),
  },
  "refused-principal-site-admin": {
    description:
      "A principal carrying siteAdmin, signed by auth's own key: no authority rides in a seal",
    self: "repo",
    headers: bearer(
      await sign(
        principal,
        payload(principal, { ...session, siteAdmin: true }),
      ),
    ),
    expect: refused("claims-invalid", 503),
  },
  "refused-raw-token": {
    description: "A raw githost token at a non-auth edge",
    self: "repo",
    headers: bearer("ghp_" + "A".repeat(43) + "ana"),
    expect: refused("raw-token"),
  },
};

// Only a fixture that isn't there yet is written: a released one is never remade (its request is
// what an older Worker made, and frozen.json holds its digest). When a reader's answer to one
// changes, as a changeover's 401 became 503, its `expect` is edited by hand, beside the change here.
let wrote = 0;
for (const [name, fixture] of Object.entries(fixtures)) {
  const file = new URL(name + ".json", import.meta.url);
  if (existsSync(file)) continue;
  writeFileSync(file, JSON.stringify({ now: NOW, ...fixture }, null, 2) + "\n");
  wrote++;
}
console.log(
  "wrote " +
    String(wrote) +
    " new fixtures; add each to frozen.json once released",
);
