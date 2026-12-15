// UI tests: build the Astro Worker, run it in workerd (one Miniflare, scripts/workers.ts) against a
// mock of the JSON API (test/mock), drive it with a real Chrome, and require every page to be axe-clean
// (WCAG 2.2 A/AA plus best practices) in both light and dark themes.
//
// The in-browser checks are opt-in: they run only with UI_TEST_BROWSER=1 (scripts/gate.ts sets it
// when the change touches pages), so a bare `node --test` starts no Chrome. Then the platform
// browser ($PROGRAM_BROWSER) when set, else a local Chrome ($CHROME_PATH or the usual install
// locations); without either they skip. UI_TEST_AXE_OFF=rule,rule turns named axe rules off.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import type { Miniflare } from "miniflare";
import type * as Playwright from "playwright-core";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext } from "playwright-core";
import { MOVED, docsHref, movedTo } from "../src/lib/docs/sections.ts";
import { startWorkers } from "../../../scripts/workers.ts";

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, "..");
const require = createRequire(import.meta.url);
const playwright = () => require("playwright-core") as typeof Playwright;

// What page.evaluate() callbacks run against: the page's own globals (this tsconfig has no DOM lib).
interface PageElement {
  open: boolean;
  tagName: string;
  children: Iterable<PageElement>;
}
interface AxeNode {
  target: string[];
  failureSummary: string;
}
interface AxeViolation {
  id: string;
  impact: string;
  help: string;
  nodes: AxeNode[];
}
interface AxeResult {
  violations: AxeViolation[];
}
declare const document: {
  activeElement: { id: string } | null;
  querySelectorAll(selector: string): {
    forEach(cb: (el: PageElement) => void): void;
  };
};
declare const getComputedStyle: (el: unknown) => {
  outlineStyle: string;
  position: string;
};
declare const axe: {
  run(context: unknown, options: object): Promise<AxeResult>;
};

// The slice of jsdom the audit below uses (the package ships no types here).
interface JsdomWindow {
  document: {
    querySelector(selector: string): { textContent: string | null } | null;
    querySelectorAll(selector: string): {
      forEach(cb: (el: PageElement) => void): void;
    };
  };
  axe: { run(context: unknown, options: object): Promise<AxeResult> };
  eval(source: string): void;
  close(): void;
}
interface Jsdom {
  JSDOM: new (html: string, options: object) => { window: JsdomWindow };
  VirtualConsole: new () => object;
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.find((p) => p !== undefined && existsSync(p));
}

// Pages as ada sees them, signed in; "signed out" pages as a stranger does (/signin's form is
// only shown signed out: signed in, it says who you are).
const PAGES: readonly (readonly [
  path: string,
  heading: string,
  who?: "signed out",
])[] = [
  ["/signin", "Sign in", "signed out"],
  ["/signin", "You're already signed in"],
  ["/", "Home"],
  ["/repos", "Repositories"],
  ["/orgs", "Your organizations"],
  ["/organizations/new", "Create a new organization"],
  ["/pulls", "Pull requests"],
  ["/agents", "Users and agents"],
  ["/agents/builder-1", "builder-1"],
  ["/activity", "Activity"],
  ["/agents/builder-1?confirm=rotate", "builder-1"],
  ["/agents/builder-1?confirm=revoke", "builder-1"],
  ["/agents/old-bot", "old-bot"],
  ["/acceptance/atlas", "atlas"],
  ["/acceptance/empty-repo", "empty-repo"],
  ["/acceptance/atlas/log", "Ref log"],
  ["/acceptance/atlas/commits", "Commits"],
  [
    `/acceptance/atlas/commit/${"a1".repeat(20)}`,
    "parse: split on commas outside quotes",
  ],
  // A folder is the repository's page, as its front page is: its name is the h1.
  ["/acceptance/atlas/tree?ref=refs/heads/main", "atlas"],
  ["/acceptance/atlas/tree?ref=refs/heads/main&path=src", "atlas"],
  ["/acceptance/atlas/blob?ref=refs/heads/main&path=README.md", "README.md"],
  ["/acceptance/atlas/pulls", "Pull requests"],
  ["/acceptance/atlas/pulls?state=all", "Pull requests"],
  ["/acceptance/atlas/pull/3", "Quote-aware CSV parsing"],
  ["/acceptance/atlas/pull/3/files", "Quote-aware CSV parsing"],
  ["/acceptance/atlas/pull/3/commits", "Quote-aware CSV parsing"],
  ["/acceptance/atlas/pull/2", "Document the parse API"],
  ["/acceptance/atlas/pull/1", "Initial parser"],
  ["/acceptance/atlas/issues", "Issues"],
  ["/acceptance/atlas/issues?state=closed", "Issues"],
  ["/acceptance/atlas/issues/new", "New issue"],
  ["/acceptance/atlas/issues/5", "Empty input crashes parse()"],
  ["/acceptance/empty-repo/issues", "Issues"],
  ["/acceptance/nope", "Page not found"],
  ["/docs", "Start here"],
  ["/docs/api/auth", "Authentication"],
  ["/docs/using/ci", "Actions"],
  ["/docs/selfhost/signin", "Sign-in"],
  ["/docs/search?q=merge+queue", "Search the docs"],
  ["/docs/search?q=zzqqxx", "Search the docs"],
  ["/docs/API.md", "No docs page at this address"],
];

const chromePath = findChrome();
let server: Miniflare | undefined;
let base: string;
let browser: Browser | undefined;
let browserError = "no Chrome found (set CHROME_PATH)";

const state = join(tmpdir(), `githost-web-test-${process.pid}`);
// Backstop: however the run ends, its persisted state goes (after() does it in order first).
process.on("exit", () => {
  try {
    rmSync(state, { recursive: true, force: true });
  } catch {}
});

before(async () => {
  execFileSync(
    process.execPath,
    [join(app, "node_modules/astro/bin/astro.mjs"), "build", "--silent"],
    {
      cwd: app,
      env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  // The mock gateway first, as the real one is: it gets every request and passes all but /api to
  // the UI. Its TypeScript is stripped, not bundled: each file is a module of its own.
  const mock = (file: string) => ({
    type: "esm" as const,
    contents: stripTypeScriptTypes(
      readFileSync(join(here, "mock", file), "utf8"),
    ),
  });
  let out = "";
  server = await startWorkers({
    workers: [
      {
        config: {
          name: "githost-gateway",
          compatibilityDate: "2026-12-01",
          env: { WebService: { type: "worker", worker: "githost-web" } },
          manifest: {
            mainModule: "api.ts",
            modules: {
              "api.ts": mock("api.ts"),
              "collab.ts": mock("collab.ts"),
            },
          },
        },
      },
      { dir: app, text: {} },
    ],
    port: 0,
    persist: join(state, "workers"),
    onLog: (l) => (out += `${l}\n`),
  });
  base = (await server.ready).origin;
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      const res = await fetch(`${base}/signin`);
      if (res.ok) break;
    } catch {}
    if (Date.now() > deadline)
      throw new Error(`the UI didn't come up:\n${out}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  const programBrowser = process.env.PROGRAM_BROWSER ?? "";
  const requireBrowser = (process.env.REQUIRE_BROWSER ?? "") !== "";
  if (process.env.UI_TEST_BROWSER !== "1") {
    // Off unless asked for (scripts/gate.ts asks when the change touches pages): no browser at
    // all, so nothing keeps the owner's display awake; the jsdom audit below still runs.
    browserError = "in-browser checks off (UI_TEST_BROWSER=1 runs them)";
  } else if (programBrowser !== "") {
    // The platform browser, a DevTools endpoint that reaches loopback: no local Chrome launch.
    const { chromium } = playwright();
    try {
      browser = await chromium.connectOverCDP(programBrowser);
    } catch (e) {
      if (requireBrowser) throw e;
      browserError = `PROGRAM_BROWSER: ${String((e as Error).message).split("\n")[0]}`;
    }
  } else if (chromePath !== undefined) {
    const { chromium } = playwright();
    try {
      browser = await chromium.launch({
        executablePath: chromePath,
        headless: true,
      });
    } catch (e) {
      // Some sandboxes (macOS Seatbelt) forbid Chromium's mach-port rendezvous. Say so; the
      // jsdom audit below still runs. Set REQUIRE_BROWSER=1 to make this fatal.
      if (requireBrowser) throw e;
      browserError = String((e as Error).message).split("\n")[0] ?? "";
      console.warn(
        `warning: Chrome would not start, skipping in-browser checks: ${browserError}`,
      );
    }
  }
});

after(async () => {
  await browser?.close();
  await server?.dispose();
  // The Workers' persisted state (DO and R2 storage): runs left behind fill the disk.
  rmSync(state, { recursive: true, force: true, maxRetries: 3 });
});

void describe("server rendering", () => {
  void test("the front page sorts pull requests into ready to merge, open questions and in progress, each with its act", async () => {
    const html = await (
      await fetch(`${base}/`, { headers: { cookie: "githost_session=s-ada" } })
    ).text();
    const section = (id: string) =>
      html.split(`id="${id}"`)[1]?.split("</section>")[0] ?? "";
    assert.match(
      section("ready-h"),
      /Document the parse API[\s\S]*Merge<span class="sr-only"[^>]*> Document the parse API/,
    );
    assert.match(
      section("await-h"),
      /Speed up quoting[\s\S]*Review<span class="sr-only"[^>]*> on Speed up quoting/,
    );
    assert.match(
      section("blocked-h"),
      /Quote-aware CSV parsing[\s\S]*src\/parse\.ts[\s\S]*Ask to rebase/,
    );
    assert.match(section("since-h"), /builder-1/);
  });

  void test("tokens: rotate and revoke only after a confirmation step; a new token is shown once, never in a URL", async () => {
    const get = (path: string) =>
      fetch(`${base}${path}`, {
        headers: { cookie: "githost_session=s-ada" },
      }).then((r) => r.text());
    assert.doesNotMatch(
      await get("/agents/builder-1"),
      /name="action" value="(rotate|revoke)"/,
    );
    assert.match(
      await get("/agents/builder-1?confirm=revoke"),
      /Yes, revoke access/,
    );
    const post = (action: string) =>
      fetch(`${base}/agents/builder-1`, {
        method: "POST",
        body: new URLSearchParams({ action }),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie: "githost_session=s-ada",
        },
        redirect: "manual",
      });
    const rotated = await post("rotate");
    assert.equal(rotated.status, 200);
    assert.match(await rotated.text(), /value="ghat_rotated_token"/);
    const revoked = await post("revoke");
    assert.equal(revoked.status, 303);
    assert.match(
      new URL(revoked.headers.get("location")!, base).searchParams.get("done")!,
      /revoked/,
    );
    assert.match(await get("/agents/old-bot"), /Issue a new token/);
  });

  void test("a person creates an organization they own, and a refused name is the form's error", async () => {
    const cookie = "githost_session=s-ada";
    const create = (login: string, extra: Record<string, string> = {}) =>
      fetch(`${base}/organizations/new`, {
        method: "POST",
        body: new URLSearchParams({ login, name: "", base: "write", ...extra }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const form = await (
      await fetch(`${base}/organizations/new`, { headers: { cookie } })
    ).text();
    assert.match(form, /will be its owner/);
    assert.match(form, /value="read" checked/);
    // The "+" menu offers it, and so does /orgs.
    const home = await (
      await fetch(`${base}/`, { headers: { cookie } })
    ).text();
    assert.match(home, /href="\/organizations\/new"/);
    const made = await create("lab");
    assert.equal(made.status, 303);
    assert.equal(made.headers.get("location"), "/lab");
    const taken = await create("taken", { name: "Our lab" });
    assert.equal(taken.status, 200);
    const again = await taken.text();
    assert.match(again, /taken is taken: choose another name/);
    // The name is what's wrong: its field says so too, and takes focus.
    assert.match(again, /id="org-login"[^>]*aria-invalid="true"/);
    // What was typed stays.
    assert.match(again, /value="Our lab"/);
    assert.match(again, /value="write" checked/);
    const reserved = await (await create("settings")).text();
    assert.match(reserved, /is reserved/);
  });

  void test("signed out, a repository the API refuses is not found; other pages redirect to sign-in", async () => {
    // The mock answers every signed-out API call 401, as the gateway does for a private repository.
    const repo = await fetch(`${base}/acceptance/atlas`, {
      redirect: "manual",
    });
    assert.equal(repo.status, 404);
    const res = await fetch(`${base}/repos`, { redirect: "manual" });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/signin?next=%2Frepos");
  });

  void test("an acceptance repository's bare name leads its readers to its page, and is not found for anyone else", async () => {
    const get = (path: string, cookie?: string) =>
      fetch(`${base}${path}`, {
        redirect: "manual",
        headers: cookie === undefined ? {} : { cookie },
      });
    // ada reads atlas: /atlas is its page, at its address.
    const read = await get("/atlas?tab=x", "githost_session=s-ada");
    assert.equal(read.status, 302);
    assert.equal(read.headers.get("location"), "/acceptance/atlas?tab=x");
    // A stranger can't read it: the same not-found page as for a name that's nothing at all.
    for (const [path, cookie] of [
      ["/atlas", undefined],
      ["/nothing-here", undefined],
      ["/nothing-here", "githost_session=s-ada"],
    ] as const) {
      const res = await get(path, cookie);
      assert.equal(res.status, 404, `${path} ${cookie ?? "signed out"}`);
    }
  });

  void test("signed out, a profile shows what's public, and one with nothing public is not found", async () => {
    const get = (path: string) =>
      fetch(`${base}${path}`, { redirect: "manual" });
    // A person with a public repository: their profile and that repository, at /<login> as at
    // /agents/<login>, with no sign-in.
    for (const path of ["/grace", "/agents/grace"]) {
      const res = await get(path);
      assert.equal(res.status, 200, path);
      const page = await res.text();
      assert.match(page, /<h1 class="profile-login"[^>]*>Grace</, path);
      assert.match(page, /href="\/grace\/notes"[^>]*>notes</, path);
    }
    // No such login, a person with nothing public, an organization with nothing public: the same
    // not-found page, so a private organization's existence doesn't leak.
    for (const path of [
      "/nobody",
      "/hopper",
      "/agents/hopper",
      "/quiet",
      "/agents/nobody",
    ]) {
      const res = await get(path);
      assert.equal(res.status, 404, path);
      assert.match(await res.text(), /Page not found/, path);
    }
    // An agent says whose it is; its repository says when it last changed, with no push yet.
    const scout = await (await get("/agents/scout")).text();
    assert.match(
      scout,
      /class="profile-owner"[^>]*>for <a href="\/grace"[^>]*>grace</,
    );
    assert.match(scout, /Updated <time/);
    // An organization shows a stranger its Overview, and no tab that leads to a sign-in or a 404.
    const lab = await get("/lab");
    assert.equal(lab.status, 200);
    const labPage = await lab.text();
    assert.match(labPage, /href="\/lab\/bench"/);
    assert.doesNotMatch(labPage, />Members</);
    // The not-found page's Sign in comes back to the address asked for.
    // Through each way a page reaches it: a login that's nothing (the profile's rewrite), a
    // repository the API refuses (load()'s rewrite), with the query kept; /404 itself has no way back.
    for (const [path, next] of [
      ["/nobody", "%2Fnobody"],
      ["/nobody?tab=repositories", "%2Fnobody%3Ftab%3Drepositories"],
      ["/acceptance/atlas/issues", "%2Facceptance%2Fatlas%2Fissues"],
    ] as const) {
      const res = await get(path);
      assert.equal(res.status, 404, path);
      assert.match(
        await res.text(),
        new RegExp(`href="/signin\\?next=${next}"`),
        path,
      );
    }
    assert.match(await (await get("/404")).text(), /href="\/signin"/);
    // An agent's sessions, and the pages of one's own, still ask to sign in, with a way back.
    const sessions = await get("/agents/grace/sessions");
    assert.equal(sessions.status, 303);
    assert.equal(
      sessions.headers.get("location"),
      "/signin?next=%2Fagents%2Fgrace%2Fsessions",
    );
  });

  void test("a bad token is refused, a good one sets an HttpOnly session cookie", async () => {
    const form = (token: string) => new URLSearchParams({ name: "ada", token });
    const headers = {
      origin: base,
      "content-type": "application/x-www-form-urlencoded",
    };
    const bad = await fetch(`${base}/signin`, {
      method: "POST",
      body: form("nope"),
      headers,
      redirect: "manual",
    });
    assert.equal(bad.status, 401);
    assert.match(await bad.text(), /don&#39;t match|don't match/);
    const ok = await fetch(`${base}/signin?next=/reviews`, {
      method: "POST",
      body: form("secret"),
      headers,
      redirect: "manual",
    });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get("location"), "/reviews");
    assert.match(
      ok.headers.get("set-cookie") ?? "",
      /githost_session=s-ada;.*HttpOnly/i,
    );
  });

  void test("sign-in never redirects off-site", async () => {
    const headers = {
      origin: base,
      "content-type": "application/x-www-form-urlencoded",
    };
    const res = await fetch(`${base}/signin?next=//evil.example/`, {
      method: "POST",
      body: new URLSearchParams({ name: "ada", token: "secret" }),
      headers,
      redirect: "manual",
    });
    assert.equal(res.headers.get("location"), "/");
  });

  void test("cross-origin form posts are refused", async () => {
    const res = await fetch(`${base}/acceptance/atlas/pull/2`, {
      method: "POST",
      body: new URLSearchParams({ action: "merge" }),
      headers: {
        origin: "http://evil.example",
        "content-type": "application/x-www-form-urlencoded",
        cookie: "githost_session=s-ada",
      },
      redirect: "manual",
    });
    assert.equal(res.status, 403);
  });

  void test("review actions post, then redirect with the outcome", async () => {
    const post = (id: number, body: Record<string, string>) =>
      fetch(`${base}/acceptance/atlas/pull/${id}`, {
        method: "POST",
        body: new URLSearchParams(body),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie: "githost_session=s-ada",
        },
        redirect: "manual",
      });
    const outcome = (res: Response) =>
      new URL(res.headers.get("location")!, base).searchParams;
    const c = await post(3, { action: "comment", body: "Please add a test." });
    assert.equal(c.status, 303);
    assert.match(outcome(c).get("done")!, /^Comment posted/);
    const m = await post(3, { action: "merge" });
    assert.match(outcome(m).get("failed")!, /conflicts in src\/parse\.ts/);
    const ok = await post(2, { action: "merge" });
    assert.match(
      outcome(ok).get("done")!,
      /^Merged into main as [0-9a-f]{8}\./,
    );
    const inline = await post(4, {
      action: "verdict",
      verdict: "approve",
      return: "/",
      title: "Speed up quoting",
    });
    assert.equal(inline.headers.get("location")!.split("?")[0], "/");
    assert.match(outcome(inline).get("done")!, /^“Speed up quoting”: Approved/);
    const offsite = await post(4, {
      action: "verdict",
      verdict: "approve",
      return: "//evil.example/",
    });
    assert.match(
      offsite.headers.get("location")!,
      /^\/acceptance\/atlas\/pull\/4\?/,
    );
    const page = await fetch(`${base}${ok.headers.get("location")!}`, {
      headers: { cookie: "githost_session=s-ada" },
    });
    const html = await page.text();
    assert.match(html, /role="status"/);
    assert.match(html, /Merged into main as cccccccc\./);
  });
});

void describe("docs", () => {
  // Prerendered pages are static assets (no Worker at all); /docs/search runs in the Worker and
  // must call nothing: the middleware counts every API call into x-githost-web-subrequests.
  void test("docs are readable signed out and make no subrequests", async () => {
    for (const path of [
      "/docs",
      "/docs/api/auth",
      "/docs/using/ci",
      "/docs/contributing/architecture",
      "/docs/search?q=push+refused",
      "/docs/search.json?q=token",
    ]) {
      const res = await fetch(base + path, { redirect: "manual" });
      assert.equal(res.status, 200, path);
      const used = res.headers.get("x-githost-web-subrequests");
      assert.ok(used === null || used === "0", `${path}: ${used} subrequests`);
    }
    const hits = (await (
      await fetch(`${base}/docs/search.json?q=merge+queue`)
    ).json()) as { hits: { href: string }[] };
    assert.ok(hits.hits.some((h) => h.href === "/docs/api/pulls#merge-queue"));
    const page = await (await fetch(`${base}/docs/search?q=self-host`)).text();
    assert.match(page, /<mark>self-?host/i);
    // The header: a server island the static page asks for. Its prerendered fallback is Sign in
    // alone (it can't ask whether joining is open); signed out, the island asks (one call) and adds
    // Get started where it is; signed in, the app's own (the avatar menu), at the shell's calls.
    const home = await (await fetch(`${base}/docs`)).text();
    const island = /fetch\("(\/_server-islands\/DocsHeader\?[^"]+)"/.exec(
      home,
    )?.[1];
    assert.ok(island !== undefined, "no header island on /docs");
    assert.match(home, /<header class="app-header">[\s\S]*?Sign in/);
    assert.doesNotMatch(
      /<header class="app-header">[\s\S]*?<\/header>/.exec(home)?.[0] ?? "",
      /Get started/,
    );
    const out = await fetch(base + island);
    assert.equal(out.status, 200);
    // Signed out, the island asks one thing: whether joining is open (for Get started).
    assert.equal(out.headers.get("x-githost-web-subrequests"), "1");
    assert.match(out.headers.get("cache-control") ?? "", /private/);
    const outHtml = await out.text();
    // Both ways in come back to the page, not to the island.
    assert.match(outHtml, /href="\/signin\?next=%2Fdocs"[^>]*>Sign in/);
    // The mock enables no sign-in provider, so joining is closed: the island says Sign in alone too.
    assert.doesNotMatch(outHtml, /Get started/);
    // Signed out, only what works: the brand, Docs (current here), Sign in (and Get started where
    // joining is open); no
    // sections, which would each ask to sign in, and no search, which finds nothing signed out.
    assert.match(outHtml, /href="\/docs" aria-current="page"/);
    assert.doesNotMatch(
      outHtml,
      />Overview<|>Repositories<|>Activity<|Search or jump to/,
    );
    const signedIn = await fetch(base + island, {
      headers: { cookie: "githost_session=s-ada" },
    });
    assert.ok(Number(signedIn.headers.get("x-githost-web-subrequests")) <= 2);
    assert.match(await signedIn.text(), /Account: ada/);
    // An address with no page: a docs 404 offering search for its words, still calling nothing.
    const miss = await fetch(`${base}/docs/using/rotate-a-token`, {
      redirect: "manual",
    });
    assert.equal(miss.status, 404);
    assert.equal(miss.headers.get("x-githost-web-subrequests"), "0");
    assert.match(
      await miss.text(),
      /No docs page at this address[\s\S]*value="using rotate a token"/,
    );
    // A page that moved: 301 to where it went, still calling nothing.
    for (const [old, to] of Object.entries(MOVED)) {
      const res = await fetch(base + docsHref(old), { redirect: "manual" });
      assert.equal(res.status, 301, old);
      assert.equal(res.headers.get("location"), movedTo(docsHref(old)), old);
      assert.ok(
        res.headers.get("location")!.startsWith(docsHref(to.split("#")[0]!)),
        old,
      );
      assert.equal(res.headers.get("x-githost-web-subrequests"), "0");
    }
  });

  void test("every docs page has its h1, and every /docs link and #anchor in it resolves", () => {
    // The prerendered pages, as built (build.format "file": /docs/api/auth is docs/api/auth.html),
    // among the Build Output's assets.
    const root = join(app, ".cloudflare/output/v1/workers/default/assets");
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true }))
        if (e.isDirectory()) walk(join(dir, e.name));
        else if (e.name.endsWith(".html")) files.push(join(dir, e.name));
    };
    walk(join(root, "docs"));
    files.push(join(root, "docs.html"));
    const route = (file: string): string =>
      file.slice(root.length).replace(/\.html$/, "");
    const ids = new Map<string, Set<string>>();
    const html = new Map<string, string>();
    for (const f of files) {
      const h = readFileSync(f, "utf8");
      html.set(route(f), h);
      ids.set(
        route(f),
        new Set([...h.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!)),
      );
    }
    assert.ok(files.length > 30, `${files.length} pages`);
    const failures: string[] = [];
    for (const [from, h] of html) {
      if (!/<h1[\s>]/.test(h)) failures.push(`${from}: no h1`);
      if (!/<meta name="description" content="[^"]+"/.test(h))
        failures.push(`${from}: no meta description`);
      for (const [, href] of h.matchAll(/<a\s[^>]*href="([^"]+)"/g)) {
        const [path, hash] = href!.replace(/&amp;/g, "&").split("#") as [
          string,
          string | undefined,
        ];
        const target = path === "" ? from : path;
        if (
          !target.startsWith("/docs") ||
          target.startsWith("/docs/search") ||
          target.startsWith("/docs/shots/")
        )
          continue;
        const found = ids.get(target.replace(/\/$/, ""));
        if (found === undefined)
          failures.push(`${from}: ${href} (no such page)`);
        else if (
          hash !== undefined &&
          hash !== "" &&
          !found.has(decodeURIComponent(hash))
        )
          failures.push(`${from}: ${href} (no such anchor)`);
      }
    }
    // Every moved page (lib/docs/sections.ts MOVED): its old address is no page any more, and
    // where it went (page and anchor) is.
    for (const [old, to] of Object.entries(MOVED)) {
      if (html.has(docsHref(old))) failures.push(`MOVED ${old}: still a page`);
      const [page = "", hash] = to.split("#");
      const found = ids.get(docsHref(page));
      if (found === undefined)
        failures.push(`MOVED ${old} → ${to} (no such page)`);
      else if (hash !== undefined && !found.has(hash))
        failures.push(`MOVED ${old} → ${to} (no such anchor)`);
    }
    assert.deepEqual(failures, [], `\n${failures.join("\n")}`);
  });
});

void describe("axe in jsdom (structure, names, ARIA; no layout, so contrast is checked in contrast.test.ts)", () => {
  const axeSource = readFileSync(
    require.resolve("axe-core/axe.min.js"),
    "utf8",
  );
  void test("every page is axe-clean", async () => {
    const { JSDOM, VirtualConsole } = require("jsdom") as Jsdom;
    const failures: string[] = [];
    for (const [path, heading, who] of PAGES) {
      const res = await fetch(base + path, {
        headers:
          who === "signed out" ? {} : { cookie: "githost_session=s-ada" },
      });
      const html = await res.text();
      const dom = new JSDOM(html, {
        url: base + path,
        runScripts: "outside-only",
        pretendToBeVisual: true,
        virtualConsole: new VirtualConsole(),
      });
      const { window } = dom;
      const h1 = window.document.querySelector("h1")?.textContent?.trim() ?? "";
      if (!h1.includes(heading))
        failures.push(`${path}: h1 is "${h1}", expected "${heading}"`);
      window.document
        .querySelectorAll("details")
        .forEach((d) => (d.open = true));
      window.eval(axeSource);
      const result = await window.axe.run(window.document, {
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
        rules: { "color-contrast": { enabled: false } },
      });
      for (const v of result.violations)
        failures.push(
          `${path} ${v.id} (${v.impact}): ${v.help}\n    ${v.nodes
            .slice(0, 3)
            .map(
              (n) =>
                n.target.join(" ") +
                " — " +
                n.failureSummary.replace(/\n/g, " "),
            )
            .join("\n    ")}`,
        );
      window.close();
    }
    assert.deepEqual(failures, [], `\n${failures.join("\n")}`);
  });
});

void describe("in a browser", () => {
  const AXE_OFF = (process.env.UI_TEST_AXE_OFF ?? "")
    .split(",")
    .filter(Boolean);
  const axeSource = readFileSync(
    require.resolve("axe-core/axe.min.js"),
    "utf8",
  );

  async function signedIn(
    colorScheme: "light" | "dark",
    width = 1280,
  ): Promise<BrowserContext> {
    const ctx = await browser!.newContext({
      colorScheme,
      viewport: { width, height: width < 600 ? 844 : 900 },
    });
    const url = new URL(base);
    await ctx.addCookies([
      {
        name: "githost_session",
        value: "s-ada",
        domain: url.hostname,
        path: "/",
        httpOnly: true,
      },
    ]);
    return ctx;
  }

  // A desktop and a phone: target size and reflow faults often show at one width only.
  for (const scheme of ["light", "dark"] as const)
    for (const width of [1280, 390]) {
      void test(`every page is axe-clean (${scheme}, ${width})`, async (t) => {
        if (browser === undefined) return t.skip(browserError);
        const ctx = await signedIn(scheme, width);
        const signedInPage = await ctx.newPage();
        const out = await browser.newContext({
          colorScheme: scheme,
          viewport: { width, height: width < 600 ? 844 : 900 },
        });
        const signedOutPage = await out.newPage();
        const failures: string[] = [];
        for (const [path, heading, who] of PAGES) {
          const page = who === "signed out" ? signedOutPage : signedInPage;
          // "load", not "networkidle": the activity island long-polls, so the network is never idle.
          await page.goto(base + path, { waitUntil: "load" });
          const h1 = (await page.locator("h1").first().innerText()).trim();
          if (!h1.includes(heading))
            failures.push(`${path}: h1 is "${h1}", expected "${heading}"`);
          // Open collapsed content so it's audited too. An overlay (a menu or picker whose panel is
          // positioned over the page) opens alone in use and covers what's under it by design;
          // opened all at once they'd cover each other's neighbors, so those close again (their
          // markup is audited in jsdom above).
          await page.evaluate(() => {
            const all: PageElement[] = [];
            document.querySelectorAll("details").forEach((d) => all.push(d));
            for (const d of all) d.open = true;
            for (const d of all) {
              const overlay = [...d.children].some(
                (c) =>
                  c.tagName !== "SUMMARY" &&
                  ["absolute", "fixed"].includes(getComputedStyle(c).position),
              );
              if (overlay) d.open = false;
            }
          });
          // Through DevTools, not an inline <script>: the page's CSP refuses those, as it should.
          await page.evaluate(`${axeSource}\n;undefined`);
          const result = await page.evaluate(
            (off: string[]) =>
              axe.run(document, {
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
                rules: Object.fromEntries(
                  off.map((id) => [id, { enabled: false }]),
                ),
              }),
            AXE_OFF,
          );
          for (const v of result.violations)
            failures.push(
              `${path} [${scheme} ${width}] ${v.id} (${v.impact}): ${v.help}\n    ${v.nodes
                .slice(0, 3)
                .map(
                  (n) =>
                    n.target.join(" ") +
                    " — " +
                    n.failureSummary.replace(/\n/g, " "),
                )
                .join("\n    ")}`,
            );
        }
        await ctx.close();
        await out.close();
        assert.deepEqual(failures, [], `\n${failures.join("\n")}`);
      });
    }

  void test("keyboard: the first Tab reaches a visible skip link that moves focus to the content", async (t) => {
    if (browser === undefined) return t.skip(browserError);
    const ctx = await signedIn("light");
    const page = await ctx.newPage();
    await page.goto(`${base}/acceptance/atlas`);
    await page.keyboard.press("Tab");
    const skip = page.locator("a.skip");
    assert.equal(
      await skip.evaluate((el) => el === document.activeElement),
      true,
    );
    const box = await skip.boundingBox();
    assert.ok(
      box !== null && box.y >= 0,
      "skip link is on screen when focused",
    );
    const outline = await skip.evaluate(
      (el) => getComputedStyle(el).outlineStyle,
    );
    assert.notEqual(outline, "none", "focus is visible");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "main");
    await ctx.close();
  });

  void test("the activity island hydrates and polls the events API", async (t) => {
    if (browser === undefined) return t.skip(browserError);
    const ctx = await signedIn("light");
    const page = await ctx.newPage();
    const polled = page.waitForRequest(
      (r) => r.url().includes("/api/events?") && r.url().includes("after="),
    );
    await page.goto(`${base}/activity`);
    await polled;
    await page.getByRole("button", { name: "Pause updates" }).click();
    assert.equal(
      await page
        .getByRole("button", { name: "Resume updates" })
        .getAttribute("aria-pressed"),
      "true",
    );
    await ctx.close();
  });
});
