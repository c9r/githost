// The claims seal (src/auth/claims.ts): minted per kind and opened by getAuthClaims at a Domain's
// edge; refused for each reason with a 401; refused from outside by the gateway; keyed by a key
// derived from INTERNAL_SECRET; and minted only where the import boundaries say.
import { env as workerEnv, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { b64url, unb64url } from "../src/auth/b64url";
import type * as Claims from "../src/auth/claims";
import type { TokenRow } from "../src/accounts/account";
import {
  CLAIMS_MS,
  CLAIMS_SKEW_MS,
  MAX_CLAIMS_CHAIN,
  MAX_CLAIMS_NAME,
  MAX_CLAIMS_QUEUES,
  MAX_SEAL_AUD,
  MAX_SEAL_BYTES,
  MAX_TOKEN_PATH_BYTES,
  MAX_TOKEN_PATHS,
  MAX_TOKEN_REF_BYTES,
  MAX_TOKEN_REFS,
  MAX_TOKEN_REPOS,
  SEAL_PREFIX,
  TOKEN_SCOPES,
} from "../src/auth/claims";
import {
  presentedTokens,
  TOKEN_PLACES,
  type TokenPlace,
} from "../src/auth/credentials";
import { MAX_LOGIN } from "../src/accounts/names";
import {
  getAuthClaims,
  openSealWith,
  refuseOutsideSeal,
} from "../src/auth/claims-auth";
import { CLAIMS_LABEL, claimsKeys } from "../src/auth/claims-keys";
import { mintClaims, mintClaimsWith } from "../src/auth/claims-mint";
import { mintServiceClaims } from "../src/auth/service-claims";
import {
  accountDoName,
  inboxDoName,
  OBJECT_NAME,
  repoDoName,
  runnerQueueDoName,
  tenantDoName,
} from "../src/env";
import { formatAuthorization } from "../src/util/domain-fetch";
import { utf8Length } from "../src/util/utf8";
import { HttpError } from "../src/util/http-error";

const env = { INTERNAL_SECRET: "claims-test-secret" };
const T0 = 1_800_000_000_000;
const RID = "req-1";
const REPO = repoDoName(7);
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

const userToken: Claims.Token = {
  id: "tok-1",
  scopes: { contents: "write" },
  repos: [7, 9],
  refs: ["refs/heads/main"],
  paths: null,
};
const user: Claims.Principal = {
  kind: "user",
  id: 5,
  login: "ana",
  owner: null,
  chain: [],
  token: userToken,
  siteAdmin: false,
};
/** A site admin signed in: a session, the only kind of principal that carries siteAdmin. */
const admin: Claims.Principal = {
  kind: "user",
  id: 1,
  login: "root",
  owner: null,
  chain: [],
  token: null,
  siteAdmin: true,
};
const agent: Claims.Principal = {
  kind: "agent",
  id: 12,
  login: "ana/helper",
  owner: 5,
  chain: [5],
  token: null,
  siteAdmin: false,
  session: "sess-1",
};
const connector: Claims.Principal = {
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
const job: Claims.Job = {
  kind: "job",
  r: REPO,
  repo: "ana/site",
  run: 3,
  job: 4,
  att: 1,
  perms: { contents: "read", issues: "write" },
};
const runner: Claims.Runner = {
  kind: "runner",
  runner: RUNNER,
  owner: 5,
  queues: ["default", "gpu"],
};

/** A request to a Domain carrying `token` as a DomainAccess would (backend-client). */
function requestWith(token: string | undefined): Request {
  return new Request("https://repo.local/", {
    headers: formatAuthorization(token),
  });
}

/** The status and type an HttpError carries, for matching a rejection. */
interface Refusal {
  readonly status: number;
  readonly type: string;
}

async function refusalOf(promise: Promise<unknown>): Promise<Refusal> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpError)
      return { status: error.status, type: error.type ?? "" };
    throw error;
  }
  throw new Error("expected a refusal");
}

function syncRefusalOf(run: () => void): Refusal | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof HttpError)
      return { status: error.status, type: error.type ?? "" };
    throw error;
  }
  return undefined;
}

/** A seal's payload, decoded (the test reads what was signed). */
function payloadOf(seal: string): unknown {
  const body = unb64url(seal.split(".")[1] ?? "");
  if (body === undefined) throw new Error("no payload");
  return JSON.parse(new TextDecoder().decode(body));
}

/** A seal of any payload under `key`: what a holder of the key could sign around mintClaims. */
async function signRaw(key: CryptoKey, payload: unknown): Promise<string> {
  const body =
    SEAL_PREFIX + b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
  );
  return body + "." + b64url(mac);
}

async function hmacKey(raw: Uint8Array): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    "raw",
    raw,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function firstKey(): Promise<CryptoKey> {
  const [key] = await claimsKeys(env);
  if (key === undefined) throw new Error("no key");
  return key;
}

function at(now: number): void {
  vi.spyOn(Date, "now").mockReturnValue(now);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the claims seal", () => {
  it("round-trips each kind through getAuthClaims at the Domain it's addressed to", async () => {
    at(T0);
    for (const claims of [user, admin, agent, connector, job, runner]) {
      const seal = await mintClaims(env, {
        sub: claims,
        aud: [REPO],
        rid: RID,
      });
      expect(seal.startsWith(SEAL_PREFIX)).toBe(true);
      expect(await getAuthClaims(env, requestWith(seal), REPO)).toEqual(claims);
    }
    const service = await mintServiceClaims(env, {
      service: { from: inboxDoName(5), purpose: "deliver", for: 5 },
      aud: [REPO],
      rid: RID,
    });
    expect(await getAuthClaims(env, requestWith(service), REPO)).toEqual({
      kind: "service",
      from: "i5",
      purpose: "deliver",
      for: 5,
    });
  });

  it("signs the payload's shape: v, claims, aud, exp, rid", async () => {
    at(T0);
    const seal = await mintClaims(env, {
      sub: runner,
      aud: [REPO, accountDoName(5)],
      rid: RID,
    });
    expect(payloadOf(seal)).toEqual({
      v: 1,
      claims: runner,
      aud: ["r7", "a5"],
      exp: T0 + CLAIMS_MS,
      rid: RID,
    });
  });

  it("caps a job's permissions on open, as its token does", async () => {
    at(T0);
    const seal = await signRaw(await firstKey(), {
      v: 1,
      claims: { ...job, perms: { contents: "write", administration: "write" } },
      aud: [REPO],
      exp: T0 + CLAIMS_MS,
      rid: RID,
    });
    expect(await getAuthClaims(env, requestWith(seal), REPO)).toEqual({
      ...job,
      perms: { contents: "write" },
    });
  });

  it("sets exp from the minting clock: a caller's claims can't carry one in", async () => {
    at(T0);
    const stretched = { ...user, exp: T0 + 3_600_000 };
    const seal = await mintClaims(env, {
      sub: stretched,
      aud: [REPO],
      rid: RID,
    });
    const payload = payloadOf(seal);
    expect(payload).toMatchObject({ exp: T0 + CLAIMS_MS });
    at(T0 + CLAIMS_MS + CLAIMS_SKEW_MS + 1);
    expect(
      await refusalOf(getAuthClaims(env, requestWith(seal), REPO)),
    ).toEqual({ status: 401, type: "seal-expired" });
  });

  it("expires after its minute, with the skew", async () => {
    at(T0);
    const seal = await mintClaims(env, { sub: user, aud: [REPO], rid: RID });
    at(T0 + CLAIMS_MS + CLAIMS_SKEW_MS);
    expect(await getAuthClaims(env, requestWith(seal), REPO)).toEqual(user);
    at(T0 + CLAIMS_MS + CLAIMS_SKEW_MS + 1);
    expect(
      await refusalOf(getAuthClaims(env, requestWith(seal), REPO)),
    ).toEqual({ status: 401, type: "seal-expired" });
  });

  it("takes a minting clock ahead within the skew, and refuses one further ahead", async () => {
    at(T0 + CLAIMS_SKEW_MS);
    const near = await mintClaims(env, { sub: user, aud: [REPO], rid: RID });
    at(T0 + CLAIMS_SKEW_MS + 1);
    const far = await mintClaims(env, { sub: user, aud: [REPO], rid: RID });
    at(T0);
    expect(await getAuthClaims(env, requestWith(near), REPO)).toEqual(user);
    expect(await refusalOf(getAuthClaims(env, requestWith(far), REPO))).toEqual(
      {
        status: 401,
        type: "seal-early",
      },
    );
  });

  it("refuses a seal whose aud doesn't name the Domain: minted for X, presented at Y", async () => {
    at(T0);
    const seal = await mintClaims(env, {
      sub: user,
      aud: [repoDoName(1)],
      rid: RID,
    });
    expect(
      await refusalOf(getAuthClaims(env, requestWith(seal), repoDoName(2))),
    ).toEqual({ status: 401, type: "seal-audience" });
    // The same id at another Domain kind is another name.
    const forAccount = await mintClaims(env, {
      sub: user,
      aud: [accountDoName(5)],
      rid: RID,
    });
    expect(
      await refusalOf(
        getAuthClaims(env, requestWith(forAccount), inboxDoName(5)),
      ),
    ).toEqual({ status: 401, type: "seal-audience" });
    expect(
      await getAuthClaims(env, requestWith(forAccount), accountDoName(5)),
    ).toEqual(user);
  });

  it("refuses at mint an aud that isn't 1 to 5 object names", async () => {
    at(T0);
    for (const aud of [
      [],
      ["r1", "r2", "r3", "r4", "r5", "r6"],
      ["r:7"],
      ["x7"],
      ["r07"],
      ["R7"],
      ["r0"],
      ["a1234567890123456"],
      ["0123456789ABCDEF"],
    ])
      expect(
        await refusalOf(mintClaims(env, { sub: user, aud: aud, rid: RID })),
      ).toEqual({
        status: 500,
        type: "bad-claims",
      });
    // Five is the most: a `repo:` search's.
    const five = [1, 2, 3, 4, 5].map((id) => repoDoName(id));
    await mintClaims(env, { sub: user, aud: five, rid: RID });
  });

  it("names objects by the env.ts helpers, which the aud pattern takes", () => {
    expect([
      accountDoName(5),
      inboxDoName(5),
      repoDoName(7),
      tenantDoName(3),
      runnerQueueDoName(RUNNER),
    ]).toEqual(["a5", "i5", "r7", "t3", RUNNER]);
    for (const name of ["a5", "i5", "r7", "t3", RUNNER, "r99999999999999"])
      expect(OBJECT_NAME.test(name)).toBe(true);
    // A letter name is at most 15 characters, so it is never also a runner's 16 hex digits.
    expect(OBJECT_NAME.test("a" + "1".repeat(15))).toBe(true);
    expect(OBJECT_NAME.test("r" + "1".repeat(15))).toBe(false);
  });

  it("caps the chain and the queues at mint, and refuses a signed one over them at open", async () => {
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
    expect(
      await refusalOf(
        mintClaims(env, { sub: longChain, aud: [REPO], rid: RID }),
      ),
    ).toEqual({
      status: 500,
      type: "bad-claims",
    });
    expect(
      await refusalOf(
        mintClaims(env, { sub: manyQueues, aud: [REPO], rid: RID }),
      ),
    ).toEqual({
      status: 500,
      type: "bad-claims",
    });
    const key = await firstKey();
    for (const claims of [longChain, manyQueues]) {
      const seal = await signRaw(key, {
        v: 1,
        claims,
        aud: [REPO],
        exp: T0 + CLAIMS_MS,
        rid: RID,
      });
      expect(
        await refusalOf(getAuthClaims(env, requestWith(seal), REPO)),
      ).toEqual({ status: 401, type: "seal-malformed" });
    }
    // At the caps, both mint and open.
    const atCaps = await mintClaims(env, {
      sub: { ...longChain, chain: longChain.chain.slice(1) },
      aud: [REPO],
      rid: RID,
    });
    expect(await getAuthClaims(env, requestWith(atCaps), REPO)).toMatchObject({
      kind: "agent",
    });
  });

  it("carries siteAdmin on a user's full credential only, refused at mint and at open elsewhere", async () => {
    at(T0);
    const tokenAdmin = { ...user, siteAdmin: true };
    for (const sub of [
      tokenAdmin,
      { ...connector, siteAdmin: true },
      { ...agent, siteAdmin: true },
    ])
      expect(
        await refusalOf(mintClaims(env, { sub, aud: [REPO], rid: RID })),
      ).toEqual({ status: 500, type: "bad-claims" });
    // A seal signed around mintClaims with it doesn't open either.
    const seal = await signRaw(await firstKey(), {
      v: 1,
      claims: tokenAdmin,
      aud: [REPO],
      exp: T0 + CLAIMS_MS,
      rid: RID,
    });
    expect(
      await refusalOf(getAuthClaims(env, requestWith(seal), REPO)),
    ).toEqual({ status: 401, type: "seal-malformed" });
    // Service claims have no such field to forward.
    const service = await mintServiceClaims(env, {
      service: { from: inboxDoName(1), purpose: "notify", for: admin.id },
      aud: [REPO],
      rid: RID,
    });
    expect(payloadOf(service)).toMatchObject({
      claims: { kind: "service", for: 1 },
    });
    expect(JSON.stringify(payloadOf(service))).not.toContain("siteAdmin");
  });

  it("refuses at open a principal missing a field: a token's narrowing or siteAdmin", async () => {
    at(T0);
    const key = await firstKey();
    const { refs: _refs, ...noRefs } = userToken;
    const { paths: _paths, ...noPaths } = userToken;
    const { siteAdmin: _siteAdmin, ...noSiteAdmin } = user;
    for (const claims of [
      { ...user, token: noRefs },
      { ...user, token: noPaths },
      noSiteAdmin,
      { ...user, siteAdmin: "false" },
    ]) {
      const seal = await signRaw(key, {
        v: 1,
        claims,
        aud: [REPO],
        exp: T0 + CLAIMS_MS,
        rid: RID,
      });
      expect(
        await refusalOf(getAuthClaims(env, requestWith(seal), REPO)),
      ).toEqual({ status: 401, type: "seal-malformed" });
    }
  });

  it("caps a token's lists at its own caps at mint, and refuses a signed one over them at open", async () => {
    at(T0);
    const base: Claims.Token = {
      id: "tok-3",
      scopes: {},
      repos: "all",
      refs: null,
      paths: null,
    };
    const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    const names = (n: number) =>
      Array.from({ length: n }, (_, i) => "dir" + String(i) + "/");
    const atCaps: Claims.Token = {
      ...base,
      scopes: { contents: "write", issues: "read" },
      repos: ids(MAX_TOKEN_REPOS),
      refs: names(MAX_TOKEN_REFS),
      paths: names(MAX_TOKEN_PATHS),
    };
    const over: Claims.Token[] = [
      { ...atCaps, repos: ids(MAX_TOKEN_REPOS + 1) },
      { ...atCaps, refs: names(MAX_TOKEN_REFS + 1) },
      { ...atCaps, paths: names(MAX_TOKEN_PATHS + 1) },
      { ...atCaps, scopes: { everything: "write" } },
    ];
    const sealed = await mintClaims(env, {
      sub: { ...connector, token: atCaps },
      aud: [REPO],
      rid: RID,
    });
    expect(await getAuthClaims(env, requestWith(sealed), REPO)).toEqual({
      ...connector,
      token: atCaps,
    });
    const key = await firstKey();
    for (const token of over) {
      const sub = { ...connector, token };
      expect(
        await refusalOf(mintClaims(env, { sub, aud: [REPO], rid: RID })),
      ).toEqual({ status: 500, type: "bad-claims" });
      const seal = await signRaw(key, {
        v: 1,
        claims: sub,
        aud: [REPO],
        exp: T0 + CLAIMS_MS,
        rid: RID,
      });
      expect(
        await refusalOf(getAuthClaims(env, requestWith(seal), REPO)),
      ).toEqual({ status: 401, type: "seal-malformed" });
    }
  });

  it("counts UTF-8 bytes as TextEncoder does, without encoding", () => {
    const encoder = new TextEncoder();
    for (const text of [
      "",
      "main",
      "é€😀",
      "\ud800",
      "a\udc00b",
      multiByte("docs/", 400),
      multiByte("docs/", 401),
    ])
      expect(utf8Length(text), JSON.stringify(text)).toBe(
        encoder.encode(text).length,
      );
    expect(utf8Length(multiByte("docs/", 400))).toBe(400);
    expect(utf8Length(multiByte("docs/", 401))).toBe(401);
  });

  it("mints and opens a principal at every cap, within a bound under Cloudflare's 128 KiB of headers", async () => {
    at(T0);
    // Cloudflare's limit on a request's headers; the seal rides in one (auth/claims.ts).
    expect(MAX_SEAL_BYTES).toBeLessThan(128 * 1024);
    // A 3-byte UTF-8 character: the most JSON spends per character of a name. A ref's or path's
    // cap is in bytes, and `"` is the most JSON spends per byte: 2, as `\"`.
    const wide = "€";
    const longest = (bytes: number, i: number) =>
      (String(i) + "/").padEnd(bytes, '"');
    const atCaps: Claims.Principal = {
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
    const rid = wide.repeat(MAX_CLAIMS_NAME);
    const seal = await mintClaims(env, { sub: atCaps, aud, rid });
    // The bound is tight: within 1% of the largest seal, so it measures this case and no other.
    expect(seal.length).toBeLessThanOrEqual(MAX_SEAL_BYTES);
    expect(seal.length).toBeGreaterThan(MAX_SEAL_BYTES * 0.99);
    for (const self of aud)
      expect(await getAuthClaims(env, requestWith(seal), self)).toEqual(atCaps);
  });

  it("mints and opens a principal whose refs and paths are multi-byte at exactly their byte caps", async () => {
    at(T0);
    const refs = Array.from({ length: MAX_TOKEN_REFS }, (_, i) =>
      multiByte("refs/heads/" + String(i) + "/", MAX_TOKEN_REF_BYTES),
    );
    const paths = Array.from({ length: MAX_TOKEN_PATHS }, (_, i) =>
      multiByte(String(i) + "/", MAX_TOKEN_PATH_BYTES),
    );
    for (const text of [...refs, ...paths])
      expect(utf8Length(text)).toBe(
        text.startsWith("refs/") ? MAX_TOKEN_REF_BYTES : MAX_TOKEN_PATH_BYTES,
      );
    const sub: Claims.Principal = {
      ...connector,
      token: { ...userToken, refs, paths },
    };
    const seal = await mintClaims(env, { sub, aud: [REPO], rid: RID });
    expect(seal.length).toBeLessThanOrEqual(MAX_SEAL_BYTES);
    expect(await getAuthClaims(env, requestWith(seal), REPO)).toEqual(sub);
  });

  it("refuses at mint a token row stored before creation counted bytes, never cutting its narrowing", async () => {
    at(T0);
    // 400 characters were 400 at most before: as "€", 1200 bytes, past the byte cap. Such a row's
    // token must not seal (a cut list would be a wider token), and the refusal says why.
    const stored: Claims.Token = {
      ...userToken,
      paths: ["docs/", "€".repeat(MAX_TOKEN_PATH_BYTES)],
    };
    const refusal = mintClaims(env, {
      sub: { ...connector, token: stored },
      aud: [REPO],
      rid: RID,
    });
    await expect(refusal).rejects.toThrow(
      "a token's paths are " +
        String(MAX_TOKEN_PATH_BYTES) +
        " bytes of UTF-8 text at most",
    );
    expect(await refusalOf(refusal)).toEqual({
      status: 500,
      type: "bad-claims",
    });
    // One byte over is enough, for refs as for paths.
    for (const token of [
      { ...userToken, paths: [multiByte("docs/", MAX_TOKEN_PATH_BYTES + 1)] },
      {
        ...userToken,
        refs: [multiByte("refs/heads/", MAX_TOKEN_REF_BYTES + 1)],
      },
    ])
      expect(
        await refusalOf(
          mintClaims(env, {
            sub: { ...connector, token },
            aud: [REPO],
            rid: RID,
          }),
        ),
      ).toEqual({ status: 500, type: "bad-claims" });
  });

  it("refuses at mint a name, ref or path past what the bound assumes", async () => {
    at(T0);
    const token: Claims.Token = {
      id: "tok-4",
      scopes: {},
      repos: "all",
      refs: null,
      paths: null,
    };
    for (const sub of [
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
      // JSON writes each as a 6-byte escape: a control character, half a surrogate pair.
      { ...connector, token: { ...token, refs: ["refs/heads/\u0001"] } },
      { ...connector, token: { ...token, paths: ["docs/\ud800"] } },
      // A row stored before creation refused control characters: refused, never cut.
      { ...connector, token: { ...token, paths: ["docs/\u0001.md"] } },
      { ...connector, token: { ...token, paths: ["docs/\u007f.md"] } },
      { ...connector, token: { ...token, refs: ["refs/heads/\u007f"] } },
    ])
      expect(
        await refusalOf(mintClaims(env, { sub, aud: [REPO], rid: RID })),
      ).toEqual({ status: 500, type: "bad-claims" });
    expect(
      await refusalOf(
        mintClaims(env, {
          sub: user,
          aud: [REPO],
          rid: "r".repeat(MAX_CLAIMS_NAME + 1),
        }),
      ),
    ).toEqual({ status: 500, type: "bad-claims" });
  });

  it("names every narrowing column of TokenRow in Token claims (checked at compile time)", () => {
    // TokenRow's columns that don't narrow what the token may do: its name and lifecycle, which
    // Account checks at verify, and `full`, which a seal states as `token: null`.
    type NotNarrowing =
      | "id"
      | "name"
      | "full"
      | "expiresAt"
      | "lastUsedAt"
      | "revokedAt"
      | "createdAt";
    type Narrowing = Exclude<keyof TokenRow, NotNarrowing>;
    /** null in both or in neither: "no narrowing" is said the same way. */
    type SameNull<A, B> = [null extends A ? true : false] extends [
      null extends B ? true : false,
    ]
      ? true
      : false;
    // Each narrowing column to its claim; a column added to TokenRow and not here fails to compile.
    const counterpart = {
      permissions: "scopes",
      repositories: "repos",
      refs: "refs",
      paths: "paths",
    } as const satisfies Record<Narrowing, keyof Claims.Token>;
    type Counterparts = typeof counterpart;
    /** For each narrowing column, whether it and its claim say "none" alike: each must be true. */
    type SameNullByColumn = {
      readonly [K in Narrowing]: SameNull<
        TokenRow[K],
        Claims.Token[Counterparts[K]]
      >;
    };
    const sameNull: SameNullByColumn = {
      permissions: true,
      repositories: true,
      refs: true,
      paths: true,
    };
    expect(Object.keys(counterpart).sort()).toEqual(
      Object.keys(sameNull).sort(),
    );
  });

  it("refuses an oversize seal unopened, and won't mint one", async () => {
    at(T0);
    const big = { ...user, login: "x".repeat(MAX_SEAL_BYTES) };
    expect(
      await refusalOf(mintClaims(env, { sub: big, aud: [REPO], rid: RID })),
    ).toEqual({
      status: 500,
      type: "bad-claims",
    });
    const seal = await signRaw(await firstKey(), {
      v: 1,
      claims: big,
      aud: [REPO],
      exp: T0 + CLAIMS_MS,
      rid: RID,
    });
    expect(
      await refusalOf(getAuthClaims(env, requestWith(seal), REPO)),
    ).toEqual({ status: 401, type: "seal-oversize" });
  });

  it("refuses a tampered payload or MAC, and a malformed seal", async () => {
    at(T0);
    const seal = await mintClaims(env, { sub: user, aud: [REPO], rid: RID });
    const [prefix, body, mac] = seal.split(".");
    const forged = b64url(
      new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          claims: { ...user, id: 1 },
          aud: [REPO],
          exp: T0 + CLAIMS_MS,
          rid: RID,
        }),
      ),
    );
    const flipped = (mac ?? "").startsWith("A")
      ? "B" + (mac ?? "").slice(1)
      : "A" + (mac ?? "").slice(1);
    for (const [bad, type] of [
      [[prefix, forged, mac].join("."), "seal-signature"],
      [[prefix, body, flipped].join("."), "seal-signature"],
      [[prefix, body].join("."), "seal-malformed"],
      [[prefix, body, mac, mac].join("."), "seal-malformed"],
      [[prefix, body + "!", mac].join("."), "seal-malformed"],
    ] as const)
      expect(
        await refusalOf(getAuthClaims(env, requestWith(bad), REPO)),
      ).toEqual({ status: 401, type });
  });

  it("is anonymous with no Authorization, and refuses a raw token or another scheme", async () => {
    expect(await getAuthClaims(env, requestWith(undefined), REPO)).toBe(
      undefined,
    );
    const raw = "ghp_" + "A".repeat(43) + "ana";
    expect(await refusalOf(getAuthClaims(env, requestWith(raw), REPO))).toEqual(
      { status: 401, type: "raw-token" },
    );
    expect(
      await refusalOf(getAuthClaims(env, requestWith("ghs_x.y"), REPO)),
    ).toEqual({ status: 401, type: "raw-token" });
    const basic = new Request("https://repo.local/", {
      headers: { Authorization: "Basic " + btoa("ana:" + raw) },
    });
    expect(await refusalOf(getAuthClaims(env, basic, REPO))).toEqual({
      status: 401,
      type: "raw-token",
    });
    const empty = new Request("https://repo.local/", {
      headers: { Authorization: "Bearer " },
    });
    expect(await refusalOf(getAuthClaims(env, empty, REPO))).toEqual({
      status: 401,
      type: "raw-token",
    });
  });

  it("is keyed by HMAC(INTERNAL_SECRET, label), never the secret itself", async () => {
    at(T0);
    const encoder = new TextEncoder();
    const base = await hmacKey(encoder.encode(env.INTERNAL_SECRET));
    const derived = await hmacKey(
      new Uint8Array(
        await crypto.subtle.sign("HMAC", base, encoder.encode(CLAIMS_LABEL)),
      ),
    );
    const payload = {
      v: 1,
      claims: user,
      aud: [REPO],
      exp: T0 + CLAIMS_MS,
      rid: RID,
    };
    const underDerived = await signRaw(derived, payload);
    expect(await getAuthClaims(env, requestWith(underDerived), REPO)).toEqual(
      user,
    );
    const underSecret = await signRaw(base, payload);
    expect(
      await refusalOf(getAuthClaims(env, requestWith(underSecret), REPO)),
    ).toEqual({ status: 401, type: "seal-signature" });
    // Another secret's key opens nothing.
    const other = await mintClaims(
      { INTERNAL_SECRET: "another-secret" },
      { sub: user, aud: [REPO], rid: RID },
    );
    expect(
      await refusalOf(getAuthClaims(env, requestWith(other), REPO)),
    ).toEqual({ status: 401, type: "seal-signature" });
  });

  it("opens with any key in the list: a rotation's second slot", async () => {
    at(T0);
    const current = await firstKey();
    const [previous] = await claimsKeys({ INTERNAL_SECRET: "previous-secret" });
    if (previous === undefined) throw new Error("no key");
    const old = await mintClaimsWith([previous], {
      sub: user,
      aud: [REPO],
      rid: RID,
    });
    expect((await openSealWith([current, previous], old, REPO)).claims).toEqual(
      user,
    );
    expect(await refusalOf(openSealWith([current], old, REPO))).toEqual({
      status: 401,
      type: "seal-signature",
    });
  });

  it("fails closed without INTERNAL_SECRET", async () => {
    at(T0);
    const seal = await mintClaims(env, { sub: user, aud: [REPO], rid: RID });
    for (const unset of [{}, { INTERNAL_SECRET: "" }]) {
      expect(
        await refusalOf(
          mintClaims(unset, { sub: user, aud: [REPO], rid: RID }),
        ),
      ).toEqual({
        status: 500,
        type: "no-claims-key",
      });
      expect(
        await refusalOf(getAuthClaims(unset, requestWith(seal), REPO)),
      ).toEqual({ status: 500, type: "no-claims-key" });
    }
  });
});

describe("the gateway's refuseOutsideSeal", () => {
  it("refuses a seal in any place an outside request carries a token", async () => {
    at(T0);
    const seal = await mintClaims(env, { sub: user, aud: [REPO], rid: RID });
    for (const headers of [
      { Authorization: "Bearer " + seal },
      { Authorization: "token " + seal },
      { Authorization: "Basic " + btoa("x-access-token:" + seal) },
      { Cookie: "githost_session=" + seal },
      { Cookie: "a=b; __Host-githost_session=" + seal },
    ])
      expect(
        syncRefusalOf(() => {
          refuseOutsideSeal(new Request("https://githost.test/", { headers }));
        }),
      ).toEqual({ status: 401, type: "outside-seal" });
  });

  it("lets raw tokens and no credential through", () => {
    const raw = "ghp_" + "A".repeat(43) + "ana";
    for (const headers of [
      {},
      { Authorization: "Bearer " + raw },
      { Authorization: "Basic " + btoa("ana:" + raw) },
      { Authorization: "Basic !!" },
      { Cookie: "githost_session=gho_" + "A".repeat(43) + "ana" },
    ])
      expect(
        syncRefusalOf(() => {
          refuseOutsideSeal(new Request("https://githost.test/", { headers }));
        }),
      ).toBe(undefined);
  });
});

/** Headers that present `seal` in `place`, for each place auth/credentials.ts presentedTokens reads. */
const sealIn = {
  bearer: (seal) => ({ Authorization: "Bearer " + seal }),
  token: (seal) => ({ Authorization: "token " + seal }),
  basic: (seal) => ({ Authorization: "Basic " + btoa("ana:" + seal) }),
  "host-cookie": (seal) => ({ Cookie: "a=b; __Host-githost_session=" + seal }),
  // Behind a first session cookie that credential() would read: every cookie is checked.
  cookie: (seal) => ({ Cookie: "githost_session=x; githost_session=" + seal }),
} satisfies Record<TokenPlace, (seal: string) => Record<string, string>>;

describe("the gateway's public entry", () => {
  it("answers 401 to a seal in every place a token arrives, before any route reads it", async () => {
    const seal = await mintClaims(workerEnv, {
      sub: user,
      aud: [REPO],
      rid: RID,
    });
    for (const place of TOKEN_PLACES) {
      const headers = sealIn[place](seal);
      // The headers put the seal where presentedTokens says `place` is.
      expect(
        presentedTokens(new Request("http://h/", { headers })).tokens,
      ).toContainEqual(expect.objectContaining({ place, token: seal }));
      const refusedSeal = await SELF.fetch("http://h/api/v3/user", { headers });
      expect(refusedSeal.status, place).toBe(401);
      expect(await refusedSeal.json(), place).toMatchObject({
        message: "A seal is never accepted from outside",
      });
    }
  });

  it("answers 401 to a seal from outside before any route reads it", async () => {
    const seal = await mintClaims(workerEnv, {
      sub: user,
      aud: [REPO],
      rid: RID,
    });
    const refusedSeal = await SELF.fetch("http://h/api/v3/user", {
      headers: { Authorization: "Bearer " + seal },
    });
    expect(refusedSeal.status).toBe(401);
    expect(await refusedSeal.json()).toMatchObject({
      message: "A seal is never accepted from outside",
    });
    // A request without one goes on to its route (here, anonymous: GitHub's 401 for /user).
    const anonymous = await SELF.fetch("http://h/api/v3/user");
    expect(await anonymous.json()).toMatchObject({
      message: "Requires authentication",
    });
  });
});

describe("the seal's import boundaries", () => {
  const sources = import.meta.glob<string>("../src/**/*.ts", {
    query: "?raw",
    import: "default",
    eager: true,
  });
  /** The modules whose source imports `module` (auth/<module>.ts). */
  function importersOf(module: string): string[] {
    const importer = new RegExp(
      "(?:from\\s+|import\\s*\\(\\s*)[\"'][^\"']*/" +
        module +
        "(?:\\.ts)?[\"']",
    );
    return Object.entries(sources)
      .filter(([, text]) => importer.test(text))
      .map(([path]) => path.replace(/^\.\.\/src\//, ""));
  }
  // The same sets .oxlintrc.json names.
  const route =
    /^(?:api\/|mcp\/|signin\/|oauth\/|(?:api|index|v3mount|git)\.ts$)|-(?:routes|domain)\.ts$/;
  /** The Account Domain's files and runner verify's. */
  const accountDomain = /^(?:account|credential|runner)\//;
  const sender = /-(?:actor|ops)\.ts$/;

  it("scans the gateway's sources", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(100);
    expect(importersOf("claims-auth")).toContain("index.ts");
  });

  it("no route, API or web-facing module mints service claims", () => {
    expect(importersOf("service-claims").filter((p) => route.test(p))).toEqual(
      [],
    );
    expect(
      importersOf("service-claims").filter((p) => !sender.test(p)),
    ).toEqual([]);
  });

  it("only the Account Domain, runner verify and service-claims.ts mint, and only the seal's modules read the key", () => {
    expect(
      importersOf("claims-mint").filter(
        (p) => !accountDomain.test(p) && p !== "auth/service-claims.ts",
      ),
    ).toEqual([]);
    expect(importersOf("claims-keys").sort()).toEqual([
      "auth/claims-auth.ts",
      "auth/claims-mint.ts",
    ]);
  });
});
