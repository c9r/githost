#!/usr/bin/env node
// Sign-in end to end (docs/selfhost/signin.md), against the real host and a local identity provider that
// speaks real OIDC and GitHub's OAuth (tests/signin/mock-idp.ts):
//   - in a real browser ($PROGRAM_BROWSER; skipped without one): the first administrator claims
//     the instance through the claim link, chooses a username and sets the join policy; a person
//     is refused; ada links GitHub; every page on the way is axe-clean;
//   - over HTTP, the edge cases: bad and missing state, a replayed code, a wrong nonce, an expired
//     or forged ID token, unverified email, a disallowed domain, invite only, a second claim, a
//     cross-site start, linking someone else's identity, unlinking the last method, and that
//     tokens (agents', and people's fallback) still work.
//   node tests/signin/run.ts --serve      (starts serve:system on PORT or a free port)
//
// On the system the acceptance token opens only /acceptance/*: the first administrator (ada)
// claims the instance, and her own token (minted from her session) is the API's administrator.
// People an administrator makes have no token until they sign in, so a person who needs one signs
// in once by a sign-in link through a key identity of their own (`<name>-key`, Acme SSO).
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createWriteStream, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import type * as Playwright from "playwright-core";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "playwright-core";
import { servePort } from "../port.ts";
import { signInByLink } from "./claim.ts";
import { startMockIdp } from "./mock-idp.ts";

/** The environment variable `k`, or `fallback` where it's unset or empty. */
const envOr = (k: string, fallback: string): string => {
  const v = process.env[k] ?? "";
  return v !== "" ? v : fallback;
};
const PORT = process.argv.includes("--serve")
  ? await servePort()
  : Number(envOr("PORT", "8795"));
const TOKEN = envOr("ACCEPTANCE_TOKEN", "signin-test-token");
/** The browser's CDP endpoint, or "" for none. */
const PROGRAM_BROWSER = process.env.PROGRAM_BROWSER ?? "";
const BASE = `http://127.0.0.1:${PORT}`;
const CLAIM = (await import("node:crypto"))
  .randomBytes(32)
  .toString("base64url");
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(join(tmpdir(), "githost-signin-"));
console.log(`INFO temp dir ${tmp}`);
process.on("exit", () =>
  rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }),
);
for (const [sig, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)
  process.once(sig, () => process.exit(code));
const require = createRequire(join(root, "apps/web/package.json"));
let failures = 0;

/** Checks started: each one's requests come from an address of its own (address()). */
let checks = 0;
async function check(name: string, fn: () => unknown) {
  checks++;
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}: ${(e as Error).stack ?? (e as Error).message}`);
  }
}
const expect: (c: boolean, msg: string) => asserts c = (c, msg) => {
  if (!c) throw new Error(msg);
};

const cb = (p: string) => `${BASE}/signin/${p}/callback`;
/** People made with a token (keyed()): each signs in once through `<name>-key`. */
const KEYED = ["tokenperson", "pat2", "tess", "kim", "lee"] as const;
const idp = await startMockIdp({
  clients: {
    github: { id: "gh-client", secret: "gh-secret", redirect: cb("github") },
    google: {
      id: "google-client.apps.example",
      secret: "google-secret",
      redirect: cb("google"),
    },
    oidc: { id: "acme-client", secret: "acme-secret", redirect: cb("oidc") },
  },
  users: {
    ada: {
      sub: "00u-ada",
      login: "ada",
      githubId: 501,
      email: "ada@acme.test",
      name: "Ada Lovelace",
    },
    bob: {
      sub: "00u-bob",
      login: "bob-gh",
      githubId: 502,
      email: "bob@acme.test",
      name: "Bob",
      hd: "acme.test",
    },
    // A personal Google account registered with a company address: no `hd`, so the address proves nothing.
    mallory: {
      sub: "00u-mallory",
      login: "mallory",
      email: "mallory@acme.test",
    },
    // People an administrator made with a token, who then sign in with a provider (sign-in links).
    owen: {
      sub: "00u-owen",
      login: "owen-gh",
      githubId: 520,
      email: "owen@acme.test",
    },
    pat: {
      sub: "00u-pat",
      login: "pat-gh",
      githubId: 521,
      email: "pat@acme.test",
    },
    tess: {
      sub: "00u-tess",
      login: "tess-gh",
      githubId: 522,
      email: "tess@acme.test",
    },
    ivy: {
      sub: "00u-ivy",
      login: "ivy-gh",
      githubId: 523,
      email: "ivy@acme.test",
    },
    kim: {
      sub: "00u-kim",
      login: "kim-gh",
      githubId: 524,
      email: "kim@acme.test",
    },
    lee: {
      sub: "00u-lee",
      login: "lee-gh",
      githubId: 525,
      email: "lee@acme.test",
    },
    eve: {
      sub: "00u-eve",
      login: "eve",
      githubId: 503,
      email: "eve@elsewhere.test",
    },
    una: {
      sub: "00u-una",
      login: "una",
      githubId: 504,
      email: "una@acme.test",
      emailVerified: false,
    },
    carol: {
      sub: "00u-carol",
      login: "carol",
      githubId: 505,
      email: "carol@partner.test",
      extraEmails: [{ email: "carol@old.test", verified: false }],
    },
    nonce: { sub: "00u-nonce", email: "n@acme.test", nonce: "wrong" },
    stale: { sub: "00u-stale", email: "s@acme.test", expired: true },
    forged: { sub: "00u-forged", email: "f@acme.test", badSig: true },
    zed: {
      sub: "00u-zed",
      login: "zed",
      githubId: 506,
      email: "zed@acme.test",
    },
    // Each person's own key identity, for the one sign-in that gives them a token (keyed()).
    ...Object.fromEntries(
      KEYED.map((name, i) => [
        `${name}-key`,
        { sub: `00u-key-${String(i)}`, email: `${name}-key@acme.test` },
      ]),
    ),
  },
});

async function serve(): Promise<ChildProcess> {
  const log = createWriteStream(join(tmp, "serve.log"));
  const child = spawn("pnpm", ["serve:system"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      ADMIN_CLAIM: CLAIM,
      // A sign-in link's expiry is checked by moving the clock (PUT /api/dev/clock).
      GITHOST_DEV_CLOCK: "1",
      ...idp.env(),
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stderr.pipe(log);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no ready line")), 600_000);
    createInterface({ input: child.stdout }).on("line", (l) => {
      log.write(l + "\n");
      if (l.includes("ready")) {
        clearTimeout(t);
        resolve();
      }
    });
    // The temp dir goes when this exits, so the log's tail goes with the error.
    child.on("exit", (c) =>
      log.end(() =>
        reject(
          new Error(
            `serve exited ${c}:\n${readFileSync(join(tmp, "serve.log"), "utf8").split("\n").slice(-40).join("\n")}`,
          ),
        ),
      ),
    );
  });
  return child;
}

// ---- HTTP helpers: a cookie jar, and one sign-in flow step by step.
class Jar {
  m = new Map<string, string>();
  take(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [kv, ...attrs] = c.split(";");
      if (kv === undefined) throw new Error(`set-cookie: ${c}`);
      const i = kv.indexOf("=");
      const k = kv.slice(0, i).trim();
      const v = kv.slice(i + 1).trim();
      if (attrs.some((a) => /max-age=0\b/i.test(a.trim())) || v === "")
        this.m.delete(k);
      else this.m.set(k, v);
    }
  }
  header() {
    return [...this.m].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}
interface ReqOpts {
  /** The session's cookies; none (absent or undefined) sends none. */
  jar?: Jar | undefined;
  form?: Record<string, string> | undefined;
  json?: unknown;
  auth?: string | undefined;
  origin?: string | undefined;
}
/** The address req() comes from: a new one per check, as different people's browsers have. auth
 * counts an address's anonymous sign-in requests (60 a minute), which the last check exhausts. */
const address = (): string => `198.51.100.${String((checks % 250) + 1)}`;
async function req(
  method: string,
  url: string,
  { jar, form, json, auth, origin = BASE }: ReqOpts = {},
) {
  const headers: Record<string, string> = { "cf-connecting-ip": address() };
  if (jar !== undefined && jar.m.size > 0) headers.cookie = jar.header();
  if (auth !== undefined) headers.authorization = auth;
  let body: string | null = null;
  if (form !== undefined) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form).toString();
  }
  if (json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(json);
  }
  if (method !== "GET" && origin !== "") headers.origin = origin;
  const res = await fetch(url.startsWith("http") ? url : BASE + url, {
    method,
    headers,
    body,
    redirect: "manual",
  });
  jar?.take(res);
  return res;
}
/** A refusal for `reason`, naming the provider and (when given) the address refused. */
const refused = (to: string, reason: string, provider: string, as?: string) => {
  const u = new URL(to, BASE);
  expect(
    u.pathname === "/join/refused" &&
      u.searchParams.get("reason") === reason &&
      u.searchParams.get("provider") === provider,
    `expected refused ${reason}/${provider}: ${to}`,
  );
  if (as !== undefined)
    expect(
      u.searchParams.get("as") === as,
      `refused as ${u.searchParams.get("as")}, expected ${as}`,
    );
};
const loc = (res: Response) => res.headers.get("location") ?? "";
/** The fields of a JSON body these checks read, of /api/instance, /api/admin/signin and the principal routes. */
interface ApiBody {
  name?: string;
  join?: string;
  domains?: string[];
  providers?: unknown;
  claim?: boolean;
  token?: string;
  email?: string;
  invites?: { email: string; usedBy?: string }[];
  verifiedEmail?: boolean;
  url?: string;
}
/** ada's own token once she has claimed: the API's administrator (the acceptance token opens only /acceptance/*). */
let adminAuth: string | undefined;
/** The session ada claimed in: only a person signed in makes a sign-in link, never a token. */
let adminSession: string | undefined;
const api = async (
  method: string,
  path: string,
  body?: unknown,
  auth: string | undefined = path.startsWith("/acceptance/") ||
  adminAuth === undefined
    ? `Bearer ${TOKEN}`
    : method === "POST" && path === "/api/admin/signin/links"
      ? adminSession
      : adminAuth,
): Promise<{ status: number; body: ApiBody }> => {
  const res = await req(method, path, { json: body, auth });
  const text = await res.text();
  return {
    status: res.status,
    body: (text !== "" ? JSON.parse(text) : null) as ApiBody,
  };
};

/** Start a flow, consent as `user` at the mock IdP; returns the callback URL and the jar. */
interface FlowOpts {
  /** A fresh jar when absent or undefined. */
  jar?: Jar | undefined;
  intent?: string | undefined;
  code?: string | undefined;
  next?: string | undefined;
}
async function toCallback(
  provider: string,
  user: string,
  { jar = new Jar(), intent, code, next }: FlowOpts = {},
) {
  const r = await req("POST", `/signin/${provider}`, {
    jar,
    form: {
      ...(intent !== undefined ? { intent } : {}),
      ...(code !== undefined ? { code } : {}),
      ...(next !== undefined ? { next } : {}),
    },
  });
  expect(r.status === 303, `start: ${r.status}`);
  const to = loc(r);
  expect(to.startsWith(idp.base), `start went to ${to}`);
  const a = await fetch(`${to}&mock_user=${user}`, { redirect: "manual" });
  const back = a.headers.get("location") ?? "";
  expect(
    back.startsWith(cb(provider)),
    `IdP sent back to ${back} (${a.status} ${await a.text()})`,
  );
  return { jar, callback: back, flowCookie: jar.m.get("githost_signin") };
}
async function signIn(provider: string, user: string, o: FlowOpts = {}) {
  const f = await toCallback(provider, user, o);
  const r = await req("GET", f.callback, { jar: f.jar });
  expect(r.status === 303, `callback: ${r.status}`);
  return { ...f, to: loc(r) };
}
async function joinAs(jar: Jar, login: string) {
  const r = await req("POST", "/signin/join", { jar, form: { login } });
  expect(r.status === 303, `join: ${r.status}`);
  return loc(r);
}
/** An identity linked to the signed-in person, as Settings → Sign-in methods lists it. */
interface Identity {
  provider: string;
  /** "" where the page offers no Unlink (the only one). */
  subject: string;
}
/** Who a session is: GET /api/v3/user with the session's token as the bearer. */
interface Me {
  name: string;
  admin: boolean;
}
const me = async (jar: Jar): Promise<Me | null> => {
  const session = jar.m.get("githost_session");
  if (session === undefined) return null;
  const r = await req("GET", "/api/v3/user", { auth: `Bearer ${session}` });
  if (r.status !== 200) return null;
  const u = (await r.json()) as { login: string; site_admin: boolean };
  return { name: u.login, admin: u.site_admin };
};
/** The providers' names on the page, by id. */
const PROVIDER_IDS: Readonly<Record<string, string>> = {
  GitHub: "github",
  Google: "google",
  "Acme SSO": "oidc",
};
/** The signed-in person's identities, from Settings → Sign-in methods (no API names them). */
const identities = async (jar: Jar): Promise<Identity[]> => {
  const html = await (await req("GET", "/settings/sign-in", { jar })).text();
  const unlinks = new Map(
    [
      ...html.matchAll(
        /confirm=unlink&(?:amp;|#38;)?provider=([^&"]+)&(?:amp;|#38;)?subject=([^&"#]+)/g,
      ),
    ].map((m) => [m[1] ?? "", decodeURIComponent(m[2] ?? "")]),
  );
  return [...html.matchAll(/<span class="set-name"[^>]*>([^<]+)<\/span>/g)].map(
    (m) => {
      const provider = PROVIDER_IDS[m[1] ?? ""] ?? m[1] ?? "";
      return { provider, subject: unlinks.get(provider) ?? "" };
    },
  );
};
/** A full token for `login`, minted with their own session's token as the bearer. */
const ownToken = async (login: string, session: string): Promise<string> => {
  const r = await req("POST", `/api/v3/admin/users/${login}/authorizations`, {
    auth: `Bearer ${session}`,
    json: { scopes: ["repo"], note: "signin suite" },
  });
  expect(r.status === 201, `${login}'s own token: ${r.status}`);
  return ((await r.json()) as { token: string }).token;
};
/** ada claimed in `jar`: her token becomes the API's administrator. */
const adminFrom = async (jar: Jar) => {
  const session = jar.m.get("githost_session");
  expect(session !== undefined, "ada has no session");
  adminAuth = `Bearer ${await ownToken("ada", session)}`;
  adminSession = `Bearer ${session}`;
};
/** A token sign-in (web's /signin form): the session lands in `jar`. */
const tokenIn = async (jar: Jar, name: string, token: string) => {
  const s = await req("POST", "/signin", { jar, form: { name, token } });
  expect(
    s.status === 303 && jar.m.has("githost_session"),
    `token sign-in for ${name}: ${s.status} ${loc(s)}`,
  );
};

const child: ChildProcess | null = process.argv.includes("--serve")
  ? await serve()
  : null;
// Every exit path (a signal from bounded.sh included) stops the serve's whole process group, so
// no wrangler or workerd outlives this run.
process.on("exit", () => {
  if (child !== null)
    try {
      process.kill(-child.pid!, "SIGTERM");
    } catch {}
});
const stop = () => {
  void idp.close();
  if (child !== null)
    try {
      process.kill(-child.pid!, "SIGTERM");
    } catch {}
};

/** A person an administrator made (POST /api/v3/admin/users): no identity, and no token yet. */
const made = async (name: string): Promise<void> => {
  const r = await api("POST", "/api/v3/admin/users", { login: name });
  expect(r.status === 201, `create ${name}: ${r.status}`);
};
/**
 * A person an administrator made, with a token: only the account itself mints one, so they sign
 * in once by a sign-in link through their key identity (`<name>-key`, Acme SSO), and mint it
 * from that session. Their GitHub stays unconnected.
 */
const keyed = async (name: (typeof KEYED)[number]): Promise<string> => {
  await made(name);
  const link = await api("POST", "/api/admin/signin/links", { login: name });
  expect(link.status === 201, `${name}'s link: ${link.status}`);
  return (await signInByLink(BASE, link.body.url!, name, `${name}-key`)).token;
};

try {
  await check(
    "providers: the configured three, by name, without credentials",
    async () => {
      const r = await api("GET", "/api/instance", undefined, undefined);
      expect(
        r.body.name === "githost" &&
          r.body.join === "invite" &&
          !("domains" in r.body),
        `instance: ${JSON.stringify(r.body)}`,
      );
      expect(r.status === 200, `status ${r.status}`);
      expect(
        JSON.stringify(r.body.providers) ===
          JSON.stringify([
            { id: "github", name: "GitHub" },
            { id: "google", name: "Google" },
            { id: "oidc", name: "Acme SSO" },
          ]),
        JSON.stringify(r.body),
      );
      expect(r.body.claim === true, "claim should be open on a fresh instance");
    },
  );

  await check(
    "a fresh instance is invite only: nobody joins before the claim",
    async () => {
      const f = await signIn("oidc", "bob");
      refused(f.to, "invite", "oidc");
    },
  );

  await check(
    "claim: a wrong code is refused before leaving for the provider",
    async () => {
      const r = await req("POST", "/signin/oidc", {
        form: { intent: "claim", code: "nope" },
      });
      expect(
        r.status === 303 && loc(r) === "/join/claim?error=code",
        `${r.status} ${loc(r)}`,
      );
    },
  );

  await check(
    "claim link: the start seals the code into an HttpOnly cookie, and the claim page carries it no further",
    async () => {
      // The setup prints /join/claim?code=…; its page posts the code with the start (intent=claim).
      const page = await req("GET", `/join/claim?code=${CLAIM}`);
      expect(page.status === 200, `claim page: ${page.status}`);
      const jar = new Jar();
      const r = await req("POST", "/signin/oidc", {
        jar,
        form: { intent: "claim", code: CLAIM },
      });
      expect(
        r.status === 303 && loc(r).startsWith(idp.base),
        `start: ${r.status} ${loc(r)}`,
      );
      const set = r.headers
        .getSetCookie()
        .find((c) => c.startsWith("githost_claim="));
      expect(
        set !== undefined &&
          /HttpOnly/i.test(set) &&
          /Max-Age=\d+/.test(set) &&
          !set.includes(CLAIM),
        `claim cookie: ${set}`,
      );
      expect(!loc(r).includes(CLAIM), "the code went on to the provider");
    },
  );

  if (PROGRAM_BROWSER !== "") await browserFlows(PROGRAM_BROWSER);
  else {
    console.log(
      "SKIP real-browser flows: $PROGRAM_BROWSER is not set; claiming over HTTP instead",
    );
    await check(
      "claim over HTTP: ada claims with Acme SSO and becomes administrator",
      async () => {
        const f = await signIn("oidc", "ada", { intent: "claim", code: CLAIM });
        expect(
          f.to.startsWith("/join?provider=oidc&login=ada&as=ada%40acme.test"),
          f.to,
        );
        expect((await joinAs(f.jar, "ada")) === "/join/claim", "join");
        const c = await req("POST", "/signin/claim", { jar: f.jar, form: {} });
        expect(
          loc(c) === "/settings/instance/sign-in?claimed=1",
          `claim: ${c.status} ${loc(c)}`,
        );
        const m = await me(f.jar);
        expect(m?.name === "ada" && m.admin === true, JSON.stringify(m));
        adaJar = f.jar;
        await adminFrom(f.jar);
      },
    );
  }

  await check("a second claim, by anyone, does nothing", async () => {
    const r = await api("GET", "/api/signin", undefined, undefined);
    expect(r.body.claim === false, "claim still open");
    // The claim link says so (410). (Someone else's claim is checked below, once bob has joined.)
    const page = await req("GET", `/join/claim?code=${CLAIM}`);
    expect(
      page.status === 410 &&
        (await page.text()).includes("already has its administrator"),
      `the claim link after the claim: ${page.status}`,
    );
  });

  await check(
    "join policy: only administrators may read or set it",
    async () => {
      const bobby = { body: { token: await keyed("tokenperson") } };
      // Token sign-in for a person (the fallback) still works.
      await tokenIn(new Jar(), "tokenperson", bobby.body.token);
      const r = await api(
        "PUT",
        "/api/admin/signin",
        { join: "open" },
        `Bearer ${bobby.body.token}`,
      );
      expect(r.status === 403, `non-admin: ${r.status}`);
      const s = await api("PUT", "/api/admin/signin", {
        join: "domains",
        domains: ["acme.test", "@Partner.TEST"],
      });
      expect(
        s.status === 200 &&
          s.body.join === "domains" &&
          s.body.domains!.join() === "acme.test,partner.test",
        JSON.stringify(s.body),
      );
      const n = await api("PUT", "/api/admin/instance", {
        name: "  Acme   Git ",
      });
      expect(
        n.status === 200 && n.body.name === "Acme Git",
        `name: ${JSON.stringify(n.body)}`,
      );
      expect(
        (await api("GET", "/api/instance", undefined, undefined)).body.name ===
          "Acme Git",
        "public name",
      );
      expect(
        (
          await api(
            "PUT",
            "/api/admin/instance",
            { name: "x" },
            `Bearer ${bobby.body.token}`,
          )
        ).status === 403,
        "non-admin renamed",
      );
      const bad = await api("PUT", "/api/admin/signin", {
        join: "domains",
        domains: [],
      });
      expect(bad.status === 422, `empty domain list: ${bad.status}`);
    },
  );

  await check(
    "the front page's 'Create an account' (/signin?join=1) says so when joining is possible",
    async () => {
      const html = await (await fetch(`${BASE}/signin?join=1`)).text();
      expect(
        html.includes("Create your account") &&
          html.includes("made the first time you sign in"),
        "join copy missing under domains",
      );
    },
  );

  await check(
    "domains: an address elsewhere is refused, and nothing is created",
    async () => {
      const f = await signIn("github", "eve");
      refused(f.to, "domain", "github", "eve@elsewhere.test");
      expect((await me(f.jar)) === null, "signed in anyway");
      expect(!f.jar.m.has("githost_join"), "a join cookie was set");
    },
  );

  await check("domains: an unverified address doesn't count", async () => {
    const f = await signIn("oidc", "una");
    refused(f.to, "email_unverified", "oidc");
  });

  await check(
    "domains: bob joins with GitHub (suggested username from GitHub's login), and signs in again later",
    async () => {
      let f = await signIn("github", "bob", { next: "/settings/sign-in" });
      expect(f.to.startsWith("/join?provider=github&login=bob-gh"), f.to);
      const taken = await joinAs(f.jar, "ada");
      expect(taken.includes("error=taken"), taken);
      const bad = await joinAs(f.jar, "-nope");
      expect(bad.includes("error=invalid"), bad);
      expect((await joinAs(f.jar, "bob")) === "/settings/sign-in", "next kept");
      expect((await me(f.jar))?.name === "bob", "not bob");
      expect(!f.jar.m.has("githost_join"), "join cookie not cleared");
      f = await signIn("github", "bob", { next: "/repos" });
      expect(f.to === "/repos", f.to);
      expect((await me(f.jar))?.name === "bob", "second sign-in");
      bobJar = f.jar;
    },
  );

  await check(
    "an email someone else signs in with can't start a second account",
    async () => {
      const f = await signIn("oidc", "bob");
      refused(f.to, "email_in_use", "oidc");
    },
  );

  await check(
    "link: bob links Acme SSO; then signs in with either",
    async () => {
      const f = await signIn("oidc", "bob", { jar: bobJar, intent: "link" });
      expect(f.to === "/settings/sign-in?linked=oidc", f.to);
      const ids = await identities(bobJar!);
      expect(
        ids
          .map((i) => i.provider)
          .sort()
          .join() === "github,oidc",
        JSON.stringify(ids),
      );
      const g = await signIn("oidc", "bob");
      expect(g.to === "/" && (await me(g.jar))?.name === "bob", g.to);
    },
  );

  await check("someone else's claim, signed in, is refused", async () => {
    const c = await req("POST", "/signin/claim", {
      jar: bobJar,
      form: { code: CLAIM },
    });
    expect(
      loc(c).startsWith("/join/claim?error="),
      `bob's claim: ${c.status} ${loc(c)}`,
    );
    expect((await me(bobJar!))?.admin === false, "bob became administrator");
  });

  await check("link: someone else's identity can't be taken over", async () => {
    const f = await signIn("oidc", "ada", { jar: bobJar, intent: "link" });
    expect(f.to === "/settings/sign-in?error=linked_other", f.to);
  });

  await check("link needs a session, from this browser", async () => {
    const r = await req("POST", "/signin/oidc", { form: { intent: "link" } });
    expect(
      r.status === 303 && loc(r).startsWith("/signin?next="),
      `${r.status} ${loc(r)}`,
    );
  });

  await check("unlink: one of two, then never the last", async () => {
    // Settings → Sign-in methods: its Unlink confirmation posts the identity back to the page.
    const ids = await identities(bobJar!);
    const unlink = (i: Identity | undefined) =>
      req("POST", "/settings/sign-in", {
        jar: bobJar,
        form: {
          action: "unlink",
          provider: i?.provider ?? "",
          subject: i?.subject ?? "",
        },
      });
    const r1 = await unlink(ids.find((i) => i.provider === "oidc"));
    expect(
      r1.status === 303 && loc(r1).includes("done="),
      `unlink: ${r1.status} ${loc(r1)}`,
    );
    const left = await identities(bobJar!);
    expect(
      left.length === 1 && left[0]?.provider === "github",
      JSON.stringify(left),
    );
    const r2 = await unlink(ids.find((i) => i.provider === "github"));
    expect(
      r2.status === 303 && loc(r2).includes("failed="),
      `last: ${r2.status} ${loc(r2)}`,
    );
    expect((await identities(bobJar!)).length === 1, "the last was unlinked");
  });

  await check(
    "invite only: carol joins once invited, by her verified address",
    async () => {
      await api("PUT", "/api/admin/signin", { join: "invite", domains: [] });
      let f = await signIn("github", "carol");
      refused(f.to, "invite", "github");
      const inv = await api("POST", "/api/admin/signin/invites", {
        email: "Carol@Partner.test",
      });
      expect(
        inv.status === 201 && inv.body.email === "carol@partner.test",
        JSON.stringify(inv),
      );
      // An invite for an address the provider hasn't verified doesn't let anyone in.
      await api("POST", "/api/admin/signin/invites", {
        email: "carol@old.test",
      });
      f = await signIn("github", "carol");
      expect(f.to.startsWith("/join?provider=github&login=carol"), f.to);
      expect((await joinAs(f.jar, "carol")) === "/", "joined");
      const s = await api("GET", "/api/admin/signin");
      expect(
        s.body.invites!.find((i) => i.email === "carol@partner.test")
          ?.usedBy === "carol",
        JSON.stringify(s.body.invites),
      );
    },
  );

  await check(
    "state: tampered, missing, or from another browser is refused",
    async () => {
      const f = await toCallback("oidc", "bob");
      const u = new URL(f.callback);
      // A different first character: "x" over a state that starts with "x" would change nothing.
      const st = u.searchParams.get("state") ?? "";
      u.searchParams.set(
        "state",
        (st.startsWith("x") ? "y" : "x") + st.slice(1),
      );
      let r = await req("GET", u.toString(), { jar: f.jar });
      expect(loc(r) === "/signin?error=state", `tampered: ${loc(r)}`);
      const g = await toCallback("oidc", "bob");
      r = await req("GET", g.callback, { jar: new Jar() });
      expect(loc(r) === "/signin?error=state", `no cookie: ${loc(r)}`);
      const h = await toCallback("github", "bob");
      r = await req("GET", h.callback.replace("/github/", "/oidc/"), {
        jar: h.jar,
      });
      expect(loc(r) === "/signin?error=state", `other provider: ${loc(r)}`);
    },
  );

  await check(
    "a replayed code is refused (by the provider: single use), even with the original cookie",
    async () => {
      const f = await toCallback("oidc", "carol");
      const cookie = f.flowCookie;
      let r = await req("GET", f.callback, { jar: f.jar });
      expect(loc(r) !== "" && !loc(r).includes("error"), `first: ${loc(r)}`);
      const replay = new Jar();
      replay.m.set("githost_signin", cookie!);
      r = await req("GET", f.callback, { jar: replay });
      expect(loc(r) === "/signin?error=code", `replay: ${loc(r)}`);
      expect((await me(replay)) === null, "replay signed in");
    },
  );

  await check(
    "ID tokens: a wrong nonce, an expired token and a forged signature are refused",
    async () => {
      const cases: readonly (readonly [user: string, code: string])[] = [
        ["nonce", "nonce"],
        ["stale", "expired"],
        ["forged", "token"],
      ];
      for (const [user, code] of cases) {
        const f = await signIn("oidc", user);
        expect(f.to === `/signin?error=${code}`, `${user}: ${f.to}`);
        expect((await me(f.jar)) === null, `${user} signed in`);
      }
    },
  );

  await check("a cross-site start is refused", async () => {
    const r = await req("POST", "/signin/github", {
      form: {},
      origin: "https://evil.example",
    });
    expect(loc(r) === "/signin?error=cross_site", loc(r));
  });

  await check("cancelling at the provider says so", async () => {
    const r0 = await req("POST", "/signin/oidc", {
      jar: new Jar(),
      form: {},
    });
    const jar = new Jar();
    jar.take(r0);
    const a = await fetch(`${loc(r0)}&mock_user=deny`, { redirect: "manual" });
    const r = await req("GET", a.headers.get("location")!, { jar });
    expect(loc(r) === "/signin?error=denied", loc(r));
  });

  await check(
    "next: only same-site paths (not //host, /\\host, or a tab browsers strip)",
    async () => {
      for (const next of [
        "//evil.example/x",
        "/\\evil.example",
        "/\t/evil.example",
        "/\n/evil.example",
      ]) {
        const f = await signIn("github", "bob", { next });
        expect(f.to === "/", `${JSON.stringify(next)} → ${f.to}`);
      }
      const r = await req("POST", "/signin", {
        form: { name: "tokenperson", token: "x" },
      });
      expect(r.status !== 303, "token form redirected without a token");
    },
  );

  await check(
    "open, with verified emails required: an account without one is refused",
    async () => {
      await api("PUT", "/api/admin/signin", {
        join: "open",
        domains: [],
        verifiedEmail: true,
      });
      const f = await signIn("oidc", "una");
      refused(f.to, "email_unverified", "oidc");
      // Leaving verifiedEmail out of a change keeps it (an older script can't switch it off by accident).
      await api("PUT", "/api/admin/signin", { join: "open", domains: [] });
      expect(
        (await api("GET", "/api/admin/signin")).body.verifiedEmail === true,
        "verifiedEmail dropped when omitted",
      );
      await api("PUT", "/api/admin/signin", {
        join: "invite",
        domains: [],
        verifiedEmail: false,
      });
    },
  );

  await check(
    "the pages show who you signed in as only when it looks like an address or a username",
    async () => {
      const shown = await (
        await req(
          "GET",
          "/join/refused?reason=domain&provider=github&as=eve%40elsewhere.test",
        )
      ).text();
      expect(shown.includes("eve@elsewhere.test"), "an address isn't shown");
      const crafted = await (
        await req(
          "GET",
          "/join/refused?reason=domain&provider=github&as=Your+account+is+suspended",
        )
      ).text();
      expect(
        !crafted.includes("Your account is suspended"),
        "a crafted sentence is shown",
      );
    },
  );

  // Google's issuer is fixed on the system (old main read AUTH_GOOGLE_ISSUER), so no mock stands in.
  console.log(
    "SKIP Google: a company address on a personal account (no hd): apps/auth/test/oidc.test.ts holds it",
  );

  await check(
    "the session cookie is read under its https name too (__Host-githost_session)",
    async () => {
      const f = await signIn("github", "bob");
      const v = f.jar.m.get("githost_session");
      expect(v !== undefined, "no session cookie");
      // Web reads either name (lib/session-cookie.ts); a browser sends this one over https alone,
      // where auth reads it.
      const res = await fetch(`${BASE}/settings/sign-in`, {
        redirect: "manual",
        headers: { cookie: `__Host-githost_session=${v}` },
      });
      expect(res.status === 200, `__Host- session: ${res.status}`);
    },
  );

  await check(
    "agents keep their tokens: git-style Basic and Bearer",
    async () => {
      const a = await api("POST", "/acceptance/agents", {
        name: "signin-agent",
      });
      expect(a.status === 201, `agent: ${a.status}`);
      // An acceptance agent's login is acceptance-agents/<name>.
      const login = "acceptance-agents/signin-agent";
      const basic = await req("GET", "/api/v3/user", {
        auth: `Basic ${Buffer.from(`${login}:${a.body.token}`).toString("base64")}`,
      });
      expect(basic.status === 200, `basic: ${basic.status}`);
      const bearer = await req("GET", "/api/v3/user", {
        auth: `Bearer ${a.body.token}`,
      });
      expect(bearer.status === 200, `bearer: ${bearer.status}`);
      // And with the same token, the web's token sign-in.
      await tokenIn(new Jar(), login, a.body.token!);
    },
  );
  /** An administrator's sign-in link for `login`: its path (with the code). */
  const issueLink = async (login: string, o: object = {}): Promise<string> => {
    const r = await api("POST", "/api/admin/signin/links", { login, ...o });
    expect(
      r.status === 201,
      `link for ${login}: ${r.status} ${JSON.stringify(r.body)}`,
    );
    const u = new URL(r.body.url!);
    expect(
      u.origin === BASE && u.pathname === "/signin/link",
      `link url ${r.body.url}`,
    );
    return u.pathname + u.search;
  };
  /** Follow a sign-in link: where it sends the browser. */
  const follow = async (jar: Jar, path: string) => {
    const r = await req("GET", path, { jar });
    expect(r.status === 303, `link: ${r.status}`);
    expect(
      r.headers.get("referrer-policy") === "no-referrer",
      "link's referrer-policy",
    );
    return loc(r);
  };

  await check(
    "sign-in link: an administrator's link signs an existing person in with a provider, under invite only",
    async () => {
      expect(
        (await api("GET", "/api/admin/signin")).body.join === "invite",
        "not invite only",
      );
      await made("owen");
      const path = await issueLink("OWEN");
      const jar = new Jar();
      expect((await follow(jar, path)) === "/join/link?for=owen", "link page");
      expect(jar.m.has("githost_link"), "no link cookie");
      const page = await req("GET", "/join/link?for=owen", { jar });
      const html = await page.text();
      expect(
        page.status === 200 &&
          html.includes("Sign in as owen") &&
          !html.includes(path.split("=")[1]!),
        "link page shows the code or not the account",
      );
      const f = await signIn("github", "owen", { jar, intent: "account" });
      expect(
        f.to === "/settings/sign-in?linked=github",
        `after the link: ${f.to}`,
      );
      expect((await me(jar))?.name === "owen", "not signed in as owen");
      expect(
        (await identities(jar)).some((i) => i.provider === "github"),
        "github not linked",
      );
      // Used: the same link again does nothing.
      expect(
        (await follow(new Jar(), path)) === "/join/link?error=link",
        "a used link still works",
      );
      // And from now on GitHub alone signs owen in.
      expect(
        (await signIn("github", "owen")).to === "/",
        "github doesn't sign owen in",
      );
    },
  );

  await check(
    "sign-in link: refused when replaced, revoked, expired, or for no person; someone else's identity leaves it unused",
    async () => {
      await made("pat");
      const first = await issueLink("pat");
      const second = await issueLink("pat");
      expect(
        (await follow(new Jar(), first)) === "/join/link?error=link",
        "a replaced link still works",
      );
      // ada's Acme identity is ada's: the link refuses it and stays usable.
      const jar = new Jar();
      await follow(jar, second);
      const f = await signIn("oidc", "ada", { jar, intent: "account" });
      expect(
        f.to === "/join/link?error=linked_other",
        `someone else's identity: ${f.to}`,
      );
      expect(
        (await follow(new Jar(), second)) === "/join/link?for=pat",
        "unused link was spent",
      );
      expect(
        (await api("DELETE", "/api/admin/signin/links/pat")).status === 204,
        "revoke",
      );
      expect(
        (await follow(new Jar(), second)) === "/join/link?error=link",
        "a revoked link works",
      );
      // An expired link: the system has no demo clock (old main's PUT /api/dev/clock), and a
      // link lives at least an hour, so expiry is auth's unit tests' (signin-ops liveLink), not this run's.
      console.log(
        "SKIP an expired sign-in link: no demo clock on the system; auth's unit tests hold liveLink's expiry",
      );
      expect(
        (await api("POST", "/api/admin/signin/links", { login: "nobody-here" }))
          .status === 404,
        "a link for nobody",
      );
      expect(
        (
          await api("POST", "/api/admin/signin/links", {
            login: "pat",
            hours: 1000,
          })
        ).status === 400,
        "a month-long link",
      );
      const tok = await keyed("pat2");
      expect(
        (
          await api(
            "POST",
            "/api/admin/signin/links",
            { login: "pat" },
            `Bearer ${tok}`,
          )
        ).status === 403,
        "a non-administrator issued a link",
      );
      const page = await req("GET", "/join/link?error=link");
      expect(
        page.status === 410 &&
          (await page.text()).includes("It has expired, it was already used"),
        "the dead-link page",
      );
    },
  );

  await check(
    "signed in, nobody signs in again and nothing links by accident: only Settings connects a provider",
    async () => {
      const token = await keyed("tess");
      const tessIn = (jar: Jar) => tokenIn(jar, "tess", token);
      const ids = identities;
      const jar = new Jar();
      await tessIn(jar);
      // A start for a signed-in browser never reaches the provider: /signin says who they are.
      for (const intent of ["signin", "account", "claim"]) {
        const r = await req("POST", "/signin/github", {
          jar,
          form: { intent },
        });
        expect(
          r.status === 303 && loc(r) === "/signin",
          `${intent} start while signed in: ${r.status} ${loc(r)}`,
        );
      }
      const page = await req("GET", "/signin", { jar });
      const html = await page.text();
      expect(
        page.status === 200 &&
          html.includes("already signed in") &&
          html.includes(">tess</strong>") &&
          html.includes('href="/settings/sign-in"') &&
          !html.includes('name="token"'),
        `/signin while signed in: who, Settings, and no sign-in form (${page.status} ${JSON.stringify([html.includes("already signed in"), html.includes(">tess</strong>"), html.includes('href="/settings/sign-in"'), !html.includes('name="token"')])}: ${(html.split("<main")[1] ?? "").replace(/<svg[\s\S]*?<\/svg>/g, "").slice(0, 1200)})`,
      );
      // A flow begun signed out that answers after signing in (another tab) changes nothing.
      const f = await toCallback("github", "tess");
      await tessIn(f.jar);
      const late = await req("GET", f.callback, { jar: f.jar });
      expect(
        late.status === 303 && loc(late) === "/signin",
        `a sign-in answered while signed in: ${late.status} ${loc(late)}`,
      );
      // So does a sign-in link's, and the link stays unused.
      const path = await issueLink("tess");
      const lj = new Jar();
      expect(
        (await follow(lj, path)) === "/join/link?for=tess",
        "the link's page",
      );
      const lf = await toCallback("github", "tess", {
        jar: lj,
        intent: "account",
      });
      await tessIn(lf.jar);
      const lr = await req("GET", lf.callback, { jar: lf.jar });
      expect(
        lr.status === 303 && loc(lr) === "/signin",
        `a link's answer while signed in: ${lr.status} ${loc(lr)}`,
      );
      expect(
        (await follow(new Jar(), path)) === "/join/link?for=tess",
        "the ignored answer used the link up",
      );
      expect(
        (await ids(jar)).every((i) => i.provider === "oidc"),
        "something was linked to tess",
      );
      expect(
        (await signIn("github", "tess")).to.startsWith("/join/refused"),
        "GitHub signs tess in without having been connected",
      );
      // A token opened this session, so Settings' link is refused before the provider: an identity
      // a leaked token linked would outlive the token.
      const start = await req("POST", "/signin/github", {
        jar,
        form: { intent: "link" },
      });
      expect(
        start.status === 303 &&
          loc(start) === "/settings/sign-in?error=token_session",
        `a link from a token's session: ${start.status} ${loc(start)}`,
      );
      const why = await (await req("GET", loc(start), { jar })).text();
      expect(
        why.includes("You signed in with a token"),
        "the page doesn't say why a token can't link",
      );
      expect(
        !why.includes('value="link"'),
        "the page offers a link button a token's session can't use",
      );
      expect(
        (await ids(jar)).every((i) => i.provider === "oidc"),
        "a token's session linked GitHub",
      );
      // Settings → Sign-in methods (intent link), signed in with a provider, is how it's connected.
      const own = await signIn("oidc", "tess-key");
      expect(own.to === "/", `tess's own sign-in: ${own.to}`);
      const linked = await signIn("github", "tess", {
        jar: own.jar,
        intent: "link",
      });
      expect(
        linked.to === "/settings/sign-in?linked=github",
        `Settings' link: ${linked.to}`,
      );
      expect(
        (await ids(own.jar)).some((i) => i.provider === "github"),
        "GitHub isn't connected after Settings' link",
      );
      expect(
        (await signIn("github", "tess")).to === "/",
        "GitHub doesn't sign tess in once connected",
      );
      await req("DELETE", `/api/admin/signin/links/tess`, {
        auth: `Bearer ${TOKEN}`,
      });
      // A refusal page reached while signed in (Back, a stale tab) sends them home.
      const r = await req(
        "GET",
        "/join/refused?reason=invite&provider=github&as=tess%40acme.test",
        { jar },
      );
      expect(
        r.status === 303 && loc(r) === "/",
        `refusal while signed in: ${r.status} ${loc(r)}`,
      );
    },
  );

  await check(
    "the invite-only refusal tells someone with an account how to get in",
    async () => {
      // With a stale session cookie (expired, signed out elsewhere), the page still shows rather
      // than sending them home.
      const stale = new Jar();
      stale.m.set("githost_session", "s-stale");
      const f = await signIn("github", "ivy", { jar: stale });
      refused(f.to, "invite", "github");
      const page = await req("GET", f.to, { jar: stale });
      expect(
        page.status === 200 || page.status === 403,
        `refusal page: ${page.status} ${loc(page)}`,
      );
      const html = await page.text();
      expect(
        html.includes("Already have an account here?") &&
          html.includes("sign-in link"),
        "no word for existing accounts",
      );
    },
  );

  await check(
    "a sign-in started at another address for the instance is sent to its own, before the provider",
    async () => {
      const other = BASE.replace("127.0.0.1", "localhost");
      // The browser is at the other address, so its Origin is that address's, and so is the URL.
      const r = await fetch(`${other}/signin/github`, {
        method: "POST",
        redirect: "manual",
        headers: {
          origin: other,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "",
      });
      const to = r.headers.get("location") ?? "";
      expect(
        r.status === 303 && to === `${BASE}/signin?error=host`,
        `${r.status} ${to}`,
      );
    },
  );

  // The owner's path (2026-12-14), in Chrome's engine and Safari's: refused by invite only, Back,
  // a token sign-in, /signin while signed in, Back, then, signed in
  // with their own provider, GitHub connected from Settings. GitHub answers at once for an app
  // already authorized.
  const engines: [string, string, string][] = [
    ["chromium", PROGRAM_BROWSER, "kim"],
    ["webkit", process.env.PROGRAM_WEBKIT ?? "", "lee"],
  ];
  for (const [engine, endpoint, who] of engines) {
    if (endpoint === "") {
      console.log(`SKIP ${engine}: no endpoint`);
      continue;
    }
    const token = await keyed(who === "kim" ? "kim" : "lee");
    await check(
      `browser (${engine}): refused, Back, a token sign-in; signed in, /signin offers no sign-in; with their own provider, GitHub connected from Settings; never refused again`,
      () => ownerPath(engine, endpoint, who, token),
    );
  }

  // Last: it uses up this address's sign-up allowance for the next minute.
  await check(
    "sign-ups are limited per address: past the limit, 429 with the username page saying so",
    async () => {
      await api("PUT", "/api/admin/signin", { join: "open", domains: [] });
      const f = await signIn("github", "zed");
      await api("PUT", "/api/admin/signin", { join: "invite", domains: [] });
      expect(f.to.startsWith("/join?"), `not a new person: ${f.to}`);
      // On the system an address past auth's limit is sent back to sign-in, which says why.
      let r!: Response;
      // The limiter's windows are aligned to the wall clock (60 a minute: miniflare, like Cloudflare,
      // counts per fixed minute), so a burst that straddles a minute starts counting again: 70
      // attempts never reached 61 in one window then (a gate run in a CI job, 2026-12-11). Two
      // windows' worth always does.
      for (let i = 0; i < 130; i++) {
        r = await req("POST", "/signin/join", {
          jar: f.jar,
          form: { login: "-nope" },
        });
        if (loc(r) === "/signin?error=busy") break;
        expect(r.status === 303, `attempt ${i}: ${r.status}`);
      }
      expect(loc(r) === "/signin?error=busy", `never limited: ${loc(r)}`);
      const page = await req("GET", loc(r));
      const said = (await page.text())
        .replace(/<(style|script)[\s\S]*?<\/\1>|<[^>]+>/g, " ")
        .replace(/\s+/g, " ");
      // The address is out of page views too, so it gets the 429 page: why, and until when.
      expect(
        page.status === 429 &&
          Number(page.headers.get("retry-after")) > 0 &&
          said.includes("from your network address in the last minute"),
        `the page doesn't say why: ${page.status} ${said.slice(0, 400)}`,
      );
    },
  );
} finally {
  stop();
}
console.log(failures > 0 ? `${failures} FAILED` : "all passed");
process.exit(failures > 0 ? 1 : 0);

/** The owner's path in one engine (see its check). */
async function ownerPath(
  engine: string,
  endpoint: string,
  who: string,
  token: string,
) {
  const pw = createRequire(join(root, "package.json"))(
    "playwright-core",
  ) as typeof Playwright;
  const browser =
    engine === "webkit"
      ? await pw.webkit.connect(endpoint, { timeout: 180_000 })
      : await pw.chromium.connectOverCDP(endpoint, { timeout: 180_000 });
  const seen: string[] = [];
  try {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    page.on("framenavigated", (f) => {
      if (f === page.mainFrame()) seen.push(f.url().replace(BASE, ""));
    });
    const at = () => page.url().replace(BASE, "");
    // What the page itself says went wrong (a refused form, a script that threw): a press that
    // sends nothing has no hop to name.
    const said: string[] = [];
    page.on("console", (m) => {
      if (m.type() === "error") said.push(m.text());
    });
    page.on("pageerror", (e) => said.push(e.message));
    const settle = () => page.waitForLoadState("load").catch(() => {});
    // Every top-level request and answer since the last press, timed: a sign-in is a chain of
    // redirects (here, the IdP, the callback), and a stall names its hop rather than "Timeout".
    const hops: string[] = [];
    let t0 = Date.now();
    let moved = Date.now();
    const short = (u: string) =>
      (u.startsWith(idp.base)
        ? "idp" + u.slice(idp.base.length)
        : u.replace(BASE, "")
      ).split("?")[0];
    const hop = (s: string) => {
      moved = Date.now();
      hops.push(`+${((moved - t0) / 1000).toFixed(1)}s ${s}`);
    };
    page.on("request", (r) => {
      if (r.isNavigationRequest() && r.frame() === page.mainFrame())
        hop(`${r.method()} ${short(r.url())}`);
    });
    page.on("response", (r) => {
      const q = r.request();
      if (q.isNavigationRequest() && q.frame() === page.mainFrame())
        hop(`${r.status()} ${short(r.url())}`);
    });
    page.on("requestfailed", (r) => {
      if (r.isNavigationRequest() && r.frame() === page.mainFrame())
        hop(`failed ${short(r.url())}: ${r.failure()?.errorText ?? "?"}`);
    });
    // Press a button and follow where it leads until the URL is what's wanted. Under load each hop
    // may be slow, so the wait is on progress: it fails when nothing has moved for STALL (or past
    // CAP overall), listing the hops, and separately when the button never appeared.
    const STALL = 45_000;
    const CAP = 180_000;
    const press = async (
      button: Locator,
      want: (u: URL) => boolean,
      what: string,
    ) => {
      await button.waitFor({ state: "visible", timeout: 30_000 }).catch(() => {
        throw new Error(`${what}: no such button at ${at()}`);
      });
      hops.length = 0;
      t0 = moved = Date.now();
      await button
        .click({ noWaitAfter: true, timeout: 30_000 })
        .catch((e: Error) => {
          throw new Error(
            `${what}: the click didn't happen at ${at()}: ${e.message.split("\n")[0]}`,
          );
        });
      for (;;) {
        try {
          await page.waitForURL(want, { timeout: 5_000, waitUntil: "commit" });
          return;
        } catch {
          const now = Date.now();
          if (now - moved > STALL || now - t0 > CAP)
            throw new Error(
              `${what}: ${now - moved > STALL ? `nothing moved for ${STALL / 1000} s` : `not there after ${CAP / 1000} s`}, at ${at()}; hops: ${hops.length > 0 ? hops.join(", ") : "none"}; the page says: ${said.length > 0 ? said.join(" | ") : "nothing"}`,
            );
        }
      }
    };
    idp.remember("github", who);
    await page.goto(`${BASE}/signin`);
    await press(
      page.getByRole("button", { name: "Continue with GitHub" }),
      (u) => u.pathname === "/join/refused",
      "Continue with GitHub, to the refusal",
    );
    await page.getByText("Already have an account here?").waitFor();
    // Back: through GitHub's redirect again, with this flow's cookie spent.
    await page.goBack().catch(() => {});
    await settle();
    const afterBack = at();
    // Sign in with the token, wherever Back left the sign-in page.
    if (!afterBack.startsWith("/signin?") && afterBack !== "/signin")
      await page.goto(`${BASE}/signin`);
    await page.getByLabel("Name").fill(who);
    await page.getByLabel("Token").fill(token);
    await press(
      page.getByRole("button", { name: "Sign in", exact: true }),
      (u) => !u.pathname.startsWith("/signin"),
      "the token sign-in",
    );
    expect(
      !at().startsWith("/join/refused"),
      `after the token sign-in: ${at()}`,
    );
    // /signin again, signed in: who they are and the way to Settings, never a sign-in to do.
    await page.goto(`${BASE}/signin`);
    await page.getByText("You're already signed in").waitFor();
    expect(
      (await page
        .getByRole("button", { name: "Continue with GitHub" })
        .count()) === 0 && (await page.getByLabel("Token").count()) === 0,
      "/signin offers a sign-in to someone signed in",
    );
    // Back and forward through all of it: never a refusal while signed in.
    for (let i = 0; i < 4; i++) {
      await page.goBack().catch(() => {});
      await settle();
      expect(
        !at().startsWith("/join/refused"),
        `Back ${i + 1} showed a refusal: ${at()}`,
      );
    }
    // A token's session links nothing (checked above, over HTTP), so they sign in as themselves.
    await ctx.clearCookies();
    idp.remember("oidc", `${who}-key`);
    await page.goto(`${BASE}/signin`);
    await press(
      page.getByRole("button", { name: "Continue with Acme SSO" }),
      (u) => u.pathname === "/",
      "Continue with Acme SSO",
    );
    // Connecting GitHub is Settings → Sign-in methods, on purpose.
    await page.goto(`${BASE}/signin`);
    await press(
      page.getByRole("link", { name: "Sign-in methods" }),
      (u) => u.pathname === "/settings/sign-in",
      "Settings → Sign-in methods",
    );
    await press(
      page.getByRole("button", { name: "Link GitHub" }),
      (u) =>
        u.pathname === "/settings/sign-in" &&
        u.searchParams.get("linked") === "github",
      "Link GitHub",
    );
    // Signed out, GitHub alone signs them in now.
    await ctx.clearCookies();
    await page.goto(`${BASE}/signin`);
    await press(
      page.getByRole("button", { name: "Continue with GitHub" }),
      (u) => u.pathname === "/",
      "Continue with GitHub, signed out and connected",
    );
    await ctx.close();
  } catch (e) {
    throw new Error(
      `${(e as Error).message.split("\n")[0]} (pages: ${seen.join(" → ")})`,
    );
  } finally {
    idp.remember("github", undefined);
    idp.remember("oidc", undefined);
    await browser.close().catch(() => {});
  }
}

// ---- The real browser: claim, choose a username, set the policy; then a person joins and links.
var adaJar: Jar | undefined;
var bobJar: Jar | undefined;
// What page.evaluate() callbacks run against: the page's own globals (this tsconfig has no DOM lib).
declare const window: {
  axe: {
    run(
      context: unknown,
      options: object,
    ): Promise<{ violations: { id: string; help: string }[] }>;
  };
};
declare const document: unknown;
/** The flows in the browser at CDP endpoint `cdp`. */
async function browserFlows(cdp: string) {
  const { chromium } = createRequire(join(root, "package.json"))(
    "playwright-core",
  ) as typeof Playwright;
  const axeSource = readFileSync(
    require.resolve("axe-core/axe.min.js"),
    "utf8",
  );
  const browser = await chromium.connectOverCDP(cdp, { timeout: 180_000 });
  // On a failed wait, say where the page is and what it shows.
  const where = async (page: Page) =>
    `at ${page.url()}: ${(
      await page
        .locator("main, body")
        .first()
        .innerText()
        .catch(() => "")
    )
      .slice(0, 400)
      .replace(/\s+/g, " ")}`;
  const waitUrl = (page: Page, re: RegExp) =>
    page
      .waitForURL(re, { timeout: 15_000, waitUntil: "commit" })
      .catch(async (e: Error) => {
        throw new Error(`${e.message.split("\n")[0]} ${await where(page)}`);
      });
  // SIGNIN_SHOTS=<dir>: frames of each page for design review, light and dark at 1440 and 390
  // wide, taken as screencast frames (they don't hold the display awake as screenshots do).
  const shots = process.env.SIGNIN_SHOTS ?? "";
  const frame = async (page: Page, name: string) => {
    if (shots === "") return;
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(shots, { recursive: true });
    const size = page.viewportSize();
    for (const scheme of ["light", "dark"] as const)
      for (const width of [1440, 390]) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(150);
        // One screencast frame per shot (a fresh session per size, so the first frame is this size).
        const shot = await page.context().newCDPSession(page);
        // The frame's PNG in base64, or "" for none.
        const data = await new Promise<string>((resolve) => {
          const t = setTimeout(() => resolve(""), 5000);
          shot.once("Page.screencastFrame", (f) => {
            clearTimeout(t);
            shot
              .send("Page.screencastFrameAck", { sessionId: f.sessionId })
              .catch(() => {});
            resolve(f.data);
          });
          void shot.send("Page.startScreencast", {
            format: "png",
            maxWidth: width,
            maxHeight: 4000,
          });
        });
        await shot.send("Page.stopScreencast").catch(() => {});
        await shot.detach().catch(() => {});
        // Frames are for review, never a reason to fail the flow.
        if (data === "") {
          console.log(`WARN no frame for ${name} at ${width} ${scheme}`);
          continue;
        }
        writeFileSync(
          join(shots, `${name}-${width}-${scheme}.png`),
          Buffer.from(data, "base64"),
        );
      }
    if (size !== null) await page.setViewportSize(size);
    await page.emulateMedia({ colorScheme: null });
  };
  const axe = async (page: Page, what: string) => {
    // Through DevTools, not an inline <script>: the page's CSP refuses those, as it should.
    await page.evaluate(`${axeSource}\n;undefined`);
    const v = await page.evaluate(async () => {
      const r = await window.axe.run(document, {
        runOnly: {
          type: "tag",
          values: [
            "wcag2a",
            "wcag2aa",
            "wcag21a",
            "wcag21aa",
            "wcag22aa",
            "best-practice",
          ],
        },
      });
      return r.violations.map((x) => `${x.id}: ${x.help}`);
    });
    expect(v.length === 0, `${what} isn't axe-clean: ${v.join("; ")}`);
    await frame(page, what.replace(/\W+/g, "-"));
  };
  try {
    await check(
      "browser: ada claims the instance with Acme SSO, chooses a username, sets the policy",
      async () => {
        const ctx = await browser.newContext();
        const page = await ctx.newPage();
        await page.goto(`${BASE}/join/claim?code=${CLAIM}`);
        await axe(page, "claim page");
        await page
          .getByRole("button", { name: "Continue with Acme SSO" })
          .click();
        await page.getByRole("button", { name: "Continue as ada" }).click();
        await waitUrl(page, /\/join\?/);
        await axe(page, "username page");
        expect(
          (await page.getByLabel("Username").inputValue()) === "ada",
          "suggested username",
        );
        await page.getByRole("button", { name: "Create account" }).click();
        // The account is made, signed in; claiming is its own step (auth's POST /signin/claim).
        await waitUrl(page, /\/join\/claim/);
        await axe(page, "claim page, signed in");
        await page.getByRole("button", { name: "Claim as ada" }).click();
        await waitUrl(page, /\/settings\/instance\/sign-in\?claimed=1/);
        await page.getByText("Instance claimed.").waitFor();
        await axe(page, "sign-in settings");
        await page.getByLabel(/Email domains/).check();
        await page
          .getByLabel("Allowed email domains")
          .fill("acme.test\npartner.test");
        await page.getByRole("button", { name: "Save" }).nth(1).click();
        await page.getByText("Saved.").waitFor();
        // Sign-in methods with one identity (its unlink withheld, with the reason), then two.
        await page.goto(`${BASE}/settings/sign-in`);
        await page.getByText("Your only sign-in method").waitFor();
        await axe(page, "sign-in methods, one");
        await page.getByRole("button", { name: "Link GitHub" }).click();
        await page.getByRole("button", { name: "Continue as ada" }).click();
        await waitUrl(page, /\/settings\/sign-in\?linked=github/);
        await page
          .getByRole("link", { name: /Unlink/ })
          .first()
          .waitFor();
        await axe(page, "sign-in methods, two");
        const cookies = await ctx.cookies(BASE);
        adaJar = new Jar();
        for (const c of cookies) adaJar.m.set(c.name, c.value);
        expect((await me(adaJar))?.admin === true, "ada isn't admin");
        await adminFrom(adaJar);
        await ctx.close();
      },
    );
    await check("browser: a refused person sees why", async () => {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      await page.goto(`${BASE}/signin`);
      await axe(page, "sign-in page");
      await page.getByRole("button", { name: "Continue with GitHub" }).click();
      await page.getByRole("button", { name: "Continue as eve" }).click();
      await waitUrl(page, /\/join\/refused/);
      await page
        .getByRole("heading", {
          name: /eve@elsewhere.test isn't an address this instance accepts/,
        })
        .waitFor();
      await axe(page, "refused page");
      await ctx.close();
    });
    await check(
      "browser: an unverified email is refused through the pages, and a used claim link says so",
      async () => {
        const ctx = await browser.newContext();
        const page = await ctx.newPage();
        await page.goto(`${BASE}/settings/sign-in`);
        await waitUrl(page, /\/signin\?next=/);
        await page
          .getByRole("button", { name: "Continue with Acme SSO" })
          .click();
        await page.getByRole("button", { name: "Continue as una" }).click();
        await waitUrl(page, /\/join\/refused\?reason=email_unverified/);
        await page.goto(`${BASE}/join/claim?code=${CLAIM}`);
        await page.getByText("already has its administrator").waitFor();
        await ctx.close();
      },
    );
  } finally {
    await browser.close().catch(() => {});
  }
}
