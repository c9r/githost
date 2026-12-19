// The claims credential (src/claims.ts, src/claims-sign.ts): signed per kind from the ring and by
// the issuer that may state it, and opened at the Worker it's addressed to; a service claim's
// principal seal opened with it; refused for each reason with a 401 and its type; bounded in size;
// and keyed per ring and issuer, with rotation by kid. Node's WebCrypto runs Ed25519 as workerd's
// does.
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { b64url, unb64url, utf8Length } from "../src/bytes.ts";
import {
  canonicalJson,
  checkGrantVersion,
  GRANT_PENDING_RETRY_S,
  type Claims,
  CLAIMS_MS,
  CLAIMS_SKEW_MS,
  getAuthClaims,
  importIssuerKeys,
  ISSUER_NAMES,
  type IssuerKeys,
  type IssuerName,
  type Job,
  JOB_PERMISSIONS,
  KIND_KEYS,
  MAX_CLAIMS_CHAIN,
  MAX_CLAIMS_NAME,
  MAX_CLAIMS_QUEUES,
  MAX_JOB_CLAIMS_MS,
  MAX_LOGIN,
  MAX_PACKS_CLAIMS_MS,
  MAX_PACKS_KEY_BYTES,
  MAX_PRINCIPAL_SEAL_BYTES,
  MAX_SEAL_AUD,
  MAX_SEAL_BYTES,
  MAX_TOKEN_PATH_BYTES,
  MAX_TOKEN_PATHS,
  MAX_TOKEN_REF_BYTES,
  MAX_TOKEN_REFS,
  MAX_TOKEN_REPOS,
  openClaims,
  type Packs,
  type Principal,
  PRINCIPAL_CLAIM_KEYS,
  requireJobFor,
  requireReportFor,
  requireService,
  type Runner,
  SEAL_PREFIX,
  sealExpiry,
  type Sub,
  type Token,
  TOKEN_SCOPES,
  PACKS_DIGEST,
  packsDigest,
  viaOf,
} from "../src/claims.ts";
import {
  importSigningKey,
  readPrivateRing,
  type SigningKey,
  signClaims,
} from "../src/claims-sign.ts";
import { HttpError } from "../src/http-error.ts";
import {
  TEST_PRINCIPAL_KEYS,
  TEST_PRINCIPAL_KEYS_PREVIOUS,
  TEST_PRINCIPAL_RING,
  TEST_PRINCIPAL_PUBLIC_KEYS,
  TEST_SERVICE_PUBLIC_KEYS,
  TEST_UNLISTED_KEYS,
  testServiceKeys,
  testServicePublicRing,
} from "./fixtures/keys.ts";

const T0 = 1_800_000_000_000;
const RID = "req-1";
const RUNNER = "0123456789abcdef";
const DIGEST = b64url(new Uint8Array(32).fill(7));

/**
 * `prefix` filled out to exactly `bytes` bytes of UTF-8 with 4-, 3- and 2-byte characters (a
 * surrogate pair among them), ASCII only for a last byte.
 */
function multiByte(prefix: string, bytes: number): string {
  let text = prefix + "😀";
  while (utf8Length(text) + 3 <= bytes) text += "€";
  if (utf8Length(text) + 2 <= bytes) text += "é";
  if (utf8Length(text) < bytes) text += "a";
  return text;
}

const userToken: Token = {
  id: "tok-1",
  scopes: { contents: "write" },
  repos: [7, 9],
  refs: ["refs/heads/main"],
  paths: null,
  expiresAt: null,
  agentsOrg: 21,
};
const user: Principal = {
  kind: "user",
  id: 5,
  login: "ana",
  owner: null,
  chain: [],
  token: userToken,
  credential: { kind: "token", id: "tok-1", expiresAt: null },
  session: null,
  grantVersion: null,
};
const signedIn: Principal = {
  ...user,
  id: 1,
  login: "root",
  token: null,
  credential: { kind: "signed-in" },
};
const agent: Principal = {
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
const connector: Principal = {
  kind: "connector",
  id: 5,
  login: "ana",
  owner: null,
  chain: [],
  token: {
    id: "tok-2",
    scopes: {},
    repos: "all",
    refs: null,
    paths: ["docs/"],
    expiresAt: T0 + 86_400_000,
    agentsOrg: null,
  },
  credential: { kind: "connector", app: "Claude" },
  session: null,
  grantVersion: null,
};
const job: Job = {
  kind: "job",
  repoId: 7,
  run: 3,
  job: 4,
  attempt: 1,
  perms: { contents: "read", issues: "write" },
};
const report: Sub = { kind: "report", repoId: 7, job: 12 };
const runner: Runner = {
  kind: "runner",
  runner: RUNNER,
  owner: 5,
  queues: ["default", "gpu"],
};
const packs: Packs = {
  kind: "packs",
  purpose: "fetch",
  for: 5,
  repo: "r7",
  write: null,
  digest: DIGEST,
};

/** The status and type an HttpError carries, for matching a refusal. */
interface Refusal {
  readonly status: number;
  readonly type: string | undefined;
}

async function refusalOf(promise: Promise<unknown>): Promise<Refusal> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpError)
      return { status: error.status, type: error.type };
    throw error;
  }
  throw new Error("expected a refusal");
}

const invalid: Refusal = { status: 401, type: "claims-invalid" };
/** A verified seal whose shape this Worker doesn't know: a changeover's, retried (claims.ts). */
const unknownShape: Refusal = { status: 503, type: "claims-invalid" };
const wrongIssuer: Refusal = { status: 401, type: "claims-issuer" };
/** A key this Worker doesn't list (yet): a changeover's, retried (claims.ts). */
const unlistedKey: Refusal = { status: 503, type: "claims-issuer" };
const badClaims: Refusal = { status: 500, type: "bad-claims" };
const badConfig: Refusal = { status: 500, type: "claims-config" };

function at(now: number): void {
  mock.method(Date, "now", () => now);
}

afterEach(() => {
  mock.restoreAll();
});

const keys = (): Promise<IssuerKeys> =>
  importIssuerKeys(TEST_PRINCIPAL_PUBLIC_KEYS, TEST_SERVICE_PUBLIC_KEYS);

/** auth's principal key (k2, the ring's first). */
const principalKey = (): Promise<SigningKey> =>
  importSigningKey(TEST_PRINCIPAL_KEYS, { iss: "auth", ring: "principal" });

/** `role`'s own service key. */
const serviceKey = (role: IssuerName): Promise<SigningKey> =>
  importSigningKey(testServiceKeys(role), { iss: role, ring: "service" });

/** The lifetime signers give `sub`'s kind. */
function lifeOf(sub: Sub): number {
  return sub.kind === "job" || sub.kind === "report"
    ? MAX_JOB_CLAIMS_MS
    : sub.kind === "packs"
      ? MAX_PACKS_CLAIMS_MS
      : CLAIMS_MS;
}

/** Where `sub` goes unless a test says otherwise: a pack grant the engine, the rest repo. */
const audOf = (sub: Sub): IssuerName[] =>
  sub.kind === "packs" ? ["engine"] : ["repo"];

interface SealOptions {
  readonly aud?: readonly IssuerName[];
  readonly exp?: number;
  readonly rid?: string;
}

/** `sub` signed with `key` through signClaims, its checks included, from Date.now. */
async function sign(
  key: SigningKey,
  sub: Sub,
  options: SealOptions = {},
): Promise<string> {
  return await signClaims(key, {
    sub,
    aud: options.aud ?? audOf(sub),
    exp: options.exp ?? Date.now() + lifeOf(sub),
    rid: options.rid ?? RID,
  });
}

/** A payload signed with `key` around signClaims: what a key holder could sign by hand. */
async function signRaw(key: SigningKey, payload: unknown): Promise<string> {
  const encoded =
    SEAL_PREFIX + b64url(new TextEncoder().encode(canonicalJson(payload)));
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "Ed25519",
      key.key,
      new TextEncoder().encode(encoded),
    ),
  );
  return encoded + "." + b64url(signature);
}

/** What a hand signer may set: any audience, a Worker's or not. */
interface RawOptions {
  readonly aud?: readonly string[];
  readonly exp?: number;
  readonly rid?: string;
}

/** The payload signClaims would sign for `sub` with `key`, for a hand signer to change. */
function payloadOf(
  key: SigningKey,
  sub: unknown,
  options: RawOptions = {},
): Record<string, unknown> {
  return {
    v: 2,
    iss: key.iss,
    kid: key.kid,
    sub,
    aud: options.aud ?? ["repo"],
    exp: options.exp ?? Date.now() + CLAIMS_MS,
    rid: options.rid ?? RID,
  };
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A request carrying `token` as a client would. */
function requestWith(token: string | undefined): Request {
  return new Request("https://repo.local/", {
    headers: token === undefined ? {} : { Authorization: "Bearer " + token },
  });
}

/** `seal`'s claims as getAuthClaims opens them at `self` at Date.now. */
async function open(
  seal: string,
  self: IssuerName = "repo",
): Promise<Claims | undefined> {
  return (await getAuthClaims(requestWith(seal), { keys: await keys(), self }))
    ?.claims;
}

/** A seal's payload, decoded. */
function decoded(seal: string): unknown {
  const body = unb64url(seal.split(".")[1] ?? "");
  if (body === undefined) throw new Error("no payload");
  return JSON.parse(new TextDecoder().decode(body));
}

void describe("the claims seal", () => {
  void it("round-trips each kind, from the ring and issuer that may state it, at the Worker it's addressed to", async () => {
    at(T0);
    const auth = await principalKey();
    const repo = await serviceKey("repo");
    const cases: readonly (readonly [SigningKey, Sub, IssuerName])[] = [
      [auth, user, "repo"],
      [auth, signedIn, "repo"],
      [auth, agent, "repo"],
      [auth, connector, "repo"],
      [auth, runner, "repo"],
      [repo, job, "repo"],
      [repo, packs, "engine"],
      [
        repo,
        { ...packs, purpose: "push", for: null, write: "r7/p/" },
        "engine",
      ],
    ];
    for (const [key, sub, self] of cases) {
      const seal = await sign(key, sub);
      assert.ok(seal.startsWith(SEAL_PREFIX));
      assert.deepEqual(
        await getAuthClaims(requestWith(seal), { keys: await keys(), self }),
        { iss: key.iss, claims: sub },
      );
    }
  });

  void it("signs Ed25519 over the ASCII of v2. and the payload's base64url, canonical JSON", async () => {
    at(T0);
    const auth = await principalKey();
    const seal = await sign(auth, runner, { aud: ["repo", "api"] });
    const [prefix, body, signature] = seal.split(".");
    assert.equal(prefix, "v2");
    assert.deepEqual(decoded(seal), {
      v: 2,
      iss: "auth",
      kid: "k2",
      sub: runner,
      aud: ["repo", "api"],
      exp: T0 + CLAIMS_MS,
      rid: RID,
    });
    // Keys sorted at every level, so whoever built the object signs the same bytes.
    assert.match(
      new TextDecoder().decode(unb64url(body ?? "")),
      /^\{"aud":\["repo","api"\],"exp":\d+,"iss":"auth","kid":"k2","rid":"req-1","sub":\{"kind":"runner","owner":5,"queues":\["default","gpu"\],"runner":"0123456789abcdef"\},"v":2\}$/,
    );
    const sig = unb64url(signature ?? "");
    assert.equal(sig?.length, 64);
    const [first] = readPrivateRing("PRINCIPAL_KEYS", TEST_PRINCIPAL_KEYS);
    const publicKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", x: first?.x ?? "" },
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    assert.equal(
      await crypto.subtle.verify(
        "Ed25519",
        publicKey,
        sig,
        new TextEncoder().encode("v2." + (body ?? "")),
      ),
      true,
    );
  });

  void it("opens a stopped agent's for a read, and for what a route lets it do; refuses the rest, bare or on a front's claim", async () => {
    at(T0);
    const stopped: Principal = {
      ...agent,
      stopped: { at: T0 - 1_000, by: "mona" },
    };
    const seal = await sign(await principalKey(), stopped, { aud: ["repo"] });
    const nested = await sign(
      await serviceKey("api"),
      { kind: "service", purpose: "collab", on: seal },
      { aud: ["repo"] },
    );
    for (const bearer of [seal, nested]) {
      const ask = async (method: string, path: string, open = false) =>
        await getAuthClaims(
          new Request("https://repo" + path, {
            method,
            headers: { Authorization: "Bearer " + bearer },
          }),
          {
            keys: await keys(),
            self: "repo",
            ...(open
              ? { whileStopped: (m, p) => m === "POST" && p === "/git/fetch" }
              : {}),
          },
        );
      assert.notEqual(await ask("GET", "/issues"), undefined);
      assert.notEqual(await ask("POST", "/git/fetch", true), undefined);
      for (const refused of [
        () => ask("POST", "/issues", true),
        () => ask("POST", "/git/fetch"),
        () => ask("DELETE", "/"),
      ])
        await assert.rejects(
          refused,
          (e) =>
            e instanceof HttpError &&
            e.status === 403 &&
            e.type === "agent-stopped" &&
            e.message.startsWith("mona stopped you at 20"),
        );
    }
  });

  void it("refuses a principal whose stop can't be read, rather than reading it as not stopped", async () => {
    at(T0);
    const auth = await principalKey();
    for (const stopped of [
      null,
      true,
      {},
      { at: 1 },
      { at: 1, by: "" },
      { at: "now", by: "mona" },
      { at: -1, by: "mona" },
    ])
      assert.equal(
        (
          await refusalOf(
            signRaw(auth, payloadOf(auth, { ...agent, stopped })).then(open),
          )
        ).type,
        "claims-invalid",
      );
  });

  void it("caps a job's permissions on open, as its token does", async () => {
    at(T0);
    const repo = await serviceKey("repo");
    const seal = await signRaw(
      repo,
      payloadOf(repo, {
        ...job,
        perms: { contents: "write", administration: "write" },
      }),
    );
    assert.deepEqual(await open(seal), {
      ...job,
      perms: { contents: "write" },
    });
  });

  void it("expires after its kind's life, with the skew, and refuses one further ahead as invalid", async () => {
    at(T0);
    const auth = await principalKey();
    const seal = await sign(auth, user);
    at(T0 + CLAIMS_MS + CLAIMS_SKEW_MS);
    assert.deepEqual(await open(seal), user);
    at(T0 + CLAIMS_MS + CLAIMS_SKEW_MS + 1);
    assert.deepEqual(await refusalOf(open(seal)), {
      status: 401,
      type: "claims-expired",
    });
    // A signing clock ahead within the skew opens; further ahead is an exp no signer would set.
    at(T0 + CLAIMS_SKEW_MS);
    const near = await sign(auth, user);
    at(T0 + CLAIMS_SKEW_MS + 1);
    const far = await sign(auth, user);
    at(T0);
    assert.deepEqual(await open(near), user);
    assert.deepEqual(await refusalOf(open(far)), invalid);
  });

  void it("gives each kind its own life: a job's 24 h, a pack grant's 6 h, the rest a request's 60 s", async () => {
    at(T0);
    const auth = await principalKey();
    const repo = await serviceKey("repo");
    const api = await serviceKey("api");
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(KIND_KEYS).map(([row, k]) => [row, k.lifetime]),
      ),
      {
        principal: 60_000,
        runner: 60_000,
        job: 24 * 3600_000,
        report: 24 * 3600_000,
        packs: 6 * 3600_000,
        service: 60_000,
      },
    );
    const jobSeal = await sign(repo, job, { exp: T0 + MAX_JOB_CLAIMS_MS });
    const packsSeal = await sign(repo, packs, {
      exp: T0 + MAX_PACKS_CLAIMS_MS,
    });
    at(T0 + MAX_PACKS_CLAIMS_MS);
    assert.deepEqual(await open(packsSeal, "engine"), packs);
    at(T0 + MAX_JOB_CLAIMS_MS);
    assert.deepEqual(await open(jobSeal), job);
    at(T0);
    // signClaims won't sign past a kind's life; a hand-signed one doesn't open.
    const anonymous: Sub = { kind: "service", purpose: "p", anonymous: true };
    for (const [key, sub, exp, self] of [
      [repo, job, T0 + MAX_JOB_CLAIMS_MS + CLAIMS_SKEW_MS + 1, "repo"],
      [repo, packs, T0 + MAX_PACKS_CLAIMS_MS + CLAIMS_SKEW_MS + 1, "engine"],
      [auth, user, T0 + CLAIMS_MS + CLAIMS_SKEW_MS + 1, "repo"],
      [api, anonymous, T0 + 3_600_000, "repo"],
    ] as const) {
      const aud = [self];
      assert.deepEqual(
        await refusalOf(sign(key, sub, { exp, aud })),
        badClaims,
      );
      assert.deepEqual(
        await refusalOf(
          open(await signRaw(key, payloadOf(key, sub, { exp, aud })), self),
        ),
        invalid,
      );
    }
  });

  void it("names Workers in aud, never objects: refused at another Worker, and at signing anything but roles", async () => {
    at(T0);
    const auth = await principalKey();
    const seal = await sign(auth, user, { aud: ["repo", "auth"] });
    assert.deepEqual(await open(seal, "auth"), user);
    assert.deepEqual(await refusalOf(open(seal, "api")), {
      status: 401,
      type: "claims-audience",
    });
    // aud is typed as roles, so an object's name doesn't compile; what typed code can still get
    // wrong is refused at signing.
    const wrongAuds: readonly (readonly IssuerName[])[] = [
      [],
      ["repo", "repo"],
      [...ISSUER_NAMES, "repo"],
    ];
    for (const aud of wrongAuds)
      assert.deepEqual(
        await refusalOf(sign(auth, user, { aud })),
        badClaims,
        JSON.stringify(aud),
      );
    // Seven is the most: each role once.
    assert.equal(MAX_SEAL_AUD, 7);
    await sign(auth, user, { aud: ISSUER_NAMES });
    // An object's name signed by hand is refused at open: no Worker is called that.
    assert.deepEqual(
      await refusalOf(
        open(await signRaw(auth, payloadOf(auth, user, { aud: ["r7"] }))),
      ),
      invalid,
    );
    // A pack grant goes to the engine and nowhere else.
    const repo = await serviceKey("repo");
    for (const aud of [["repo"], ["engine", "repo"]] as const) {
      assert.deepEqual(await refusalOf(sign(repo, packs, { aud })), badClaims);
      assert.deepEqual(
        await refusalOf(
          open(
            await signRaw(
              repo,
              payloadOf(repo, packs, {
                aud,
                exp: T0 + MAX_PACKS_CLAIMS_MS,
              }),
            ),
            "repo",
          ),
        ),
        invalid,
      );
    }
  });
});

void describe("which ring and issuer may state which claims", () => {
  void it("is one table: principal and runner auth's principal ring, job and packs repo's service ring, report the engine's, service any Worker's", () => {
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(KIND_KEYS).map(([row, k]) => [row, [k.ring, k.iss]]),
      ),
      {
        principal: ["principal", ["auth"]],
        runner: ["principal", ["auth"]],
        job: ["service", ["repo"]],
        report: ["service", ["engine"]],
        packs: ["service", ["repo"]],
        service: [
          "service",
          ["auth", "repo", "api", "mcp", "web", "git", "engine"],
        ],
      },
    );
  });

  void it("refuses every other pairing at signing and at opening, signed with that Worker's own key", async () => {
    at(T0);
    const authService = await serviceKey("auth");
    const api = await serviceKey("api");
    const repo = await serviceKey("repo");
    const auth = await principalKey();
    const anonymous: Sub = {
      kind: "service",
      purpose: "read",
      anonymous: true,
    };
    const cases: readonly (readonly [SigningKey, Sub, Refusal])[] = [
      // A principal from auth's service ring: its kid k1 is the principal ring's k1 too, so the
      // principal ring's key is the one tried, and the signature fails.
      [authService, user, invalid],
      [authService, runner, invalid],
      // A principal from another Worker: that issuer may not state it at all.
      [repo, user, wrongIssuer],
      [api, runner, wrongIssuer],
      // A job or a pack grant from anyone but repo.
      [authService, job, wrongIssuer],
      [api, job, wrongIssuer],
      [api, packs, wrongIssuer],
      [authService, packs, wrongIssuer],
      // A job's report from anyone but the engine, repo included.
      [repo, report, wrongIssuer],
      [api, report, wrongIssuer],
      [authService, report, wrongIssuer],
      // A service claim from the principal ring: its kid k2 is looked for in auth's service ring,
      // which doesn't list it: as a key a rotation hasn't reached this Worker with yet.
      [auth, anonymous, unlistedKey],
      // A job from the principal ring.
      [auth, job, wrongIssuer],
    ];
    for (const [key, sub, refusal] of cases) {
      assert.deepEqual(
        await refusalOf(sign(key, sub)),
        badClaims,
        key.iss + "/" + key.ring + " " + sub.kind,
      );
      const exp = T0 + lifeOf(sub);
      const aud = audOf(sub);
      assert.deepEqual(
        await refusalOf(
          open(await signRaw(key, payloadOf(key, sub, { exp, aud })), aud[0]),
        ),
        refusal,
        key.iss + "/" + key.ring + " " + sub.kind,
      );
    }
  });

  void it("opens with any key listed in the ring, and refuses an unlisted key or issuer", async () => {
    at(T0);
    // auth's previous key, k1, still listed: what a seal signed before a rotation is.
    const previous = await importSigningKey(TEST_PRINCIPAL_KEYS_PREVIOUS, {
      iss: "auth",
      ring: "principal",
    });
    assert.equal(previous.kid, "k1");
    assert.deepEqual(await open(await sign(previous, user)), user);
    const unlisted = await importSigningKey(TEST_UNLISTED_KEYS, {
      iss: "auth",
      ring: "principal",
    });
    assert.deepEqual(
      await refusalOf(open(await sign(unlisted, user))),
      unlistedKey,
    );
    // A key dropped after a rotation: the seals it made are expired by then, and say so.
    const dropped = await sign(unlisted, user);
    at(T0 + CLAIMS_MS + CLAIMS_SKEW_MS + 1);
    assert.deepEqual(await refusalOf(open(dropped)), {
      status: 401,
      type: "claims-expired",
    });
    at(T0);
    // An issuer whose service ring this Worker doesn't list verifies nothing.
    const few = await importIssuerKeys(
      TEST_PRINCIPAL_PUBLIC_KEYS,
      JSON.stringify({ repo: testServicePublicRing("repo") }),
    );
    const fromApi = await sign(await serviceKey("api"), {
      kind: "service",
      purpose: "read",
      anonymous: true,
    });
    assert.deepEqual(
      await refusalOf(
        getAuthClaims(requestWith(fromApi), { keys: few, self: "repo" }),
      ),
      wrongIssuer,
    );
  });

  void it("can't be stepped around by naming another issuer: the key decides", async () => {
    at(T0);
    // api's own key, signing a job as if it were repo's: repo's key k1 is tried, and fails.
    const api = await serviceKey("api");
    const seal = await signRaw(api, {
      ...payloadOf(api, job, { exp: T0 + MAX_JOB_CLAIMS_MS }),
      iss: "repo",
    });
    assert.deepEqual(await refusalOf(open(seal)), invalid);
    // And a principal ring held by anyone but auth isn't a key at all.
    assert.deepEqual(
      await refusalOf(
        importSigningKey(TEST_PRINCIPAL_KEYS, {
          iss: "api",
          ring: "principal",
        }),
      ),
      badConfig,
    );
  });
});

void describe("service claims nest the principal", () => {
  void it("opens on, anonymous and for, giving the issuer, purpose and principal", async () => {
    at(T0);
    const auth = await principalKey();
    const git = await serviceKey("git");
    const seal = await sign(auth, user, { aud: ["repo"] });
    const cases: readonly (readonly [Sub, Claims])[] = [
      [
        { kind: "service", purpose: "fetch", on: seal },
        {
          kind: "service",
          purpose: "fetch",
          acting: { kind: "on", claims: user, seal },
        },
      ],
      [
        { kind: "service", purpose: "fetch", anonymous: true },
        { kind: "service", purpose: "fetch", acting: { kind: "anonymous" } },
      ],
      [
        { kind: "service", purpose: "inbox/wake", for: 12 },
        {
          kind: "service",
          purpose: "inbox/wake",
          acting: { kind: "for", id: 12 },
        },
      ],
    ];
    for (const [sub, claims] of cases)
      assert.deepEqual(
        await getAuthClaims(requestWith(await sign(git, sub)), {
          keys: await keys(),
          self: "repo",
        }),
        { iss: "git", claims },
      );
    // A runner's seal is the principal ring's too.
    const runnerSeal = await sign(auth, runner);
    assert.deepEqual(
      await open(
        await sign(await serviceKey("api"), {
          kind: "service",
          purpose: "take",
          on: runnerSeal,
        }),
      ),
      {
        kind: "service",
        purpose: "take",
        acting: { kind: "on", claims: runner, seal: runnerSeal },
      },
    );
  });

  void it("refuses an inner seal that's expired, addressed elsewhere, not one that may ride in on, or tampered", async () => {
    at(T0);
    const auth = await principalKey();
    const git = await serviceKey("git");
    const on = (seal: string): Sub => ({
      kind: "service",
      purpose: "fetch",
      on: seal,
    });
    // Expired: signed a minute and more ago; the outer claim is fresh.
    at(T0 - CLAIMS_MS - CLAIMS_SKEW_MS - 1);
    const stale = await sign(auth, user);
    at(T0);
    assert.deepEqual(await refusalOf(open(await sign(git, on(stale)))), {
      status: 401,
      type: "claims-expired",
    });
    // Addressed to api only: lifted from an api call, it can't be replayed at repo.
    const forApi = await sign(auth, user, { aud: ["api"] });
    assert.deepEqual(await refusalOf(open(await sign(git, on(forApi)))), {
      status: 401,
      type: "claims-audience",
    });
    // A service claim, or a pack grant, where a principal's, runner's or job's seal goes.
    const service = await sign(await serviceKey("web"), {
      kind: "service",
      purpose: "fetch",
      anonymous: true,
    });
    assert.deepEqual(
      await refusalOf(open(await sign(git, on(service)))),
      wrongIssuer,
    );
    const grant = await signRaw(
      await serviceKey("repo"),
      payloadOf(await serviceKey("repo"), packs, { aud: ["repo"] }),
    );
    assert.deepEqual(
      await refusalOf(open(await sign(git, on(grant)))),
      wrongIssuer,
    );
    // Tampered: another principal's id under auth's signature.
    const good = await sign(auth, user);
    const [prefix, , signature] = good.split(".");
    const forged = [
      prefix,
      b64url(
        new TextEncoder().encode(
          canonicalJson({ ...payloadOf(auth, user), sub: { ...user, id: 1 } }),
        ),
      ),
      signature,
    ].join(".");
    assert.deepEqual(
      await refusalOf(open(await sign(git, on(forged)))),
      invalid,
    );
  });

  void it("takes exactly one of on, anonymous and for, refused at signing and at opening", async () => {
    at(T0);
    const auth = await principalKey();
    const git = await serviceKey("git");
    const seal = await sign(auth, user);
    const subs: readonly Record<string, unknown>[] = [
      { kind: "service", purpose: "fetch", on: seal, anonymous: true },
      { kind: "service", purpose: "fetch", on: seal, for: 5 },
      { kind: "service", purpose: "fetch", anonymous: true, for: 5 },
      { kind: "service", purpose: "fetch" },
      { kind: "service", purpose: "fetch", anonymous: false },
      { kind: "service", purpose: "fetch", for: null },
      { kind: "service", purpose: "fetch", on: "ghp_raw" },
      // The HMAC version's `from`, and its `for: null`: neither is a shape now.
      { kind: "service", purpose: "fetch", from: "repo", for: 5 },
      { kind: "service", purpose: "Fetch Now", anonymous: true },
    ];
    for (const sub of subs) {
      assert.deepEqual(
        await refusalOf(open(await signRaw(git, payloadOf(git, sub)))),
        // A key no shape takes could be a later release's: a changeover's 503, not a 401.
        "from" in sub ? unknownShape : invalid,
        JSON.stringify(sub),
      );
    }
    for (const sub of [
      { kind: "service", purpose: "fetch", on: seal, anonymous: true },
      { kind: "service", purpose: "fetch", anonymous: true, for: 5 },
    ] as const)
      assert.deepEqual(
        await refusalOf(
          signClaims(git, {
            // A JS caller, or a spread, can hand signClaims two at once.
            sub: Object.assign({}, sub, { kind: "service" as const }),
            aud: ["repo"],
            exp: T0 + CLAIMS_MS,
            rid: RID,
          }),
        ),
        badClaims,
      );
  });

  void it("requireService takes the issuers and purpose an endpoint names, and nothing else", async () => {
    at(T0);
    const opened = await getAuthClaims(
      requestWith(
        await sign(await serviceKey("api"), {
          kind: "service",
          purpose: "deliver",
          for: 5,
        }),
      ),
      { keys: await keys(), self: "repo" },
    );
    assert.deepEqual(
      requireService(opened, { iss: ["api", "web"], purpose: "deliver" }),
      { kind: "service", purpose: "deliver", acting: { kind: "for", id: 5 } },
    );
    const refusal = (fn: () => unknown): Refusal => {
      try {
        fn();
      } catch (error) {
        if (error instanceof HttpError)
          return { status: error.status, type: error.type };
        throw error;
      }
      throw new Error("expected a refusal");
    };
    const forbidden: Refusal = { status: 403, type: "service-refused" };
    assert.deepEqual(
      refusal(() =>
        requireService(opened, { iss: ["web"], purpose: "deliver" }),
      ),
      forbidden,
    );
    assert.deepEqual(
      refusal(() =>
        requireService(opened, { iss: ["api"], purpose: "notify" }),
      ),
      forbidden,
    );
    const principal = await getAuthClaims(
      requestWith(await sign(await principalKey(), user)),
      { keys: await keys(), self: "repo" },
    );
    assert.deepEqual(
      refusal(() =>
        requireService(principal, { iss: ["auth"], purpose: "deliver" }),
      ),
      forbidden,
    );
    assert.deepEqual(
      refusal(() =>
        requireService(undefined, { iss: ["api"], purpose: "deliver" }),
      ),
      { status: 401, type: "claims-missing" },
    );
  });
});

/** Whether two types are the same, for a check at compile time. */
type Same<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

/** Holds only when its argument type is `true`: a failed check doesn't compile. */
const holds = <T extends true>(): T | undefined => undefined;

void describe("a job's claims ride in on", () => {
  /** What repo mints a job token for: every Worker a runner presents it at. */
  const JOB_AUD: readonly IssuerName[] = ["git", "api", "repo"];
  const on = (seal: string): Sub => ({
    kind: "service",
    purpose: "fetch",
    on: seal,
  });

  void it("opens a job token at a front, and nested on that front's service claim at repo", async () => {
    at(T0);
    const repo = await serviceKey("repo");
    const git = await serviceKey("git");
    const token = await sign(repo, job, { aud: JOB_AUD });
    assert.deepEqual(await open(token, "git"), job);
    assert.deepEqual(await open(await sign(git, on(token))), {
      kind: "service",
      purpose: "fetch",
      acting: { kind: "on", claims: job, seal: token },
    });
  });

  void it("holds a nested job to the kind table: repo's ring, 24 h, the callee in its aud", async () => {
    at(T0);
    const repo = await serviceKey("repo");
    const git = await serviceKey("git");
    // From auth's principal ring, or a service ring other than repo's.
    for (const key of [await principalKey(), await serviceKey("git")])
      assert.deepEqual(
        await refusalOf(
          open(
            await sign(
              git,
              on(await signRaw(key, payloadOf(key, job, { aud: JOB_AUD }))),
            ),
          ),
        ),
        wrongIssuer,
        key.iss + " " + key.ring,
      );
    // Past its exp: a job lives a day, and this one ended.
    at(T0 - MAX_JOB_CLAIMS_MS - CLAIMS_SKEW_MS - 1);
    const ended = await sign(repo, job, { aud: JOB_AUD });
    at(T0);
    assert.deepEqual(await refusalOf(open(await sign(git, on(ended)))), {
      status: 401,
      type: "claims-expired",
    });
    // Further ahead than a day.
    const tooLong = await signRaw(
      repo,
      payloadOf(repo, job, {
        aud: JOB_AUD,
        exp: T0 + MAX_JOB_CLAIMS_MS + CLAIMS_SKEW_MS + 1,
      }),
    );
    assert.deepEqual(
      await refusalOf(open(await sign(git, on(tooLong)))),
      invalid,
    );
    // Addressed to api alone: not to repo, the callee, whoever nests it.
    const forApi = await sign(repo, job, { aud: ["api"] });
    assert.deepEqual(await refusalOf(open(await sign(git, on(forApi)))), {
      status: 401,
      type: "claims-audience",
    });
    // Addressed to repo alone: a front doesn't take it either.
    assert.deepEqual(
      await refusalOf(open(await sign(repo, job, { aud: ["repo"] }), "git")),
      { status: 401, type: "claims-audience" },
    );
  });

  void it("requireJobFor takes the job for the repository resolved, and nothing else", async () => {
    at(T0);
    const repo = await serviceKey("repo");
    const git = await serviceKey("git");
    const k = await keys();
    const token = await sign(repo, job, { aud: JOB_AUD });
    const atGit = await getAuthClaims(requestWith(token), {
      keys: k,
      self: "git",
    });
    const atRepo = await getAuthClaims(
      requestWith(await sign(git, on(token))),
      { keys: k, self: "repo" },
    );
    assert.deepEqual(requireJobFor(atGit, 7), job);
    assert.deepEqual(requireJobFor(atRepo, 7), job);
    const refusal = (f: () => unknown): Refusal => {
      try {
        f();
      } catch (error) {
        if (error instanceof HttpError)
          return { status: error.status, type: error.type };
        throw error;
      }
      throw new Error("expected a refusal");
    };
    for (const opened of [atGit, atRepo])
      assert.deepEqual(
        refusal(() => requireJobFor(opened, 9)),
        {
          status: 403,
          type: "job-repo",
        },
      );
    assert.deepEqual(
      refusal(() => requireJobFor(undefined, 7)),
      {
        status: 401,
        type: "claims-missing",
      },
    );
    // A principal, a service claim on one, anonymous or for an id: known callers, not jobs.
    const auth = await principalKey();
    const seal = await sign(auth, user);
    for (const sealed of [
      seal,
      await sign(git, on(seal)),
      await sign(git, { kind: "service", purpose: "fetch", anonymous: true }),
      await sign(git, { kind: "service", purpose: "fetch", for: 7 }),
    ]) {
      const opened = await getAuthClaims(requestWith(sealed), {
        keys: k,
        self: "repo",
      });
      assert.deepEqual(
        refusal(() => requireJobFor(opened, 7)),
        {
          status: 403,
          type: "job-required",
        },
      );
    }
  });

  void it("requireReportFor takes a job's own report claims bare, and no other claims, no other job, nor any of them in a service claim", async () => {
    at(T0);
    const engine = await serviceKey("engine");
    const api = await serviceKey("api");
    const repo = await serviceKey("repo");
    const k = await keys();
    const claimsOf = async (token: string) =>
      getAuthClaims(requestWith(token), { keys: k, self: "repo" });
    const refusal = (f: () => unknown): Refusal => {
      try {
        f();
      } catch (error) {
        if (error instanceof HttpError)
          return { status: error.status, type: error.type };
        throw error;
      }
      throw new Error("expected a refusal");
    };
    const token = await sign(engine, report, { aud: ["api", "repo"] });
    const opened = await claimsOf(token);
    assert.deepEqual(requireReportFor(opened, 7, 12), report);
    for (const [repoId, id] of [
      [9, 12],
      [7, 13],
    ] as const)
      assert.deepEqual(
        refusal(() => requireReportFor(opened, repoId, id)),
        { status: 403, type: "report-other" },
      );
    assert.deepEqual(
      refusal(() => requireReportFor(undefined, 7, 12)),
      { status: 401, type: "claims-missing" },
    );
    // What a job's report isn't: the job's token, or a caller a front acts for.
    assert.deepEqual(
      refusal(() => requireJobFor(opened, 7)),
      { status: 403, type: "job-required" },
    );
    for (const other of [job])
      assert.deepEqual(
        await refusalOf(
          claimsOf(await sign(repo, other, { aud: ["repo"] })).then((o) =>
            requireReportFor(o, 7, 12),
          ),
        ),
        { status: 403, type: "report-required" },
      );
    assert.deepEqual(
      await refusalOf(claimsOf(await sign(api, on(token)))),
      wrongIssuer,
    );
    for (const sub of [
      { ...report, run: 1 },
      { ...report, job: 0 },
      { kind: "report", job: 12 },
    ])
      assert.deepEqual(
        await refusalOf(
          open(
            await signRaw(engine, payloadOf(engine, sub, { exp: T0 + 60_000 })),
          ),
        ),
        invalid,
      );
  });

  void it("signs a job at every field's longest within the principal seal's bound, as on holds it", async () => {
    at(T0);
    const repo = await serviceKey("repo");
    const longest: Job = {
      kind: "job",
      repoId: Number.MAX_SAFE_INTEGER,
      run: Number.MAX_SAFE_INTEGER,
      job: Number.MAX_SAFE_INTEGER,
      attempt: Number.MAX_SAFE_INTEGER,
      perms: Object.fromEntries(
        JOB_PERMISSIONS.map((name) => [name, "write"] as const),
      ),
    };
    const token = await sign(repo, longest, {
      aud: ISSUER_NAMES,
      rid: "€".repeat(MAX_CLAIMS_NAME),
    });
    // Far under: a job can't make a service claim longer than one on the longest principal seal.
    assert.ok(
      token.length < MAX_PRINCIPAL_SEAL_BYTES / 10,
      String(token.length),
    );
    assert.deepEqual(
      await open(await sign(await serviceKey("git"), on(token))),
      {
        kind: "service",
        purpose: "fetch",
        acting: { kind: "on", claims: longest, seal: token },
      },
    );
  });
});

void describe("the program a person acted through (githost#112)", () => {
  void it("is a person's token's name, and never a signed-in person's, a connector's or an agent's", () => {
    const token = {
      kind: "token",
      id: "t1",
      expiresAt: null,
      via: "agent-programs",
    } as const;
    assert.equal(viaOf({ kind: "user", credential: token }), "agent-programs");
    assert.equal(
      viaOf({
        kind: "user",
        credential: { kind: "token", id: "t1", expiresAt: null },
      }),
      undefined,
    );
    assert.equal(viaOf({ kind: "agent", credential: token }), undefined);
    assert.equal(
      viaOf({ kind: "user", credential: { kind: "signed-in" } }),
      undefined,
    );
    assert.equal(
      viaOf({
        kind: "connector",
        credential: { kind: "connector", app: "Claude (claude.ai)" },
      }),
      undefined,
    );
  });
});

void describe("a principal seal carries no authority", () => {
  void it("has exactly the identity keys, at compile time and in the parser", () => {
    // Compile time: a key added to Principal fails this line until the list here changes too.
    holds<
      Same<
        keyof Principal,
        | "kind"
        | "id"
        | "login"
        | "owner"
        | "chain"
        | "token"
        | "credential"
        | "session"
        | "grantVersion"
        // It only takes away: what a stopped agent may still do is less than its rows give it.
        | "stopped"
      >
    >();
    holds<
      Same<
        keyof Token,
        "id" | "scopes" | "repos" | "refs" | "paths" | "expiresAt" | "agentsOrg"
      >
    >();
    assert.deepEqual([...PRINCIPAL_CLAIM_KEYS].sort(), [
      "chain",
      "credential",
      "grantVersion",
      "id",
      "kind",
      "login",
      "owner",
      "session",
      "stopped",
      "token",
    ]);
  });

  void it("refuses a principal or token with any authority field, signed by auth's own key", async () => {
    at(T0);
    const auth = await principalKey();
    const fields: readonly Record<string, unknown>[] = [
      { siteAdmin: false },
      { siteAdmin: true },
      { site_admin: true },
      { admin: true },
      { role: "owner" },
      { roles: ["maintain"] },
      { member: [104] },
      { members: [] },
      { grants: { r7: "write" } },
      { permissions: { r7: "admin" } },
    ];
    for (const extra of fields) {
      for (const sub of [
        { ...signedIn, ...extra },
        { ...user, token: { ...userToken, ...extra } },
      ])
        assert.deepEqual(
          await refusalOf(open(await signRaw(auth, payloadOf(auth, sub)))),
          // Refused either way; as a key no shape here takes, it's a changeover's 503.
          unknownShape,
          JSON.stringify(extra),
        );
    }
    // The payload itself takes no other key either.
    assert.deepEqual(
      await refusalOf(
        open(
          await signRaw(auth, { ...payloadOf(auth, user), siteAdmin: true }),
        ),
      ),
      unknownShape,
    );
  });

  void it("refuses a token credential's flags in a wrong shape outright, as keys it knows, not as a changeover", async () => {
    at(T0);
    const auth = await principalKey();
    const token = { kind: "token", id: "t1", expiresAt: null };
    for (const credential of [
      { ...token, madeSignedIn: false },
      { ...token, opened: "yes" },
      { ...token, opened: false, madeSignedIn: true },
    ])
      assert.deepEqual(
        await refusalOf(
          open(await signRaw(auth, payloadOf(auth, { ...user, credential }))),
        ),
        invalid,
        JSON.stringify(credential),
      );
    // Well formed, they open.
    const opened = {
      kind: "token",
      id: "t1",
      expiresAt: null,
      madeSignedIn: true,
      opened: true,
    } as const;
    const read = await open(await sign(auth, { ...user, credential: opened }));
    assert.deepEqual(Reflect.get(Object(read), "credential"), opened);
  });

  void it("knows every key a principal's parsers read: a wrong value at any of them is refused outright, never a later release's", async () => {
    at(T0);
    const auth = await principalKey();
    const subs: readonly Principal[] = [
      {
        ...user,
        credential: {
          kind: "token",
          id: "tok-1",
          expiresAt: null,
          madeSignedIn: true,
          opened: true,
        },
      },
      signedIn,
      { ...agent, stopped: { at: T0, by: "ana" } },
      connector,
    ];
    /** Every path to a key in `value`. */
    const paths = (value: unknown, at: readonly string[]): string[][] =>
      isRecordValue(value)
        ? Object.entries(value).flatMap(([key, item]) => [
            [...at, key],
            ...paths(item, [...at, key]),
          ])
        : [];
    /** `value` with what's at `path` made `{}`: a wrong value for nearly any key, and no key of its own. */
    const emptied = (value: unknown, path: readonly string[]): unknown => {
      const [key, ...rest] = path;
      if (key === undefined || !isRecordValue(value)) return {};
      return { ...value, [key]: emptied(value[key], rest) };
    };
    for (const sub of subs) {
      const all = paths(sub, []);
      assert.ok(all.length >= 10, String(all.length));
      for (const path of all) {
        const seal = await signRaw(auth, payloadOf(auth, emptied(sub, path)));
        // Opened (`{}` is a token's scopes when it has none) or refused, the key itself is known:
        // never the 503 that says a later release's shape.
        const answer = await open(seal).then(
          () => "opened",
          (e: unknown) =>
            e instanceof HttpError ? { status: e.status, type: e.type } : e,
        );
        assert.notDeepEqual(answer, unknownShape, path.join("."));
      }
    }
  });

  void it("refuses a principal missing a field: a token's narrowing, its end, its organization, the credential or session", async () => {
    at(T0);
    const auth = await principalKey();
    const { refs: _refs, ...noRefs } = userToken;
    const { paths: _paths, ...noPaths } = userToken;
    const { expiresAt: _expiresAt, ...noExpiry } = userToken;
    const { agentsOrg: _agentsOrg, ...noOrg } = userToken;
    const { session: _session, ...noSession } = user;
    const { credential: _credential, ...noCredential } = user;
    for (const sub of [
      { ...user, token: noRefs },
      { ...user, token: noPaths },
      { ...user, token: noExpiry },
      { ...user, token: noOrg },
      { ...user, token: { ...userToken, agentsOrg: "21" } },
      { ...user, token: { ...userToken, agentsOrg: 0 } },
      { ...user, token: { ...userToken, expiresAt: -1 } },
      noSession,
      { ...user, session: "" },
      noCredential,
      { ...user, credential: null },
      { ...user, credential: {} },
      { ...user, credential: { kind: "token" } },
      { ...user, credential: { kind: "token", id: "tok-1" } },
      { ...user, credential: { kind: "token", id: "tok-1", expiresAt: 0 } },
      { ...user, credential: { kind: "token", id: "", expiresAt: null } },
      { ...user, credential: { kind: "signed-in", id: "tok-1" } },
      { ...user, credential: { kind: "password" } },
      { ...connector, credential: { kind: "connector" } },
      { ...connector, credential: { kind: "connector", app: "" } },
    ])
      assert.deepEqual(
        await refusalOf(open(await signRaw(auth, payloadOf(auth, sub)))),
        invalid,
      );
  });
});

void describe("an agent's grant version", () => {
  const stale: Refusal = { status: 401, type: "grant-stale" };
  const pending: Refusal = { status: 503, type: "grant-pending" };

  /** What checkGrantVersion did: undefined when it passed, else its refusal. */
  function verdict(claims: Claims, current: number): Refusal | undefined {
    try {
      checkGrantVersion(claims, current);
      return undefined;
    } catch (error) {
      if (error instanceof HttpError)
        return { status: error.status, type: error.type };
      throw error;
    }
  }

  void it("is required and a number for an agent, null for anyone else, at open and at signing", async () => {
    at(T0);
    const auth = await principalKey();
    for (const grantVersion of [0, 1, Number.MAX_SAFE_INTEGER])
      assert.deepEqual(
        await open(await sign(auth, { ...agent, grantVersion })),
        { ...agent, grantVersion },
      );
    assert.deepEqual(await open(await sign(auth, user)), user);
    const { grantVersion: _gv, ...agentWithout } = agent;
    const refusedAtOpen: readonly unknown[] = [
      agentWithout,
      { ...agent, grantVersion: null },
      { ...agent, grantVersion: -1 },
      { ...agent, grantVersion: 1.5 },
      { ...agent, grantVersion: "1" },
      { ...user, grantVersion: 2 },
      { ...user, grantVersion: 0 },
      { ...connector, grantVersion: 1 },
    ];
    for (const sub of refusedAtOpen)
      assert.deepEqual(
        await refusalOf(open(await signRaw(auth, payloadOf(auth, sub)))),
        invalid,
        JSON.stringify(sub),
      );
    for (const sub of [
      { ...agent, grantVersion: null },
      { ...agent, grantVersion: -1 },
      { ...user, grantVersion: 2 },
    ])
      assert.deepEqual(await refusalOf(sign(auth, sub)), badClaims);
  });

  void it("names an agent's owner, which says where its grant is, and no one else's", async () => {
    at(T0);
    const auth = await principalKey();
    for (const sub of [
      { ...agent, owner: null },
      { ...user, owner: 5 },
      { ...connector, owner: 5 },
    ]) {
      assert.deepEqual(
        await refusalOf(open(await signRaw(auth, payloadOf(auth, sub)))),
        invalid,
        JSON.stringify(sub),
      );
      assert.deepEqual(await refusalOf(sign(auth, sub)), badClaims);
    }
  });

  void it("passes only an equal version: grant-stale for an older seal, grant-pending for a newer one", () => {
    assert.deepEqual(verdict({ ...agent, grantVersion: 3 }, 3), undefined);
    assert.deepEqual(verdict({ ...agent, grantVersion: 2 }, 3), stale);
    // An undelivered narrowing: auth's row (and so a fresh seal) is at 4, the home Tenant still at 3
    // with the wider grant. The agent is paused, never left with the wider reach.
    assert.deepEqual(verdict({ ...agent, grantVersion: 4 }, 3), pending);
    try {
      checkGrantVersion({ ...agent, grantVersion: 4 }, 3);
      assert.fail("a newer seal passed");
    } catch (error) {
      assert.ok(error instanceof HttpError);
      assert.equal(error.retryAfter, GRANT_PENDING_RETRY_S);
    }
    // An unrestricted agent whose token was revoked: auth bumped 0 to 1. The fresh seal passes,
    // the one cached before the revocation doesn't.
    assert.deepEqual(verdict({ ...agent, grantVersion: 1 }, 1), undefined);
    assert.deepEqual(verdict({ ...agent, grantVersion: 0 }, 1), stale);
  });

  void it("checks the seal a service claim acts on, and passes everyone without a grant", () => {
    const on = (claims: Principal): Claims => ({
      kind: "service",
      purpose: "fetch",
      acting: { kind: "on", claims, seal: "v2.x.y" },
    });
    assert.deepEqual(verdict(on({ ...agent, grantVersion: 0 }), 1), stale);
    assert.deepEqual(verdict(on({ ...agent, grantVersion: 1 }), 1), undefined);
    for (const claims of [
      user,
      connector,
      runner,
      job,
      packs,
      on(user),
      {
        kind: "service",
        purpose: "read",
        acting: { kind: "anonymous" },
      } satisfies Claims,
      {
        kind: "service",
        purpose: "account",
        acting: { kind: "for", id: 12 },
      } satisfies Claims,
    ])
      assert.deepEqual(verdict(claims, 9), undefined, claims.kind);
  });

  void it("refuses a current version that isn't a non-negative integer, as a 500", () => {
    for (const current of [-1, 0.5, Number.NaN])
      assert.deepEqual(verdict(agent, current), {
        status: 500,
        type: undefined,
      });
  });
});

void describe("pack grants", () => {
  void it("take a purpose of four, a b64url SHA-256 digest, and keys within R2's", async () => {
    at(T0);
    const repo = await serviceKey("repo");
    const exp = T0 + MAX_PACKS_CLAIMS_MS;
    const aud = ["engine"] as const;
    for (const purpose of ["fetch", "push", "code", "job"] as const)
      assert.deepEqual(
        await open(await sign(repo, { ...packs, purpose }), "engine"),
        { ...packs, purpose },
      );
    const long = "k".repeat(MAX_PACKS_KEY_BYTES);
    assert.deepEqual(
      await open(
        await sign(repo, { ...packs, repo: long, write: long }),
        "engine",
      ),
      { ...packs, repo: long, write: long },
    );
    const refused: readonly Record<string, unknown>[] = [
      { ...packs, purpose: "egress" },
      { ...packs, digest: DIGEST.slice(1) },
      { ...packs, digest: DIGEST + "=" },
      { ...packs, repo: "" },
      { ...packs, write: "" },
      { ...packs, repo: long + "k" },
      { ...packs, for: 0 },
      { ...packs, read: ["r7/"] },
    ];
    for (const sub of refused)
      assert.deepEqual(
        await refusalOf(
          open(
            await signRaw(repo, payloadOf(repo, sub, { exp, aud })),
            "engine",
          ),
        ),
        // `read` is no key of a pack grant's: a changeover's 503.
        "read" in sub ? unknownShape : invalid,
        JSON.stringify(sub),
      );
    for (const sub of [
      { ...packs, digest: "x" },
      { ...packs, repo: long + "k" },
      { ...packs, write: "" },
    ])
      assert.deepEqual(await refusalOf(sign(repo, sub)), badClaims);
  });
});

void describe("caps", () => {
  void it("caps the chain and the queues at signing, and refuses a signed one over them at open", async () => {
    at(T0);
    const auth = await principalKey();
    const longChain: Principal = {
      ...agent,
      chain: Array.from({ length: MAX_CLAIMS_CHAIN + 1 }, (_, i) => i + 1),
    };
    const manyQueues: Runner = {
      ...runner,
      queues: Array.from({ length: MAX_CLAIMS_QUEUES + 1 }, (_, i) =>
        String(i),
      ),
    };
    for (const sub of [longChain, manyQueues]) {
      assert.deepEqual(await refusalOf(sign(auth, sub)), badClaims);
      assert.deepEqual(
        await refusalOf(open(await signRaw(auth, payloadOf(auth, sub)))),
        invalid,
      );
    }
    const atCaps = { ...longChain, chain: longChain.chain.slice(1) };
    assert.deepEqual(await open(await sign(auth, atCaps)), atCaps);
  });

  void it("caps a token's lists at its own caps at signing, and refuses a signed one over them at open", async () => {
    at(T0);
    const auth = await principalKey();
    const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    const names = (n: number) =>
      Array.from({ length: n }, (_, i) => "dir" + String(i) + "/");
    const atCaps: Token = {
      id: "tok-3",
      scopes: { contents: "write", issues: "read" },
      repos: ids(MAX_TOKEN_REPOS),
      refs: names(MAX_TOKEN_REFS),
      paths: names(MAX_TOKEN_PATHS),
      expiresAt: null,
      agentsOrg: null,
    };
    assert.deepEqual(
      await open(await sign(auth, { ...connector, token: atCaps })),
      { ...connector, token: atCaps },
    );
    for (const token of [
      { ...atCaps, repos: ids(MAX_TOKEN_REPOS + 1) },
      { ...atCaps, refs: names(MAX_TOKEN_REFS + 1) },
      { ...atCaps, paths: names(MAX_TOKEN_PATHS + 1) },
      { ...atCaps, scopes: { everything: "write" as const } },
    ]) {
      const sub = { ...connector, token };
      assert.deepEqual(await refusalOf(sign(auth, sub)), badClaims);
      assert.deepEqual(
        await refusalOf(open(await signRaw(auth, payloadOf(auth, sub)))),
        // A scope no release here knows is a later one's: 503. Past a cap is refused.
        "everything" in token.scopes ? unknownShape : invalid,
      );
    }
  });

  void it("signs a principal at every cap within its bound, and a service claim on it within 120 KiB of the 128 KiB of headers", async () => {
    at(T0);
    const auth = await principalKey();
    // A 3-byte UTF-8 character: the most JSON spends per character of a name. A ref's or path's
    // cap is in bytes, and `"` is the most JSON spends per byte: 2, as `\"`.
    const wide = "€";
    const longest = (bytes: number, i: number) =>
      (String(i) + "/").padEnd(bytes, '"');
    // An agent: the longest login, and the only kind with a grant version.
    const atCaps: Principal = {
      kind: "agent",
      id: Number.MAX_SAFE_INTEGER,
      login: wide.repeat(MAX_LOGIN),
      owner: Number.MAX_SAFE_INTEGER,
      chain: Array.from(
        { length: MAX_CLAIMS_CHAIN },
        (_, i) => Number.MAX_SAFE_INTEGER - i,
      ),
      token: {
        id: wide.repeat(MAX_CLAIMS_NAME),
        expiresAt: Number.MAX_SAFE_INTEGER,
        agentsOrg: Number.MAX_SAFE_INTEGER,
        scopes: Object.fromEntries(
          TOKEN_SCOPES.map((name) => [name, "write"] as const),
        ),
        repos: Array.from(
          { length: MAX_TOKEN_REPOS },
          (_, i) => Number.MAX_SAFE_INTEGER - i,
        ),
        refs: Array.from({ length: MAX_TOKEN_REFS }, (_, i) =>
          longest(MAX_TOKEN_REF_BYTES, i),
        ),
        paths: Array.from({ length: MAX_TOKEN_PATHS }, (_, i) =>
          longest(MAX_TOKEN_PATH_BYTES, i),
        ),
      },
      credential: {
        kind: "token",
        id: wide.repeat(MAX_CLAIMS_NAME),
        expiresAt: null,
        madeSignedIn: true,
        via: wide.repeat(MAX_CLAIMS_NAME),
      },
      session: wide.repeat(MAX_CLAIMS_NAME),
      grantVersion: Number.MAX_SAFE_INTEGER,
      stopped: { at: Number.MAX_SAFE_INTEGER, by: wide.repeat(MAX_LOGIN) },
    };
    const seal = await sign(auth, atCaps, {
      aud: ISSUER_NAMES,
      rid: wide.repeat(MAX_CLAIMS_NAME),
    });
    // The bound is tight: within 1% of the largest seal, so it measures this case and no other.
    assert.ok(seal.length <= MAX_PRINCIPAL_SEAL_BYTES, String(seal.length));
    assert.ok(
      seal.length > MAX_PRINCIPAL_SEAL_BYTES * 0.99,
      String(seal.length),
    );
    const outer = await sign(
      await serviceKey("web"),
      { kind: "service", purpose: "x".repeat(64), on: seal },
      { aud: ISSUER_NAMES, rid: wide.repeat(MAX_CLAIMS_NAME) },
    );
    assert.ok(outer.length <= MAX_SEAL_BYTES, String(outer.length));
    assert.ok(outer.length > MAX_SEAL_BYTES * 0.99, String(outer.length));
    // Cloudflare's limit on a request's headers is 128 KiB; the claim rides in one, with room left
    // for the rest of the request's.
    assert.ok(MAX_SEAL_BYTES <= 120 * 1024, String(MAX_SEAL_BYTES));
    for (const self of ISSUER_NAMES)
      assert.deepEqual(await open(outer, self), {
        kind: "service",
        purpose: "x".repeat(64),
        acting: { kind: "on", claims: atCaps, seal },
      });
  });

  void it("signs and opens a principal whose refs and paths are multi-byte at exactly their byte caps", async () => {
    at(T0);
    const refs = Array.from({ length: MAX_TOKEN_REFS }, (_, i) =>
      multiByte("refs/heads/" + String(i) + "/", MAX_TOKEN_REF_BYTES),
    );
    const paths = Array.from({ length: MAX_TOKEN_PATHS }, (_, i) =>
      multiByte(String(i) + "/", MAX_TOKEN_PATH_BYTES),
    );
    for (const text of [...refs, ...paths])
      assert.equal(
        utf8Length(text),
        text.startsWith("refs/") ? MAX_TOKEN_REF_BYTES : MAX_TOKEN_PATH_BYTES,
      );
    const sub: Principal = {
      ...connector,
      token: { ...userToken, refs, paths },
    };
    const seal = await sign(await principalKey(), sub);
    assert.ok(seal.length <= MAX_PRINCIPAL_SEAL_BYTES);
    assert.deepEqual(await open(seal), sub);
  });

  void it("refuses at signing a name, ref or path past what the bound assumes, never cutting it", async () => {
    at(T0);
    const auth = await principalKey();
    const token: Token = {
      id: "tok-4",
      scopes: {},
      repos: "all",
      refs: null,
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    };
    const subs: Principal[] = [
      {
        ...user,
        credential: {
          kind: "token",
          id: "c".repeat(MAX_CLAIMS_NAME + 1),
          expiresAt: null,
        },
      },
      { ...connector, login: "x".repeat(MAX_LOGIN + 1) },
      { ...agent, session: "s".repeat(MAX_CLAIMS_NAME + 1) },
      {
        ...connector,
        token: { ...token, id: "i".repeat(MAX_CLAIMS_NAME + 1) },
      },
      {
        ...connector,
        token: { ...token, refs: ["r".repeat(MAX_TOKEN_REF_BYTES + 1)] },
      },
      {
        ...connector,
        token: { ...token, paths: ["p".repeat(MAX_TOKEN_PATH_BYTES + 1)] },
      },
      // 400 characters were 400 at most before creation counted bytes: as "€", 1200 bytes.
      {
        ...connector,
        token: { ...token, paths: ["docs/", "€".repeat(MAX_TOKEN_PATH_BYTES)] },
      },
      {
        ...connector,
        token: {
          ...token,
          paths: [multiByte("docs/", MAX_TOKEN_PATH_BYTES + 1)],
        },
      },
      {
        ...connector,
        token: {
          ...token,
          refs: [multiByte("refs/heads/", MAX_TOKEN_REF_BYTES + 1)],
        },
      },
      // JSON writes each as a 6-byte escape: a control character, half a surrogate pair.
      { ...connector, token: { ...token, refs: ["refs/heads/\u0001"] } },
      { ...connector, token: { ...token, paths: ["docs/\ud800"] } },
      // DEL, refused with them so a seal never names what creation wouldn't make.
      { ...connector, token: { ...token, paths: ["docs/\u007f.md"] } },
      { ...connector, token: { ...token, refs: ["refs/heads/\u007f"] } },
    ];
    for (const sub of subs)
      assert.deepEqual(await refusalOf(sign(auth, sub)), badClaims);
    assert.deepEqual(
      await refusalOf(
        sign(auth, user, { rid: "r".repeat(MAX_CLAIMS_NAME + 1) }),
      ),
      badClaims,
    );
  });

  void it("refuses an oversize seal in a header unopened, opens one from a body, and won't sign one", async () => {
    at(T0);
    const auth = await principalKey();
    const big = { ...user, login: "x".repeat(MAX_SEAL_BYTES) };
    assert.deepEqual(await refusalOf(sign(auth, big)), badClaims);
    const seal = await signRaw(auth, payloadOf(auth, big));
    assert.ok(seal.length > MAX_SEAL_BYTES);
    assert.deepEqual(await refusalOf(open(seal)), invalid);
    // MAX_SEAL_BYTES bounds the header: a seal in a JSON body is bounded by its route's body cap.
    assert.deepEqual(
      (await openClaims(seal, { keys: await keys(), self: "repo", now: T0 }))
        .claims,
      big,
    );
  });
});

void describe("refusals", () => {
  void it("refuses a tampered payload or signature, and a malformed seal, as invalid", async () => {
    at(T0);
    const auth = await principalKey();
    const seal = await sign(auth, user);
    const [prefix, body, signature] = seal.split(".");
    const forged = b64url(
      new TextEncoder().encode(
        JSON.stringify({ ...payloadOf(auth, user), sub: { ...user, id: 1 } }),
      ),
    );
    const flipped = (signature ?? "").startsWith("A")
      ? "B" + (signature ?? "").slice(1)
      : "A" + (signature ?? "").slice(1);
    for (const bad of [
      [prefix, forged, signature].join("."),
      [prefix, body, flipped].join("."),
      [prefix, body].join("."),
      [prefix, body, signature, signature].join("."),
      [prefix, body + "!", signature].join("."),
      [prefix, body, (signature ?? "").slice(0, 43)].join("."),
      "v2." + b64url(new TextEncoder().encode("not json")) + "." + signature,
      "v2." + b64url(new TextEncoder().encode("[1]")) + "." + signature,
    ])
      assert.deepEqual(await refusalOf(open(bad)), invalid, bad.slice(0, 40));
  });

  void it("refuses another version, by prefix or payload, as claims-version", async () => {
    at(T0);
    const auth = await principalKey();
    const seal = await sign(auth, user);
    const version: Refusal = { status: 503, type: "claims-version" };
    assert.deepEqual(await refusalOf(open("v1" + seal.slice(2))), version);
    assert.deepEqual(await refusalOf(open("v3" + seal.slice(2))), version);
    assert.deepEqual(
      await refusalOf(
        open(await signRaw(auth, { ...payloadOf(auth, user), v: 3 })),
      ),
      version,
    );
    // Once past its expiry, a seal of another version is expired: its holder renews it rather than
    // retry a seal no Worker will open.
    const v3 = await signRaw(auth, { ...payloadOf(auth, user), v: 3 });
    at(T0 + CLAIMS_MS + CLAIMS_SKEW_MS + 1);
    for (const old of ["v1" + seal.slice(2), "v3" + seal.slice(2), v3])
      assert.deepEqual(await refusalOf(open(old)), {
        status: 401,
        type: "claims-expired",
      });
  });

  void it("is no claims with no Authorization, and refuses a raw token or another scheme", async () => {
    at(T0);
    assert.equal(
      await getAuthClaims(requestWith(undefined), {
        keys: await keys(),
        self: "repo",
      }),
      undefined,
    );
    const raw: Refusal = { status: 401, type: "raw-token" };
    for (const header of [
      "Bearer ghp_abc",
      "token v2.a.b",
      "Basic dXNlcjpwYXNz",
      "Bearer ",
    ])
      assert.deepEqual(
        await refusalOf(
          getAuthClaims(
            new Request("https://repo.local/", {
              headers: { Authorization: header },
            }),
            { keys: await keys(), self: "repo" },
          ),
        ),
        raw,
        header,
      );
  });

  void it("reads a seal's exp unverified for a cache, and nothing from what isn't a v2 seal", async () => {
    at(T0);
    const seal = await sign(await principalKey(), user);
    assert.equal(sealExpiry(seal), T0 + CLAIMS_MS);
    for (const token of ["ghp_abc", "v1.a.b", "v2.a", "v2.!.b"])
      assert.equal(sealExpiry(token), undefined, token);
  });
});

void describe("keys", () => {
  void it("imports the two public vars once per pair of strings, and refuses what it can't read with a 500", async () => {
    const first = await keys();
    assert.equal(await keys(), first);
    assert.deepEqual([...first.principal.keys()], ["k2", "k1"]);
    assert.deepEqual([...first.service.keys()], [...ISSUER_NAMES]);
    const publicJwk = { kty: "OKP", crv: "Ed25519", x: "AAAA" };
    for (const [principal, service] of [
      ["", TEST_SERVICE_PUBLIC_KEYS],
      ["[]", TEST_SERVICE_PUBLIC_KEYS],
      [TEST_PRINCIPAL_PUBLIC_KEYS, "not json"],
      [TEST_PRINCIPAL_PUBLIC_KEYS, "[]"],
      [
        TEST_PRINCIPAL_PUBLIC_KEYS,
        JSON.stringify({ router: testServicePublicRing("repo") }),
      ],
      [TEST_PRINCIPAL_PUBLIC_KEYS, JSON.stringify({ repo: [publicJwk] })],
      // A private JWK where a public one goes: the var is readable.
      [JSON.stringify({ k1: { ...publicJwk, d: "AAAA" } }), "{}"],
      [JSON.stringify({ k1: { ...publicJwk, crv: "X25519" } }), "{}"],
      [JSON.stringify({ k1: { kty: "EC", crv: "P-256", x: "AAAA" } }), "{}"],
      [JSON.stringify({ "k 1": publicJwk }), "{}"],
    ] as const)
      assert.deepEqual(
        await refusalOf(importIssuerKeys(principal, service)),
        badConfig,
        principal + " " + service,
      );
    // Empty objects are a Worker that trusts no one: every claim refused, none misread.
    const none = await importIssuerKeys("{}", "{}");
    assert.equal(none.principal.size, 0);
    assert.equal(none.service.size, 0);
  });

  void it("imports a ring's first key as the signer, and refuses an empty ring, a kid twice or a non-Ed25519 key", async () => {
    const auth = await principalKey();
    assert.equal(auth.kid, "k2");
    assert.equal(auth.iss, "auth");
    assert.equal(auth.ring, "principal");
    assert.equal(await principalKey(), auth);
    const [k2] = TEST_PRINCIPAL_RING;
    if (k2 === undefined) throw new Error("the test ring is empty");
    for (const json of [
      "not json",
      "{}",
      "[]",
      JSON.stringify([k2, k2]),
      JSON.stringify([
        { ...k2, privateJwk: { ...k2.privateJwk, crv: "X25519" } },
      ]),
      JSON.stringify([{ ...k2, privateJwk: { ...k2.privateJwk, kty: "EC" } }]),
      JSON.stringify([
        { ...k2, privateJwk: { ...k2.privateJwk, d: undefined } },
      ]),
      JSON.stringify([{ ...k2, kid: "" }]),
      JSON.stringify([{ privateJwk: k2.privateJwk }]),
    ])
      assert.deepEqual(
        await refusalOf(
          importSigningKey(json, { iss: "repo", ring: "service" }),
        ),
        badConfig,
        json.slice(0, 60),
      );
  });
});

void describe("packsDigest", () => {
  const scope = {
    read: ["r7/a.pack", "r7/b.pack"],
    keys: ["r7/a.pack"],
    forget: ["r7/old.pack"],
  };

  void it("is b64url SHA-256 of the canonical {read, keys, forget}: fixed vectors to pin", async () => {
    assert.equal(
      await packsDigest({ read: [], keys: [], forget: [] }),
      "c57q2Tf4CgWlRr2lnup99tqqgl90XPTG68scPlAV88k",
    );
    assert.equal(
      await packsDigest(scope),
      "E2kO24vgkoscsfNZBS1hlmeuX5k_7GZZPZgLHFfDqcc",
    );
    assert.match(await packsDigest(scope), PACKS_DIGEST);
  });

  void it("doesn't depend on the order the keys were written in, nor on other fields", async () => {
    const reordered = {
      forget: scope.forget,
      extra: ["ignored"],
      keys: scope.keys,
      read: scope.read,
    };
    assert.equal(await packsDigest(reordered), await packsDigest(scope));
  });

  void it("depends on each list's order and duplicates: lists aren't sorted", async () => {
    const base = await packsDigest(scope);
    assert.notEqual(
      await packsDigest({ ...scope, read: ["r7/b.pack", "r7/a.pack"] }),
      base,
    );
    assert.notEqual(
      await packsDigest({ ...scope, keys: ["r7/a.pack", "r7/a.pack"] }),
      base,
    );
    // A key moved between lists is another grant.
    assert.notEqual(
      await packsDigest({
        ...scope,
        keys: [],
        forget: ["r7/old.pack", "r7/a.pack"],
      }),
      base,
    );
  });
});

void describe("a refused seal leaves one line in the Worker's log", () => {
  void it("says the Worker, the check and what the seal claims, never the seal, at most 20 a minute", async () => {
    // A minute of its own, so lines another test logged don't count against this one's.
    const minute = T0 + 7 * 60_000;
    at(minute);
    const lines: string[] = [];
    mock.method(console, "warn", (line: string) => {
      lines.push(line);
    });
    const auth = await principalKey();
    const seal = await sign(auth, user, { aud: ["repo"] });
    assert.deepEqual(await refusalOf(open(seal, "api")), {
      status: 401,
      type: "claims-audience",
    });
    assert.equal(lines.length, 1);
    const line = lines[0] ?? "";
    assert.match(
      line,
      /^claims: api refused a seal on GET \/, 401 claims-audience: .* \(kind user, id 5, login ana, purpose -, iss auth, kid k\w+, aud repo\)$/,
    );
    assert.ok(!line.includes(seal), "the seal itself is never logged");
    assert.ok(!line.includes(seal.split(".")[2] ?? "-"), "nor its signature");
    // A burst: 20 lines this minute in all, then none, then one saying how many went unlogged.
    for (let n = 0; n < 30; n++) await refusalOf(open(seal, "api"));
    assert.equal(lines.length, 20);
    at(minute + 60_000);
    await refusalOf(open(seal, "api"));
    assert.deepEqual(lines.slice(20, 21), [
      "claims: 11 more seal refusals at api went unlogged",
    ]);
    assert.equal(lines.length, 22);
    // From a request, the line names its method and path, never its query.
    await refusalOf(
      getAuthClaims(
        new Request("https://repo.local/reach/x?key=secret", {
          method: "POST",
          headers: { Authorization: "Bearer " + seal },
        }),
        { keys: await keys(), self: "api" },
      ),
    );
    assert.match(
      lines[22] ?? "",
      /^claims: api refused a seal on POST \/reach\/x, 401 /,
    );
  });
});
