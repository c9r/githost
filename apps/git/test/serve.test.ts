// git's request handling against a fake repo (answering repo's fixtures) and a fake auth: who's
// asked for credentials, what's charged to an IP, and grant-stale's one retry.
import { describe, expect, it } from "vitest";
import type { Fetcher } from "@cloudflare/workers-types";
import type {
  FetchHead,
  FetchLine,
  GitAccess,
  PacksClient,
  ReceiveHead,
  RefsRequest,
  RefsResult,
  Refused,
} from "@githost/repo/packs";
import refsReceiveV0 from "@githost/repo/fixtures/packs/refs-receive-v0.json" with { type: "json" };
import {
  basicCredential,
  type Charged,
  failedResponse,
  unverifiedKind,
  MALFORMED,
  gitRoute,
  type GitDeps,
  loggedCaller,
  MAX_DRAIN,
  MAX_PUSH_BODY,
  MAX_REPLAY,
  PUSH_TOO_LARGE,
  PUSH_TOO_LARGE_REF,
  serveGit,
  type Verified,
} from "../src/serve.ts";
import { maxSubrequests, SUBREQUEST_CEILING } from "../src/routes.ts";
import { pkt } from "../src/wire/wire.ts";
import { HttpError } from "@githost/lib/http-error";
import { AS_IT_ARRIVES } from "../src/protocol.ts";

const enc = new TextEncoder();

/** The binding git hands the packs client; the fake client never calls it. */
const NO_FETCHER: Fetcher = {
  fetch: () =>
    Promise.reject(new Error("the fake packs client calls no binding")),
  connect: () => {
    throw new Error("no sockets here");
  },
};
const OK_REFS: RefsResult = refsReceiveV0.response;
const STALE: Refused = { refused: "grant-stale", message: "grant changed" };
const PENDING: Refused = {
  refused: "grant-pending",
  message: "the grant is on its way",
  retryAfter: 2,
};

function basic(user: string, pass: string): string {
  return `Basic ${btoa(`${user}:${pass}`)}`;
}

function ndjson(lines: readonly unknown[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const l of lines) c.enqueue(enc.encode(`${JSON.stringify(l)}\n`));
      c.close();
    },
  });
}

/** A fake world: what auth says per credential, what repo answers per call, and what each was asked. */
function world(o: {
  verify?: (credential: string, n: number) => Verified;
  refs?: (claim: string, n: number) => RefsResult | Refused;
  receive?: (
    claim: string,
    head: ReceiveHead,
    pack: ReadableStream<Uint8Array> | null,
    n: number,
  ) => Promise<ReadableStream<Uint8Array>>;
  /** What a fetch answers, line by line. */
  fetch?: readonly FetchLine[];
  admit?: boolean;
  /** What the address's verify key answers a credential that isn't seal-cached. */
  admitVerify?: boolean;
  /** What the CredentialLimiter answers a seal-cached credential. */
  admitCredential?: boolean;
  /** What auth answers when a seal-cached credential is charged to its account. */
  charge?: (n: number) => Charged;
}) {
  const asked = {
    verify: [] as string[],
    ip: 0,
    starts: [] as boolean[],
    verifyIp: 0,
    credential: [] as string[],
    charged: [] as string[],
    claims: [] as string[],
    refs: [] as RefsRequest[],
    fetch: [] as FetchHead[],
    receive: [] as ReceiveHead[],
    waits: [] as number[],
  };
  const seals = new Map<string, string>();
  const packs: PacksClient = {
    async refs(a: GitAccess, req: RefsRequest) {
      asked.refs.push(req);
      return (o.refs ?? (() => OK_REFS))(a.claim, asked.refs.length);
    },
    async fetch(_a: GitAccess, head: FetchHead) {
      asked.fetch.push(head);
      return ndjson(o.fetch ?? [{ error: "not in this test" }]);
    },
    async receive(
      a: GitAccess,
      head: ReceiveHead,
      pack: ReadableStream<Uint8Array> | null,
    ) {
      asked.receive.push(head);
      return (
        o.receive ??
        (async () => ndjson([{ report: { unpack: "ok", refs: [] } }]))
      )(a.claim, head, pack, asked.receive.length);
    },
  };
  const deps: GitDeps = {
    repo: NO_FETCHER,
    packs,
    // Node has no readAtLeast: bodies come as they arrive.
    slices: AS_IT_ARRIVES,
    async verify(credential) {
      asked.verify.push(credential);
      return (
        o.verify ??
        (() => ({
          seal: `seal-${asked.verify.length}`,
          exp: Date.now() + 60_000,
        }))
      )(credential, asked.verify.length);
    },
    async claim(purpose, seal) {
      const c = `${purpose}:${seal ?? "anonymous"}`;
      asked.claims.push(c);
      return c;
    },
    async admitAnonymous(_ip, start) {
      asked.ip++;
      asked.starts.push(start);
      return o.admit ?? true;
    },
    async admitVerify() {
      asked.verifyIp++;
      return o.admitVerify ?? true;
    },
    async admitCredential(c) {
      asked.credential.push(c);
      return o.admitCredential ?? true;
    },
    async chargeSeal(_c, seal) {
      asked.charged.push(seal);
      return (o.charge ?? (() => ({ charged: true }) as const))(
        asked.charged.length,
      );
    },
    async cachedSeal(c) {
      return seals.get(c);
    },
    async cacheSeal(c, s) {
      seals.set(c, s);
    },
    async dropSeal(c) {
      seals.delete(c);
    },
    async wait(ms) {
      asked.waits.push(ms);
    },
  };
  return { deps, asked };
}

const URL_REFS =
  "https://githost.ai/acme/widgets.git/info/refs?service=git-upload-pack";
const URL_PUSH_REFS =
  "https://githost.ai/acme/widgets.git/info/refs?service=git-receive-pack";

describe("routes and credentials", () => {
  it("reads `/<owner>/<name>[.git]`, and nothing without an owner", () => {
    expect(gitRoute(new URL("https://h/acme/widgets.git/info/refs"))).toEqual({
      repo: { owner: "acme", name: "widgets" },
      rest: "info/refs",
    });
    expect(
      gitRoute(new URL("https://h/acceptance/demo.git/git-upload-pack")),
    ).toEqual({
      repo: { owner: "acceptance", name: "demo" },
      rest: "git-upload-pack",
    });
    expect(gitRoute(new URL("https://h/demo.git/git-upload-pack"))).toBeNull();
    expect(gitRoute(new URL("https://h/acme/widgets/pulls"))).toBeNull();
  });

  it("takes the Basic password, or the username alone", () => {
    const r = (h: string) =>
      new Request("https://h/", { headers: { authorization: h } });
    expect(basicCredential(r(basic("x-access-token", "ghp_abc")))).toBe(
      "ghp_abc",
    );
    expect(basicCredential(r(`Basic ${btoa("ghp_abc")}`))).toBe("ghp_abc");
    expect(basicCredential(r("Bearer ghp_abc"))).toBe("ghp_abc");
    expect(basicCredential(r("token ghp_abc"))).toBe("ghp_abc");
    expect(basicCredential(r(basic("", "")))).toBeNull();
    for (const bad of ["Bearer ", "Digest x", "Basic !!!", "ghp_abc"])
      expect(basicCredential(r(bad)), bad).toBe(MALFORMED);
  });
});

describe("who's asked for credentials", () => {
  it("takes no cookie: a clone with only the page cookie (docs/api/runners.md) is a stranger's", async () => {
    const { deps, asked } = world({
      refs: () => ({ refused: "auth", message: "authentication required" }),
    });
    const res = await serveGit(
      new Request(URL_REFS, {
        headers: {
          cookie:
            "__Host-githost_session=ghw_" + "w".repeat(43) + ".1.1099511628801",
        },
      }),
      deps,
      "r",
    );
    expect(res.status).toBe(401);
    expect(asked.claims).toEqual(["fetch:anonymous"]);
  });

  it("a signed-out clone of a repository repo refuses for auth gets git's challenge", async () => {
    const { deps, asked } = world({
      refs: () => ({ refused: "auth", message: "authentication required" }),
    });
    const res = await serveGit(new Request(URL_REFS), deps, "r");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(
      /^Basic realm="githost"/,
    );
    expect(asked.claims).toEqual(["fetch:anonymous"]);
  });

  it("a CI job's or dispatch's seal goes to repo as what git acts on, unverified here; any other seal is challenged", async () => {
    const seal = (kind: string) =>
      "v2." +
      btoa(JSON.stringify({ iss: "repo", sub: { kind }, aud: ["repo"] }))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "") +
      ".c2ln";
    const job = seal("job");
    const ok = world({});
    const res = await serveGit(
      new Request(URL_REFS, {
        headers: { authorization: basic("x-access-token", job) },
      }),
      ok.deps,
      "r",
    );
    expect(res.status).toBe(200);
    expect(ok.asked.verify).toEqual([]);
    expect(ok.asked.credential).toEqual([job]);
    expect(ok.asked.claims).toEqual([`fetch:${job}`]);
    // The runner's checkout of its dispatch's commit, on the dispatch's seal as a bearer.
    const dispatch = seal("dispatch");
    const runner = world({});
    const checkout = await serveGit(
      new Request(URL_REFS, {
        headers: { authorization: `Bearer ${dispatch}` },
      }),
      runner.deps,
      "r",
    );
    expect(checkout.status).toBe(200);
    expect(runner.asked.verify).toEqual([]);
    expect(runner.asked.claims).toEqual([`fetch:${dispatch}`]);
    const other = world({});
    const refused = await serveGit(
      new Request(URL_REFS, {
        headers: { authorization: `Bearer ${seal("user")}` },
      }),
      other.deps,
      "r",
    );
    expect(refused.status).toBe(401);
    expect(other.asked.verify).toEqual([]);
    expect(other.asked.claims).toEqual([]);
    expect(unverifiedKind("v2.!!!.x")).toBeNull();
  });

  it("a signed-out push is challenged before repo is asked, and spends no limiter", async () => {
    // git probes anonymously and sends its credential after the 401: the probe does no work.
    const shed = world({ admit: false });
    for (const req of [
      new Request(URL_PUSH_REFS),
      new Request(URL_PUSH_REFS.replace(/info\/refs.*$/, "git-receive-pack"), {
        method: "POST",
        body: "0000",
      }),
    ]) {
      const res = await serveGit(req, shed.deps, "r");
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).not.toBeNull();
    }
    expect(shed.asked.ip).toBe(0);
    expect(shed.asked.verifyIp).toBe(0);
    expect(shed.asked.refs).toEqual([]);
  });

  it("not-found is 404 to a signed-in caller, and forbidden is 403 with repo's words", async () => {
    const nf = world({ refs: () => ({ refused: "not-found", message: "no" }) });
    const res = await serveGit(
      new Request(URL_REFS, {
        headers: { authorization: basic("u", "ghp_x") },
      }),
      nf.deps,
      "r",
    );
    expect(res.status).toBe(404);
    const fb = world({
      refs: () => ({
        refused: "forbidden",
        message: "forbidden: read-only access",
      }),
    });
    const res2 = await serveGit(
      new Request(URL_PUSH_REFS, {
        headers: { authorization: basic("u", "ghp_x") },
      }),
      fb.deps,
      "r",
    );
    expect(res2.status).toBe(403);
    expect(await res2.text()).toBe("forbidden: read-only access\n");
  });

  it("names who made a request for its log line, from the seal auth gave, never the credential", async () => {
    const sub = { kind: "agent", id: 1025, login: "mona/scout", owner: 101 };
    const payload = btoa(JSON.stringify({ sub }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const { deps } = world({
      verify: () => ({ seal: "h." + payload + ".s", exp: Date.now() + 60_000 }),
    });
    const req = new Request(URL_REFS, {
      headers: { authorization: basic("u", "ghp_x") },
    });
    await serveGit(req, deps, "r");
    expect(loggedCaller(req)).toEqual({
      caller: "agent",
      id: 1025,
      login: "mona/scout",
      owner: 101,
    });
    const anonymous = new Request(URL_REFS);
    await serveGit(anonymous, deps, "r");
    expect(loggedCaller(anonymous)).toMatchObject({
      caller: "anonymous",
      login: null,
    });
  });

  it("serves the advertisement on the seal auth gave", async () => {
    const { deps, asked } = world({});
    const res = await serveGit(
      new Request(URL_PUSH_REFS, {
        headers: { authorization: basic("u", "ghp_x") },
      }),
      deps,
      "r",
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "application/x-git-receive-pack-advertisement",
    );
    expect(asked.claims).toEqual(["push:seal-1"]);
  });
});

describe("a token of an agent that ended", () => {
  it("is challenged as a wrong one is, in text git prints, saying so", async () => {
    const message = "This agent was revoked at 2026-12-15T22:40:04Z";
    const { deps } = world({ verify: () => ({ refused: "ended", message }) });
    const res = await serveGit(
      new Request(URL_REFS, { headers: { authorization: basic("u", "gone") } }),
      deps,
      "r",
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Basic");
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe(message + "\n");
  });
});

describe("shedding (platform-lead: only a credential that verifies earns its own bucket)", () => {
  it("a fresh random password per request is charged to the IP's verify key every time, and shed there", async () => {
    const { deps, asked } = world({
      verify: () => ({ refused: "credential" }),
    });
    for (let i = 0; i < 3; i++) {
      const res = await serveGit(
        new Request(URL_REFS, {
          headers: { authorization: basic("u", `random-${i}`) },
        }),
        deps,
        "r",
      );
      expect(res.status).toBe(401);
    }
    expect(asked.verifyIp).toBe(3);
    expect(asked.ip).toBe(0);
    const shed = world({ admitVerify: false });
    const res = await serveGit(
      new Request(URL_REFS, {
        headers: { authorization: basic("u", "random") },
      }),
      shed.deps,
      "r",
    );
    expect(res.status).toBe(429);
    expect(shed.asked.verify).toEqual([]);
  });

  it("an address whose anonymous probes are shed still verifies a credential (git probes first)", async () => {
    const { deps, asked } = world({ admit: false });
    const res = await serveGit(
      new Request(URL_REFS, { headers: { authorization: basic("u", "t") } }),
      deps,
      "r",
    );
    expect(res.status).toBe(200);
    expect(asked.verify).toEqual(["t"]);
    expect(asked.ip).toBe(0);
  });

  it("anonymous git past its own limit is 429 with Retry-After, in words git prints, and repo isn't asked", async () => {
    const shed = world({ admit: false });
    const res = await serveGit(new Request(URL_REFS), shed.deps, "r");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(res.headers.get("www-authenticate")).toBeNull();
    // The GET that begins a conversation, whose body git prints ("remote: …").
    expect(await res.text()).toMatch(
      /^This host begins at most 300 anonymous git clones, fetches or ls-remotes in 10 s from one address\. Try again in 10 s, or sign in\./,
    );
    // A POST is charged to the other bucket, and says so in its own words.
    const post = await serveGit(
      new Request(URL_REFS.replace(/info\/refs.*$/, "git-upload-pack"), {
        method: "POST",
        body: "0000",
      }),
      shed.deps,
      "r",
    );
    // Its GET was let through, so it's refused in git's words, which git prints as "remote error:".
    expect(post.status).toBe(200);
    expect(post.headers.get("retry-after")).toBe("10");
    expect(await post.text()).toMatch(
      /^[0-9a-f]{4}ERR This host serves at most 900 anonymous git requests in 10 s from one address\. Try again in 10 s\.\n$/,
    );
    expect(shed.asked.starts).toEqual([true, false]);
    expect(shed.asked.verify).toEqual([]);
    expect(shed.asked.claims).toEqual([]);
  });

  it("a fetch says which way it was served: the stored packs streamed, or the engine", async () => {
    const want = "want " + "a".repeat(40);
    const ask = async (fetch: readonly FetchLine[] | undefined) => {
      const { deps } = world(fetch === undefined ? {} : { fetch });
      const res = await serveGit(
        new Request(URL_REFS.replace(/info\/refs.*$/, "git-upload-pack"), {
          method: "POST",
          headers: { authorization: basic("u", "ghp_x") },
          body: `${new TextDecoder().decode(pkt(want + " ofs-delta\n"))}0000${new TextDecoder().decode(pkt("done\n"))}`,
        }),
        deps,
        "r",
      );
      await res.arrayBuffer();
      return [res.status, res.headers.get("x-githost-path")];
    };
    const stream = {
      acks: [],
      ready: true,
      shallowInfo: { shallow: [], unshallow: [] },
    };
    expect(await ask([{ stream }, { pack: true }])).toEqual([200, "stream"]);
    expect(
      await ask([{ engine: { bytes: 0, sideband: 0 } }, { pack: true }]),
    ).toEqual([200, "engine"]);
    // An error is neither.
    expect(await ask(undefined)).toEqual([200, null]);
  });

  it("a credential that verified isn't charged to the IP again, nor verified again", async () => {
    const { deps, asked } = world({});
    for (let i = 0; i < 3; i++)
      await serveGit(
        new Request(URL_REFS, {
          headers: { authorization: basic("u", "ghp_x") },
        }),
        deps,
        "r",
      );
    expect(asked.verify).toEqual(["ghp_x"]);
    expect(asked.ip).toBe(0);
    expect(asked.verifyIp).toBe(1);
    // Once verified, it's charged to its own bucket instead, each time.
    expect(asked.credential).toEqual(["ghp_x", "ghp_x"]);
    // And to its account, on the seal it was cached under (A-615).
    expect(asked.charged).toEqual(["seal-1", "seal-1"]);
  });

  it("a cached credential its account refuses for rate is shed with the account's retry-after", async () => {
    const { deps, asked } = world({
      charge: (n) =>
        n === 1 ? { charged: true } : { refused: "rate", retryAfter: 42 },
    });
    const call = () =>
      serveGit(
        new Request(URL_REFS, {
          headers: { authorization: basic("u", "ghp_x") },
        }),
        deps,
        "r",
      );
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(200);
    const shed = await call();
    expect(shed.status).toBe(429);
    expect(shed.headers.get("retry-after")).toBe("42");
    expect(asked.refs).toHaveLength(2);
  });

  it("a refusal at the charge that isn't for the credential or the rate keeps its status: a stopped agent's push says why, never a 500", async () => {
    const why =
      "mona stopped you at 2026-12-16T05:20:00Z. You can read, and save your work to a new branch under ended/helper/";
    const { deps, asked } = world({
      // The first request verifies; the second is served on the cached seal, charged at auth.
      charge: () => {
        throw new HttpError({
          status: 403,
          type: "agent-stopped",
          message: why,
        });
      },
    });
    expect(
      (
        await serveGit(
          new Request(URL_PUSH_REFS, {
            headers: { authorization: basic("u", "ghp_x") },
          }),
          deps,
          "r",
        )
      ).status,
    ).toBe(200);
    // The Worker's handler (index.ts) answers what serveGit throws with failedResponse.
    const answered = await serveGit(
      new Request(URL_PUSH_REFS, {
        headers: { authorization: basic("u", "ghp_x") },
      }),
      deps,
      "r",
    ).catch(failedResponse);
    expect(answered.status).toBe(403);
    expect(await answered.text()).toBe(why + "\n");
    expect(asked.refs).toHaveLength(1);
  });

  it("a cached credential that no longer stands is dropped and challenged, then verified afresh", async () => {
    const { deps, asked } = world({
      charge: (n) => (n === 1 ? { refused: "credential" } : { charged: true }),
    });
    const call = () =>
      serveGit(
        new Request(URL_REFS, {
          headers: { authorization: basic("u", "ghp_x") },
        }),
        deps,
        "r",
      );
    expect((await call()).status).toBe(200);
    const refused = await call();
    expect(refused.status).toBe(401);
    expect(asked.refs).toHaveLength(1);
    // The seal was dropped: the next call verifies again rather than trusting the cache.
    expect((await call()).status).toBe(200);
    expect(asked.verify).toEqual(["ghp_x", "ghp_x"]);
  });

  it("a cached seal older than its agent's grant is verified afresh, and the request goes on", async () => {
    const { deps, asked } = world({
      charge: () => ({ refused: "grant-stale" }),
    });
    const call = () =>
      serveGit(
        new Request(URL_REFS, {
          headers: { authorization: basic("u", "gha_agent") },
        }),
        deps,
        "r",
      );
    expect((await call()).status).toBe(200);
    // Never a challenge: git would tell its helper to forget a token that still stands.
    expect((await call()).status).toBe(200);
    expect(asked.verify).toEqual(["gha_agent", "gha_agent"]);
    expect(asked.claims).toEqual(["fetch:seal-1", "fetch:seal-2"]);
    // It verified within the minute: its address isn't charged for it again.
    expect(asked.verifyIp).toBe(1);
  });

  it("a revoked token whose seal is stale is still challenged, and repo isn't asked", async () => {
    const { deps, asked } = world({
      charge: () => ({ refused: "grant-stale" }),
      verify: (_c, n) =>
        n === 1
          ? { seal: "seal-1", exp: Date.now() + 60_000 }
          : { refused: "credential" },
    });
    const call = () =>
      serveGit(
        new Request(URL_REFS, {
          headers: { authorization: basic("u", "gha_agent") },
        }),
        deps,
        "r",
      );
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(401);
    expect(asked.refs).toHaveLength(1);
  });

  it("a fetch refused for rate after its GET was let through says why in git's own words", async () => {
    const { deps, asked } = world({
      charge: (n) =>
        n === 1 ? { charged: true } : { refused: "rate", retryAfter: 42 },
    });
    const auth = { authorization: basic("u", "ghp_x") };
    expect(
      (await serveGit(new Request(URL_REFS, { headers: auth }), deps, "r"))
        .status,
    ).toBe(200);
    await serveGit(new Request(URL_REFS, { headers: auth }), deps, "r");
    const post = await serveGit(
      new Request(URL_REFS.replace(/info\/refs.*$/, "git-upload-pack"), {
        method: "POST",
        headers: auth,
        body: "0000",
      }),
      deps,
      "r",
    );
    expect(post.status).toBe(200);
    expect(post.headers.get("content-type")).toBe(
      "application/x-git-upload-pack-result",
    );
    expect(post.headers.get("retry-after")).toBe("42");
    expect(await post.text()).toBe(
      new TextDecoder().decode(
        pkt(
          "ERR This account's rate limit (or its owner's) is spent. Try again in 42 s.\n",
        ),
      ),
    );
    // The first verified; the second was charged; the POST was refused and never reached repo.
    expect(asked.refs).toHaveLength(2);
    expect(asked.fetch).toEqual([]);
  });

  it("a push refused for rate after its GET was let through hears why in its report-status, once it's sent", async () => {
    const { deps, asked } = world({ admitCredential: false });
    const auth = { authorization: basic("u", "ghp_x") };
    expect(
      (await serveGit(new Request(URL_PUSH_REFS, { headers: auth }), deps, "r"))
        .status,
    ).toBe(200);
    const push = (caps: string) =>
      serveGit(
        new Request(
          URL_PUSH_REFS.replace(/info\/refs.*$/, "git-receive-pack"),
          {
            method: "POST",
            headers: auth,
            body:
              new TextDecoder().decode(
                pkt(
                  `${"a".repeat(40)} ${"0".repeat(40)} refs/heads/gone\0${caps}\n`,
                ),
              ) + "0000",
          },
        ),
        deps,
        "r",
      );
    const reported = await push("report-status");
    expect(reported.status).toBe(200);
    expect(reported.headers.get("retry-after")).toBe("10");
    const said = await reported.text();
    expect(said).toContain(
      "unpack This credential has made too many git requests in the last 10 s. Try again in 10 s.\n",
    );
    expect(said).toContain("ng refs/heads/gone rate limited\n");
    // Without report-status git has nowhere to print it: the 429, with Retry-After.
    const bare = await push("ofs-delta");
    expect(bare.status).toBe(429);
    expect(bare.headers.get("retry-after")).toBe("10");
    expect(asked.receive).toEqual([]);
  });

  it("a verified credential over its own bucket is shed, and repo isn't asked", async () => {
    const { deps, asked } = world({ admitCredential: false });
    const call = () =>
      serveGit(
        new Request(URL_REFS, {
          headers: { authorization: basic("u", "ghp_x") },
        }),
        deps,
        "r",
      );
    expect((await call()).status).toBe(200);
    const shed = await call();
    expect(shed.status).toBe(429);
    expect(shed.headers.get("retry-after")).toBe("10");
    expect(asked.refs).toHaveLength(1);
  });
});

describe("grant-stale: one retry with a fresh seal, never more", () => {
  const req = () =>
    new Request(URL_REFS, {
      headers: { authorization: basic("u", "gha_agent") },
    });

  it("retries once and serves", async () => {
    const { deps, asked } = world({
      refs: (_c, n) => (n === 1 ? STALE : OK_REFS),
    });
    const res = await serveGit(req(), deps, "r");
    expect(res.status).toBe(200);
    expect(asked.verify).toEqual(["gha_agent", "gha_agent"]);
    expect(asked.claims).toEqual(["fetch:seal-1", "fetch:seal-2"]);
  });

  it("a second grant-stale is a challenge, with no third call", async () => {
    const { deps, asked } = world({ refs: () => STALE });
    const res = await serveGit(req(), deps, "r");
    expect(res.status).toBe(401);
    expect(asked.refs).toHaveLength(2);
  });

  /** repo's 401 for a seal whose key a deploy has since dropped. */
  const badSeal = () =>
    new HttpError({
      status: 401,
      type: "claims-invalid",
      message: "The seal's signature doesn't verify",
    });

  it("a cached seal repo refuses in itself is dropped, verified afresh once, and serves", async () => {
    const { deps, asked } = world({
      refs: (c, n) => {
        // The first request's seal works; the next, cached, is refused once.
        if (n === 2 && c === "fetch:seal-1") throw badSeal();
        return OK_REFS;
      },
    });
    expect((await serveGit(req(), deps, "r")).status).toBe(200);
    const res = await serveGit(req(), deps, "r");
    expect(res.status).toBe(200);
    expect(asked.charged).toEqual(["seal-1"]);
    expect(asked.verify).toEqual(["gha_agent", "gha_agent"]);
    expect(asked.claims).toEqual([
      "fetch:seal-1",
      "fetch:seal-1",
      "fetch:seal-2",
    ]);
    // The fresh seal is the one cached from here.
    expect(await deps.cachedSeal("gha_agent")).toBe("seal-2");
  });

  it("a seal auth just made that repo refuses isn't verified again: git hears repo's words", async () => {
    const { deps, asked } = world({
      refs: () => {
        throw badSeal();
      },
    });
    // Thrown to index.ts, whose failedResponse makes it git's challenge with repo's words.
    const thrown = await serveGit(req(), deps, "r").catch((e: unknown) => e);
    const res = failedResponse(thrown);
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("The seal's signature doesn't verify\n");
    expect(asked.verify).toEqual(["gha_agent"]);
    expect(asked.refs).toHaveLength(1);
  });

  it("a fresh seal refused too after the one retry is a challenge, with no third call", async () => {
    const { deps, asked } = world({
      refs: (_c, n) => {
        if (n === 1) return OK_REFS;
        throw badSeal();
      },
    });
    await serveGit(req(), deps, "r");
    const thrown = await serveGit(req(), deps, "r").catch((e: unknown) => e);
    expect(failedResponse(thrown).status).toBe(401);
    expect(asked.verify).toHaveLength(2);
    expect(asked.refs).toHaveLength(3);
  });

  it("grant-pending waits out Retry-After and asks again with the same seal, without verifying", async () => {
    const { deps, asked } = world({
      refs: (_c, n) => (n === 1 ? PENDING : OK_REFS),
    });
    const res = await serveGit(req(), deps, "r");
    expect(res.status).toBe(200);
    expect(asked.waits).toEqual([2000]);
    expect(asked.verify).toEqual(["gha_agent"]);
    expect(asked.claims).toEqual(["fetch:seal-1", "fetch:seal-1"]);
  });

  it("grant-pending that doesn't clear is the client's 503 with Retry-After, after the bound", async () => {
    const { deps, asked } = world({
      refs: () => ({ ...PENDING, retryAfter: 30 }),
    });
    const res = await serveGit(req(), deps, "r");
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(asked.refs).toHaveLength(3);
    // Capped: git waits 2 s at most, whatever repo asks.
    expect(asked.waits).toEqual([2000, 2000]);
  });

  it("the worst case, a cached seal stale at auth, then at repo, then pending, is the route table's bound, within the ceiling", async () => {
    const { deps, asked } = world({
      charge: () => ({ refused: "grant-stale" }),
      refs: (_c, n) => (n === 1 ? OK_REFS : n === 2 ? STALE : PENDING),
    });
    const made = () =>
      asked.verifyIp +
      asked.credential.length +
      asked.charged.length +
      asked.verify.length +
      asked.refs.length +
      asked.fetch.length +
      asked.receive.length;
    await serveGit(req(), deps, "r");
    const before = made();
    await serveGit(req(), deps, "r");
    expect(made() - before).toBe(maxSubrequests());
    expect(maxSubrequests()).toBeLessThanOrEqual(SUBREQUEST_CEILING / 2);
  });

  it("a stopped agent: auth refuses the fresh seal, a challenge, and repo isn't asked again", async () => {
    const { deps, asked } = world({
      refs: () => STALE,
      verify: (_c, n) =>
        n === 1
          ? { seal: "seal-1", exp: Date.now() + 60_000 }
          : { refused: "credential" },
    });
    const res = await serveGit(req(), deps, "r");
    expect(res.status).toBe(401);
    expect(asked.refs).toHaveLength(1);
  });

  const old = "1".repeat(40);
  const neu = "2".repeat(40);
  function pushRequest(pack: Uint8Array): Request {
    return new Request("https://githost.ai/acme/widgets.git/git-receive-pack", {
      method: "POST",
      headers: { authorization: basic("u", "gha_agent") },
      body: new Uint8Array([
        ...pkt(`${old} ${neu} refs/heads/main\0report-status side-band-64k\n`),
        ...enc.encode("0000"),
        ...pack,
      ]),
    });
  }

  /** repo reads `n` bytes of the pack, then answers grant-stale the first time; the second, it reads it all. */
  function staleAfter(n: number, got: Uint8Array[], first: Refused = STALE) {
    return async (
      _c: string,
      _h: ReceiveHead,
      pack: ReadableStream<Uint8Array> | null,
      call: number,
    ) => {
      if (pack === null) throw new Error("a push with a pack");
      const reader = pack.getReader();
      const chunks: Uint8Array[] = [];
      let read = 0;
      for (;;) {
        if (call === 1 && read >= n) break;
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        read += value.length;
      }
      const bytes = new Uint8Array(read);
      chunks.reduce((at, c) => (bytes.set(c, at), at + c.length), 0);
      if (call === 1) return ndjson([first]);
      got.push(bytes);
      return ndjson([
        {
          report: {
            unpack: "ok",
            refs: [{ ref: "refs/heads/main", ok: true }],
          },
        },
      ]);
    };
  }

  it("a push refused before repo read past the replay bound is sent again, whole", async () => {
    const pack = enc.encode("PACK" + "x".repeat(5000));
    const got: Uint8Array[] = [];
    const { deps, asked } = world({ receive: staleAfter(100, got) });
    const res = await serveGit(pushRequest(pack), deps, "r");
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    expect(asked.receive).toHaveLength(2);
    expect(got[0]).toEqual(pack);
  });

  it("a push answered grant-pending is sent again whole after the wait, on the same seal", async () => {
    const pack = enc.encode("PACK" + "y".repeat(5000));
    const got: Uint8Array[] = [];
    const { deps, asked } = world({
      receive: staleAfter(100, got, PENDING),
    });
    const res = await serveGit(pushRequest(pack), deps, "r");
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    expect(asked.receive).toHaveLength(2);
    expect(asked.waits).toEqual([2000]);
    expect(asked.verify).toHaveLength(1);
    expect(got[0]).toEqual(pack);
  });

  it("a push refused after repo read past the bound is challenged, not resent", async () => {
    const pack = new Uint8Array(MAX_REPLAY + 200_000).fill(0x61);
    const { deps, asked } = world({
      receive: staleAfter(MAX_REPLAY + 100_000, []),
    });
    const res = await serveGit(pushRequest(pack), deps, "r");
    expect(res.status).toBe(401);
    expect(asked.receive).toHaveLength(1);
  });
});

describe("a push refused or failed once git has sent it: told in its report, since git prints nothing of a POST's body", () => {
  const old = "1".repeat(40);
  const neu = "2".repeat(40);
  const push = (caps: string) =>
    new Request("https://githost.ai/acme/widgets.git/git-receive-pack", {
      method: "POST",
      headers: { authorization: basic("u", "ghp_x") },
      body: new Uint8Array([
        ...pkt(`${old} ${neu} refs/heads/main\0${caps}\n`),
        ...enc.encode("0000"),
        ...enc.encode("PACK" + "z".repeat(3000)),
      ]),
    });
  const REPORTS = "report-status side-band-64k";

  it("a push over its owner's rate: unpack and each ref say so, with when to push again", async () => {
    const { deps, asked } = world({
      charge: () => ({ refused: "rate", retryAfter: 42 }),
    });
    // The first verifies and caches the seal; the second is charged on it, and refused.
    await (await serveGit(push(REPORTS), deps, "r")).arrayBuffer();
    const res = await serveGit(push(REPORTS), deps, "r");
    expect(res.status).toBe(200);
    const said = await res.text();
    expect(said).toContain(
      "unpack This account's rate limit (or its owner's) is spent. Try again in 42 s.\n",
    );
    expect(said).toContain("ng refs/heads/main rate limited\n");
    expect(asked.receive).toHaveLength(1);
  });

  it("a stopped agent's push says why in its report; one without report-status keeps the status", async () => {
    const why = "mona stopped you";
    const stopped = () =>
      world({
        charge: () => {
          throw new HttpError({
            status: 403,
            type: "agent-stopped",
            message: why,
          });
        },
      });
    const told = stopped();
    await (await serveGit(push(REPORTS), told.deps, "r")).arrayBuffer();
    const res = await serveGit(push(REPORTS), told.deps, "r");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(`ng refs/heads/main githost: ${why}\n`);
    const bare = stopped();
    await (await serveGit(push(REPORTS), bare.deps, "r")).arrayBuffer();
    const plain = await serveGit(push("side-band-64k"), bare.deps, "r");
    expect(plain.status).toBe(403);
    expect(await plain.text()).toBe(why + "\n");
  });

  it("a receive that fails: a 503 says to push again; a 500 says to fetch and see whether it arrived", async () => {
    const failing = (status: number, message: string) =>
      world({
        receive: async (_c, _h, pack) => {
          await pack?.cancel();
          throw new HttpError({ status, type: "x", message, retryAfter: 5 });
        },
      });
    const busy = await serveGit(
      push(REPORTS),
      failing(503, "a deploy is changing over").deps,
      "r",
    );
    expect(busy.status).toBe(200);
    expect(await busy.text()).toContain(
      "unpack githost: a deploy is changing over; push again in 5 s\n",
    );
    const broke = await serveGit(push(REPORTS), failing(500, "boom").deps, "r");
    expect(broke.status).toBe(200);
    expect(await broke.text()).toContain(
      "unpack githost couldn't finish the push (internal error); fetch to see whether it arrived, then push again\n",
    );
  });

  it("a challenge stays one: git answers it with credentials", async () => {
    const { deps } = world({
      charge: () => ({ refused: "credential" }),
    });
    await (await serveGit(push(REPORTS), deps, "r")).arrayBuffer();
    expect((await serveGit(push(REPORTS), deps, "r")).status).toBe(401);
  });
});

describe("a push over the request cap", () => {
  const old = "1".repeat(40);
  const neu = "2".repeat(40);
  const head = new Uint8Array([
    ...pkt(`${old} ${neu} refs/heads/main\0report-status side-band-64k\n`),
    ...enc.encode("0000"),
  ]);

  /** The command list, then `n` pack bytes in 1 MB chunks made as they're read. */
  function chunkedPush(n: number): ReadableStream<Uint8Array> {
    let left = n;
    let sentHead = false;
    return new ReadableStream<Uint8Array>(
      {
        pull(c) {
          if (!sentHead) {
            sentHead = true;
            return c.enqueue(head);
          }
          if (left <= 0) return c.close();
          const k = Math.min(left, 1 << 20);
          left -= k;
          c.enqueue(new Uint8Array(k));
        },
      },
      { highWaterMark: 0 },
    );
  }

  /** A request whose body streams (Node needs `duplex: "half"` for one; workerd doesn't type it). */
  function streamed(url: string, init: RequestInit): Request {
    return new Request(url, Object.assign({ duplex: "half" }, init));
  }

  /** repo reads the whole pack, as the engine does, then reports. */
  async function readsAll(
    _c: string,
    _h: ReceiveHead,
    pack: ReadableStream<Uint8Array> | null,
  ) {
    await pack?.pipeTo(new WritableStream());
    return ndjson([{ report: { unpack: "ok", refs: [] } }]);
  }

  it("refused before its pack is read: the rest is taken first, so git hears why", async () => {
    const words = "acme's storage is full";
    const { deps } = world({
      receive: async () => ndjson([{ report: { unpack: words, refs: [] } }]),
    });
    let sent = false;
    const body = chunkedPush(20_000_000).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        flush() {
          sent = true;
        },
      }),
    );
    const res = await serveGit(
      streamed("https://githost.ai/acme/widgets.git/git-receive-pack", {
        method: "POST",
        headers: { authorization: basic("u", "gha_agent") },
        body,
      }),
      deps,
      "r",
    );
    expect(sent).toBe(true);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(words);
  });

  /** `body`, saying once it has all been read. */
  function watched(body: ReadableStream<Uint8Array>): {
    body: ReadableStream<Uint8Array>;
    read: () => boolean;
  } {
    let read = false;
    return {
      body: body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          flush() {
            read = true;
          },
        }),
      ),
      read: () => read,
    };
  }

  /** git's report for a push refused for its size: the reason, and each ref rejected. */
  function expectRefusedForSize(text: string): void {
    expect(text).toContain(`unpack ${PUSH_TOO_LARGE}\n`);
    expect(text).toContain(`ng refs/heads/main ${PUSH_TOO_LARGE_REF}\n`);
  }

  it("declaring its length: refused in report-status once the rest is read, nothing sent to repo", async () => {
    const { deps, asked } = world({ receive: readsAll });
    const sent = watched(chunkedPush(1 << 20));
    const res = await serveGit(
      streamed("https://githost.ai/acme/widgets.git/git-receive-pack", {
        method: "POST",
        headers: {
          authorization: basic("u", "gha_agent"),
          "content-length": String(MAX_PUSH_BODY + 1),
        },
        body: sent.body,
      }),
      deps,
      "r",
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "application/x-git-receive-pack-result",
    );
    expectRefusedForSize(await res.text());
    expect(sent.read()).toBe(true);
    expect(asked.receive).toEqual([]);
  });

  it("chunked: refused in report-status once the count passes the cap and the rest is read", async () => {
    const { deps } = world({ receive: readsAll });
    const sent = watched(chunkedPush(MAX_PUSH_BODY + (1 << 20)));
    const res = await serveGit(
      streamed("https://githost.ai/acme/widgets.git/git-receive-pack", {
        method: "POST",
        headers: { authorization: basic("u", "gha_agent") },
        body: sent.body,
      }),
      deps,
      "r",
    );
    expect(res.status).toBe(200);
    expectRefusedForSize(await res.text());
    expect(sent.read()).toBe(true);
  });

  it("a body that never ends: read up to MAX_DRAIN, then cut off", async () => {
    const { deps } = world({ receive: readsAll });
    let given = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          if (given === 0) c.enqueue(head);
          else c.enqueue(new Uint8Array(1 << 20));
          given += 1;
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const res = await serveGit(
      streamed("https://githost.ai/acme/widgets.git/git-receive-pack", {
        method: "POST",
        headers: { authorization: basic("u", "gha_agent") },
        body: endless,
      }),
      deps,
      "r",
    );
    expect(cancelled).toBe(true);
    expect(given).toBeLessThan(MAX_DRAIN / (1 << 20) + 3);
    expect(res.status).toBe(200);
    expectRefusedForSize(await res.text());
  });

  it("without report-status to say it in: a plain 413 with the reason", async () => {
    const { deps, asked } = world({ receive: readsAll });
    const plain = new Uint8Array([
      ...pkt(`${old} ${neu} refs/heads/main\0side-band-64k\n`),
      ...enc.encode("0000"),
    ]);
    const res = await serveGit(
      streamed("https://githost.ai/acme/widgets.git/git-receive-pack", {
        method: "POST",
        headers: {
          authorization: basic("u", "gha_agent"),
          "content-length": String(MAX_PUSH_BODY + 1),
        },
        body: new Blob([plain]).stream(),
      }),
      deps,
      "r",
    );
    expect(res.status).toBe(413);
    expect(await res.text()).toBe(`push refused: ${PUSH_TOO_LARGE}.\n`);
    expect(asked.receive).toEqual([]);
  });

  it("chunked, at the cap: not refused for its size", async () => {
    const { deps } = world({ receive: readsAll });
    const res = await serveGit(
      streamed("https://githost.ai/acme/widgets.git/git-receive-pack", {
        method: "POST",
        headers: { authorization: basic("u", "gha_agent") },
        body: chunkedPush(MAX_PUSH_BODY - head.byteLength),
      }),
      deps,
      "r",
    );
    expect(res.status).toBe(200);
    await res.arrayBuffer();
  });
});

describe("failedResponse", () => {
  it("keeps a changeover's 503 and its Retry-After, and makes anything else a 500", async () => {
    const changeover = failedResponse(
      new HttpError({
        status: 503,
        type: "claims-version",
        message: "The seal's version isn't 2; retry shortly",
        retryAfter: 5,
      }),
    );
    expect(changeover.status).toBe(503);
    expect(changeover.headers.get("retry-after")).toBe("5");
    expect(await changeover.text()).toContain("retry shortly");
    const unnamed = failedResponse(
      new HttpError({ status: 503, message: "busy" }),
    );
    expect(unnamed.headers.get("retry-after")).toBe("5");
    for (const e of [
      new Error("boom"),
      new HttpError({ status: 500, message: "x" }),
    ]) {
      const res = failedResponse(e);
      expect(res.status).toBe(500);
      expect(res.headers.get("retry-after")).toBeNull();
    }
  });

  it("answers a busy repository 503 with Retry-After: a hop that failed, an overloaded object", async () => {
    for (const status of [502, 504]) {
      const res = failedResponse(new HttpError({ status, message: "hop" }));
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("5");
      expect(await res.text()).toBe(
        "githost is busy with this repository just now. Try again shortly.\n",
      );
    }
    const told = failedResponse(
      new HttpError({ status: 504, message: "hop", retryAfter: 12 }),
    );
    expect(told.headers.get("retry-after")).toBe("12");
    for (const mark of [{ overloaded: true }, { retryable: true }]) {
      const res = failedResponse(Object.assign(new Error("object"), mark));
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("5");
    }
    const unmarked = failedResponse(
      Object.assign(new Error("object"), { retryable: false }),
    );
    expect(unmarked.status).toBe(500);
  });

  it("keeps a refusal's own status and reason, never a 500", async () => {
    const stopped = failedResponse(
      new HttpError({
        status: 403,
        type: "agent-stopped",
        message:
          "mona stopped you at 2026-12-16T05:20:00Z. You can read, and save your work to a new branch under ended/helper/",
      }),
    );
    expect(stopped.status).toBe(403);
    expect(await stopped.text()).toContain("mona stopped you");
    const ended = failedResponse(
      new HttpError({ status: 401, message: "Bad credentials" }),
    );
    expect(ended.status).toBe(401);
    expect(ended.headers.get("www-authenticate")).toContain("Basic");
    expect(await ended.text()).toBe("Bad credentials\n");
    const limited = failedResponse(
      new HttpError({ status: 429, message: "slow down", retryAfter: 7 }),
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("7");
    const unnamed = failedResponse(
      new HttpError({ status: 429, message: "slow down" }),
    );
    expect(unnamed.headers.get("retry-after")).toBe("60");
    for (const status of [400, 404, 409, 413, 422]) {
      const res = failedResponse(new HttpError({ status, message: "why" }));
      expect(res.status).toBe(status);
      expect(await res.text()).toBe("why\n");
    }
  });
});
