#!/usr/bin/env node
// Sign-in end to end (docs/selfhost/signin.md), against the real host and a local identity provider that
// speaks real OIDC and GitHub's OAuth (tests/signin/mock-idp.ts):
//   - in a real browser ($PROGRAM_BROWSER; skipped without one): the first administrator claims
//     the instance through the claim link, chooses a username and sets the join policy; a person
//     joins with GitHub; links Google; every page on the way is axe-clean;
//   - over HTTP, the edge cases: bad and missing state, a replayed code, a wrong nonce, an expired
//     or forged ID token, unverified email, a disallowed domain, invite only, a second claim, a
//     cross-site start, linking someone else's identity, unlinking the last method, and that
//     tokens (agents', and people's fallback) still work.
//   node tests/signin/run.ts --serve      (starts the host on PORT or a free port)
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createWriteStream, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import type * as Playwright from "playwright-core";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright-core";
import { servePort } from "../port.ts";
import { startMockIdp } from "./mock-idp.ts";
import { serveSlot } from "../../scripts/serve-slots.ts";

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

async function check(name: string, fn: () => unknown) {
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
  },
});

async function serve(): Promise<ChildProcess> {
  const log = createWriteStream(join(tmp, "serve.log"));
  await serveSlot();
  const child = spawn("pnpm", ["acceptance:serve"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      ADMIN_CLAIM: CLAIM,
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
    child.on("exit", (c) =>
      reject(new Error(`serve exited ${c}; see ${join(tmp, "serve.log")}`)),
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
async function req(
  method: string,
  url: string,
  { jar, form, json, auth, origin = BASE }: ReqOpts = {},
) {
  const headers: Record<string, string> = {};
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
    u.pathname === "/signin/refused" &&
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
}
const api = async (
  method: string,
  path: string,
  body?: unknown,
  auth: string | undefined = `Bearer ${TOKEN}`,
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
/** The fields of /api/me these checks read. */
/** An identity of /api/me/identities. */
interface Identity {
  provider: string;
  subject: string;
}
interface Me {
  name: string;
  admin: boolean;
}
const me = async (jar: Jar): Promise<Me | null> => {
  const r = await req("GET", "/api/me", { jar });
  return r.status === 200 ? (r.json() as Promise<Me>) : null;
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
      const f = await signIn("google", "bob");
      refused(f.to, "invite", "google");
    },
  );

  await check(
    "claim: a wrong code is refused before leaving for the provider",
    async () => {
      const r = await req("POST", "/signin/oidc", {
        form: { intent: "claim", code: "nope" },
      });
      expect(
        r.status === 303 && loc(r) === "/signin/claim?error=code",
        `${r.status} ${loc(r)}`,
      );
    },
  );

  await check(
    "claim link: the code moves into an HttpOnly cookie, out of the URL, and the link's response sends no Referer",
    async () => {
      const jar = new Jar();
      const r = await req("GET", `/signin/claim?code=${CLAIM}`, { jar });
      expect(
        r.status === 303 && loc(r) === "/signin/claim",
        `${r.status} ${loc(r)}`,
      );
      expect(
        r.headers.get("referrer-policy") === "no-referrer",
        `link referrer-policy: ${r.headers.get("referrer-policy")}`,
      );
      const set = r.headers
        .getSetCookie()
        .find((c) => c.startsWith("githost_claim="));
      expect(
        set !== undefined && /HttpOnly/i.test(set) && /Max-Age=\d+/.test(set),
        `claim cookie: ${set}`,
      );
      const page = await req("GET", "/signin/claim", { jar });
      expect(
        !(await page.text()).includes(CLAIM),
        "the page has the code in it",
      );
      // The start takes the code from the cookie (the page's form doesn't carry it).
      const s = await req("POST", "/signin/oidc", {
        jar,
        form: { intent: "claim" },
      });
      expect(
        s.status === 303 && !loc(s).startsWith("/signin/claim"),
        `start from the cookie: ${s.status} ${loc(s)}`,
      );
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
          f.to.startsWith(
            "/signin/username?provider=oidc&login=ada&as=ada%40acme.test&claim=1",
          ),
          f.to,
        );
        expect(
          (await joinAs(f.jar, "ada")) ===
            "/settings/instance/sign-in?claimed=1",
          "join",
        );
        const m = await me(f.jar);
        expect(m?.name === "ada" && m.admin === true, JSON.stringify(m));
        adaJar = f.jar;
      },
    );
  }

  await check("a second claim, by anyone, does nothing", async () => {
    const r = await api("GET", "/api/signin", undefined, undefined);
    expect(r.body.claim === false, "claim still open");
    const f = await signIn("github", "eve", { intent: "claim", code: CLAIM });
    expect(f.to === "/signin/claim?error=claimed", f.to);
  });

  await check(
    "join policy: only administrators may read or set it",
    async () => {
      const bobby = await api("POST", "/api/principals", {
        name: "tokenperson",
        kind: "human",
      });
      expect(bobby.status === 201, `create person: ${bobby.status}`);
      const t = await api(
        "POST",
        "/api/session",
        { name: "tokenperson", token: bobby.body.token },
        undefined,
      );
      expect(
        t.status === 201,
        `token sign-in for a person (the fallback) still works: ${t.status}`,
      );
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
    const f = await signIn("google", "una");
    refused(f.to, "email_unverified", "google");
  });

  await check(
    "domains: bob joins with GitHub (suggested username from GitHub's login), and signs in again later",
    async () => {
      let f = await signIn("github", "bob", { next: "/settings/sign-in" });
      expect(
        f.to.startsWith("/signin/username?provider=github&login=bob-gh"),
        f.to,
      );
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
      const f = await signIn("google", "bob");
      refused(f.to, "email_in_use", "google");
    },
  );

  await check("link: bob links Google; then signs in with either", async () => {
    const f = await signIn("google", "bob", { jar: bobJar, intent: "link" });
    expect(f.to === "/settings/sign-in?linked=google", f.to);
    const ids = await req("GET", "/api/me/identities", { jar: bobJar }).then(
      (r) => r.json() as Promise<Identity[]>,
    );
    expect(
      ids
        .map((i) => i.provider)
        .sort()
        .join() === "github,google",
      JSON.stringify(ids),
    );
    const g = await signIn("google", "bob");
    expect(g.to === "/" && (await me(g.jar))?.name === "bob", g.to);
  });

  await check("link: someone else's identity can't be taken over", async () => {
    const f = await signIn("oidc", "ada", { jar: bobJar, intent: "link" });
    expect(f.to === "/settings/sign-in?error=linked_other", f.to);
  });

  await check("link needs a session, from this browser", async () => {
    const r = await req("POST", "/signin/google", { form: { intent: "link" } });
    expect(
      r.status === 303 && loc(r).startsWith("/signin?next="),
      `${r.status} ${loc(r)}`,
    );
  });

  await check("unlink: one of two, then never the last", async () => {
    const ids = await req("GET", "/api/me/identities", { jar: bobJar }).then(
      (r) => r.json() as Promise<Identity[]>,
    );
    const g = ids.find((i) => i.provider === "google");
    const r1 = await req(
      "DELETE",
      `/api/me/identities/google/${encodeURIComponent(g!.subject)}`,
      { jar: bobJar, json: {} },
    );
    expect(r1.status === 204, `unlink: ${r1.status}`);
    const gh = ids.find((i) => i.provider === "github");
    const r2 = await req(
      "DELETE",
      `/api/me/identities/github/${encodeURIComponent(gh!.subject)}`,
      { jar: bobJar, json: {} },
    );
    expect(r2.status === 409, `last: ${r2.status}`);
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
      expect(
        f.to.startsWith("/signin/username?provider=github&login=carol"),
        f.to,
      );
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
      const f = await toCallback("google", "bob");
      const u = new URL(f.callback);
      // A different first character: "x" over a state that starts with "x" would change nothing.
      const st = u.searchParams.get("state") ?? "";
      u.searchParams.set(
        "state",
        (st.startsWith("x") ? "y" : "x") + st.slice(1),
      );
      let r = await req("GET", u.toString(), { jar: f.jar });
      expect(loc(r) === "/signin?error=state", `tampered: ${loc(r)}`);
      const g = await toCallback("google", "bob");
      r = await req("GET", g.callback, { jar: new Jar() });
      expect(loc(r) === "/signin?error=state", `no cookie: ${loc(r)}`);
      const h = await toCallback("github", "bob");
      r = await req("GET", h.callback.replace("/github/", "/google/"), {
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
    const r0 = await req("POST", "/signin/google", {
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
          "/signin/refused?reason=domain&provider=github&as=eve%40elsewhere.test",
        )
      ).text();
      expect(shown.includes("eve@elsewhere.test"), "an address isn't shown");
      const crafted = await (
        await req(
          "GET",
          "/signin/refused?reason=domain&provider=github&as=Your+account+is+suspended",
        )
      ).text();
      expect(
        !crafted.includes("Your account is suspended"),
        "a crafted sentence is shown",
      );
    },
  );

  await check(
    "Google: a company address on a personal account (no hd) isn't verified for the domain",
    async () => {
      await api("PUT", "/api/admin/signin", {
        join: "domains",
        domains: ["acme.test"],
      });
      const f = await signIn("google", "mallory");
      refused(f.to, "email_unverified", "google");
      await api("PUT", "/api/admin/signin", { join: "invite", domains: [] });
    },
  );

  await check(
    "the session cookie is read under its https name too (__Host-githost_session)",
    async () => {
      const f = await signIn("github", "bob");
      const v = f.jar.m.get("githost_session");
      expect(v !== undefined, "no session cookie");
      const res = await fetch(`${BASE}/api/me`, {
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
      const r = await req("GET", "/api/me", {
        auth: `Basic ${Buffer.from(`signin-agent:${a.body.token}`).toString("base64")}`,
      });
      expect(r.status === 200, `basic: ${r.status}`);
      const s = await api(
        "GET",
        "/api/me/identities",
        undefined,
        `Bearer ${a.body.token}`,
      );
      expect(s.status === 403, `an agent has no identities: ${s.status}`);
    },
  );
  // Last: it uses up this address's sign-up allowance for the next minute.
  await check(
    "sign-ups are limited per address: past the limit, 429 with the username page saying so",
    async () => {
      await api("PUT", "/api/admin/signin", { join: "open", domains: [] });
      const f = await signIn("github", "zed");
      await api("PUT", "/api/admin/signin", { join: "invite", domains: [] });
      expect(f.to.startsWith("/signin/username"), `not a new person: ${f.to}`);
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
        if (r.status === 429) break;
        expect(r.status === 303, `attempt ${i}: ${r.status}`);
      }
      expect(r.status === 429, `never limited: ${r.status}`);
      expect(
        r.headers.get("retry-after") === "60",
        `retry-after: ${r.headers.get("retry-after")}`,
      );
      expect(
        (await r.text()).includes("Too many sign-ups from here"),
        "the page doesn't say why",
      );
    },
  );
} finally {
  stop();
}
console.log(failures > 0 ? `${failures} FAILED` : "all passed");
process.exit(failures > 0 ? 1 : 0);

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
  const browser = await chromium.connectOverCDP(cdp);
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
        await page.goto(`${BASE}/signin/claim?code=${CLAIM}`);
        await axe(page, "claim page");
        await page
          .getByRole("button", { name: "Continue with Acme SSO" })
          .click();
        await page.getByRole("button", { name: "Continue as ada" }).click();
        await waitUrl(page, /\/signin\/username/);
        await axe(page, "username page");
        expect(
          (await page.getByLabel("Username").inputValue()) === "ada",
          "suggested username",
        );
        await page.getByRole("button", { name: /claim this instance/ }).click();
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
        await page.getByRole("button", { name: "Link Google" }).click();
        await page.getByRole("button", { name: "Continue as ada" }).click();
        await waitUrl(page, /\/settings\/sign-in\?linked=google/);
        await page
          .getByRole("link", { name: /Unlink/ })
          .first()
          .waitFor();
        await axe(page, "sign-in methods, two");
        const cookies = await ctx.cookies(BASE);
        adaJar = new Jar();
        for (const c of cookies) adaJar.m.set(c.name, c.value);
        expect((await me(adaJar))?.admin === true, "ada isn't admin");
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
      await waitUrl(page, /\/signin\/refused/);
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
        await waitUrl(page, /\/signin\/refused\?reason=email_unverified/);
        await page.goto(`${BASE}/signin/claim?code=${CLAIM}`);
        await page.getByText("already has its administrator").waitFor();
        await ctx.close();
      },
    );
  } finally {
    await browser.close().catch(() => {});
  }
}
