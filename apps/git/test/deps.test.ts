// GitDeps on fake bindings, with Ed25519 keys made for the run: what git asks auth (its verify claim
// and body), how it reads auth's answers, the service claims it hands repo (opened as repo opens
// them), and its isolate caches.
import { addressKey } from "@githost/lib/client-ip";
import type {
  RateLimit,
  RequestInit,
  Response as WorkersResponse,
} from "@cloudflare/workers-types";
import type { DomainStreamStub } from "@githost/lib/domain-fetch-stream";
import { importIssuerKeys, openClaims } from "@githost/lib/claims";
import type * as Claims from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import type * as Rate from "@githost/lib/ratelimit";
import { CREDENTIAL_FIXTURES } from "@githost/auth/fixtures/credential";
import { describe, expect, it } from "vitest";
import { gitDeps } from "../src/deps.ts";
import type { GitEnv } from "../src/env.ts";
import type { PacksClient } from "@githost/repo/packs";

interface Pair {
  readonly ring: string;
  readonly publicJwk: { kty: "OKP"; crv: "Ed25519"; x: string };
}

async function pair(kid: string): Promise<Pair> {
  const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ]);
  if (!("privateKey" in keys)) throw new Error("no key pair");
  const privateJwk = await crypto.subtle.exportKey("jwk", keys.privateKey);
  if (privateJwk instanceof ArrayBuffer) throw new Error("not a JWK");
  const { x } = privateJwk;
  if (x === undefined) throw new Error("no public half");
  return {
    ring: JSON.stringify([{ kid, privateJwk }]),
    publicJwk: { kty: "OKP", crv: "Ed25519", x },
  };
}

const AUTH = await pair("k1");
const GIT = await pair("k1");
const PRINCIPAL_PUBLIC_KEYS = JSON.stringify({ k1: AUTH.publicJwk });
const SERVICE_PUBLIC_KEYS = JSON.stringify({ git: { k1: GIT.publicJwk } });
const KEYS = await importIssuerKeys(PRINCIPAL_PUBLIC_KEYS, SERVICE_PUBLIC_KEYS);

const ANA: Claims.Principal = {
  kind: "user",
  id: 5,
  login: "ana",
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
};

/** A seal auth signed for ana, to `aud` (repo alone unless named), expiring at `exp`. */
async function sealFor(
  exp: number,
  aud: readonly Claims.IssuerName[] = ["repo"],
): Promise<string> {
  const key = await importSigningKey(AUTH.ring, {
    iss: "auth",
    ring: "principal",
  });
  return signClaims(key, { sub: ANA, aud: [...aud], exp, rid: "r-seal" });
}

interface Seen {
  url: string;
  authorization: string | null;
  body: unknown;
}

/** An AuthService that answers `status` and `body`, recording what it was sent. */
function fakeAuth(
  seen: Seen[],
  status: number,
  body: unknown,
): DomainStreamStub {
  return {
    async fetch(input: string, init?: RequestInit): Promise<WorkersResponse> {
      const request = new Request(input, init);
      seen.push({
        url: request.url,
        authorization: request.headers.get("authorization"),
        body: await request.json(),
      });
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  };
}

const NO_PACKS: PacksClient = {
  refs: () => Promise.reject(new Error("no repo here")),
  fetch: () => Promise.reject(new Error("no repo here")),
  receive: () => Promise.reject(new Error("no repo here")),
};

function env(auth: DomainStreamStub, limiter?: RateLimit): GitEnv {
  return {
    AuthService: auth,
    RepoService: {
      fetch: () => Promise.reject(new Error("no repo here")),
      connect() {
        throw new Error("no sockets");
      },
    },
    AnonLimiter: limiter ?? {
      limit: () => Promise.resolve({ success: true }),
    },
    CredentialLimiter: limiter ?? {
      limit: () => Promise.resolve({ success: true }),
    },
    VerifyLimiter: limiter ?? {
      limit: () => Promise.resolve({ success: true }),
    },
    GitLimiter: limiter ?? {
      limit: () => Promise.resolve({ success: true }),
    },
    GitStartLimiter: limiter ?? {
      limit: () => Promise.resolve({ success: true }),
    },
    SERVICE_KEYS: GIT.ring,
    PRINCIPAL_PUBLIC_KEYS,
    SERVICE_PUBLIC_KEYS,
  };
}

function verified(seal: string | null, rate: Rate.State | null): unknown {
  return {
    seal,
    principal: { accountId: 5, login: "ana", type: "User", ownerId: null },
    kind: "token",
    limits: null,
    scopes: null,
    expiresAt: null,
    rate,
    viewer: null,
  };
}

const BUCKET = { limit: 5000, used: 5000, remaining: 0, reset: 0 };

describe("git's verify", () => {
  it("asks auth with git's own verify claim, for no one, and caches by the seal's exp", async () => {
    const exp = Date.now() + 60_000;
    const seal = await sealFor(exp);
    const seen: Seen[] = [];
    const deps = gitDeps(
      env(fakeAuth(seen, 200, verified(seal, null))),
      NO_PACKS,
    );
    expect(await deps.verify("ghp_secret", "r1")).toEqual({ seal, exp });

    expect(seen).toHaveLength(1);
    expect(new URL(seen[0]?.url ?? "").pathname).toBe(
      "/service/credentials/verify",
    );
    expect(seen[0]?.body).toEqual({
      credential: "ghp_secret",
      aud: ["repo", "auth"],
      rid: "r1",
      meter: { resource: "core", cost: 1, write: false, conditional: false },
    });
    const bearer = (seen[0]?.authorization ?? "").replace(/^Bearer /, "");
    const opened = await openClaims(bearer, {
      keys: KEYS,
      self: "auth",
      now: Date.now(),
    });
    expect(opened.iss).toBe("git");
    expect(opened.claims).toEqual({
      kind: "service",
      purpose: "verify",
      acting: { kind: "anonymous" },
    });
  });

  it("reads 401 as a bad credential and 429 as rate", async () => {
    const refused = { type: "bad_credentials", message: "Bad credentials" };
    const deps401 = gitDeps(env(fakeAuth([], 401, refused)), NO_PACKS);
    expect(await deps401.verify("ghp_bad", "r2")).toEqual({
      refused: "credential",
    });
    const limited = { type: "rate_limited", message: "slow down" };
    const deps429 = gitDeps(env(fakeAuth([], 429, limited)), NO_PACKS);
    expect(await deps429.verify("ghp_busy", "r3")).toEqual({
      refused: "rate",
      retryAfter: 60,
    });
  });

  it("reads a credential auth can't read (422) as a bad one, so git challenges", async () => {
    const unreadable = { type: "validation", message: "credential too long" };
    const deps422 = gitDeps(env(fakeAuth([], 422, unreadable)), NO_PACKS);
    expect(await deps422.verify("x".repeat(300), "r4")).toEqual({
      refused: "credential",
    });
  });

  it("reads a null seal as rate when the meter refused, else as a bad credential", async () => {
    const rate: Rate.State = {
      core: BUCKET,
      graphql: BUCKET,
      web: BUCKET,
      resource: "core",
      refused: "secondary",
      retryAfter: 7,
    };
    const limited = gitDeps(
      env(fakeAuth([], 200, verified(null, rate))),
      NO_PACKS,
    );
    expect(await limited.verify("ghp_x", "r4")).toEqual({
      refused: "rate",
      retryAfter: 7,
    });
    const none = gitDeps(
      env(fakeAuth([], 200, verified(null, null))),
      NO_PACKS,
    );
    expect(await none.verify("ghp_y", "r5")).toEqual({ refused: "credential" });
  });

  it("passes on what auth says to a token of an agent that ended", async () => {
    const message = "This agent was revoked at 2026-12-15T22:40:04Z";
    const deps = gitDeps(
      env(fakeAuth([], 401, { type: "agent-revoked", message })),
      NO_PACKS,
    );
    expect(await deps.verify("ghp_z", "r7")).toEqual({
      refused: "ended",
      message,
    });
  });

  it("refuses a seal it can't read an expiry from", async () => {
    const deps = gitDeps(
      env(fakeAuth([], 200, verified("not-a-seal", null))),
      NO_PACKS,
    );
    expect(await deps.verify("ghp_z", "r6")).toEqual({ refused: "credential" });
  });
});

describe("git's charge of a cached seal", () => {
  it("charges at auth on a claim auth opens, on the seal verify asked for", async () => {
    // auth as it is: verify seals to the audience git asks for, and the charge opens git's claim
    // at auth, the seal inside it too, answering 401 as auth's guard does when it won't open.
    const opened: Claims.OpenedClaims[] = [];
    const auth: DomainStreamStub = {
      async fetch(input: string, init?: RequestInit): Promise<WorkersResponse> {
        const request = new Request(input, init);
        const body: unknown = await request.json();
        if (new URL(request.url).pathname === "/service/credentials/verify") {
          const aud =
            typeof body === "object" && body !== null && "aud" in body
              ? body.aud
              : undefined;
          if (!Array.isArray(aud)) throw new Error("no aud");
          const seal = await sealFor(
            Date.now() + 60_000,
            aud.filter((a): a is Claims.IssuerName => typeof a === "string"),
          );
          return new Response(JSON.stringify(verified(seal, null)), {
            headers: { "content-type": "application/json" },
          });
        }
        const bearer = (request.headers.get("authorization") ?? "").replace(
          /^Bearer /,
          "",
        );
        try {
          opened.push(
            await openClaims(bearer, {
              keys: KEYS,
              self: "auth",
              now: Date.now(),
            }),
          );
        } catch {
          return new Response(
            JSON.stringify({ type: "unauthenticated", message: "refused" }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
        }
        const rate: Rate.State = {
          core: BUCKET,
          graphql: BUCKET,
          web: BUCKET,
          resource: "core",
          refused: null,
          retryAfter: 0,
        };
        return new Response(JSON.stringify(rate), {
          headers: { "content-type": "application/json" },
        });
      },
    };
    const deps = gitDeps(env(auth), NO_PACKS);
    const v = await deps.verify("ghp_cached", "r20");
    if (!("seal" in v)) throw new Error("not verified");
    expect(await deps.chargeSeal("ghp_cached", v.seal, "r21")).toEqual({
      charged: true,
    });
    expect(opened).toHaveLength(1);
    expect(opened[0]?.iss).toBe("git");
    expect(opened[0]?.claims.kind).toBe("service");
  });
});

describe("a charge auth refuses", () => {
  it("tells a seal older than its agent's grant from a credential that no longer stands", async () => {
    const seal = await sealFor(Date.now() + 60_000, ["repo", "auth"]);
    const answer = async (type: string) =>
      await gitDeps(
        env(fakeAuth([], 401, { type, message: "refused" })),
        NO_PACKS,
      ).chargeSeal("ghp_agent", seal, "r22");
    expect(await answer("grant-stale")).toEqual({ refused: "grant-stale" });
    expect(await answer("bad_credentials")).toEqual({ refused: "credential" });
  });
});

describe("git's claims to repo", () => {
  it("acts on the seal, opens at repo as git's, and is cached per purpose", async () => {
    const seal = await sealFor(Date.now() + 60_000);
    const deps = gitDeps(env(fakeAuth([], 500, {})), NO_PACKS);
    const fetchClaim = await deps.claim("fetch", seal, "r7");
    expect(await deps.claim("fetch", seal, "r8")).toBe(fetchClaim);
    const pushClaim = await deps.claim("push", seal, "r9");
    expect(pushClaim).not.toBe(fetchClaim);

    const opened = await openClaims(pushClaim, {
      keys: KEYS,
      self: "repo",
      now: Date.now(),
    });
    expect(opened.iss).toBe("git");
    expect(opened.claims.kind).toBe("service");
    if (opened.claims.kind !== "service") return;
    expect(opened.claims.purpose).toBe("push");
    expect(opened.claims.acting.kind).toBe("on");
    await expect(
      openClaims(pushClaim, { keys: KEYS, self: "auth", now: Date.now() }),
    ).rejects.toThrow();
  });

  it("signs for a signed-out caller as anonymous", async () => {
    const deps = gitDeps(env(fakeAuth([], 500, {})), NO_PACKS);
    const opened = await openClaims(await deps.claim("fetch", null, "r10"), {
      keys: KEYS,
      self: "repo",
      now: Date.now(),
    });
    expect(opened.claims).toEqual({
      kind: "service",
      purpose: "fetch",
      acting: { kind: "anonymous" },
    });
  });
});

describe("git's isolate caches and limiter", () => {
  it("keeps a seal until it's dropped", async () => {
    const deps = gitDeps(env(fakeAuth([], 500, {})), NO_PACKS);
    const seal = await sealFor(Date.now() + 60_000);
    expect(await deps.cachedSeal("ghp_cache")).toBeUndefined();
    await deps.cacheSeal("ghp_cache", seal, Date.now() + 60_000);
    expect(await deps.cachedSeal("ghp_cache")).toBe(seal);
    await deps.dropSeal("ghp_cache");
    expect(await deps.cachedSeal("ghp_cache")).toBeUndefined();
  });

  it("charges anonymous git to the IP's own git key, apart from the API's", async () => {
    const keys: string[] = [];
    const deps = gitDeps(
      env(fakeAuth([], 500, {}), {
        limit: ({ key }) => {
          keys.push(key);
          return Promise.resolve({ success: keys.length < 2 });
        },
      }),
      NO_PACKS,
    );
    expect(await deps.admitAnonymous("192.0.2.1", true)).toBe(true);
    expect(await deps.admitAnonymous("192.0.2.1", false)).toBe(false);
    expect(keys).toEqual([
      "git:" + addressKey("192.0.2.1"),
      "git:" + addressKey("192.0.2.1"),
    ]);
  });

  it("charges a credential check to the IP's verify key, which anonymous requests don't drain", async () => {
    const keys: string[] = [];
    const deps = gitDeps(
      env(fakeAuth([], 500, {}), {
        limit: ({ key }) => {
          keys.push(key);
          return Promise.resolve({ success: true });
        },
      }),
      NO_PACKS,
    );
    expect(await deps.admitVerify("192.0.2.1")).toBe(true);
    expect(keys).toEqual(["verify:" + addressKey("192.0.2.1")]);
  });
});

/** auth's fixtures for its git caller: what git sends AuthService, and what it gets back. */
const AUTH_FIXTURES = Object.values(CREDENTIAL_FIXTURES).filter(
  (f) => f.caller.kind === "service" && f.caller.iss === "git",
);

describe("auth's contract fixtures for git", () => {
  it("has some to replay", () => {
    expect(AUTH_FIXTURES.length).toBeGreaterThan(0);
  });

  for (const f of AUTH_FIXTURES)
    it(f.name, async () => {
      if (f.body === null || !("credential" in f.body))
        throw new Error("not a service verify");
      const exp = Date.now() + 60_000;
      const seal = await sealFor(exp);
      // A fixture's seal stands for one auth mints; the replay signs a real one in its place.
      const fixed: unknown = f.answer;
      const answer =
        typeof fixed === "object" && fixed !== null && "seal" in fixed
          ? { ...fixed, seal }
          : fixed;
      const seen: Seen[] = [];
      const deps = gitDeps(env(fakeAuth(seen, f.status, answer)), NO_PACKS);
      const got = await deps.verify(f.body.credential, f.body.rid);

      expect(seen).toHaveLength(1);
      expect(new URL(seen[0]?.url ?? "").pathname).toBe(f.path);
      expect(seen[0]?.body).toEqual(f.body);
      const bearer = (seen[0]?.authorization ?? "").replace(/^Bearer /, "");
      const opened = await openClaims(bearer, {
        keys: KEYS,
        self: "auth",
        now: Date.now(),
      });
      expect(opened.iss).toBe(f.caller.kind === "service" ? f.caller.iss : "");
      expect(opened.claims).toEqual({
        kind: "service",
        purpose: f.caller.kind === "service" ? f.caller.purpose : "",
        acting: { kind: "anonymous" },
      });
      expect(got).toEqual(
        f.status === 200 ? { seal, exp } : { refused: "credential" },
      );
    });
});
