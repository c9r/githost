// The claims credential (src/claims.ts, src/claims-sign.ts): signed per kind by the issuer that may
// state it and opened at the object it's addressed to; refused for each reason with a 401 and its
// type; bounded in size; and keyed per issuer, with rotation by kid. Moved from the gateway's
// test/claims.test.ts with the modules, on Ed25519 instead of HMAC. Node's WebCrypto runs Ed25519
// as workerd's does; apps/gateway/test/claims.test.ts opens the same seals in workerd.
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { b64url, unb64url, utf8Length } from "../src/bytes.ts";
import {
  type Claims,
  CLAIMS_MS,
  CLAIMS_SKEW_MS,
  formatSeal,
  getAuthClaims,
  importIssuerKeys,
  ISSUER_NAMES,
  type IssuerKeys,
  type IssuerName,
  type Job,
  KIND_ISSUERS,
  MAX_CLAIMS_CHAIN,
  MAX_CLAIMS_NAME,
  MAX_CLAIMS_QUEUES,
  MAX_JOB_CLAIMS_MS,
  MAX_LOGIN,
  MAX_SEAL_AUD,
  MAX_SEAL_BYTES,
  MAX_TOKEN_PATH_BYTES,
  MAX_TOKEN_PATHS,
  MAX_TOKEN_REF_BYTES,
  MAX_TOKEN_REFS,
  MAX_TOKEN_REPOS,
  openClaims,
  type Principal,
  requireService,
  type Runner,
  SEAL_PREFIX,
  type SealPayload,
  sealSigningInput,
  type Token,
  TOKEN_SCOPES,
} from "../src/claims.ts";
import { importSigningKey, signClaims } from "../src/claims-sign.ts";
import { HttpError } from "../src/http-error.ts";
import {
  TEST_CLAIMS_ISSUERS,
  TEST_KEYS,
  type TestKeyName,
  testSigningKey,
} from "./fixtures/keys.ts";

const T0 = 1_800_000_000_000;
const RID = "req-1";
const REPO = "r7";
const RUNNER = "0123456789abcdef";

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
};
const user: Principal = {
  kind: "user",
  id: 5,
  login: "ana",
  owner: null,
  chain: [],
  token: userToken,
  siteAdmin: false,
};
/** A site admin signed in: a session, the only kind of principal that carries siteAdmin. */
const admin: Principal = {
  kind: "user",
  id: 1,
  login: "root",
  owner: null,
  chain: [],
  token: null,
  siteAdmin: true,
};
const agent: Principal = {
  kind: "agent",
  id: 12,
  login: "ana/helper",
  owner: 5,
  chain: [5],
  token: null,
  siteAdmin: false,
  session: "sess-1",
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
  },
  siteAdmin: false,
};
const job: Job = {
  kind: "job",
  r: REPO,
  repo: "ana/site",
  run: 3,
  job: 4,
  att: 1,
  perms: { contents: "read", issues: "write" },
};
const runner: Runner = {
  kind: "runner",
  runner: RUNNER,
  owner: 5,
  queues: ["default", "gpu"],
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

function at(now: number): void {
  mock.method(Date, "now", () => now);
}

afterEach(() => {
  mock.restoreAll();
});

const keys = (): Promise<IssuerKeys> => importIssuerKeys(TEST_CLAIMS_ISSUERS);

/** The payload `name`'s key signs for `sub`: its issuer and kid, addressed to REPO, from Date.now. */
function payloadOf(
  name: TestKeyName,
  sub: Claims,
  exp = Date.now() + (sub.kind === "job" ? MAX_JOB_CLAIMS_MS : CLAIMS_MS),
): SealPayload {
  return {
    v: 2,
    iss: TEST_KEYS[name].iss,
    kid: TEST_KEYS[name].jwk.kid,
    sub,
    aud: [REPO],
    exp,
    rid: RID,
  };
}

/** `payload` signed with `name`'s key through signClaims, its checks included. */
async function signAs(
  name: TestKeyName,
  payload: SealPayload,
): Promise<string> {
  const signing = await importSigningKey(testSigningKey(name));
  return await signClaims(payload, signing.key);
}

/** Any payload signed with `name`'s key around signClaims: what a key holder could sign by hand. */
async function signRaw(name: TestKeyName, payload: unknown): Promise<string> {
  const signing = await importSigningKey(testSigningKey(name));
  // The format takes a SealPayload; a hand-signed one may be anything.
  const { encoded, bytes } = sealSigningInput(payload as SealPayload);
  return formatSeal(
    encoded,
    new Uint8Array(await crypto.subtle.sign("Ed25519", signing.key, bytes)),
  );
}

/** A request to a Domain carrying `token` as a DomainAccess would. */
function requestWith(token: string | undefined): Request {
  return new Request("https://repo.local/", {
    headers: token === undefined ? {} : { Authorization: "Bearer " + token },
  });
}

/** `seal`'s claims as getAuthClaims opens them at `self` (REPO) at Date.now. */
async function open(seal: string, self = REPO): Promise<Claims | undefined> {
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
  void it("round-trips each kind, signed by the issuer that may state it, at the object it's addressed to", async () => {
    at(T0);
    const cases: readonly (readonly [TestKeyName, IssuerName, Claims])[] = [
      ["auth", "auth", user],
      ["auth", "auth", admin],
      ["auth", "auth", agent],
      ["auth", "auth", connector],
      ["auth", "auth", runner],
      ["repo", "repo", job],
      ["api", "api", { kind: "service", purpose: "deliver", for: 5 }],
      ["repo", "repo", { kind: "service", purpose: "notify", for: null }],
    ];
    for (const [name, iss, claims] of cases) {
      const seal = await signAs(name, payloadOf(name, claims));
      assert.ok(seal.startsWith(SEAL_PREFIX));
      assert.deepEqual(
        await getAuthClaims(requestWith(seal), {
          keys: await keys(),
          self: REPO,
        }),
        { iss, claims },
      );
    }
  });

  void it("signs Ed25519 over the ASCII of v2. and the payload's base64url, canonical JSON", async () => {
    at(T0);
    const payload = { ...payloadOf("auth", runner), aud: [REPO, "a5"] };
    const seal = await signAs("auth", payload);
    const [prefix, body, signature] = seal.split(".");
    assert.equal(prefix, "v2");
    assert.deepEqual(decoded(seal), {
      v: 2,
      iss: "auth",
      kid: "auth-test-1",
      sub: runner,
      aud: ["r7", "a5"],
      exp: T0 + CLAIMS_MS,
      rid: RID,
    });
    // Keys sorted at every level, so whoever built the object signs the same bytes.
    assert.match(
      new TextDecoder().decode(unb64url(body ?? "")),
      /^\{"aud":\["r7","a5"\],"exp":\d+,"iss":"auth","kid":"auth-test-1","rid":"req-1","sub":\{"kind":"runner","owner":5,"queues":\["default","gpu"\],"runner":"0123456789abcdef"\},"v":2\}$/,
    );
    const sig = unb64url(signature ?? "");
    assert.equal(sig?.length, 64);
    const publicKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", x: TEST_KEYS.auth.jwk.x },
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

  void it("caps a job's permissions on open, as its token does", async () => {
    at(T0);
    const seal = await signRaw("repo", {
      ...payloadOf("repo", job),
      sub: { ...job, perms: { contents: "write", administration: "write" } },
    });
    assert.deepEqual(await open(seal), {
      ...job,
      perms: { contents: "write" },
    });
  });

  void it("expires after its kind's life, with the skew, and refuses one further ahead as invalid", async () => {
    at(T0);
    const seal = await signAs("auth", payloadOf("auth", user));
    at(T0 + CLAIMS_MS + CLAIMS_SKEW_MS);
    assert.deepEqual(await open(seal), user);
    at(T0 + CLAIMS_MS + CLAIMS_SKEW_MS + 1);
    assert.deepEqual(await refusalOf(open(seal)), {
      status: 401,
      type: "claims-expired",
    });
    // A signing clock ahead within the skew opens; further ahead is an exp no signer would set.
    at(T0 + CLAIMS_SKEW_MS);
    const near = await signAs("auth", payloadOf("auth", user));
    at(T0 + CLAIMS_SKEW_MS + 1);
    const far = await signAs("auth", payloadOf("auth", user));
    at(T0);
    assert.deepEqual(await open(near), user);
    assert.deepEqual(await refusalOf(open(far)), {
      status: 401,
      type: "claims-invalid",
    });
  });

  void it("lets a job's claims live for the job, and no other kind's past a request", async () => {
    at(T0);
    const jobSeal = await signAs(
      "repo",
      payloadOf("repo", job, T0 + MAX_JOB_CLAIMS_MS),
    );
    at(T0 + MAX_JOB_CLAIMS_MS);
    assert.deepEqual(await open(jobSeal), job);
    at(T0);
    // signClaims won't sign past a kind's life; a hand-signed one doesn't open.
    for (const [name, sub, exp] of [
      ["repo", job, T0 + MAX_JOB_CLAIMS_MS + 1],
      ["auth", user, T0 + CLAIMS_MS + 1],
      ["api", { kind: "service", purpose: "p", for: null }, T0 + 3_600_000],
    ] as const) {
      assert.deepEqual(
        await refusalOf(signAs(name, payloadOf(name, sub, exp))),
        { status: 500, type: "bad-claims" },
      );
      if (
        exp >
        T0 +
          (sub.kind === "job" ? MAX_JOB_CLAIMS_MS : CLAIMS_MS) +
          CLAIMS_SKEW_MS
      )
        assert.deepEqual(
          await refusalOf(open(await signRaw(name, payloadOf(name, sub, exp)))),
          { status: 401, type: "claims-invalid" },
        );
    }
  });

  void it("refuses a seal whose aud doesn't name the object: signed for X, presented at Y", async () => {
    at(T0);
    const seal = await signAs("auth", {
      ...payloadOf("auth", user),
      aud: ["r1"],
    });
    assert.deepEqual(await refusalOf(open(seal, "r2")), {
      status: 401,
      type: "claims-audience",
    });
    // The same id at another Domain kind is another name.
    const forAccount = await signAs("auth", {
      ...payloadOf("auth", user),
      aud: ["a5"],
    });
    assert.deepEqual(await refusalOf(open(forAccount, "i5")), {
      status: 401,
      type: "claims-audience",
    });
    assert.deepEqual(await open(forAccount, "a5"), user);
  });

  void it("refuses at signing an aud that isn't 1 to 5 names of an object's length", async () => {
    at(T0);
    for (const aud of [
      [],
      ["r1", "r2", "r3", "r4", "r5", "r6"],
      [""],
      ["a1234567890123456"],
      ["r\u0001"],
    ])
      assert.deepEqual(
        await refusalOf(signAs("auth", { ...payloadOf("auth", user), aud })),
        { status: 500, type: "bad-claims" },
        JSON.stringify(aud),
      );
    // Five is the most: a `repo:` search's.
    await signAs("auth", {
      ...payloadOf("auth", user),
      aud: ["r1", "r2", "r3", "r4", "r5"],
    });
  });
});

void describe("which issuer may state which claims", () => {
  void it("is one table: principal and runner auth's, job repo's, service anyone's", () => {
    assert.deepEqual(KIND_ISSUERS, {
      principal: ["auth"],
      runner: ["auth"],
      job: ["repo"],
      service: ["auth", "repo", "api", "mcp", "web", "git", "engine"],
    });
    assert.deepEqual(ISSUER_NAMES, KIND_ISSUERS.service);
  });

  void it("refuses every other pairing at signing and at opening, signed with the issuer's own key", async () => {
    at(T0);
    const pairs: readonly (readonly [TestKeyName, Claims])[] = [
      ["repo", user],
      ["repo", admin],
      ["repo", agent],
      ["repo", connector],
      ["repo", runner],
      ["api", user],
      ["api", runner],
      ["api", job],
      ["auth", job],
    ];
    for (const [name, sub] of pairs) {
      assert.deepEqual(
        await refusalOf(signAs(name, payloadOf(name, sub))),
        { status: 500, type: "bad-claims" },
        name + " " + sub.kind,
      );
      assert.deepEqual(
        await refusalOf(open(await signRaw(name, payloadOf(name, sub)))),
        { status: 401, type: "claims-issuer" },
        name + " " + sub.kind,
      );
    }
  });

  void it("opens with any key listed for the issuer, and refuses an unlisted key or issuer", async () => {
    at(T0);
    // A rotation: auth's previous key is still listed.
    assert.deepEqual(
      await open(await signAs("authPrevious", payloadOf("authPrevious", user))),
      user,
    );
    // Signed as auth with a key no one lists.
    assert.deepEqual(
      await refusalOf(
        open(await signAs("authUnlisted", payloadOf("authUnlisted", user))),
      ),
      { status: 401, type: "claims-issuer" },
    );
    // An issuer this Worker lists no key for (mcp), and a name that's no issuer.
    for (const iss of ["mcp", "gateway"])
      assert.deepEqual(
        await refusalOf(
          open(
            await signRaw("api", {
              ...payloadOf("api", { kind: "service", purpose: "p", for: null }),
              iss,
            }),
          ),
        ),
        { status: 401, type: "claims-issuer" },
        iss,
      );
  });

  void it("can't be stepped around by naming another issuer: the key decides", async () => {
    at(T0);
    // api's key, a payload that says auth and auth's kid: auth's public key doesn't verify it.
    const forged = await signRaw("api", {
      ...payloadOf("auth", user),
      iss: "auth",
      kid: TEST_KEYS.auth.jwk.kid,
    });
    assert.deepEqual(await refusalOf(open(forged)), {
      status: 401,
      type: "claims-invalid",
    });
  });
});

void describe("caps", () => {
  void it("caps the chain and the queues at signing, and refuses a signed one over them at open", async () => {
    at(T0);
    const longChain = {
      ...agent,
      chain: Array.from({ length: MAX_CLAIMS_CHAIN + 1 }, (_, i) => i + 1),
    };
    const manyQueues = {
      ...runner,
      queues: Array.from({ length: MAX_CLAIMS_QUEUES + 1 }, (_, i) =>
        String(i),
      ),
    };
    for (const sub of [longChain, manyQueues]) {
      assert.deepEqual(
        await refusalOf(signAs("auth", payloadOf("auth", sub))),
        {
          status: 500,
          type: "bad-claims",
        },
      );
      assert.deepEqual(
        await refusalOf(open(await signRaw("auth", payloadOf("auth", sub)))),
        { status: 401, type: "claims-invalid" },
      );
    }
    const atCaps = { ...longChain, chain: longChain.chain.slice(1) };
    assert.deepEqual(
      await open(await signAs("auth", payloadOf("auth", atCaps))),
      atCaps,
    );
  });

  void it("carries siteAdmin on a user's full credential only, refused at signing and at open elsewhere", async () => {
    at(T0);
    const tokenAdmin = { ...user, siteAdmin: true };
    for (const sub of [
      tokenAdmin,
      { ...connector, siteAdmin: true },
      { ...agent, siteAdmin: true },
    ])
      assert.deepEqual(
        await refusalOf(signAs("auth", payloadOf("auth", sub))),
        {
          status: 500,
          type: "bad-claims",
        },
      );
    assert.deepEqual(
      await refusalOf(
        open(await signRaw("auth", payloadOf("auth", tokenAdmin))),
      ),
      { status: 401, type: "claims-invalid" },
    );
  });

  void it("refuses at open a principal missing a field: a token's narrowing or siteAdmin", async () => {
    at(T0);
    const { refs: _refs, ...noRefs } = userToken;
    const { paths: _paths, ...noPaths } = userToken;
    const { siteAdmin: _siteAdmin, ...noSiteAdmin } = user;
    for (const sub of [
      { ...user, token: noRefs },
      { ...user, token: noPaths },
      noSiteAdmin,
      { ...user, siteAdmin: "false" },
    ])
      assert.deepEqual(
        await refusalOf(
          open(await signRaw("auth", { ...payloadOf("auth", user), sub })),
        ),
        { status: 401, type: "claims-invalid" },
      );
  });

  void it("caps a token's lists at its own caps at signing, and refuses a signed one over them at open", async () => {
    at(T0);
    const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    const names = (n: number) =>
      Array.from({ length: n }, (_, i) => "dir" + String(i) + "/");
    const atCaps: Token = {
      id: "tok-3",
      scopes: { contents: "write", issues: "read" },
      repos: ids(MAX_TOKEN_REPOS),
      refs: names(MAX_TOKEN_REFS),
      paths: names(MAX_TOKEN_PATHS),
    };
    assert.deepEqual(
      await open(
        await signAs(
          "auth",
          payloadOf("auth", { ...connector, token: atCaps }),
        ),
      ),
      { ...connector, token: atCaps },
    );
    for (const token of [
      { ...atCaps, repos: ids(MAX_TOKEN_REPOS + 1) },
      { ...atCaps, refs: names(MAX_TOKEN_REFS + 1) },
      { ...atCaps, paths: names(MAX_TOKEN_PATHS + 1) },
      { ...atCaps, scopes: { everything: "write" as const } },
    ]) {
      const sub = { ...connector, token };
      assert.deepEqual(
        await refusalOf(signAs("auth", payloadOf("auth", sub))),
        {
          status: 500,
          type: "bad-claims",
        },
      );
      assert.deepEqual(
        await refusalOf(open(await signRaw("auth", payloadOf("auth", sub)))),
        { status: 401, type: "claims-invalid" },
      );
    }
  });

  void it("signs and opens a principal at every cap, within a bound under Cloudflare's 128 KiB of headers", async () => {
    at(T0);
    // Cloudflare's limit on a request's headers; the seal rides in one.
    assert.ok(MAX_SEAL_BYTES < 128 * 1024);
    // A 3-byte UTF-8 character: the most JSON spends per character of a name. A ref's or path's
    // cap is in bytes, and `"` is the most JSON spends per byte: 2, as `\"`.
    const wide = "€";
    const longest = (bytes: number, i: number) =>
      (String(i) + "/").padEnd(bytes, '"');
    const atCaps: Principal = {
      kind: "connector",
      id: Number.MAX_SAFE_INTEGER,
      login: wide.repeat(MAX_LOGIN),
      owner: Number.MAX_SAFE_INTEGER,
      chain: Array.from(
        { length: MAX_CLAIMS_CHAIN },
        (_, i) => Number.MAX_SAFE_INTEGER - i,
      ),
      token: {
        id: wide.repeat(MAX_CLAIMS_NAME),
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
      siteAdmin: false,
      session: wide.repeat(MAX_CLAIMS_NAME),
    };
    const aud = Array.from({ length: MAX_SEAL_AUD }, (_, i) =>
      (i + 1).toString(16).padStart(16, "f"),
    );
    const seal = await signAs("auth", {
      ...payloadOf("auth", atCaps),
      aud,
      rid: wide.repeat(MAX_CLAIMS_NAME),
    });
    // The bound is tight: within 1% of the largest seal, so it measures this case and no other.
    assert.ok(seal.length <= MAX_SEAL_BYTES, String(seal.length));
    assert.ok(seal.length > MAX_SEAL_BYTES * 0.99, String(seal.length));
    for (const self of aud) assert.deepEqual(await open(seal, self), atCaps);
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
    const seal = await signAs("auth", payloadOf("auth", sub));
    assert.ok(seal.length <= MAX_SEAL_BYTES);
    assert.deepEqual(await open(seal), sub);
  });

  void it("refuses at signing a name, kid, ref or path past what the bound assumes, never cutting it", async () => {
    at(T0);
    const token: Token = {
      id: "tok-4",
      scopes: {},
      repos: "all",
      refs: null,
      paths: null,
    };
    const subs: Principal[] = [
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
      assert.deepEqual(
        await refusalOf(signAs("auth", payloadOf("auth", sub))),
        {
          status: 500,
          type: "bad-claims",
        },
      );
    for (const payload of [
      { ...payloadOf("auth", user), rid: "r".repeat(MAX_CLAIMS_NAME + 1) },
      { ...payloadOf("auth", user), kid: "k".repeat(65) },
    ])
      assert.deepEqual(await refusalOf(signAs("auth", payload)), {
        status: 500,
        type: "bad-claims",
      });
  });

  void it("refuses an oversize seal in a header unopened, opens one from a body, and won't sign one", async () => {
    at(T0);
    const big = { ...user, login: "x".repeat(MAX_SEAL_BYTES) };
    assert.deepEqual(await refusalOf(signAs("auth", payloadOf("auth", big))), {
      status: 500,
      type: "bad-claims",
    });
    const seal = await signRaw("auth", payloadOf("auth", big));
    assert.ok(seal.length > MAX_SEAL_BYTES);
    assert.deepEqual(await refusalOf(open(seal)), {
      status: 401,
      type: "claims-invalid",
    });
    // MAX_SEAL_BYTES bounds the header: a seal in a JSON body is bounded by its route's body cap.
    assert.deepEqual(
      (await openClaims(seal, { keys: await keys(), self: REPO, now: T0 }))
        .claims,
      big,
    );
  });
});

void describe("refusals", () => {
  void it("refuses a tampered payload or signature, and a malformed seal, as invalid", async () => {
    at(T0);
    const seal = await signAs("auth", payloadOf("auth", user));
    const [prefix, body, signature] = seal.split(".");
    const forged = b64url(
      new TextEncoder().encode(
        JSON.stringify({ ...payloadOf("auth", user), sub: { ...user, id: 1 } }),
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
      [prefix, b64url(new TextEncoder().encode("not json")), signature].join(
        ".",
      ),
    ])
      assert.deepEqual(
        await refusalOf(open(bad)),
        { status: 401, type: "claims-invalid" },
        bad.slice(0, 40),
      );
  });

  void it("refuses another version, by prefix or payload, as claims-version", async () => {
    at(T0);
    const seal = await signAs("auth", payloadOf("auth", user));
    const rest = seal.slice(SEAL_PREFIX.length);
    for (const bad of [
      "v1." + rest,
      "v3." + rest,
      await signRaw("auth", { ...payloadOf("auth", user), v: 1 }),
      await signRaw("auth", { ...payloadOf("auth", user), v: "2" }),
    ])
      assert.deepEqual(await refusalOf(open(bad)), {
        status: 401,
        type: "claims-version",
      });
  });

  void it("is anonymous with no Authorization, and refuses a raw token or another scheme", async () => {
    const keySet = await keys();
    assert.equal(
      await getAuthClaims(requestWith(undefined), { keys: keySet, self: REPO }),
      undefined,
    );
    const raw = "ghp_" + "A".repeat(43) + "ana";
    for (const authorization of [
      "Bearer " + raw,
      "Bearer ghs_x.y",
      "Basic " + btoa("ana:" + raw),
      "Bearer ",
    ])
      assert.deepEqual(
        await refusalOf(
          getAuthClaims(
            new Request("https://repo.local/", {
              headers: { Authorization: authorization },
            }),
            { keys: keySet, self: REPO },
          ),
        ),
        { status: 401, type: "raw-token" },
        authorization,
      );
    // A raw token handed to openClaims (a body's) isn't a seal either.
    assert.deepEqual(
      await refusalOf(openClaims(raw, { keys: keySet, self: REPO, now: T0 })),
      { status: 401, type: "claims-invalid" },
    );
  });
});

void describe("service claims", () => {
  void it("requireService takes the issuers and purpose an endpoint names, and nothing else", async () => {
    at(T0);
    const keySet = await keys();
    const service = await openClaims(
      await signAs(
        "api",
        payloadOf("api", { kind: "service", purpose: "deliver", for: 5 }),
      ),
      { keys: keySet, self: REPO, now: T0 },
    );
    assert.deepEqual(
      requireService(service, { iss: ["api", "mcp"], purpose: "deliver" }),
      { kind: "service", purpose: "deliver", for: 5 },
    );
    const principal = await openClaims(
      await signAs("auth", payloadOf("auth", user)),
      { keys: keySet, self: REPO, now: T0 },
    );
    for (const [opened, accept] of [
      [service, { iss: ["repo"], purpose: "deliver" }],
      [service, { iss: ["api"], purpose: "notify" }],
      [principal, { iss: ["auth"], purpose: "deliver" }],
    ] as const)
      assert.throws(
        () => requireService(opened, accept),
        (e) =>
          e instanceof HttpError &&
          e.status === 403 &&
          e.type === "service-refused",
      );
  });
});

void describe("keys", () => {
  void it("imports CLAIMS_ISSUERS once per string, and refuses one it can't read with a 500", async () => {
    assert.equal(
      importIssuerKeys(TEST_CLAIMS_ISSUERS),
      importIssuerKeys(TEST_CLAIMS_ISSUERS),
    );
    const keySet = await keys();
    assert.deepEqual([...keySet.keys()].sort(), ["api", "auth", "repo"]);
    assert.deepEqual(
      [...(keySet.get("auth")?.keys() ?? [])],
      ["auth-test-1", "auth-test-0"],
    );
    const x = TEST_KEYS.auth.jwk.x;
    for (const json of [
      "",
      "[]",
      JSON.stringify({ gateway: [{ kid: "k", x }] }),
      JSON.stringify({ auth: { kid: "k", x } }),
      JSON.stringify({ auth: [{ kid: "", x }] }),
      JSON.stringify({
        auth: [
          { kid: "k", x },
          { kid: "k", x },
        ],
      }),
    ])
      assert.deepEqual(
        await refusalOf(importIssuerKeys(json)),
        {
          status: 500,
          type: "claims-config",
        },
        json,
      );
  });

  void it("imports a signing key with its issuer, and refuses one without", async () => {
    const signing = await importSigningKey(testSigningKey("repo"));
    assert.equal(signing.iss, "repo");
    assert.equal(signing.kid, "repo-test-1");
    const { jwk } = TEST_KEYS.repo;
    for (const json of [
      "",
      JSON.stringify(jwk),
      JSON.stringify({ iss: "gateway", jwk }),
      JSON.stringify({ iss: "repo", jwk: { ...jwk, kid: "" } }),
      JSON.stringify({ iss: "repo", jwk: { ...jwk, crv: "P-256" } }),
    ])
      assert.deepEqual(
        await refusalOf(importSigningKey(json)),
        {
          status: 500,
          type: "claims-config",
        },
        json,
      );
  });
});
