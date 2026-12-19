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
import { createRequire } from "node:module";
import type { Miniflare } from "miniflare";
import type * as Playwright from "playwright-core";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext } from "playwright-core";
import type * as Service from "@githost/auth/service";
import { makeKeys } from "../../../config/keys.ts";
import { MOVED, docsHref, movedTo } from "../src/lib/docs/sections.ts";
import { startWorkers } from "../../../scripts/workers.ts";
import {
  AGENT_SESSION,
  RUN_SESSION,
  LIMITED_SESSION,
  CHANGEOVER_SESSION,
  SESSION,
  TOKEN,
  TOKEN_SESSION,
  mockAuth,
} from "./mock/auth-worker.ts";
import { mockRepo, seedDirectory } from "./mock/repo-worker.ts";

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

/** The notification page's subrequests: identify, the unread count, three Inbox reads each with the directory's names, the reader's orgs, and what waits on them to merge (the review index and its authors' and repositories' names, 3). */
const SUBREQUESTS_NOTIFICATIONS = "13";

// Pages as ada sees them, signed in; "signed out" pages as a stranger does (/signin's form is
// only shown signed out: signed in, it says who you are); "joining" ones as someone new does,
// signed out with auth's join cookie, between the provider's answer and their username.
const PAGES: readonly (readonly [
  path: string,
  heading: string,
  who?: "signed out" | "joining",
])[] = [
  ["/signin", "Sign in", "signed out"],
  // Profiles as a stranger sees them: a person with a public repository, one with none, an agent.
  ["/grace", "Grace", "signed out"],
  ["/hopper", "hopper", "signed out"],
  ["/agents/acceptance/scout", "scout", "signed out"],
  ["/signin", "already signed in"],
  [
    "/join?provider=github&login=grace&as=grace%40example.com",
    "Welcome to",
    "joining",
  ],
  ["/join/claim?code=not-the-code", "This instance is set up"],
  ["/join/link?for=grace", "Sign in as grace"],
  ["/connect?req=r1", "Connect"],
  ["/connect?error=invalid_client", "Can't connect this app"],
  ["/settings/connections", "Connections"],
  ["/settings/sign-in", "Sign-in methods"],
  ["/settings/profile", "Profile"],
  ["/settings/repositories", "Repositories"],
  ["/orgs/acceptance/settings/repositories", "Deleted repositories"],
  ["/orgs", "Your organizations"],
  ["/orgs/acceptance/people", "Acceptance"],
  ["/acceptance/atlas/people", "Members"],
  ["/orgs/acceptance/teams", "Acceptance"],
  ["/acceptance", "Acceptance"],
  ["/acceptance/atlas/releases", "Releases"],
  ["/acceptance/atlas/releases/tag/v0.1", "First cut"],
  ["/acceptance/atlas/actions", "All workflows"],
  ["/acceptance/atlas/actions?workflow=1&status=failure", "CI"],
  ["/acceptance/atlas/actions/runs/11", "Parse quoted fields"],
  ["/acceptance/atlas/actions/runs/12", "Read headers"],
  ["/acceptance/atlas/actions/runs/13", "Fix the docs link"],
  ["/acceptance/atlas/actions/jobs/22", "test"],
  ["/settings/runners", "Where agents run"],
  ["/settings/runners/r1", "laptop"],
  ["/orgs/acceptance/settings/runners", "Runners"],
  ["/orgs/acceptance/agents", "Acceptance"],
  ["/orgs/acceptance/settings/agents", "Agents"],
  ["/settings/watching", "Watching"],
  ["/settings/notifications", "Notifications"],
  ["/settings/billing", "Billing"],
  ["/settings/billing?checkout=done", "Billing"],
  ["/settings/notifications?edit=d1", "Notifications"],
  ["/settings/notifications?confirm=remove&id=d1", "Notifications"],
  ["/orgs/acceptance/settings", "General"],
  ["/settings/codespaces", "Codespaces secrets"],
  ["/settings/codespaces?confirm=delete&name=NPM_TOKEN", "Codespaces secrets"],
  [
    "/settings/codespaces/secrets/new?name=ANTHROPIC_API_KEY&held=1&repo=acceptance/atlas&thread=acceptance/atlas%233",
    "New Codespaces secret",
  ],
  [
    "/settings/codespaces/secrets/DEPLOY_TOKEN/edit?already=1",
    "Update Codespaces secret",
  ],
  ["/orgs/acceptance/settings/secrets/actions", "Actions secrets"],
  [
    "/orgs/acceptance/settings/secrets/codespaces/new",
    "New Codespaces organization secret",
  ],
  ["/acceptance/atlas/settings/secrets/codespaces", "Codespaces secrets"],
  [
    "/acceptance/atlas/settings/secrets/actions/NPM_TOKEN",
    "Update Actions repository secret",
  ],
  ["/orgs/acceptance/settings/member-privileges", "Member privileges"],
  ["/orgs/acceptance/teams/core", "Acceptance"],
  ["/orgs/acceptance/invitation", "Invitation to acceptance"],
  ["/settings/tokens", "Tokens"],
  ["/settings/tokens?new=1", "Tokens"],
  ["/settings/tokens?agents=t3", "Tokens"],
  ["/settings/tokens?for=ada/builder-1", "Tokens for ada/builder-1"],
  ["/settings/tokens/ending", "Agents whose tokens end"],
  ["/orgs/acceptance/settings/agents?new=1", "Agents"],
  ["/orgs/acceptance/settings/runners/r2", "rack"],
  ["/settings/agents", "Agents"],
  ["/settings/agents?new=1", "Agents"],
  ["/settings/agents?confirm=restore&login=ada/old-bot", "Agents"],
  ["/settings/instance/sign-in?claimed=1", "Instance sign-in"],
  ["/settings/instance/organizations", "Organizations with no owner"],
  // Home's heading is its answer: how the work is going (lib/home/answer.ts).
  ["/", "out of budget"],
  ["/repos", "Repositories"],
  ["/orgs", "Your organizations"],
  ["/organizations/new", "Create a new organization"],
  ["/new", "Create a new repository"],
  ["/pulls", "Pull requests"],
  ["/agents", "Agents"],
  ["/agents/ada/builder-1", "Builder"],
  ["/agents/ada/builder-1?tab=repositories", "Builder"],
  ["/agents/ada/builder-1?tab=activity", "Builder"],
  ["/agents/ada/builder-1?tab=sessions", "Builder"],
  ["/ada", "Ada Lovelace"],
  ["/ada?tab=repositories", "Ada Lovelace"],
  ["/ada?tab=activity", "Ada Lovelace"],
  ["/agents/ada/builder-1/sessions/s2", "atlas#3"],
  ["/agents/ada/builder-1/sessions/s1", "A session with no goal"],
  ["/agents/ada/builder-1/sessions/s3", "atlas#13"],
  ["/agents/ada/builder-1/sessions/s4", "atlas#14"],
  ["/agents/acceptance/scout/sessions/s5", "atlas#15"],
  ["/activity", "Activity"],
  ["/notifications", "Notifications"],
  ["/notifications?view=all", "Notifications"],
  ["/notifications/42", "Message from grace"],
  ["/search?q=atlas", "Search"],
  ["/search?type=issues", "Search"],
  ["/acceptance/atlas/search?q=parse", "Search atlas"],
  ["/agents/ada/builder-1?confirm=revoke", "Builder"],
  ["/agents/ada/builder-1?confirm=release", "Builder"],
  ["/agents/ada/old-bot", "old-bot"],
  ["/agents/ada/x-sync", "x-sync"],
  ["/acceptance/atlas", "atlas"],
  ["/acceptance/empty-repo", "empty-repo"],
  ["/acceptance/atlas/activity", "Activity"],
  [
    "/acceptance/atlas/activity?ref=refs/heads/agents/builder-1/csv",
    "Activity",
  ],
  ["/acceptance/atlas/compare", "Compare changes"],
  ["/acceptance/atlas/compare?base=main&head=topic/000", "Compare changes"],
  [
    "/acceptance/atlas/compare?base=main&head=agents/builder-1/csv",
    "Compare changes",
  ],
  ["/acceptance/atlas/commits", "Commits"],
  [
    `/acceptance/atlas/commit/${"a1".repeat(20)}`,
    "parse: split on commas outside quotes",
  ],
  // A history pushed in one go (test/mock/repo.ts legacy): it reads old, by each commit's date.
  ["/acceptance/legacy/commits", "Commits"],
  [`/acceptance/legacy/commit/${"c3".repeat(20)}`, "Moon phases for November"],
  // A folder is the repository's page, as its front page is: its name is the h1.
  ["/acceptance/atlas/tree?ref=refs/heads/main", "atlas"],
  ["/acceptance/atlas/tree?ref=refs/heads/main&path=src", "atlas"],
  // A Markdown file opens on its preview, whose own h1 titles the page; &plain=1 is its code.
  ["/acceptance/atlas/blob?ref=refs/heads/main&path=README.md", "atlas"],
  [
    "/acceptance/atlas/blob?ref=refs/heads/main&path=README.md&plain=1",
    "README.md",
  ],
  ["/acceptance/atlas/blame?ref=refs/heads/main&path=README.md", "README.md"],
  ["/acceptance/atlas/branches", "Branches"],
  ["/acceptance/atlas/tags", "Tags"],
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
  ["/acceptance/atlas/queue/main", "Merge queue for main"],
  // A decision file's page is gone.
  ["/acceptance/atlas/decisions/release.md", "Page not found"],
  ["/acceptance/atlas/issues/csv/quoting.md", "Quote-aware fields"],
  // An older address, with the root's issues folder named twice, still reaches the issue.
  ["/acceptance/atlas/issues/issues/csv/quoting.md", "Quote-aware fields"],
  ["/acceptance/atlas/issues/csv/nope.md", "Page not found"],
  // A root issue file's address is one segment, which the numbered issue's page hands on.
  ["/acceptance/atlas/issues/roadmap.md", "Plan the 0.3 roadmap"],
  ["/acceptance/atlas/issues/nope.md", "Page not found"],
  // The Projects tab lists the repository's linked Projects; every folder's board is /projects/board.
  ["/acceptance/atlas/projects", "Projects"],
  ["/acceptance/atlas/projects/board", "Every project: board"],
  ["/acceptance/atlas/projects/board?layout=table", "Every project: table"],
  ["/acceptance/atlas/projects/board?layout=roadmap", "Every project: roadmap"],
  ["/acceptance/atlas/projects/csv", "csv: board"],
  ["/acceptance/atlas/projects/csv/overview", "csv"],
  ["/acceptance/atlas/projects/nope/overview", "Page not found"],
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

/** The Cookie header each kind of visitor sends. /join reads only that the join cookie is there. */
const cookiesOf = (who: (typeof PAGES)[number][2]): Record<string, string> =>
  who === "signed out"
    ? {}
    : {
        cookie:
          who === "joining"
            ? "githost_join=pending"
            : `githost_session=${SESSION}`,
      };

const chromePath = findChrome();
let server: Miniflare | undefined;
let base: string;
let browser: Browser | undefined;
let browserError = "no Chrome found (set CHROME_PATH)";

const state = join(tmpdir(), `githost-web-test-${process.pid}`);
/** sign-in info with joining closed: no provider. */
const SIGN_IN: Service.SignInInfo = {
  name: "githost",
  join: "invite",
  providers: [],
  claimOpen: false,
  // A host with plans and billing, as githost's own is: Settings lists Billing.
  plans: [
    {
      id: "free",
      label: "Free",
      price: "Free",
      description: null,
      limits: { ciMinutes: 2000, storage: 1e9, repositories: 10, agents: null },
    },
  ],
  billing: true,
};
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
  // web in front, as the router puts it, with auth's stand-in beside it, in one Miniflare as serve
  // runs it (scripts/workers.ts). web signs its service claims with a ring of its own.
  let out = "";
  server = await startWorkers({
    workers: [
      { dir: app, text: { SERVICE_KEYS: makeKeys().service.web ?? "" } },
      mockAuth(SIGN_IN),
      mockRepo(),
    ],
    port: 0,
    persist: join(state, "workers"),
    onLog: (l) => (out += `${l}\n`),
  });
  base = (await server.ready).origin;
  await seedDirectory(server);
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      // A page that makes no call: served whatever is still pending (src/lib/pending-pages.ts).
      const res = await fetch(`${base}/manifest.webmanifest`);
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

/**
 * The route pattern of `path` when web doesn't serve it yet (the middleware's x-githost-pending:
 * a page still written against the gateway, src/lib/pending-pages.ts), else undefined. A test of a
 * pending page skips, naming it, and runs again once its area is ported.
 */
async function pendingAt(path: string): Promise<string | undefined> {
  // As the pages here are visited: signed in (a stranger at / gets the front page instead).
  const res = await fetch(base + path, {
    headers: { cookie: `githost_session=${SESSION}` },
    redirect: "manual",
  });
  await res.body?.cancel();
  return res.headers.get("x-githost-pending") ?? undefined;
}

/**
 * Make one Tenant read fail with `status` (403, 404, 503…), or put it back with null: the mock's
 * switch (mock/repo.ts FAILING), for what a page says when a read it depends on fails (githost#135).
 * `tenant` is the object's name, as `t101`; `path` the route's, as `/statuses/latest`.
 */
async function failRead(
  tenant: string,
  method: string,
  path: string,
  status: number | null,
): Promise<void> {
  if (server === undefined) throw new Error("the workers aren't up");
  // Through web's own binding: the mock Worker's class is what web's TenantDomain reaches.
  const ns = await server.getDurableObjectNamespace(
    "TenantDomain",
    "githost-web",
  );
  const res = await ns
    .get(ns.idFromName(tenant))
    .fetch("https://tenant/__fail", {
      method: "PUT",
      body: JSON.stringify({ method, path, status }),
    });
  assert.equal(res.status, 204);
}

/** Skip `t` when `path` is pending; true when it did. */
async function skipPending(t: TestContext, path: string): Promise<boolean> {
  const p = await pendingAt(path);
  if (p !== undefined) t.skip(`pending: ${p}`);
  return p !== undefined;
}

void describe("server rendering", () => {
  void test("Home: what comes first, then what's ready for you by one rule with /agents, then what each agent said", async (t) => {
    if (await skipPending(t, "/")) return;
    const res = await fetch(`${base}/`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const html = await res.text();
    // identify, the unread count; the review index three ways (open, requesting her review,
    // mentioning her), when she was last caught up, whose agents she answers for; each owner's words and
    // totals, and the owners' names (lib/home/read.ts); the people and repositories named. Fixed, however
    // many agents or pull requests: well inside web's budget.
    const used = Number(res.headers.get("x-githost-web-subrequests"));
    assert.ok(used > 0 && used <= 16, `Home made ${String(used)} subrequests`);
    const section = (id: string) =>
      html.split(`id="${id}"`)[1]?.split("</section>")[0] ?? "";
    // What comes first, then what's ready, then what the agents say.
    const at = ["order-none", "ready-h", "agents-h"].map((id) =>
      html.indexOf(`id="${id}"`),
    );
    assert.ok(
      at.every((n, i) => n > 0 && (i === 0 || n > at[i - 1]!)),
      `sections out of order: ${at.join(",")}`,
    );
    // No agent has said which issue it's on, so there's no order to show: it says why.
    assert.match(
      section("order-none"),
      /None of your agents has said which issue it(?:'|&#39;)s on/,
    );
    // builder-1's pull request mentions her: ready for her, with its one act. It conflicts, so it
    // isn't offered to review (readyFor), and the one already in the merge queue asks no one to merge.
    assert.match(
      section("ready-h"),
      /href="\/acceptance\/atlas\/pull\/4"[^>]*>Stream large files<[\s\S]*?mentions you[\s\S]*?>Open #4<span class="sr-only"[^>]*> Stream large files</,
    );
    assert.doesNotMatch(
      section("ready-h"),
      />Review<span class="sr-only"[^>]*> Stream large files/,
    );
    assert.doesNotMatch(
      section("ready-h"),
      /Merge<span class="sr-only"[^>]*> Parse quoted fields/,
    );
    // An offer, so never counted.
    assert.match(html, /id="ready-h"[^>]*>Ready for you<\/h2>/);
    assert.doesNotMatch(html, /(?:is|are) ready for you\.|Show all \d/);
    // The opening line is the answer: the cause first, and spend far past usual with it. One entry a
    // cause, with the one thing a person could do, never a name it can't back.
    const text = (s: string) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
    assert.match(
      text(html.split("<h1")[1]?.split("</h1>")[0] ?? ""),
      /2 agents are out of budget\. Spend is three times the usual\./,
    );
    assert.match(
      section("wrong-h"),
      /<h3[^>]*>2 agents are out of budget<\/h3>[\s\S]*?The money comes from scout\.[\s\S]*?href="\/agents\/acceptance\/scout\?tab=sessions&(?:amp;|#38;)?fund=1"[^>]*>Fund scout</,
    );
    assert.match(
      text(section("spend-h")),
      /\$6\.30 today so far ?Three times the usual, about \$2\.00 a day/,
    );
    assert.match(
      text(section("spend-h")),
      /\$12\.50 left in your agents’ budgets/,
    );
    // Decisions aren't a githost mechanism: none here.
    assert.doesNotMatch(html, /the secret plan|Approve the CI run/);
    // The words keep the person in charge.
    assert.doesNotMatch(html, /needs you|waiting on you|asked of you/i);
    // What the agents say is in their own words, never a list of their acts.
    assert.doesNotMatch(section("agents-h"), /(?:Lately|Since): |opened #4/);
    assert.doesNotMatch(html, /Ask to rebase|\d+ pushes?\b|merges cleanly/);
    assert.doesNotMatch(html, /Couldn’t read/);
  });

  void test("Home: a read of the viewer's own agents that fails says so in its place, never that they're silent or absent", async (t) => {
    if (await skipPending(t, "/")) return;
    const home = async () => {
      const res = await fetch(`${base}/`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
      assert.equal(res.status, 200);
      const html = await res.text();
      return html.split('id="agents-h"')[1]?.split("</section>")[0] ?? "";
    };
    // One owner's totals failing is said by name, and the answer doesn't say none is stuck.
    await failRead("t1", "GET", "/agents/home", 503);
    try {
      const res = await fetch(`${base}/`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
      const html = await res.text();
      assert.match(html, /acceptance’s agents couldn’t be read just now\./);
      assert.doesNotMatch(html, /None of your agents is stuck/);
    } finally {
      await failRead("t1", "GET", "/agents/home", null);
    }
    // ada's own Tenant failing to answer her agents' words is a read that failed, not silence.
    await failRead("t101", "GET", "/statuses/latest", 503);
    try {
      const agents = await home();
      assert.match(
        agents,
        /Couldn’t read (some of )?your agents just now\. <a href="\/"[^>]*>Reload</,
      );
      assert.doesNotMatch(
        agents,
        /No agents at work yet|Nothing new from your agents/,
      );
    } finally {
      await failRead("t101", "GET", "/statuses/latest", null);
    }
    assert.doesNotMatch(await home(), /Couldn’t read/);
  });

  void test("an agent's page says it couldn't read what the agent is on, never that it has nothing to say (githost#135)", async (t) => {
    if (await skipPending(t, "/agents/ada/builder-1")) return;
    const get = async (path: string) =>
      (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    // ada answers for builder-1: its home refusing her its stream is a read that failed.
    await failRead("t101", "GET", "/timeline", 403);
    await failRead("t101", "GET", "/views/repos", 403);
    try {
      const page = await get("/agents/ada/builder-1");
      assert.match(
        page,
        /Couldn’t read what builder-1 is on just now\. <a href="\/agents\/ada\/builder-1"[^>]*>Reload<\/a>/,
      );
      assert.doesNotMatch(page, /hasn't said what it's on/);
      const repos = await get("/agents/ada/builder-1?tab=repositories");
      assert.match(
        repos,
        /Couldn’t read builder-1(?:'|&#39;)s repositories just now/,
      );
      assert.doesNotMatch(repos, /No repositories you can see/);
    } finally {
      await failRead("t101", "GET", "/timeline", null);
      await failRead("t101", "GET", "/views/repos", null);
    }
    // Put back, the On card is there again.
    assert.doesNotMatch(
      await get("/agents/ada/builder-1"),
      /Couldn’t read what builder-1 is on/,
    );
  });

  void test("an agent's page reads auth, its home and the merged reads; it's revoked behind a confirmation, and its tokens are managed in Settings", async (t) => {
    if (await skipPending(t, "/agents/ada/builder-1")) return;
    const as = (session: string) => ({ cookie: `githost_session=${session}` });
    const get = (path: string, session = SESSION) =>
      fetch(`${base}${path}`, { headers: as(session), redirect: "manual" });
    const res = await get("/agents/ada/builder-1");
    assert.equal(res.status, 200);
    // The directory, then its Account, tree, sessions, budget, tokens, runners, repositories and
    // activity together, with what a stop put down (its home answers 404 when it isn't stopped),
    // then names and repositories, then which the viewer reads; and the shell. Its stream is read
    // beside its activity (program#379), and what it may use (its keys, its owner's Claude login) 2,
    // and what its statuses name 1 (tests/web/budget.ts says when it goes back to 20).
    assert.ok(Number(res.headers.get("x-githost-web-subrequests")) <= 21);
    const page = await res.text();
    // First, what it's on: its newest status as it wrote it, what it points to and when, and its
    // session's state beside it, before the note box and the stream.
    const on = page.slice(
      page.indexOf('id="on-h"'),
      page.indexOf('id="stream-h"'),
    );
    assert.match(
      on,
      /Making a note\u2019s link open the file it names, at its line[\s\S]*?<a href="\/acceptance\/atlas\/issues\/3"[\s\S]*?Search is slow<[\s\S]*?#3<[\s\S]*? · Open</,
    );
    assert.doesNotMatch(on, /Assuming/);
    // ada's notes since the status before it sit on the card, each with whether it heard them, and
    // that earlier status under them, in gray; the note box is on the card too.
    assert.match(
      on,
      /You<\/strong>, <time[^>]*>[^<]*<\/time>: Leave the reload retries for tomorrow\.[\s\S]*?Not heard yet/,
    );
    // One sent through a program of theirs says so, quietly after them (githost#112).
    assert.match(
      on,
      /You<\/strong> <span class="on-via"[^>]*>via agent-programs<\/span>, <time[^>]*>[^<]*<\/time>: Is the index still slow to load\?[\s\S]*?Heard(?:<\/a>)? <time/,
    );
    assert.match(
      on,
      /class="on-before"[^>]*><time[^>]*>[^<]*<\/time>: Making the index load faster/,
    );
    // Words to it: a message by default, or a comment on atlas#3, where its status says the work is.
    assert.match(on, /role="tab"[^>]*aria-selected="true"[^>]*>Message</);
    assert.match(on, /role="tab"[^>]*>Comment on #3</);
    // What it's for, one quiet line at the top, set by the viewer; opened, its issue and its brief.
    assert.match(
      page,
      /class="goal-sentence"[^>]*>Atlas(?:'|&#39;)s index loads in under a second</,
    );
    assert.match(page, /Set by you/);
    assert.match(
      page,
      /class="goal-body markdown"[^>]*><p>Measure first\.\nThen fix/,
    );
    // Who else reads a message: everyone above it, by name, the viewer left out.
    assert.match(
      on,
      /Only you and builder-1 can read this\.|Only you, builder-1, [^<.]+ can read this\./,
    );
    assert.match(on, /value="message"[^>]*>[\s\S]*?Send/);
    assert.match(on, /name="number" value="3"/);
    assert.match(on, /value="comment"[^>]*>[\s\S]*?Comment/);
    // Then its stream, newest first (program#384): its answer to her, back at work after its
    // limit, renewed, and s2's start. What the card shows isn't said again.
    const stream = page.slice(
      page.indexOf('id="stream-h"'),
      page.indexOf('id="started-h"'),
    );
    // What it hasn't heard is on the card, beside each note: the stream doesn't count it again.
    assert.doesNotMatch(stream, /not heard yet/);
    // It agrees with its card: s2 runs, after s1 was renewed into it.
    assert.match(stream, /Renewed: a fresh session took over/);
    assert.doesNotMatch(stream, /Stopped/);
    assert.doesNotMatch(stream, /Leave the reload retries/);
    assert.match(
      stream,
      /builder-1<\/strong> wrote to you[\s\S]*?The index loads in 4 s now\./,
    );

    assert.doesNotMatch(stream, /open the file it names/);
    assert.doesNotMatch(stream, /Assuming/);
    assert.match(stream, /Waiting for its Claude usage limit to reset/);
    assert.doesNotMatch(stream, /Making the index load faster/);
    assert.match(stream, /Started a session/);
    // The header (j3-agent): its name, its state in one line; it's ada's own, so no "for ada".
    assert.match(page, /<h1 class="ah-name"[^>]*>Builder/);
    // In the person's terms (githost#145): Working on its goal, never the machine's Running.
    assert.match(
      page,
      /class="ah-state"[\s\S]*?>Working<[\s\S]*?on <a href="\/acceptance\/atlas\/issues\/\d+"/,
    );
    assert.doesNotMatch(page, /Made by/);
    assert.ok(page.indexOf('class="ah-name"') < page.indexOf('id="on-h"'));
    // How its newest session started, in the words every page shares (lib/started.ts).
    assert.match(page, /class="ah-line"[\s\S]*?started by/);
    // What it may use: a line in the header, then under More each key with Change (its own page),
    // and ada's Claude login with Revoke, which asks first.
    assert.match(
      page,
      /class="ah-uses"[^>]*>Uses TILE_CDN_TOKEN in acceptance\/atlas, and holds your Claude login for Remote Control\./,
    );
    // What its grant lets it start agents on (#236), beside what it may use.
    assert.match(
      page,
      /class="ah-uses"[^>]*>Can start agents on Sonnet 5\.5 and Haiku 5\.5, up to high effort\./,
    );
    assert.match(
      page,
      /<a class="ah-key-act" href="\/acceptance\/atlas\/settings\/keys\/2" aria-label="Change TILE_CDN_TOKEN in acceptance\/atlas"[^>]*>Change<\/a>/,
    );
    assert.match(
      page,
      /given by you<span class="ah-key-when"[^>]*> · last used/,
    );
    // And a way to give it another, in the repository its goal is in: Save a key, for this agent.
    assert.match(
      page,
      /<a class="ah-key-act" href="\/acceptance\/atlas\/settings\/keys\/new\?agent=ada%2Fbuilder-1"[^>]*>Give it a key…<\/a><span class="ah-key-when"[^>]*> in acceptance\/atlas</,
    );
    assert.match(
      page,
      /href="\/agents\/ada\/builder-1\?confirm=release#release"[^>]*>Revoke</,
    );
    const release = await (
      await get("/agents/ada/builder-1?confirm=release")
    ).text();
    assert.match(release, /Take your Claude login back from builder-1\?/);
    assert.match(release, /name="action" value="stop"/);
    // Starting it asks for no key: with no credential kept, it says where to set the secret, in a tab of its own.
    const start = await (
      await get("/agents/ada/builder-1?tab=sessions&start")
    ).text();
    assert.match(
      start,
      /href="\/settings\/codespaces\/secrets\/new\?name=ANTHROPIC_API_KEY[^"]*"[^>]*target="_blank"/,
    );
    assert.doesNotMatch(start, /id="start-key"|name="key"/);
    // Its tokens and Revoke are under More, not a block on the overview; Revoke asks first.
    assert.doesNotMatch(page, /id="cred-h"/);
    assert.match(page, /href="\/settings\/tokens\?for=ada%2Fbuilder-1"/);
    assert.match(
      page,
      /href="\/agents\/ada\/builder-1\?confirm=revoke#revoke"/,
    );
    assert.doesNotMatch(page, /name="action" value="(rotate|revoke)"/);
    // The agents it started, whoever spoke last first: each with its words, or that they aren't
    // ada's to read, its state, and what it spent.
    const team = page.slice(page.indexOf('id="started-h"'));
    assert.ok(team.indexOf("ledger-bot") < team.indexOf("helper"));
    assert.match(team, /Adding up the month for/);
    assert.match(team, /\$4\.50<span class="muted"[^>]*> of \$20\.00/);
    assert.match(
      team,
      /helper<\/a>[\s\S]*?You can(?:'|&#39;)t read its statuses\.[\s\S]*?>Stopped</,
    );
    // The confirm names the agents revoking it revokes too, and the way back.
    const confirm = await (
      await get("/agents/ada/builder-1?confirm=revoke")
    ).text();
    assert.match(confirm, /Revoke builder-1 and the 2 agents it made\?/);
    assert.match(
      confirm,
      /ledger-bot and helper\. Their tokens and sessions end at once; you can restore them from <a class="nowrap" href="\/settings\/agents"[^>]*>Settings › Agents/,
    );
    // Its button says what it does: builder-1 and the two it made.
    assert.match(confirm, /Revoke all 3/);
    const revoked = await fetch(`${base}/agents/ada/builder-1`, {
      method: "POST",
      body: new URLSearchParams({ action: "revoke" }),
      headers: {
        ...as(SESSION),
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(revoked.status, 303);
    assert.match(
      new URL(revoked.headers.get("location")!, base).searchParams.get("done")!,
      /is revoked/,
    );
    // Its repositories: the role it acts with at its home, and the org's grant as granted.
    const repos = await (
      await get("/agents/ada/builder-1?tab=repositories")
    ).text();
    assert.match(repos, /href="\/ada\/notes"[\s\S]*?Writes/);
    assert.match(
      repos,
      /href="\/acceptance\/atlas"[\s\S]*?Reads · <a href="\/acceptance\/atlas\/people"[^>]*>granted/,
    );
    // Its sessions, and its budget's ledger.
    const sessions = await (
      await get("/agents/ada/builder-1?tab=sessions")
    ).text();
    assert.match(sessions, /href="\/agents\/ada\/builder-1\/sessions\/s2"/);
    assert.match(sessions, /Funded/);
    // What it bought: its spend by the goal its sessions were set on, and what nobody said.
    assert.match(
      sessions,
      /What it was set on[\s\S]*?href="\/acceptance\/atlas\/issues\/3"[^>]*>atlas#3<\/a>[\s\S]*?\$1\.25[\s\S]*?Not said: no goal was set[\s\S]*?\$0\.30/,
    );
    // A revoked agent's card says so, and where it's restored.
    const old = await (await get("/agents/ada/old-bot")).text();
    assert.match(old, /href="\/settings\/agents"[^>]*>Settings › Agents/);
    // Its header says why it can't start one, and the way back (old main's, design-head's ending).
    assert.match(
      old,
      /It(?:'|&#39;)s revoked, so it can(?:'|&#39;)t start a session\. Restore it in <a href="\/settings\/agents"[^>]*>Settings › Agents<\/a>\./,
    );
    assert.match(old, /class="state [^"]*"[^>]*><svg[^]*?<\/svg>Revoked</);
    assert.doesNotMatch(old, /Start a session…/);
    // The agent itself manages its own tokens, and doesn't revoke itself.
    const own = await (
      await get("/agents/ada/builder-1", AGENT_SESSION)
    ).text();
    assert.match(own, /href="\/settings\/tokens"/);
    assert.doesNotMatch(own, /confirm=revoke/);
    // A person's login here is their profile at /<login>; there, their own tokens and repositories.
    const moved = await get("/agents/ada?tab=activity");
    assert.equal(moved.status, 301);
    assert.equal(moved.headers.get("location"), "/ada?tab=activity");
    const ada = await (await get("/ada")).text();
    assert.match(
      ada.slice(ada.indexOf('id="cred-h"')),
      /laptop[\s\S]*?href="\/settings\/tokens"/,
    );
    const adaRepos = await (await get("/ada?tab=repositories")).text();
    assert.match(adaRepos, /href="\/ada\/notes"[\s\S]*?Administers/);
    // An administrator on another person's profile reads their tokens, and their repositories'
    // count, as main showed it; ending the tokens from there waits on auth (gap admin-cut-off).
    const grace = await (await get("/grace")).text();
    const graceCreds = grace.slice(grace.indexOf('id="cred-h"'));
    assert.match(graceCreds, /workstation<\/span> · expires/);
    assert.doesNotMatch(graceCreds, /Manage tokens/);
    // …and signs grace out everywhere, behind a confirmation that says her agents keep working.
    assert.match(graceCreds, /href="\/grace\?confirm=cut-off#credentials"/);
    assert.match(
      await (await get("/grace?confirm=cut-off")).text(),
      /This signs grace out everywhere\. grace's agents keep working; revoke them separately\./,
    );
    const cut = await fetch(`${base}/grace`, {
      method: "POST",
      body: new URLSearchParams({ action: "cut-off" }),
      headers: {
        ...as(SESSION),
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(cut.status, 303);
    assert.match(
      new URL(cut.headers.get("location")!, base).searchParams.get("done")!,
      /grace is signed out everywhere: 2 credentials ended/,
    );
    // …and revokes her account, behind a confirmation that names quarry, which she owns alone, and
    // says it can't be undone; then names an owner for quarry on the page that lists them.
    assert.match(
      graceCreds,
      /Revoke this account[\s\S]*?href="\/grace\?confirm=revoke-person#credentials"/,
    );
    const asked = await (await get("/grace?confirm=revoke-person")).text();
    assert.match(asked, /It leaves quarry with no owner who can act/);
    assert.match(
      asked,
      /every agent those made, including agents made for an organization/,
    );
    assert.match(asked, /A person's account can't be restored/);
    const revoke = await fetch(`${base}/grace`, {
      method: "POST",
      body: new URLSearchParams({ action: "revoke-person" }),
      headers: {
        ...as(SESSION),
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(revoke.status, 303);
    const after = new URL(revoke.headers.get("location")!, base);
    assert.equal(after.pathname, "/settings/instance/organizations");
    assert.match(
      after.searchParams.get("done")!,
      /grace is revoked, with every agent they made\. They can't sign in again\. It left 1 organization with no owner who can act/,
    );
    // Her own notes, which ada reads; her grants elsewhere are hers to see (gap person-repos).
    assert.match(grace, /Repositories<\/dt><dd[^>]*>1</);
    // The live tail: one account's acts since a tail; none, and the feed says where to start; a
    // tail that isn't one, 400; no such account, 404, after which the feed stops.
    assert.equal(
      (await get("/-/read/activity/ada/builder-1?after=junk&wait=0")).status,
      400,
    );
    assert.equal(
      (await get("/-/read/activity/ada/nobody?after=c1.x&wait=0")).status,
      404,
    );
    const tail = await get("/-/read/activity/ada/builder-1?wait=0");
    assert.equal(tail.status, 410);
    assert.equal(
      ((await tail.json()) as { cursor: string }).cursor.length > 0,
      true,
    );
  });

  void test("Stop stops an agent everywhere, its page says what that did and why, and Start it again lifts it (githost#146)", async (t) => {
    if (await skipPending(t, "/agents/ada/builder-1")) return;
    const headers = { cookie: `githost_session=${SESSION}` };
    const post = (form: Record<string, string>) =>
      fetch(`${base}/agents/ada/builder-1`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          ...headers,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const page = async () => {
      const r = await fetch(`${base}/agents/ada/builder-1`, { headers });
      return {
        calls: Number(r.headers.get("x-githost-web-subrequests")),
        html: await r.text(),
      };
    };
    // End session (its session alone) is one press; Stop… asks why first.
    const before = await page();
    assert.match(
      before.html,
      /name="action" value="stop"[^>]*>(?:<svg[\s\S]*?<\/svg>)?End session</,
    );
    assert.match(
      before.html,
      /href="\/agents\/ada\/builder-1\?confirm=stop#stop"[^>]*>(?:<svg[\s\S]*?<\/svg>)?Stop…</,
    );
    assert.doesNotMatch(before.html, /id="halt-h"/);
    t.after(async () => {
      await post({ action: "again" });
    });
    const stopped = await post({ action: "suspend", why: "looping" });
    assert.equal(stopped.status, 303);
    assert.equal(stopped.headers.get("location"), "/agents/ada/builder-1");
    const after = await page();
    // The stop's own reads stay small: what it put down, and the agents it started. 21 with what its statuses name.
    assert.ok(after.calls <= 21, `calls ${String(after.calls)}`);
    const panel = after.html.slice(
      after.html.indexOf('id="halt-h"'),
      after.html.indexOf("</section>", after.html.indexOf('id="halt-h"')),
    );
    // Its session is still ending on its computer, but it's stopped the moment it's said: the
    // heading is the agent's state, never the machine's (githost#145).
    assert.match(panel, /id="halt-h"[^>]*>Stopped</);
    assert.match(
      panel,
      /You stopped it <time[^>]*>[^<]*<\/time>: “looping”\. It does nothing on githost now\./,
    );
    // Its header says so, in the agent's own terms: Stopped by you · when.
    assert.match(
      after.html,
      /class="ah-state"[\s\S]*?>Stopped<[\s\S]*?by you · <time/,
    );
    // What it had set to merge by itself, so far: atlas's pull request by name, the other counted.
    assert.match(
      panel,
      /So far: it had set 2 pull requests to merge by themselves\. That(?:'|&#39;)s off now/,
    );
    assert.match(
      panel,
      /href="\/acceptance\/atlas\/pull\/3"[^>]*>Fold diacritics in lookups</,
    );
    assert.doesNotMatch(panel, /A title nobody here reads/);
    assert.match(panel, /and 1 more/);
    assert.match(panel, /1 CI run it started is being cancelled\./);
    assert.match(
      panel,
      /href="\/acceptance\/atlas\/actions\/runs\/23"[^>]*>ship</,
    );
    // Stopped, it offers no End session, Stop or Renew; Start it again waits until its session has
    // ended.
    assert.doesNotMatch(after.html, /name="action" value="stop"/);
    assert.doesNotMatch(after.html, /Stop…/);
    assert.doesNotMatch(after.html, /Renew…/);
    assert.doesNotMatch(panel, /Start it again/);
    // Start it again lifts the stop, and that's all: the page is as it was.
    const lifted = await post({ action: "again" });
    assert.equal(lifted.status, 303);
    assert.match(
      new URL(lifted.headers.get("location")!, base).searchParams.get("done")!,
      /builder-1 is started again: it does what it(?:'|&#39;)s asked, from where it was\./,
    );
    assert.doesNotMatch((await page()).html, /id="halt-h"/);
  });

  void test("a retired agent's page reads as it was left: who retired it, where its money went, and nothing to press", async () => {
    const headers = { cookie: `githost_session=${SESSION}` };
    const res = await fetch(`${base}/agents/ada/old-scribe`, { headers });
    assert.equal(res.status, 200);
    const html = await res.text();
    // The panel at the top, and the label beside its name.
    assert.match(html, /You retired it <time/);
    assert.match(
      html,
      /The \$3\.25 it hadn't spent went back to <a href="\/agents\/ada\/builder-1"[^>]*>ada\/builder-1<\/a>/,
    );
    // Nothing on it acts: no Start, Fund, Stop, Revoke or tokens to manage.
    assert.doesNotMatch(
      html,
      /Start a session|Fund…|value="stop"|Revoke…|Manage tokens/,
    );
    // An action posted anyway is refused: auth answers no live agent by that name.
    const stop = await fetch(`${base}/agents/ada/old-scribe`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ action: "stop" }),
      redirect: "manual",
    });
    assert.notEqual(stop.status, 200);
  });

  void test("Who started whom: each agent under the one that started it, its words whole, what it's on only where the viewer reads it", async (t) => {
    if (await skipPending(t, "/agents/tree")) return;
    const headers = { cookie: `githost_session=${SESSION}` };
    // The Agents page leads to it.
    assert.match(
      await (await fetch(`${base}/agents`, { headers })).text(),
      /href="\/agents\/tree"[^>]*>Who started whom</,
    );
    const res = await fetch(`${base}/agents/tree`, { headers });
    assert.equal(res.status, 200);
    // Her organizations (2), the team, which of their repositories she reads, plus the shell's.
    assert.ok(Number(res.headers.get("x-githost-web-subrequests")) <= 7);
    const page = await res.text();
    // A login reads as it's written, never with a capital it doesn't have.
    assert.match(page, /Stopped by ada: the ledger moved to books/);
    // Words however old; where she may not read them, that, and never that there are none.
    assert.match(page, /Reading\./);
    assert.match(
      page,
      />fold-diacritics-in-lookups<\/a>(?:(?!<\/li>)[\s\S])*You can(?:'|&#39;)t see this agent(?:'|&#39;)s statuses/,
    );
    assert.match(page, /<h1[^>]*>Who started whom</);
    // Depth first, each under the one that started it: helper and ledger-bot in a list inside
    // builder-1's item, fold-diacritics-in-lookups in one inside helper's.
    const at = (name: string) => page.indexOf(`>${name}</a>`);
    const order = [
      "builder-1",
      "helper",
      "fold-diacritics-in-lookups",
      "ledger-bot",
    ].map(at);
    assert.ok(
      order.every((n, i) => n > 0 && (i === 0 || n > order[i - 1]!)),
      `not depth first: ${order.join(",")}`,
    );
    assert.ok((page.match(/<ul class="at/g)?.length ?? 0) >= 3, "not nested");
    // A revoked agent isn't on the team.
    assert.doesNotMatch(page, />old-bot<\/a>/);
    assert.doesNotMatch(page, /vault|hidden\.md/);
    // Those it started that the page doesn't hold lead to the part of the tree below it.
    assert.match(
      page,
      /href="\/agents\/tree\?under=ada%2F[^"]+"[^>]*>Show the \d+ agents? [^<]+ started</,
    );
    const below = await fetch(`${base}/agents/tree?under=ada%2Fledger-bot`, {
      headers,
    });
    assert.equal(below.status, 200);
    const belowPage = await below.text();
    assert.match(belowPage, /<h1[^>]*>Started by ledger-bot</);
    assert.match(belowPage, />csv-reader<\/a>[\s\S]*?>csv-writer<\/a>/);
    assert.equal(
      (await fetch(`${base}/agents/tree?under=ada%2Fnobody`, { headers }))
        .status,
      404,
    );
    // A cursor that's no place in the tree reads from the top.
    const stale = await fetch(`${base}/agents/tree?after=zz`, { headers });
    assert.equal(stale.status, 200);
    assert.match(await stale.text(), />builder-1</);
  });

  void test("a person creates an organization they own, and a refused name is the form's error", async (t) => {
    if (await skipPending(t, "/organizations/new")) return;
    const cookie = `githost_session=${SESSION}`;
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
    // The base role asked for is refused once the org is made: success, its page says what's left.
    const leftRead = await create("lab", { base: "admin" });
    assert.equal(leftRead.status, 303);
    assert.equal(leftRead.headers.get("location"), "/lab?made=base-read");
    const notice = await (
      await fetch(`${base}/acceptance?made=base-read`, { headers: { cookie } })
    ).text();
    assert.match(
      notice,
      /is made\.[\s\S]*?Its base permissions are still Read; change them in <a href="\/orgs\/acceptance\/settings\/member-privileges"[^>]*>Member privileges<\/a>/,
    );
  });

  void test("signed out, a repository the API refuses is not found; other pages redirect to sign-in", async (t) => {
    if (await skipPending(t, "/acceptance/atlas")) return;
    // The mock answers every signed-out API call 401, as the gateway does for a private repository.
    const repo = await fetch(`${base}/acceptance/atlas`, {
      redirect: "manual",
    });
    assert.equal(repo.status, 404);
    const res = await fetch(`${base}/repos`, { redirect: "manual" });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/signin?next=%2Frepos");
    // Your agents' pages under /agents/, beside the agents' public profiles, ask you to sign in too.
    for (const path of ["/agents/stopped", "/agents/tree"]) {
      const mine = await fetch(`${base}${path}`, { redirect: "manual" });
      assert.equal(mine.status, 303, path);
      assert.equal(
        mine.headers.get("location"),
        `/signin?next=${encodeURIComponent(path)}`,
      );
    }
  });

  void test("a session that ended goes to sign in again from any page, and back after", async () => {
    // A cookie auth no longer takes: someone who was signed in. Home and a repository's page send
    // them to sign in, as every other page does, never to the front page or a "not found".
    const ended = { cookie: "githost_session=ended.session" };
    for (const [path, to] of [
      ["/", "/signin?again=1"],
      ["/acceptance/atlas", "/signin?next=%2Facceptance%2Fatlas&again=1"],
      ["/repos", "/signin?next=%2Frepos&again=1"],
    ] as const) {
      const res = await fetch(`${base}${path}`, {
        headers: ended,
        redirect: "manual",
      });
      assert.equal(res.status, 303, path);
      assert.equal(res.headers.get("location"), to, path);
      assert.match(
        res.headers.get("set-cookie") ?? "",
        /githost_session=/,
        path,
      );
    }
    // The sign-in page says why, calmly, and where it goes back to, in words.
    const page = await fetch(
      `${base}/signin?next=%2Facceptance%2Fatlas%2Fissues%2F7&again=1`,
    );
    const html = (await page.text()).replace(/<[^>]+>/g, "");
    assert.match(html, /Sign in again/);
    assert.match(
      html,
      /session on .+ ended, so you(&#39;|')ve been signed out/,
    );
    assert.match(html, /go straight back to issue #7 in acceptance\/atlas\./);
  });

  void test("a repository's front pages list who is added directly, with their limits", async (t) => {
    if (await skipPending(t, "/acceptance/atlas")) return;
    for (const path of ["/acceptance/atlas", "/acceptance/atlas/tree"]) {
      const res = await fetch(`${base}${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
      assert.equal(res.status, 200, path);
      const panel =
        (await res.text()).split('id="access-h"')[1]?.split("</section>")[0] ??
        "";
      const text = panel.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
      assert.match(
        text,
        /scout.*writer.*limited to branches under feature\/.*changing only docs\//,
        path,
      );
      // ada and grace reach it through the org: they're on People, not here.
      assert.doesNotMatch(text, /\b(grace|ada)\b/, path);
    }
  });

  void test("signed out, a profile shows what's public about a person, an organization or an agent, whatever they own; a login that names none is not found", async (t) => {
    if (await skipPending(t, "/grace")) return;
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
    // A person whose only repository is private: their profile all the same, as on GitHub and as
    // GET /api/v3/users/hopper answers anyone, saying they have no public repository and naming
    // nothing private.
    for (const path of ["/hopper", "/agents/hopper"]) {
      const res = await get(path);
      assert.equal(res.status, 200, path);
      const page = await res.text();
      assert.match(page, /<h1 class="profile-login"[^>]*>hopper</i, path);
      assert.match(page, /No public repositories/, path);
      assert.doesNotMatch(page, /diary/, path);
    }
    // An agent: its public face, as GET /api/v3/users/acceptance/scout answers anyone (who it is),
    // with nothing of whose it is, its work, sessions or budget.
    const agent = await get("/agents/acceptance/scout");
    assert.equal(agent.status, 200, "/agents/acceptance/scout");
    const agentPage = await agent.text();
    assert.match(
      agentPage,
      /<h1 class="profile-login"[^>]*>[^<]*scout</,
      "/agents/acceptance/scout",
    );
    assert.match(agentPage, />Agent</, "/agents/acceptance/scout");
    assert.match(
      agentPage,
      /Sign in<\/a> to see its activity/,
      "/agents/acceptance/scout",
    );
    assert.doesNotMatch(
      agentPage,
      /Sessions|Budget/,
      "/agents/acceptance/scout",
    );
    // Whose it is stays behind sign-in, as the API leaves agent_owner out for a stranger.
    assert.doesNotMatch(
      agentPage,
      /class="profile-owner"/,
      "/agents/acceptance/scout",
    );
    // No such login, and no such agent: the not-found page.
    for (const path of [
      "/nobody",
      "/agents/nobody",
      "/agents/acceptance/nobody",
    ]) {
      const res = await get(path);
      assert.equal(res.status, 404, path);
      assert.match(await res.text(), /Page not found/, path);
    }
    // An agent's sessions, and the pages of one's own, still ask to sign in, with a way back.
    const sessions = await get("/agents/grace/sessions");
    assert.equal(sessions.status, 303);
    assert.equal(
      sessions.headers.get("location"),
      "/signin?next=%2Fagents%2Fgrace%2Fsessions",
    );
  });

  void test("the image proxy answers at /-/img/ itself, and refuses what isn't signed", async () => {
    // A renderer's marker no one signed (and this build has no key): the placeholder, never a
    // fetch, a page or a sign-in redirect (lib/image-proxy; test/image-proxy.test.ts has the rest).
    for (const method of ["GET", "HEAD"]) {
      const res = await fetch(
        `${base}/-/img/-/aHR0cHM6Ly9pbWcuZXhhbXBsZS9hLnBuZw`,
        { method, redirect: "manual" },
      );
      assert.equal(res.status, 403, method);
      assert.equal(res.headers.get("content-type"), "image/svg+xml");
      assert.equal(
        res.headers.get("x-githost-image-refused"),
        "not a signed image URL",
      );
    }
  });

  void test("a stranger's sign-in page is charged to their address, as its sign-in info is a read", async () => {
    const res = await fetch(`${base}/signin`);
    assert.equal(res.status, 200);
    // The address's page-view limit (PageLimiter) and auth's sign-in info.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "2");
  });

  void test("with no provider's answer waiting, /join starts at sign-in", async () => {
    const res = await fetch(`${base}/join?provider=github&login=grace`, {
      redirect: "manual",
    });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/signin");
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
      body: form(TOKEN),
      headers,
      redirect: "manual",
    });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get("location"), "/reviews");
    const cookie = ok.headers.get("set-cookie") ?? "";
    assert.ok(cookie.startsWith(`githost_session=${SESSION};`), cookie);
    assert.match(cookie, /HttpOnly/i);
  });

  void test("connecting an app: its name is text, the answer goes back to it, an expired request starts again", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await fetch(`${base}/connect?req=r1`, { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.match(
      page.headers.get("content-security-policy") ?? "",
      /form-action 'self' https:\/\/app\.example/,
    );
    const html = await page.text();
    assert.match(html, /&lt;b&gt;Notes&lt;\/b&gt; app/);
    assert.doesNotMatch(html, /<b>Notes<\/b>/);
    assert.match(html, /From <code[^>]*>app\.example<\/code>/);
    for (const [action, location] of [
      ["approve", "https://app.example/callback?code=c1"],
      ["decline", "https://app.example/callback?error=access_denied"],
    ] as const) {
      const res = await fetch(`${base}/connect?req=r1`, {
        method: "POST",
        body: new URLSearchParams({ req: "r1", action }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
      assert.equal(res.status, 303, action);
      assert.equal(res.headers.get("location"), location, action);
    }
    // A session a token opened can't connect one: it says why, and offers only the way back.
    const byToken = await (
      await fetch(`${base}/connect?req=r1`, {
        headers: { cookie: `githost_session=${TOKEN_SESSION}` },
      })
    ).text();
    assert.match(byToken, /You signed in with a token/);
    assert.match(byToken, /value="decline"/);
    assert.doesNotMatch(byToken, /value="approve"/);
    // Nor does it change how they sign in: told why, with nothing it can't do suggested.
    const methods = await (
      await fetch(`${base}/settings/sign-in`, {
        headers: { cookie: `githost_session=${TOKEN_SESSION}` },
      })
    ).text();
    assert.match(methods, /Link or unlink/);
    assert.doesNotMatch(methods, /link another first|Unlink…/);
    const expired = await fetch(`${base}/connect?req=expired`, {
      headers: { cookie },
    });
    assert.equal(expired.status, 410);
    assert.match(
      await expired.text(),
      /This request expired\. Start connecting again from the app\./,
    );
  });

  void test("Settings → Connections lists the connected apps and ends one after a confirmation", async () => {
    const cookie = `githost_session=${SESSION}`;
    const html = await (
      await fetch(`${base}/settings/connections`, { headers: { cookie } })
    ).text();
    assert.match(html, /Notes app/);
    assert.match(html, /From<\/dt><dd[^>]*>app\.example/);
    assert.match(html, /Returns to<\/dt><dd[^>]*>app\.example/);
    assert.match(html, /Last used<\/dt><dd[^>]*>Never/);
    const confirm = await (
      await fetch(`${base}/settings/connections?confirm=revoke&id=c1`, {
        headers: { cookie },
      })
    ).text();
    assert.match(confirm, /End the connection to Notes app\?/);
    const end = await fetch(`${base}/settings/connections`, {
      method: "POST",
      body: new URLSearchParams({ action: "revoke", id: "c1" }),
      headers: {
        cookie,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(end.status, 303);
    assert.match(
      end.headers.get("location") ?? "",
      /done=The\+connection\+is\+ended/,
    );
  });

  void test("a commit links the pull request it landed in", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/commit/${"a1".repeat(20)}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(
      page,
      /Merged in <a href="\/acceptance\/atlas\/pull\/3"[^>]*>#3<\/a>/,
    );
  });

  void test("code pages date a commit by its committer date; its page says authored, committed and pushed apart", async () => {
    // Add parse(): authored Dec 6 10:00, committed Dec 8 10:00, pushed Dec 8 11:00 (test/mock/repo.ts).
    const [authored, committed, pushed] = [
      "2026-12-06T10:00:00.000Z",
      "2026-12-08T10:00:00.000Z",
      "2026-12-08T11:00:00.000Z",
    ];
    const get = async (path: string) =>
      (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    const history = await get("/acceptance/atlas/commits");
    assert.match(history, /Commits on Dec 8, 2026/);
    assert.ok(
      history.includes(`datetime="${committed}"`),
      "history dates by the commit",
    );
    assert.ok(
      !history.includes(`datetime="${pushed}"`),
      "history never dates by the push",
    );
    assert.ok(
      !history.includes(`datetime="${authored}"`),
      "nor by the author's date",
    );
    const page = await get(`/acceptance/atlas/commit/${"a0".repeat(20)}`);
    assert.match(
      page,
      new RegExp(
        `As the commit claims:</span> authored by[\\s\\S]*?datetime="${authored}"[\\s\\S]*?committed[\\s\\S]*?datetime="${committed}"`,
      ),
    );
    assert.match(
      page,
      new RegExp(
        `As the host recorded:</span> pushed by[\\s\\S]*?builder-1[\\s\\S]*? to main on [\\s\\S]*?datetime="${pushed}"[\\s\\S]*?verified`,
      ),
    );
    // githost's own check reads by its name, with no link (it has no page) and no "agent".
    assert.match(
      page,
      /reported by <span class="who[^"]*"[^>]*>(?:(?!<a ).)*?<span[^>]*>githost\[bot\]<\/span>\s*<\/span>/s,
    );
  });

  void test("a history pushed in one go reads old: legacy's pages date each commit by its own committer date", async () => {
    const get = async (path: string) =>
      (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    const pushed = "2026-12-08T10:00:00.000Z";
    const history = await get("/acceptance/legacy/commits");
    for (const day of [
      "Nov 24, 2026",
      "Nov 10, 2026",
      "Oct 27, 2026",
      "Oct 13, 2026",
      "Oct 6, 2026",
    ])
      assert.match(history, new RegExp(`Commits on ${day}`));
    assert.ok(
      !history.includes(`datetime="${pushed}"`),
      "no row dated by the push",
    );
    // A row's date sits beside its author, before who pushed it: after the push it read as the push's.
    assert.match(
      history,
      /Rhea Moon[\s\S]*?<time datetime="2026-11-24T11:00:00.000Z"[\s\S]*?pushed by[\s\S]*?builder-1/,
    );
    const file = await get(
      "/acceptance/legacy/blob?ref=refs%2Fheads%2Fmain&path=tides.md",
    );
    assert.ok(
      file.includes('datetime="2026-11-10T16:45:00.000Z"'),
      "the file's last change, by its commit",
    );
    assert.ok(!file.includes(`datetime="${pushed}"`));
    const blame = await get(
      "/acceptance/legacy/blame?ref=refs%2Fheads%2Fmain&path=tides.md",
    );
    assert.ok(blame.includes('datetime="2026-10-06T09:00:00.000Z"'));
    const moons = await get(`/acceptance/legacy/commit/${"c3".repeat(20)}`);
    assert.match(
      moons,
      /As the commit claims:<\/span> authored by[\s\S]*?datetime="2026-10-20T14:00:00.000Z"[\s\S]*?committed[\s\S]*?datetime="2026-10-27T08:15:00.000Z"/,
    );
    assert.match(
      moons,
      new RegExp(
        `As the host recorded:</span> pushed by[\\s\\S]*?datetime="${pushed}"`,
      ),
    );
    assert.ok(
      moons.includes("moons.md") && !moons.includes("No file changes"),
      "its diff",
    );
    // Past a month the day reads as the site writes it, never ISO; blame leads with the author.
    assert.ok(!history.includes(">2026-1"), "no raw ISO day in history");
    assert.match(blame, /Written by[\s\S]*?Rhea Moon/);
    assert.match(
      blame,
      /Rhea Moon[\s\S]*?<time[^>]*>[^<]*<\/time>[\s\S]*?pushed by builder-1/,
    );
  });

  void test("the inbox puts what's ready for you first, each line through its thread, in a fixed number of calls", async () => {
    const res = await fetch(`${base}/notifications?view=all`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    // Ready for you comes first, an account notice leading it, then the review requested; then
    // what's only information (a comment where ada takes part).
    assert.match(
      page,
      /<h2 id="g-ready"[^>]*>Ready for you<\/h2>[\s\S]*?used 80% of your plan[\s\S]*?Quote-aware CSV parsing[\s\S]*?<h2 id="g-info"[\s\S]*?Empty input crashes parse\(\)/,
    );
    // Each line opens through its thread, which reads it and goes on to the one act it asks.
    // Said as /agents says it (lib/ready.ts): the sender, "requested your review on", the item, and a Review button.
    assert.match(
      page,
      /requested your review on <a class="n-title"[^>]*href="\/notifications\/41"[^>]*>Quote-aware CSV parsing/,
    );
    assert.match(
      page,
      /aria-label="Review: Quote-aware CSV parsing"[^>]*>[\s\S]*?Review/,
    );
    assert.match(
      page,
      /href="\/notifications\/42"[^>]*>(?:<span class="sr-only"[^>]*>Unread: <\/span>)?Can you look at the parser\?/,
    );
    assert.match(page, /Quoted fields with commas split in two\./);
    assert.match(page, /href="\/notifications\/44"/);
    // An offer, not a backlog: no count beside Ready for you.
    assert.doesNotMatch(
      page,
      /<h2 id="g-ready"[^>]*>Ready for you<\/h2>\s*<span/,
    );
    // identify, the unread count, three reads of the Inbox (the page's, what's ready, the newest 100) each with the directory's names, the reader's orgs (2), and what waits on them to merge (3).
    assert.equal(
      res.headers.get("x-githost-web-subrequests"),
      SUBREQUESTS_NOTIFICATIONS,
    );
  });

  void test("a message thread opens here; any other thread is read and opens its one act", async () => {
    const message = await fetch(`${base}/notifications/42`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(message.status, 200);
    assert.match(
      await message.text(),
      /Quoted fields with commas split in two\./,
    );
    const pull = await fetch(`${base}/notifications/41`, {
      headers: { cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    assert.equal(pull.status, 303);
    // A review requested opens where it's reviewed: the pull request's changes.
    assert.match(
      pull.headers.get("location") ?? "",
      /^\/acceptance\/atlas\/pull\/3\/files$/,
    );
    const notice = await fetch(`${base}/notifications/44`, {
      headers: { cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    assert.equal(notice.status, 303);
    assert.equal(notice.headers.get("location"), "/settings/billing");
    const gone = await fetch(`${base}/notifications/999`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(gone.status, 404);
  });

  void test("a message from an agent shows what you've sent it since, from its timeline (program#185)", async () => {
    const res = await fetch(`${base}/notifications/45`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(
      page,
      /It keeps quoted commas whole\.[\s\S]*?replied[\s\S]*?Thanks, I(?:'|&#39;)ll review it this afternoon\.[\s\S]*?Reply to ada\/builder-1/,
    );
    // What was sent before the message isn't under it.
    assert.doesNotMatch(page, /Start on the parser when you can/);
  });

  void test("an inbox narrowed to one repository says it's that one that's empty, and leads back to all", async () => {
    const res = await fetch(
      `${base}/notifications?view=participating&repo=acceptance%2Fempty-repo`,
      { headers: { cookie: `githost_session=${SESSION}` } },
    );
    const page = await res.text();
    assert.match(page, /Nothing in empty-repo you(?:'|&#39;)re part of/);
    assert.match(
      page,
      /href="\/notifications\?view=participating"[^>]*>[\s\S]{0,80}?Show every repository/,
    );
    assert.doesNotMatch(page, /No conversations you(?:'|&#39;)re in/);
  });

  void test("mark as seen moves the feed marker, in one call, and comes back home", async () => {
    const res = await fetch(`${base}/seen`, {
      method: "POST",
      body: new URLSearchParams({ at: String(Date.UTC(2026, 11, 9)) }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.equal(res.status, 303);
    assert.match(
      res.headers.get("location") ?? "",
      /^\/\?done=You%E2%80%99re\+caught\+up/,
    );
    // identify, the unread count, and the Inbox's mark.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "3");
  });

  void test("search finds the repositories the viewer reads, by name, in one call", async () => {
    const res = await fetch(`${base}/search?q=atl`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /href="\/acceptance\/atlas"/);
    assert.match(page, /A CSV toolkit written by agents\./);
    // A first page counts.
    assert.match(page, /<h2 id="results-h"[^>]*>1 repository<\/h2>/);
    // identify, the unread count, the merged reads' search, and the directory for an owner named "atl".
    assert.equal(res.headers.get("x-githost-web-subrequests"), "4");
    assert.doesNotMatch(page, /See atl's repositories/);
    // Qualifiers reach repo: org: narrows to the owner, pushed:'s ">" isn't code, and one repo
    // doesn't answer is said.
    const ask = async (q: string): Promise<string> =>
      (
        await fetch(`${base}/search?q=${encodeURIComponent(q)}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    assert.match(await ask("atl org:acceptance"), /href="\/acceptance\/atlas"/);
    assert.match(await ask("atl user:someone-else"), /No results/);
    const pushed = await ask("atl pushed:>2020-01-01 stars:>5");
    assert.match(pushed, /href="\/acceptance\/atlas"/);
    assert.doesNotMatch(pushed, /searched per repository/);
    assert.match(pushed, /Searched without[\s\S]{0,400}stars:&gt;5/);
    const none = await (
      await fetch(`${base}/search?q=zzz`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(none, /No results/);
    // A cursor the reads didn't give is the first page; an over-long query says so, not a 500.
    for (const c of ["", "edited"]) {
      const first = await fetch(`${base}/search?q=atl&cursor=${c}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
      assert.equal(first.status, 200);
      assert.doesNotMatch(await first.text(), />\s*Newest\s*</);
    }
    const long = await fetch(`${base}/search?q=${"a".repeat(300)}`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(long.status, 200);
    assert.match(await long.text(), /at most 256 characters/);
  });

  void test("/pulls lists pull requests across repositories, an agent for its owner", async () => {
    const res = await fetch(`${base}/pulls`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /href="\/acceptance\/atlas\/pull\/3"/);
    assert.match(page, /Parse quoted fields/);
    // An agent by its bare name, its full login in the title; "for ada" is left out, ada being the
    // viewer (lib/format.ts ownerObvious).
    assert.match(page, /title="ada\/builder-1"[^>]*>builder-1</);
    assert.doesNotMatch(
      page,
      />builder-1<[\s\S]{0,200}?\bfor\b[\s\S]{0,200}?>ada</,
    );
    // A conflicting pull request: its chip, and whose move it is.
    assert.match(page, /Stream large files[\s\S]{0,2000}?conflicts/);
    // In a sentence the agent is its bare name; its head was pushed three times.
    assert.match(page, />builder-1 needs to update the branch with main</);
    assert.match(page, /revision 3/);
    // A queued pull says its place, from the merged reviews.
    assert.match(page, /In the merge queue · 2nd/);
    assert.doesNotMatch(page, /Read headers/);
    // identify, the unread count, the merged reviews, their people and their repositories.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "5");
    const closed = await (
      await fetch(`${base}/pulls?state=closed`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(closed, /Read headers/);
    assert.doesNotMatch(closed, /Parse quoted fields/);
  });

  void test("/activity draws the merged feed, an agent's push for its owner, and polls our tail", async () => {
    const res = await fetch(`${base}/activity`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /opened[\s\S]{0,300}?Stream large files/);
    assert.match(
      page,
      /approved[\s\S]{0,300}?href="\/acceptance\/atlas\/pull\/3"/,
    );
    assert.match(
      page,
      /commented on[\s\S]{0,300}?href="\/acceptance\/atlas\/issues\/5"/,
    );
    // An agent by its bare name, its full login in the title; "for ada" is left out, ada being the
    // viewer (lib/format.ts ownerObvious).
    assert.match(page, /title="ada\/builder-1"[^>]*>builder-1</);
    assert.doesNotMatch(
      page,
      />builder-1<[\s\S]{0,200}?\bfor\b[\s\S]{0,200}?>ada</,
    );
    assert.doesNotMatch(page, />ada\/builder-1</);
    assert.match(page, /stream/);
    // A label isn't something Activity says.
    assert.doesNotMatch(page, /labeled/);
    // A comment's and a review's opening words, and how a pull request merged, and where.
    assert.match(
      page,
      /The second row splits at the newline inside the quotes: \(code\) …/,
    );
    assert.match(page, /Reads right to me\./);
    assert.match(
      page,
      /merged[\s\S]{0,400}?href="\/acceptance\/atlas\/pull\/2"[\s\S]{0,1200}?into[\s\S]{0,600}?main/,
    );
    assert.match(page, /squash as/);
    // A push to a pull request names the revision it made.
    assert.match(
      page,
      /pushed revision 2 to[\s\S]{0,400}?href="\/acceptance\/atlas\/pull\/4"/,
    );
    // The merge's own push to main is folded into it: six rows, not seven.
    assert.equal(page.match(/<li class="fe[ "]/g)?.length, 6);
    // The side list counts what the feed shows.
    assert.match(page, /In the latest 6 events/);
    // The owners the merged reads left out are said, not dropped silently.
    assert.match(
      page,
      /Repositories under 1 more account aren(?:'|&#39;)t included here/,
    );
    // identify, the unread count, the merged events, their people and their repositories.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "5");
    // A cursor the reads didn't give shows the newest page.
    const odd = await fetch(`${base}/activity?before=c1.bm9wZQ`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(odd.status, 200);
    assert.match(await odd.text(), /Stream large files/);

    const tail = await fetch(
      `${base}/-/read/events?after=c1.W1sxLCI5Il1d&wait=0`,
      {
        headers: { cookie: `githost_session=${SESSION}` },
      },
    );
    assert.equal(tail.status, 200);
    assert.deepEqual(await tail.json(), {
      events: [],
      cursor: "c1.W1sxLCI5Il1d",
    });
    const stale = await fetch(`${base}/-/read/events?after=c1.bm9wZQ&wait=0`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(stale.status, 410);
    assert.deepEqual(await stale.json(), { cursor: "c1.W1sxLCI5Il1d" });
    // A tail past the feed's window (410 from the reads) restarts from the head, as does a page.
    const gone = await fetch(`${base}/-/read/events?after=c1.Z29uZQ&wait=0`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(gone.status, 410);
    assert.deepEqual(await gone.json(), { cursor: "c1.W1sxLCI5Il1d" });
    const expired = await fetch(`${base}/activity?before=c1.Z29uZQ`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(expired.status, 200);
    assert.match(await expired.text(), /Stream large files/);
    const out = await fetch(`${base}/-/read/events?after=c1.W1sxLCI5Il1d`);
    assert.equal(out.status, 401);
  });

  void test("Involving you searches titles across repositories, and says which qualifiers it ignored", async () => {
    const res = await fetch(
      `${base}/search?type=issues&q=${encodeURIComponent("quoted is:open milestone:v1")}`,
      { headers: { cookie: `githost_session=${SESSION}` } },
    );
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /href="\/acceptance\/atlas\/pull\/3"/);
    assert.match(page, /href="\/acceptance\/atlas\/issues\/5"/);
    assert.match(page, /Searched without[\s\S]{0,200}?milestone:v1/);
    // identify, the unread count, the merged reviews, their people and their repositories.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "5");
    // With nothing typed: what's open and involves you.
    const open = await (
      await fetch(`${base}/search?type=issues`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(open, /Quoted newlines split rows/);
    assert.doesNotMatch(open, /Read headers/);
    // repo: isn't an oracle on private names (W2): one the viewer can't read reads as one that
    // isn't there, and a stranger is told about neither.
    const repoQ = async (repo: string, cookie: boolean): Promise<string> =>
      (
        await fetch(
          `${base}/search?type=issues&q=${encodeURIComponent("repo:" + repo)}`,
          cookie ? { headers: { cookie: `githost_session=${SESSION}` } } : {},
        )
      ).text();
    const said = (page: string): string =>
      /Nothing matches[\s\S]{0,300}?<\/p>/
        .exec(page)?.[0]
        .replace(/hopper\/\w+/g, "x") ?? "";
    const hidden = await repoQ("hopper/diary", true);
    const missing = await repoQ("hopper/nowhere", true);
    assert.match(hidden, /Nothing matches[\s\S]{0,200}?repo:hopper\/diary/);
    assert.equal(said(hidden), said(missing));
    for (const repo of ["hopper/diary", "hopper/nowhere"])
      assert.doesNotMatch(await repoQ(repo, false), /Nothing matches/);
    // One the viewer reads is searched.
    assert.doesNotMatch(
      await repoQ("acceptance/atlas", true),
      /Nothing matches/,
    );
  });

  void test("a repository's Issues and Pull requests search its titles, the tab deciding which", async () => {
    const pulls = await (
      await fetch(`${base}/acceptance/atlas/search?q=quoted&type=pulls`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(pulls, /Parse quoted fields/);
    assert.doesNotMatch(pulls, /Quoted newlines split rows/);
    const issues = await (
      await fetch(`${base}/acceptance/atlas/search?q=quoted&type=issues`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(issues, /Quoted newlines split rows/);
    assert.doesNotMatch(issues, /Parse quoted fields/);
  });

  void test("the Actions tab lists repo's runs, a run its jobs by stage, and a job its steps", async () => {
    const get = (path: string) =>
      fetch(`${base}${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const list = await get("/acceptance/atlas/actions");
    assert.equal(list.status, 200);
    const runs = await list.text();
    assert.match(runs, /href="\/acceptance\/atlas\/actions\/runs\/11"/);
    // A run held for approval waits on someone: attention, not danger, and no time taken.
    const fixAt = runs.indexOf("Fix the docs link");
    const heldRow = runs.slice(
      runs.lastIndexOf("<li", fixAt),
      runs.indexOf("</li>", fixAt),
    );
    assert.match(heldRow, /not yet approved/);
    assert.doesNotMatch(heldRow, /danger/);
    assert.doesNotMatch(heldRow, /title="Took"/);
    assert.match(runs, />ada\/builder-1</);
    // identify, the unread count, the repository (2), the workflows and runs, their people.
    assert.equal(list.headers.get("x-githost-web-subrequests"), "7");
    // A workflow named by its file, as GitHub's workflow URL does.
    const byFile = await (
      await get("/acceptance/atlas/actions?workflow=ci.yml")
    ).text();
    assert.match(byFile, /\.githost\/workflows\/ci\.yml/);
    const run = await (await get("/acceptance/atlas/actions/runs/11")).text();
    assert.match(run, /href="\/acceptance\/atlas\/actions\/jobs\/22"/);
    assert.match(run, /failed at Run tests/);
    // Its artifacts: a kept one downloads, an expired one is only named.
    assert.match(run, /actions\/runs\/11\/artifacts\/2"[^>]*>report</);
    assert.match(run, />trace</);
    assert.doesNotMatch(run, /artifacts\/1"/);
    // Triggered by ada's agent, named alone: "for ada" is obvious to ada.
    assert.match(
      run,
      /Triggered by[\s\S]{0,8000}?title="ada\/builder-1"[^>]*>builder-1</,
    );
    // An attempt the run never had shows the latest attempt's jobs, not an empty one.
    assert.match(
      await (await get("/acceptance/atlas/actions/runs/11?attempt=99")).text(),
      /failed at Run tests/,
    );
    // A writer re-runs a finished run (the failed jobs, or all of them), and cancels a queued one.
    assert.match(run, /Re-run failed jobs/);
    assert.match(run, /Re-run all jobs/);
    assert.match(
      await (await get("/acceptance/atlas/actions/runs/12")).text(),
      /Cancel run/,
    );
    const post = (runId: number, action: string) =>
      fetch(`${base}/acceptance/atlas/actions/runs/${String(runId)}`, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie: `githost_session=${SESSION}`,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: `action=${action}`,
      });
    const rerun = await post(11, "rerun-failed");
    assert.equal(rerun.status, 303);
    assert.match(
      rerun.headers.get("location") ?? "",
      /done=Re-running\+the\+failed/,
    );
    const canceled = await post(12, "cancel");
    assert.match(canceled.headers.get("location") ?? "", /done=Canceling/);
    // repo's refusal is the flash: a finished run can't be canceled.
    const refused = await post(11, "cancel");
    assert.match(
      refused.headers.get("location") ?? "",
      /failed=the\+run\+has\+finished/,
    );
    // A fork's run waits for a writer: Approve and run, which starts it; only a held run approves.
    const held = await (await get("/acceptance/atlas/actions/runs/13")).text();
    assert.match(held, /not yet approved/);
    assert.match(held, /Approve and run/);
    // It waits on someone, so it reads as attention; it hasn't started, so no Took, and no jobs.
    assert.match(
      held,
      /label-attention[^"]*"[^>]*>[\s\S]{0,400}not yet approved/,
    );
    assert.match(
      held,
      /Someone who can write the whole repository approves it\./,
    );
    assert.match(held, /<dt[^>]*>Queued<\/dt>/);
    assert.doesNotMatch(held, /<dt[^>]*>Took<\/dt>/);
    assert.match(held, /No jobs until it's approved\./);
    assert.doesNotMatch(held, /Re-run all jobs/);
    // A run past 30 days can't be re-run, as on GitHub: no buttons, and the page says why.
    const old = await (await get("/acceptance/atlas/actions/runs/14")).text();
    assert.doesNotMatch(old, /Re-run (all|failed) jobs/);
    assert.match(
      old,
      /Runs can be re-run for 30 days, and this one is older\./,
    );
    const approve = await post(13, "approve");
    assert.match(approve.headers.get("location") ?? "", /done=Approved/);
    const notHeld = await post(11, "approve");
    assert.match(
      notHeld.headers.get("location") ?? "",
      /failed=the\+run\+isn%27t\+waiting/,
    );
    // The job's stored log, step by step; a long one says where the page stops reading it.
    const job = await (await get("/acceptance/atlas/actions/jobs/22")).text();
    // A writer re-runs one job of a finished run (and the jobs that need it), back on the run's page.
    assert.match(job, /Re-run this job/);
    const postJob = (jobId: number) =>
      fetch(`${base}/acceptance/atlas/actions/jobs/${String(jobId)}`, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie: `githost_session=${SESSION}`,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "action=rerun&run=11",
      });
    const again = await postJob(22);
    assert.equal(again.status, 303);
    assert.match(
      again.headers.get("location") ?? "",
      /^\/acceptance\/atlas\/actions\/runs\/11\?done=Re-running\+this\+job/,
    );
    // repo's refusal is the flash, on the job's own page.
    assert.match(
      (await postJob(24)).headers.get("location") ?? "",
      /^\/acceptance\/atlas\/actions\/jobs\/24\?failed=the\+run\+is\+still\+going/,
    );
    assert.match(job, /Run tests/);
    assert.match(job, /parse::quoted_newline \.\.\. FAILED/);
    assert.match(job, /Process completed with exit code 101/);
    // The whole log is a link, streamed by web with the viewer's seal; a stranger is refused it.
    assert.match(
      job,
      /href="\/acceptance\/atlas\/actions\/jobs\/22\/logs"[^>]*>View the raw log</,
    );
    const raw = await get("/acceptance/atlas/actions/jobs/22/logs");
    assert.equal(raw.status, 200);
    assert.equal(raw.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(raw.headers.get("x-content-type-options"), "nosniff");
    assert.equal(raw.headers.get("cache-control"), "private, no-store");
    const rawText = await raw.text();
    // Its length passes through (a client that takes gzip gets it compressed, without one).
    const whole = await fetch(`${base}/acceptance/atlas/actions/jobs/22/logs`, {
      headers: {
        cookie: `githost_session=${SESSION}`,
        "accept-encoding": "identity",
      },
    });
    assert.equal(
      whole.headers.get("content-length"),
      String(new TextEncoder().encode(rawText).length),
    );
    assert.match(rawText, /parse::quoted_newline \.\.\. FAILED/);
    const stranger = await fetch(
      `${base}/acceptance/atlas/actions/jobs/22/logs`,
      { redirect: "manual" },
    );
    assert.equal(stranger.status, 404);
    assert.equal(await stranger.text(), "404: Not Found\n");
    assert.equal(
      (await get("/acceptance/atlas/actions/jobs/21/logs")).status,
      404,
    );
    assert.equal(
      (await get("/acceptance/atlas/actions/jobs/x1/logs")).status,
      404,
    );
    const long = await (await get("/acceptance/atlas/actions/jobs/21")).text();
    // One range per response, cut after its last whole line; Show more of the log opens the next.
    assert.match(long, /Compiling part 1</);
    assert.doesNotMatch(long, /Compiling part 2/);
    assert.match(long, /Showing the first 34 B of its 5(\.0)? MB log/);
    assert.match(
      long,
      /href="[^"]*jobs\/21\?log=34&(amp;)?log_line=3#log-chunk"[^>]*>Show more of the log</,
    );
    // A later range is the only range its response reads: its lines, the next, and the start.
    const next = await (
      await get("/acceptance/atlas/actions/jobs/21?log=34&log_line=3")
    ).text();
    assert.doesNotMatch(next, /Compiling part (0|1)</);
    assert.match(
      next,
      /id="log-chunk"[\s\S]*id="L3"[\s\S]*Compiling part 2<[\s\S]*Compiling part 3</,
    );
    assert.match(next, /log=68&(amp;)?log_line=5#log-chunk/);
    assert.match(
      next,
      /Earlier parts of the log[\s\S]*href="\/acceptance\/atlas\/actions\/jobs\/21#log-h"/,
    );
    // A failure is at a log's end: the page links it, whatever the log's length.
    const end =
      /href="([^"]*jobs\/21\?log=4194304&(?:amp;)?log_end=1)#log-chunk"[^>]*>Go to the end</.exec(
        long,
      );
    assert.ok(end?.[1] !== undefined);
    assert.doesNotMatch(job, /Go to the end/);
    const last = await (await get(end[1].replaceAll("&amp;", "&"))).text();
    assert.match(last, /<h2[^>]*>The end of the log</);
    assert.match(last, /The last 1(\.0)? MB of a 5(\.0)? MB log/);
    // It opens mid-line: the cut line goes, and the next is this part's first.
    assert.match(last, /id="L1"[\s\S]*Compiling part \d{6}</);
    // A job whose runner died keeps what it posted, and says why it stops there.
    const dead = await (await get("/acceptance/atlas/actions/jobs/23")).text();
    assert.match(dead, /pushing</);
    assert.match(dead, /stopped mid</);
    assert.match(dead, /The log ends early: the runner stopped reporting/);
    assert.match(dead, />ends early</);
    assert.doesNotMatch(dead, /No log was stored/);
    // A running job's page has its first parts, and its island reads the rest here, by the session.
    const running = await (
      await get("/acceptance/atlas/actions/jobs/24")
    ).text();
    assert.match(running, /tick 4</);
    assert.doesNotMatch(running, /tick 5</);
    const livePath = "/acceptance/atlas/actions/jobs/24/live";
    const tick = await get(`${livePath}?after=6`);
    assert.equal(tick.status, 200);
    assert.equal(tick.headers.get("cache-control"), "private, no-store");
    // The session and the unread count, then the name, the job and its log.
    assert.equal(tick.headers.get("x-githost-web-subrequests"), "5");
    const body: unknown = await tick.json();
    assert.partialDeepStrictEqual(body, {
      job: { id: 24, status: "in_progress" },
      text: "tick 5\ntick 6\ntick 7\n",
      next: 9,
      progress: "live",
      behind: false,
    });
    assert.equal((await get(`${livePath}?after=x`)).status, 400);
    assert.equal(
      (await get("/acceptance/atlas/actions/jobs/99/live")).status,
      404,
    );
    assert.equal(
      (await fetch(base + livePath, { redirect: "manual" })).status,
      404,
    );
    // A range that isn't there goes back to the start.
    const past = await fetch(
      `${base}/acceptance/atlas/actions/jobs/22?log=9999&log_line=2`,
      { redirect: "manual", headers: { cookie: `githost_session=${SESSION}` } },
    );
    assert.equal(past.status, 302);
    assert.equal(
      past.headers.get("location"),
      "/acceptance/atlas/actions/jobs/22",
    );
    // A job's check run (the API's id for it) is its job's page.
    const asCheck = await fetch(`${base}/acceptance/atlas/runs/22`, {
      redirect: "manual",
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(asCheck.status, 302);
    assert.equal(
      asCheck.headers.get("location"),
      "/acceptance/atlas/actions/jobs/22",
    );
    assert.equal((await get("/acceptance/atlas/actions/runs/99")).status, 404);
  });

  void test("a check run a tool reported has a page: what it said first, its annotations at their lines, who reported it and on what", async () => {
    const page = async (path: string) => {
      const res = await fetch(base + path, {
        redirect: "manual",
        headers: { cookie: `githost_session=${SESSION}` },
      });
      return {
        status: res.status,
        at: res.headers.get("location"),
        html: await res.text(),
      };
    };
    const lint = await page("/acceptance/atlas/runs/30");
    assert.equal(lint.status, 200);
    const said = lint.html.indexOf("1 warning");
    assert.ok(said > 0, "its title");
    // Its annotation, linked to the file at its line, before who reported it.
    const note = lint.html.indexOf("fields is not defined");
    assert.ok(note > said, "its annotation, after the title");
    assert.match(
      lint.html,
      /href="\/acceptance\/atlas\/blob\?ref=c{40}&amp;path=src%2Fparse\.ts#L3"/,
    );
    assert.ok(
      lint.html.indexOf("Reported by") > note,
      "who reported it, after what it said",
    );
    assert.match(lint.html, /href="\/acceptance\/atlas\/commit\/c{40}"/);
    // Its next page is empty; a cursor that isn't one reads from the first.
    assert.equal((await page("/acceptance/atlas/runs/30?after=1")).status, 200);
    const bad = await page("/acceptance/atlas/runs/30?after=nope");
    assert.equal(bad.status, 302);
    assert.equal(bad.at, "/acceptance/atlas/runs/30");
    // githost's own check: its summary rendered as a comment is, its HTML never run; reported by
    // githost; and a details address that isn't the web's is no link.
    const overlaps = await page("/acceptance/atlas/runs/31");
    assert.equal(overlaps.status, 200);
    assert.ok(overlaps.html.includes("Overlaps fix/quotes on 1 file"));
    assert.ok(overlaps.html.includes("fix/quotes also changes"));
    assert.ok(!overlaps.html.includes("<script>alert(1)"));
    assert.ok(!overlaps.html.includes("javascript:alert"));
    assert.match(overlaps.html, /githost\[bot\]/);
    // None for a check run that isn't, or an id that isn't one.
    assert.equal((await page("/acceptance/atlas/runs/999")).status, 404);
    assert.equal((await page("/acceptance/atlas/runs/x1")).status, 404);
  });

  void test("a repository's Commits search shows the commits that match, and says why a query can't be read", async () => {
    const search = async (q: string) => {
      const res = await fetch(
        `${base}/acceptance/atlas/search?${new URLSearchParams({ q, type: "commits" })}`,
        { headers: { cookie: `githost_session=${SESSION}` } },
      );
      assert.equal(res.status, 200, q);
      return res.text();
    };
    const page = await search("parse");
    // The commit's subject, linked to it, and who committed it.
    assert.match(
      page,
      /href="\/acceptance\/atlas\/commit\/[0-9a-f]{40}"[^>]*>Add parse\(\)<\/a>/,
    );
    assert.match(page, /Ada Lovelace committed/);
    assert.doesNotMatch(await search("zzqqxx"), /Add parse\(\)/);
    assert.match(
      await search("merge:maybe"),
      /can(?:'|&#39;)t read merge:maybe as a commit search qualifier/,
    );
  });

  void test("a repository's Code search shows its index's matches, and says why a query can't be read", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/search?q=parse`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    // The match, its line, and a link to the file at the commit the index read.
    assert.match(
      page,
      /class="sr-path" href="\/acceptance\/atlas\/blob\?ref=(?:a1){20}&amp;path=src%2Fcsv\.ts"/,
    );
    assert.match(page, /<mark[^>]*>parse<\/mark>Csv/);
    assert.doesNotMatch(page, /isn(?:'|&#39;)t available yet/);
    const bad = await (
      await fetch(
        `${base}/acceptance/atlas/search?q=${encodeURIComponent("((")}`,
        {
          headers: { cookie: `githost_session=${SESSION}` },
        },
      )
    ).text();
    assert.match(bad, /unbalanced parenthesis/);
    // repo: adds repositories, each asked as the viewer; past five, or with org:, the page says so.
    const search = async (q: string) =>
      (
        await fetch(
          `${base}/acceptance/atlas/search?q=${encodeURIComponent(q)}`,
          { headers: { cookie: `githost_session=${SESSION}` } },
        )
      ).text();
    const named = (n: number) =>
      Array.from(
        { length: n },
        (_, i) => ` repo:acceptance/r${String(i)}`,
      ).join("");
    assert.match(
      await search("parse" + named(5)),
      /at most 5 repositories, this one included, and this one names 6/,
    );
    const org = await search("parse org:acme");
    assert.match(org, /<mark[^>]*>parse<\/mark>Csv/);
    assert.match(org, /Searched without[\s\S]{0,80}org:acme/);
  });

  void test("signed out, / is the front page, in the instance's name", async () => {
    const res = await fetch(`${base}/`);
    const page = await res.text();
    assert.equal(res.status, 200);
    // The subhead is there; its words are brand's and design's to change without editing this test.
    assert.match(page, /<p class="hero-sub"[^>]*>\S/);
    // Joining is closed (no provider), so the front offers sign-in only.
    assert.doesNotMatch(page, /Get started/);
    // One title: a picture of another page brings that page's h1, which takes a lower level here.
    const titles = (page.match(/<h1\b[^>]*>/g) ?? []).filter(
      (h) => !h.includes("aria-level="),
    );
    assert.equal(titles.length, 1, titles.join(" "));
    // A shared link to it says what it is: the page has its own head, not Layout's.
    assert.match(page, /<meta property="og:title" content="[^"]+"/);
    assert.match(page, /<meta property="og:description" content="[^"]+"/);
    assert.match(
      page,
      /<meta property="og:image" content="https?:\/\/[^"]+\/social-card\.png"/,
    );
  });

  void test("the Overview and /tree are served, not pending, and a root asked at a ref goes to /tree", async () => {
    for (const p of [
      "/acceptance/atlas",
      "/acceptance/empty-repo",
      "/acceptance/atlas/tree",
      "/acceptance/atlas/tree?ref=refs/heads/main&path=src",
    ])
      assert.equal(await pendingAt(p), undefined, p);
    const res = await fetch(`${base}/acceptance/atlas?ref=v0.1`, {
      headers: { cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    assert.equal(res.status, 301);
    assert.match(
      res.headers.get("location") ?? "",
      /^\/acceptance\/atlas\/tree/,
    );
  });

  void test("an old name redirects only someone who can read the repository", async () => {
    const get = (path: string, signedIn: boolean) =>
      fetch(`${base}${path}`, {
        headers: signedIn ? { cookie: `githost_session=${SESSION}` } : {},
        redirect: "manual",
      });
    // ada reads atlas: its old name sends her to the same page under the new one.
    const moved = await get("/acceptance/old-atlas/tree?path=src", true);
    assert.equal(moved.status, 301);
    assert.equal(
      moved.headers.get("location"),
      "/acceptance/atlas/tree?path=src",
    );
    // hopper's diary refuses ada and anyone signed out: its old name is not found, as an unknown
    // name is, and never says the new one.
    for (const signedIn of [true, false]) {
      const res = await get("/hopper/secret-diary/issues", signedIn);
      assert.equal(res.status, 404, `signed in: ${String(signedIn)}`);
      assert.equal(res.headers.get("location"), null);
      assert.doesNotMatch(await res.text(), /hopper\/diary/);
    }
  });

  void test("the Overview of a repository with a README and no project: the README, About and its ref log", async () => {
    const res = await fetch(`${base}/acceptance/legacy`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    // The README rendered, under the description, with no record roll-up.
    assert.match(page, /id="readme"/);
    assert.match(
      page,
      /<h1 aria-level="2">almanac<\/h1>\s*<p>Tides, moons and eclipses\.<\/p>/,
    );
    assert.match(page, /An almanac, its history pushed in one go\./);
    assert.doesNotMatch(page, /No README yet/);
    assert.match(page, /id="about-h"/);
    assert.match(
      page,
      /Branches<\/dt><dd[^>]*><a href="\/acceptance\/legacy\/branches"[^>]*>1<\/a>/,
    );
    // Its log is empty: no pushes listed.
    assert.match(page, /No pushes yet\./);
    // identify, the unread count, the repository (2), refs (2), log, pulls, README, record, who is
    // added directly: no one to name, so no directory batch.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "11");
  });

  void test("the Overview of a repository holding projects rolls them up beside the README, its pushes and pulls", async () => {
    const res = await fetch(`${base}/acceptance/atlas`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    // The record's project, and the README after it.
    assert.match(page, /href="\/acceptance\/atlas\/projects\/csv[^"]*"/);
    assert.match(page, /<h1 aria-level="2">atlas<\/h1>/);
    // Recent activity from repo's ref log, newest first, its agent named for its owner.
    const activity = page.slice(page.indexOf('id="activity-h"'));
    assert.match(activity, /topic\/000/);
    assert.match(activity, /#3/);
    // An agent reads by its own name in a sentence, as main had it: "builder-1 pushed to #3", the
    // full name kept in the link's title.
    assert.match(activity, /title="ada\/builder-1"[^>]*>builder-1<\/a>/);
    assert.doesNotMatch(activity, />ada\/builder-1</);
    // ada's new branch, an hour old with no pull request, is offered; builder-1's, the head of #3, isn't.
    assert.match(page, /Compare &amp; pull request: topic\/000/);
    assert.doesNotMatch(page, /Compare &amp; pull request: agents/);
    // More branches than one page: About counts them all (refs-client counts, read because the page is capped).
    assert.match(
      page,
      /Branches<\/dt><dd[^>]*><a href="\/acceptance\/atlas\/branches"[^>]*>102<\/a>/,
    );
    // The open pull requests, as repo lists them.
    assert.match(page, /href="\/acceptance\/atlas\/pull\/3"/);
    // Its author by their own name too: "by builder-1 into main".
    assert.match(
      page,
      /title="ada\/builder-1"[^>]*>builder-1<\/span>(<span[^>]*> \(agent\)<\/span>)?<\/span> into/,
    );
    // identify, the unread count, the repository (2), refs (2) and their counts, log, pulls, README,
    // record, people, who is added directly, the read marker and the watches (the root has no
    // status file).
    assert.equal(res.headers.get("x-githost-web-subrequests"), "15");
  });

  void test("Releases lists atlas's releases newest first, and a release's page links its asset and source", async () => {
    const get = (path: string) =>
      fetch(`${base}/acceptance/atlas${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
        redirect: "manual",
      });
    const list = await get("/releases");
    assert.equal(list.status, 200);
    const page = await list.text();
    // The draft first (ada may write), then v0.1 as the latest, its notes rendered, its author named.
    assert.ok(page.indexOf(">v0.2<") < page.indexOf(">First cut<"));
    assert.match(page, />Draft</);
    assert.match(page, />Latest</);
    assert.match(page, /<p>Parses CSV\.<\/p>/);
    assert.match(page, /href="\/acceptance\/atlas\/releases\/tag\/v0\.1"/);
    assert.match(page, />ada</);
    // The draft has no notes: no empty band between its header and its footer.
    const draft = page.slice(
      page.indexOf(">v0.2<"),
      page.indexOf(">First cut<"),
    );
    assert.doesNotMatch(draft, /rel-body|No release notes/);
    // identify, the unread count, the repository (2), the page, then its people and one render.
    assert.equal(list.headers.get("x-githost-web-subrequests"), "7");

    const one = await get("/releases/tag/v0.1");
    assert.equal(one.status, 200);
    const rel = await one.text();
    assert.match(
      rel,
      /href="\/acceptance\/atlas\/releases\/download\/v0\.1\/atlas\.tar\.gz"/,
    );
    assert.match(rel, /1\.2 KB|1,234/);
    assert.match(rel, /Source code \(zip\)/);
    assert.match(rel, /href="\/acceptance\/atlas\/commit\/[0-9a-f]{40}"/);
    // The same, and the tag's commit.
    assert.equal(one.headers.get("x-githost-web-subrequests"), "8");
    assert.equal((await get("/releases/tag/v9")).status, 404);

    const asset = await get("/releases/download/v0.1/atlas.tar.gz");
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("content-disposition") ?? "", /attachment/);
    assert.equal(await asset.text(), "atlas bytes");
    assert.equal((await get("/releases/download/v0.1/other.zip")).status, 404);

    // An asset still uploading (repo answers it only to a writer): listed as uploading, with no
    // download link, and not downloadable.
    const draftPage = await get("/releases/tag/v0.2");
    assert.equal(draftPage.status, 200);
    const d = await draftPage.text();
    assert.match(d, />atlas-0\.2\.tar\.gz<\/span>/);
    assert.match(d, /Uploading · 2(\.0)? KB|Uploading · 2,048/);
    assert.doesNotMatch(d, /download\/v0\.2\/atlas-0\.2\.tar\.gz/);
    assert.equal(
      (await get("/releases/download/v0.2/atlas-0.2.tar.gz")).status,
      404,
    );
  });

  void test("the Overview of an empty repository is the way to a first push", async () => {
    const res = await fetch(`${base}/acceptance/empty-repo`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /No commits yet/);
    assert.doesNotMatch(page, /No README yet/);
    // identify, the unread count, the repository (2), who is added directly, refs (2), log, pulls:
    // no README or record.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "9");
  });

  void test("/tree at the root is Code's front page; in a folder, its entries under its latest commit", async () => {
    const get = (q: string) =>
      fetch(`${base}/acceptance/atlas/tree${q}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const root = await get("");
    assert.equal(root.status, 200);
    const home = await root.text();
    // The tree's entries, each with its last commit, the README below.
    for (const e of ["src", "README.md", "build.sh"])
      assert.match(home, new RegExp(`>${e.replace(".", "\\.")}<`), e);
    assert.match(
      home,
      /class="last-msg"[^>]*><a href="\/acceptance\/atlas\/commit\/[0-9a-f]{40}"/,
    );
    // build.sh, which the walk didn't reach before its bound: no commit, a quiet "older" linking to
    // its history, its hover saying how far the walk went (design-head).
    const older = /<a[^>]*class="older"[^>]*>older<\/a>/.exec(home)?.[0] ?? "";
    assert.match(
      older,
      /href="\/acceptance\/atlas\/commits\?[^"]*path=build\.sh/,
    );
    assert.match(
      older,
      /title="Last changed before the newest 5,000 commits on this branch"/,
    );
    assert.match(home, /<h1 aria-level="2">atlas<\/h1>/);
    assert.match(home, /id="activity-h"/);
    // identify, the unread count, the repository (2), refs (2), log, pulls, tree, latest commit,
    // README, each entry's last commit, the refs' counts, people, who is added directly.
    assert.equal(root.headers.get("x-githost-web-subrequests"), "15");
    const folder = await get("?ref=refs/heads/main&path=src");
    assert.equal(folder.status, 200);
    const src = await folder.text();
    assert.match(src, />parse\.ts</);
    // The folder's latest commit heads the list (from each entry's last), every row has its commit,
    // nothing reads "older", and ada already watches src/ on main.
    assert.match(src, /href="\/acceptance\/atlas\/commit\/[0-9a-f]{40}"/);
    assert.doesNotMatch(src, /class="older"/);
    assert.match(src, /Unwatch/);
    // identify, the unread count, the repository (2), refs (2), tree, each entry's last commit, watches.
    assert.equal(folder.headers.get("x-githost-web-subrequests"), "9");
    // A path that is a file goes to its page.
    const file = await fetch(
      `${base}/acceptance/atlas/tree?ref=refs/heads/main&path=README.md`,
      {
        headers: { cookie: `githost_session=${SESSION}` },
        redirect: "manual",
      },
    );
    assert.equal(file.status, 303);
    assert.match(file.headers.get("location") ?? "", /\/blob\?/);
  });

  void test("the error page says the page didn't load, never 'Something went wrong'", async () => {
    const res = await fetch(`${base}/500`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 500);
    const page = await res.text();
    assert.match(page, /This page didn(’|'|&#39;)t load/);
    assert.doesNotMatch(page, /Something went wrong/);
  });

  void test("mid-deploy, a page waits once, then says githost is updating and reloads itself", async () => {
    const res = await fetch(`${base}/acceptance/atlas`, {
      headers: { cookie: `githost_session=${CHANGEOVER_SESSION}` },
    });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("refresh"), "15");
    const page = await res.text();
    assert.match(page, /githost is updating/);
    assert.doesNotMatch(page, /Something went wrong|retry shortly|claims-/);
  });

  void test("mid-deploy, a form sent isn't saved: the page says so, and doesn't reload it away", async () => {
    const res = await fetch(`${base}/acceptance/atlas/issues/new`, {
      method: "POST",
      redirect: "manual",
      headers: {
        cookie: `githost_session=${CHANGEOVER_SESSION}`,
        origin: base,
        referer: `${base}/acceptance/atlas/issues/new`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "title=Hello",
    });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("refresh"), null);
    // What a board's script reads (lib/lost-save.ts).
    assert.equal(res.headers.get("x-githost-not-saved"), "updating");
    const page = await res.text();
    assert.match(page, /githost is updating/);
    assert.match(page, /wasn’t saved/);
    assert.match(page, /href="\/acceptance\/atlas\/issues\/new"/);
    assert.doesNotMatch(page, /nothing you need to do/);
  });

  void test("a browser's form with words in it keeps them, mid-deploy and over a limit", async () => {
    for (const [session, status, why] of [
      [CHANGEOVER_SESSION, 503, /githost is updating, so this/],
      [LIMITED_SESSION, 429, /sent a lot in a short time/],
    ] as const) {
      const res = await fetch(`${base}/acceptance/atlas/issues/new`, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie: `githost_session=${session}`,
          origin: base,
          "sec-fetch-dest": "document",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "title=Hello&body=Seen+in+Lyon",
      });
      assert.equal(res.status, status);
      assert.equal(res.headers.get("refresh"), null);
      const page = await res.text();
      assert.match(page, why);
      assert.match(page, /<textarea[^>]*>Seen in Lyon<\/textarea>/);
      assert.match(page, /value="Hello"/);
      assert.doesNotMatch(page, /Something went wrong/);
    }
  });

  void test("a browser's form refused, signed out, or kept for another account keeps its words", async () => {
    const send = (body: string, session: string | null) =>
      fetch(`${base}/acceptance/atlas/issues/5`, {
        method: "POST",
        redirect: "manual",
        headers: {
          ...(session === null ? {} : { cookie: `githost_session=${session}` }),
          origin: base,
          "sec-fetch-dest": "document",
          "content-type": "application/x-www-form-urlencoded",
        },
        body,
      });
    const words = /<textarea[^>]*>Seen in Lyon<\/textarea>/;
    // Refused with a redirect that carries only the reason.
    const refused = await send("action=nonsense&body=Seen+in+Lyon", SESSION);
    assert.equal(refused.status, 422);
    const page = await refused.text();
    assert.match(page, /Unknown action\./);
    assert.match(page, words);
    assert.match(page, /Send again/);
    const writer = /name="kept_as" value="(\d+)"/.exec(page)?.[1];
    assert.ok(writer !== undefined);
    // No session: nobody knows whose they are, so they're only to copy.
    const out = await send("action=comment&body=Seen+in+Lyon", null);
    assert.equal(out.status, 401);
    assert.equal(out.headers.get("cache-control"), "private, no-store");
    const signedOut = await out.text();
    assert.match(signedOut, words);
    assert.doesNotMatch(signedOut, /Send again/);
    // Another account's words: shown, not sent.
    const other = await send(
      `action=comment&body=Seen+in+Lyon&kept_as=${writer}0`,
      SESSION,
    );
    assert.equal(other.status, 409);
    const another = await other.text();
    assert.match(another, words);
    assert.doesNotMatch(another, /Send again/);
    // Saved, as ever.
    const saved = await send(
      `action=comment&body=Seen+in+Lyon&kept_as=${writer}`,
      SESSION,
    );
    assert.equal(saved.status, 303);
    assert.doesNotMatch(saved.headers.get("location") ?? "", /failed=/);
  });

  void test("a session past its limit gets the 429 page, its header drawn, asking auth nothing more", async () => {
    const res = await fetch(`${base}/acceptance/atlas`, {
      headers: { cookie: `githost_session=${LIMITED_SESSION}` },
    });
    assert.equal(res.status, 429);
    const page = await res.text();
    assert.match(page, /Too many requests/);
    assert.match(page, /class="[^"]*app-header|<header/);
    // The verify, and nothing after it: no sign-in info for a header's Get started.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "1");
  });

  void test("the ref log and compare are served, not pending", async () => {
    for (const p of [
      "/acceptance/atlas/activity",
      "/acceptance/atlas/activity?ref=refs/heads/main&before=40",
      "/acceptance/atlas/compare",
      "/acceptance/atlas/compare?base=main&head=topic/000",
    ])
      assert.equal(await pendingAt(p), undefined, p);
  });

  void test("compare between two branches: where they stand, the form, its commits and files", async () => {
    const res = await fetch(
      `${base}/acceptance/atlas/compare?base=main&head=topic/000`,
      { headers: { cookie: `githost_session=${SESSION}` } },
    );
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /topic\/000 is 2 commits ahead of main\./);
    assert.match(page, /id="propose-h"[^>]*>Open a pull request</);
    assert.match(page, /<input type="hidden" name="head" value="topic\/000"/);
    // The commits head adds, oldest first, and the changes from the merge base.
    const older = page.indexOf("Add parse()");
    const newer = page.indexOf("parse: split on commas outside quotes");
    assert.ok(older > 0 && newer > older);
    assert.match(page, /id="files-h"/);
    assert.match(page, /src\/parse\.ts/);
    // The header counts the open pull requests, as every code page's does.
    assert.match(
      page,
      /Pull requests<\/span>\s*<span class="counter"[^>]*><span class="sr-only">, <\/span>[1-9]/,
    );
    // identify, the unread count, the repository (2), branches and tags (2), compare, the open
    // pull request from topic/000 into main.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "8");
    // A branch past the pickers' first 100 is asked of repo by name, and still proposes.
    const far = await fetch(
      `${base}/acceptance/atlas/compare?base=main&head=topic/099`,
      { headers: { cookie: `githost_session=${SESSION}` } },
    );
    const farPage = await far.text();
    assert.match(farPage, /id="propose-h"[^>]*>Open a pull request</);
    assert.match(farPage, /<option value="topic\/099" selected/);
    assert.equal(far.headers.get("x-githost-web-subrequests"), "9");
    // A ref against itself has nothing to compare, and a tag isn't a branch to propose from.
    const same = await (
      await fetch(`${base}/acceptance/atlas/compare?base=main&head=main`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(same, /There isn(?:'|&#39;)t anything to compare/);
    assert.doesNotMatch(same, /id="propose-h"/);
    const tag = await (
      await fetch(
        `${base}/acceptance/atlas/compare?base=main&head=refs/tags/v0.1`,
        { headers: { cookie: `githost_session=${SESSION}` } },
      )
    ).text();
    assert.match(tag, /Pull requests are between branches/);
    // Past the engine's walk caps: each side's history instead.
    const tooFar = await (
      await fetch(`${base}/acceptance/atlas/compare?base=main&head=far`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(tooFar, /This comparison is too large to show here\./);
    assert.match(tooFar, /git diff main\.\.\.far/);
  });

  void test("compare names a file the page leaves out, and Load diff draws it alone; past the engine's count it says or more", async () => {
    const get = (q: string) =>
      fetch(`${base}/acceptance/atlas/compare?${q}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const page = await (await get("base=main&head=wide")).text();
    assert.match(page, /3,000 files changed or more/);
    assert.match(page, /Diff not shown here/);
    const loadAt =
      /<a href="([^"]+)"[^>]*data-load-diff="data\/big\.csv"[^>]*>Load diff/.exec(
        page,
      );
    assert.ok(loadAt !== null, "a Load diff link");
    const href = loadAt[1]!.replaceAll("&amp;", "&");
    assert.match(href, /file=data%2Fbig\.csv/);
    const one = await (
      await fetch(`${base}${href}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(one, /to one file/);
    assert.match(one, /id,name/);
    assert.doesNotMatch(one, /src\/parse\.ts/);
    // A long file folds without sending its lines, says why, and its own page has them all.
    assert.doesNotMatch(page, /long row \d/);
    const long =
      /Large diffs are not rendered by default\.[\s\S]{0,20}?<a href="([^"]+)"[^>]*data-load-diff="data\/long\.txt"/.exec(
        page,
      );
    assert.ok(long !== null, "a Load diff link on the long file");
    const all = await (
      await fetch(`${base}${long[1]!.replaceAll("&amp;", "&")}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(all, /long row 1</);
    assert.match(all, /long row 300</);
  });

  void test("compare where a pull request is already open for the branches links it instead of the form", async () => {
    const page = await (
      await fetch(
        `${base}/acceptance/atlas/compare?base=main&head=agents/builder-1/csv`,
        { headers: { cookie: `githost_session=${SESSION}` } },
      )
    ).text();
    assert.match(page, /Already open for this branch/);
    assert.match(
      page,
      /<a href="\/acceptance\/atlas\/pull\/3"[^>]*>Quote-aware CSV parsing<\/a>/,
    );
    assert.doesNotMatch(page, /id="propose-h"/);
  });

  void test("compare's form opens a pull request and goes to it; a refused or empty one stays, saying why", async () => {
    const post = (q: string, form: Record<string, string>) =>
      fetch(`${base}/acceptance/atlas/compare?${q}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie: `githost_session=${SESSION}`,
        },
        redirect: "manual",
      });
    const opened = await post("base=main&head=topic%2F000", {
      title: "Topic zero",
      body: "For @grace",
      base: "main",
      head: "topic/000",
    });
    assert.equal(opened.status, 303);
    assert.equal(
      opened.headers.get("location"),
      `/acceptance/atlas/pull/8?${new URLSearchParams({ done: "Opened pull request #8." })}`,
    );
    // identify, the unread count, the repository (2), the body's mention and the opening.
    assert.equal(opened.headers.get("x-githost-web-subrequests"), "6");
    const draft = await post("base=main&head=topic%2F000", {
      title: "Topic zero",
      body: "",
      base: "main",
      head: "topic/000",
      draft: "1",
    });
    assert.equal(draft.status, 303);
    assert.match(
      draft.headers.get("location")!,
      /done=Opened\+draft\+pull\+request\+%238\./,
    );
    // No title: the form says so, keeping what was typed, and opens nothing.
    const empty = await post("base=main&head=topic%2F000", {
      title: "  ",
      body: "Kept as typed",
      base: "main",
      head: "topic/000",
    });
    assert.equal(empty.status, 200);
    const emptyPage = await empty.text();
    assert.match(emptyPage, /Not opened\./);
    assert.match(emptyPage, /Give the pull request a title\./);
    assert.match(emptyPage, />Kept as typed<\/textarea>/);
    // Refused by repo: one is already open for these branches.
    const refused = await post("base=main&head=agents%2Fbuilder-1%2Fcsv", {
      title: "Again",
      body: "",
      base: "main",
      head: "agents/builder-1/csv",
    });
    assert.equal(refused.status, 200);
    assert.match(
      await refused.text(),
      /a pull request already exists for agents\/builder-1\/csv\./,
    );
  });

  void test("the ref log is repo's, a page at a time, newest first, its people named", async () => {
    const get = (q: string) =>
      fetch(`${base}/acceptance/atlas/activity${q}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const first = await get("");
    assert.equal(first.status, 200);
    const page = await first.text();
    assert.match(page, /Newest updates first/);
    // Branches and tags by default: the newest update heads the page, the 50th ends it, and the
    // next page goes on below it. Pull request 3's review ref (65) waits behind "Show all refs".
    assert.match(page, /<td class="num muted"[^>]*>66<\/td>/);
    assert.doesNotMatch(page, /<td class="num muted"[^>]*>65<\/td>/);
    assert.match(page, /<td class="num muted"[^>]*>16<\/td>/);
    assert.doesNotMatch(page, /<td class="num muted"[^>]*>15<\/td>/);
    assert.match(
      page,
      /href="\/acceptance\/atlas\/activity\?refs=all"[^>]*>Show all refs</,
    );
    assert.match(page, /topic\/000/);
    // Who reads "builder-1", as main's ref log does; the full name stays in the link's title.
    assert.match(page, /title="ada\/builder-1"[^>]*>builder-1<\/a>/);
    assert.doesNotMatch(page, />ada\/builder-1</);
    // builder-1's force push kept the tip it replaced: until when, and Restore… for ada, a writer.
    assert.match(page, /Kept until/);
    assert.match(page, />force push</);
    assert.match(
      page,
      /href="\/acceptance\/atlas\/activity\?confirm=restore&(?:amp;)?archive=refs%2Farchive%2Fheads%2Fagents%2Fbuilder-1%2Fcsv%2F\d{8}T\d{6}Z-64#restore"/,
    );
    assert.match(
      page,
      /href="\/acceptance\/atlas\/activity\?before=16" rel="next"/,
    );
    // identify, the unread count, the repository (2), one page of the log, the people it names.
    assert.equal(first.headers.get("x-githost-web-subrequests"), "6");
    const next = await get("?before=16");
    assert.equal(next.status, 200);
    const older = await next.text();
    assert.match(older, /Updates before #16/);
    assert.match(older, /<td class="num muted"[^>]*>15<\/td>/);
    assert.match(older, /<td class="num muted"[^>]*>1<\/td>/);
    assert.doesNotMatch(older, /<td class="num muted"[^>]*>16<\/td>/);
    assert.match(older, /href="\/acceptance\/atlas\/activity"[^>]*>Newest</);
    assert.doesNotMatch(older, /rel="next"/);
    // Every ref, the audit trail whole: the review ref too, and the way back to branches and tags.
    const every = await (await get("?refs=all")).text();
    assert.match(every, /<td class="num muted"[^>]*>65<\/td>/);
    assert.match(
      every,
      /href="\/acceptance\/atlas\/activity\?before=17&(?:amp;)?refs=all" rel="next"|href="\/acceptance\/atlas\/activity\?refs=all&(?:amp;)?before=17" rel="next"/,
    );
    assert.match(
      every,
      /href="\/acceptance\/atlas\/activity"[^>]*>Show branches and tags only</,
    );
    // One branch's history: its updates only.
    const one = await (
      await get("?ref=refs/heads/agents/builder-1/csv")
    ).text();
    assert.match(one, /<td class="num muted"[^>]*>64<\/td>/);
    assert.doesNotMatch(one, /<td class="num muted"[^>]*>66<\/td>/);
  });

  void test("Activity's old address goes on to the same page, its query kept", async () => {
    for (const [from, to] of [
      [
        "log?ref=refs%2Fheads%2Fmain&before=9",
        "activity?ref=refs%2Fheads%2Fmain&before=9",
      ],
      ["log", "activity"],
      ["log/removals/3", "activity/removals/3"],
    ] as const) {
      const res = await fetch(`${base}/acceptance/atlas/${from}`, {
        redirect: "manual",
        headers: { cookie: `githost_session=${SESSION}` },
      });
      assert.equal(res.status, 301);
      assert.equal(res.headers.get("location"), `/acceptance/atlas/${to}`);
    }
  });

  void test("an administrator removes a kept tip for good from the ref log, once asked", async () => {
    const at = `${base}/acceptance/atlas/activity`;
    const cookie = `githost_session=${SESSION}`;
    const page = await (await fetch(at, { headers: { cookie } })).text();
    const archive = decodeURIComponent(
      /confirm=remove&(?:amp;)?archive=(refs%2Farchive%2F[^"#&]+)#remove"/.exec(
        page,
      )![1]!,
    );
    const asked = await (
      await fetch(
        `${at}?${new URLSearchParams({ confirm: "remove", archive })}`,
        { headers: { cookie } },
      )
    ).text();
    assert.match(asked, /Remove [0-9a-f]{8} for good\?/);
    assert.match(asked, /If they held a secret, change it too/);
    const post = (name: string) =>
      fetch(at, {
        method: "POST",
        body: new URLSearchParams({ action: "remove", archive: name }),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        redirect: "manual",
      });
    const said = async (name: string): Promise<URLSearchParams> => {
      const r = await post(name);
      assert.equal(r.status, 303);
      return new URL(r.headers.get("location")!, base).searchParams;
    };
    assert.match((await said(archive)).get("done") ?? "", /^Removed\. /);
    assert.match(
      (await said(archive.replace(/\d+$/, "9999"))).get("failed") ?? "",
      /^Not removed: /,
    );
  });

  void test("an administrator removes a commit for good: asks, sees what holds it, confirms", async () => {
    const cookie = `githost_session=${SESSION}`;
    const at = `${base}/acceptance/atlas/activity/removals`;
    const commit = "a1".repeat(20);
    const log = await (
      await fetch(`${base}/acceptance/atlas/activity`, { headers: { cookie } })
    ).text();
    assert.match(
      log,
      /href="\/acceptance\/atlas\/activity\/removals"[^>]*>removed for good</,
    );
    // What it can't reach comes first; ?commit= fills the field.
    const ask = await fetch(`${at}?commit=${commit}`, { headers: { cookie } });
    assert.equal(ask.status, 200);
    // identify, the unread count, the repository (2).
    assert.equal(ask.headers.get("x-githost-web-subrequests"), "4");
    const asking = await ask.text();
    assert.match(asking, /First, change the secret/);
    assert.match(asking, new RegExp(`name="commit"[^>]*value="${commit}"`));
    const post = (path: string, body: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(body),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        redirect: "manual",
      });
    const asked = await post("/acceptance/atlas/activity/removals", {
      commit: ` ${commit.toUpperCase()} `,
    });
    assert.equal(asked.status, 303);
    assert.equal(
      asked.headers.get("location"),
      "/acceptance/atlas/activity/removals/3",
    );
    // A short id is refused beside the field; repo's 409 (another under way) is said there too.
    const short = await post("/acceptance/atlas/activity/removals", {
      commit: commit.slice(0, 8),
    });
    assert.equal(short.status, 422);
    const shortPage = await short.text();
    assert.match(shortPage, /Give the commit(?:'|&#39;)s full id/);
    assert.match(shortPage, /id="rm-commit"[^>]*aria-invalid="true"/);
    const busy = await post("/acceptance/atlas/activity/removals", {
      commit: "ab".repeat(20),
    });
    assert.equal(busy.status, 422);
    assert.match(await busy.text(), /another removal is under way/);
    // Ready: what it lets go of, by kind, and its file found elsewhere; Remove… asks first.
    const ready = await fetch(`${at}/3`, { headers: { cookie } });
    // identify, the unread count, the repository (2), the removal, the commit.
    assert.equal(ready.headers.get("x-githost-web-subrequests"), "6");
    const readyPage = await ready.text();
    assert.match(readyPage, /Ready to remove/);
    // The commit as its author left it, and what goes with it in words.
    assert.match(
      readyPage,
      /<h1[^>]*>Remove “parse: split on commas outside quotes”</,
    );
    assert.match(readyPage, /a1a1a1a1<\/a> by Builder One, <time/);
    assert.match(readyPage, /Every commit after it goes too/);
    assert.match(
      readyPage,
      /The kept tip of <span class="ref"[^>]*><span class="ref-t"[^>]*>old-idea</,
    );
    assert.match(
      readyPage,
      /Pull request #1<\/a>, closed or merged\. It keeps its conversation/,
    );
    assert.match(readyPage, /config\/prod\.env/);
    assert.match(readyPage, /not for the secret itself/);
    assert.doesNotMatch(readyPage, />Remove a1a1a1a1</);
    const confirming = await (
      await fetch(`${at}/3?confirm=remove`, { headers: { cookie } })
    ).text();
    assert.match(confirming, />Remove a1a1a1a1</);
    // The confirmation names what loses it, there and then.
    assert.match(
      confirming,
      /<span class="ref-t"[^>]*>old-idea<\/span><\/span>(?:'|&#39;)s kept tip and pull request #1 lose it/,
    );
    assert.match(confirming, /This can(?:'|&#39;)t be undone/);
    const confirmed = await post("/acceptance/atlas/activity/removals/3", {
      action: "confirm",
    });
    assert.equal(confirmed.status, 303);
    assert.equal(
      confirmed.headers.get("location"),
      "/acceptance/atlas/activity/removals/3?confirmed=1",
    );
    // In the way: main is named, linked to its history, and nothing is offered but asking again.
    const shown = await (
      await fetch(`${at}/4`, { headers: { cookie } })
    ).text();
    assert.match(shown, /Move these first/);
    assert.match(
      shown,
      /href="\/acceptance\/atlas\/activity\?ref=refs%2Fheads%2Fmain"/,
    );
    assert.doesNotMatch(shown, /Remove it…/);
    const gone = await (await fetch(`${at}/5`, { headers: { cookie } })).text();
    assert.match(
      gone,
      /The 2 kept tips and pull requests that held it no longer do/,
    );
    assert.match(gone, /<h1[^>]*>a1a1a1a1 is removed</);
    assert.equal(
      (await fetch(`${at}/99`, { headers: { cookie } })).status,
      404,
    );
  });

  void test("only an administrator sees the removal pages", async () => {
    // builder-1 reads atlas, and no more.
    const cookie = `githost_session=${AGENT_SESSION}`;
    for (const path of [
      "/acceptance/atlas/activity/removals",
      "/acceptance/atlas/activity/removals/3",
    ])
      assert.equal(
        (await fetch(`${base}${path}`, { headers: { cookie } })).status,
        404,
        path,
      );
    assert.equal(
      (await fetch(`${base}/acceptance/atlas/activity/removals`)).status,
      404,
    );
  });

  void test("a kept tip restores from the ref log, and a taken name is refused beside the field", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/activity`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    const archive = decodeURIComponent(
      /archive=(refs%2Farchive%2F[^"#&]+)/.exec(page)![1]!,
    );
    const confirm = await (
      await fetch(
        `${base}/acceptance/atlas/activity?${new URLSearchParams({ confirm: "restore", archive })}`,
        { headers: { cookie: `githost_session=${SESSION}` } },
      )
    ).text();
    assert.match(confirm, /Restore agents\/builder-1\/csv to /);
    // "as before builder-1 replaced it": the agent by its own name, as in the table.
    assert.match(
      confirm,
      /as before <span class="who who-agent"[\s\S]*?>builder-1<\/a>[\s\S]*? replaced it/,
    );
    const post = (form: Record<string, string>) =>
      fetch(`${base}/acceptance/atlas/activity`, {
        method: "POST",
        body: new URLSearchParams({ archive, sha: "a2".repeat(20), ...form }),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie: `githost_session=${SESSION}`,
        },
        redirect: "manual",
      });
    const done = await post({ to: "here" });
    assert.equal(done.status, 303);
    const to = new URL(done.headers.get("location")!, base);
    assert.equal(to.pathname, "/acceptance/atlas/activity");
    assert.equal(to.searchParams.get("ref"), "refs/heads/agents/builder-1/csv");
    assert.match(
      to.searchParams.get("done") ?? "",
      /^Restored\. agents\/builder-1\/csv points at a2a2a2a/,
    );
    // identify, the unread count, the repository (2) and the restore.
    assert.equal(done.headers.get("x-githost-web-subrequests"), "5");
    const taken = await post({ to: "new", branch: "main" });
    assert.equal(taken.status, 200);
    const refused = await taken.text();
    assert.match(
      refused,
      /main already exists, and restoring to it would replace its tip/,
    );
    assert.match(refused, /aria-invalid="true"/);
  });

  void test("Branches shows the open pull request from each branch", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/branches`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(page, /href="\/acceptance\/atlas\/pull\/3"[^>]*>#3/);
    // Deleted branches, from repo's kept tips: ada's old-idea, with its restore.
    const deleted = page.slice(page.indexOf("old-idea"));
    assert.ok(page.includes("old-idea"));
    assert.match(deleted, />ada</);
    assert.match(
      page,
      /archive=refs%2Farchive%2Fheads%2Fold-idea%2F\d{8}T\d{6}Z-40|archive=refs\/archive\/heads\/old-idea\/\d{8}T\d{6}Z-40/,
    );
  });

  void test("Tags names each tag's published release", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/tags`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(page, /href="\/acceptance\/atlas\/releases\/tag\/v0\.1"/);
    assert.match(page, /First cut/);
  });

  void test("GitHub's file and folder addresses lead to ours, a branch's slashes told from the path's", async () => {
    const at = async (path: string) => {
      const r = await fetch(`${base}/acceptance/atlas/${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
        redirect: "manual",
      });
      await r.body?.cancel();
      return `${r.status} ${r.headers.get("location")}`;
    };
    const ours = (page: string, ref: string, path: string) =>
      `302 /acceptance/atlas/${page}?${new URLSearchParams(path === "" ? { ref } : { ref, path })}`;
    const sha = "a1".repeat(20);
    assert.equal(
      await at("blob/agents/builder-1/csv/src/parse.ts"),
      ours("blob", "refs/heads/agents/builder-1/csv", "src/parse.ts"),
    );
    assert.equal(
      await at("blob/main/README.md?plain=1"),
      `${ours("blob", "refs/heads/main", "README.md")}&plain=1`,
    );
    assert.equal(
      await at(`blob/${sha}/README.md`),
      ours("blob", sha, "README.md"),
    );
    assert.equal(
      await at("tree/v0.1/src"),
      ours("tree", "refs/tags/v0.1", "src"),
    );
    assert.equal(await at("tree/main"), ours("tree", "refs/heads/main", ""));
    assert.equal(
      await at("blob/HEAD/a%20b%23.md"),
      ours("blob", "", "a b#.md"),
    );
    assert.match(await at("blob/%E0%A4%A/x"), /^40[04] /);
  });

  // A permission is a setting, not part of the repository's name (design-head, program#393): the
  // header shows no role.
  void test("every code page's header names the owner and the open pulls, never the viewer's role", async () => {
    for (const p of ["branches", "tags", "commits", "blob?path=README.md"]) {
      const page = await (
        await fetch(`${base}/acceptance/atlas/${p}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
      assert.match(page, /class="repo-owner"[^>]*>acceptance</, p);
      assert.doesNotMatch(page, /Your role/, p);
      assert.match(
        page,
        /Pull requests<\/span>\s*<span class="counter"[^>]*><span class="sr-only">, <\/span>[1-9]/,
        p,
      );
    }
  });

  void test("Pull requests lists repo's pulls, naming their people from the directory", async () => {
    const get = async (q: string) =>
      (
        await fetch(`${base}/acceptance/atlas/pulls${q}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    const res = await fetch(`${base}/acceptance/atlas/pulls`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    const open = await res.text();
    // identify, the unread count, the repository (2), the page, and for a writer the ref log and
    // the open pulls' heads, then their people: fixed, whatever the repository's size.
    assert.equal(res.headers.get("x-githost-web-subrequests"), "8");
    // The writer's own new branch, from the ref log, offered as a pull request; #3's head isn't.
    assert.match(open, /Compare &amp; pull request: topic\/000/);
    assert.doesNotMatch(open, /Compare &amp; pull request: agents/);
    // Both states' counts come with the page; an agent author reads by its own name, for its owner,
    // and links to its full name.
    assert.match(open, /href="\/acceptance\/atlas\/pull\/3"/);
    assert.match(open, /href="\/acceptance\/atlas\/pull\/2"/);
    assert.doesNotMatch(open, /href="\/acceptance\/atlas\/pull\/1"/);
    assert.match(open, />builder-1<\/a>/);
    // A pull whose head moved twice since it opened says so.
    assert.match(open, /revision 3/);
    assert.doesNotMatch(open, />ada\/builder-1<\/a>/);
    // #2 is first in main's queue, from the list's own items: its row says so, and the head links
    // the queue.
    assert.match(open, /In the merge queue · 1st/);
    assert.match(
      open,
      /href="\/acceptance\/atlas\/queue\/main"[^>]*>[\s\S]*?View <span class="mono"[^>]*>main<\/span>(?:&#39;|')s queue/,
    );
    // An agent in a sentence is its bare name.
    assert.doesNotMatch(open, /ada\/builder-1 needs/);
    // builder-1's draft is its to finish, and its pull open to any reviewer is ready for review to ada (who may
    // review): nobody asked her by name, so it never says it was requested.
    const row = (html: string, title: string) =>
      html
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .split(title)[1]
        ?.slice(0, 300) ?? "";
    assert.match(
      row(open, "Stream large files"),
      /builder-1 is still working on it/,
    );
    assert.match(row(open, "Trim trailing commas"), /Ready for review/);
    // The agent itself, signed in: its draft is its own, and it isn't asked to review its own pull.
    const asAgent = await (
      await fetch(`${base}/acceptance/atlas/pulls`, {
        headers: { cookie: `githost_session=${AGENT_SESSION}` },
      })
    ).text();
    assert.match(
      row(asAgent, "Stream large files"),
      /Your draft: mark it ready for review/,
    );
    assert.doesNotMatch(
      row(asAgent, "Trim trailing commas"),
      /Review requested from you/,
    );
    const closed = await get("?state=closed");
    assert.match(closed, /href="\/acceptance\/atlas\/pull\/1"/);
    assert.match(closed, /merged/);
  });

  void test("Issues lists repo's issues, filtered by a label or a person the directory names", async () => {
    const get = async (q: string) =>
      (
        await fetch(`${base}/acceptance/atlas/issues${q}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    const open = await get("");
    assert.match(open, /href="\/acceptance\/atlas\/issues\/5"/);
    // atlas keeps a record: repo's merged list has its open issue files among the issues, each
    // linked by its number, never its path; the closed one is listed with the closed issues.
    assert.match(
      open,
      /href="\/acceptance\/atlas\/issues\/32"[^>]*>Quote-aware fields</,
    );
    assert.doesNotMatch(open, /issues\/csv\/quoting\.md/);
    assert.match(open, /Backslash escapes/);
    // A file whose commit names someone else was pushed by Ada, not opened by them.
    const words = open.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    assert.match(
      words,
      /Backslash escapes.{0,120}pushed .{0,40}by .{0,20}ada ?, its commit naming Lin Q\./,
    );
    assert.match(
      words,
      /Quote-aware fields.{0,120}opened .{0,40}by .{0,20}ada/,
    );
    assert.doesNotMatch(open, /Skip a BOM/);
    assert.doesNotMatch(open, /href="\/acceptance\/atlas\/issues\/4"/);
    // The label menu lists repo's labels, and the milestone menu its milestones of both states.
    assert.match(open, /v1\.0/);
    assert.match(open, /v0\.9/);
    assert.match(open, /label=docs/);
    // Searched, the milestone menu still finds a closed one, in the one search repo makes of both
    // states: no more calls than the menu unsearched.
    assert.match(await get("?milestones_q=0.9"), /v0\.9/);
    const calls = async (q: string) =>
      (
        await fetch(`${base}/acceptance/atlas/issues${q}`, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).headers.get("x-githost-web-subrequests");
    assert.equal(await calls("?milestones_q=0.9"), await calls(""));
    const closed = await get("?state=closed");
    assert.match(closed, /href="\/acceptance\/atlas\/issues\/4"/);
    assert.match(closed, /Skip a BOM/);
    assert.doesNotMatch(closed, /Quote-aware fields/);
    // Filtered, issue files join by the same filters repo matches: none carries the label, all
    // are unassigned, and Ada opened them.
    assert.doesNotMatch(await get("?label=bug"), /Quote-aware fields/);
    assert.match(await get("?assignee=none"), /Quote-aware fields/);
    assert.match(await get("?author=ada"), /Quote-aware fields/);
    const byAgent = await get("?assignee=ada%2Fbuilder-1");
    assert.match(byAgent, /href="\/acceptance\/atlas\/issues\/5"/);
    // More people than one directory lookup takes: one batch names them all, the unknown by id.
    const crowd = await fetch(`${base}/acceptance/atlas/issues?label=crowd`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(crowd.status, 200);
    assert.match(await crowd.text(), /Crowd 59/);
    const byNoOne = await get("?assignee=nobody-here");
    assert.doesNotMatch(byNoOne, /href="\/acceptance\/atlas\/issues\/5"/);
  });

  void test("an issue reads repo's page: its body as HTML, comments and events named, and a comment posts", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/issues/5`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(
      page,
      /<p>On it: an empty file is zero rows, not an error\.<\/p>/,
    );
    // An agent with whom it acts for after it reads by its own name (design-head); alone, as an
    // assignee, by its full one.
    assert.match(page, />builder-1<\/a>/);
    // Whom it's assigned to is the sidebar's: the head no longer says it again under "Next".
    assert.doesNotMatch(page, /Assigned to builder-1 for ada\./);
    // Participants names the agent alone: whom it acts for is ada, the reader, so it goes unsaid
    // (lib/format.ts ownerObvious).
    assert.doesNotMatch(
      page,
      />builder-1<\/a>[^<]*(?:<[^>]*>[^<]*){0,4}?<span[^>]*people-for/,
    );
    // A mention from a repository the reader reads is named, with its title; one from a
    // repository they can't read is left out (cross-repo-titles).
    assert.match(
      page,
      /Mentioned in issue <a href="\/ada\/notes\/issues\/3"[^>]*><span[^>]*>Notes link to parse<\/span> <span[^>]*>ada\/notes#3<\/span>/,
    );
    // Its actor unknown, the cross-reference has no subject: never "Someone mentioned this".
    assert.doesNotMatch(page, /Someone<\/span>\s*mentioned/);
    // The sidebar's Assignees reads the agent by its own name too; the link keeps the full login.
    assert.match(
      /id="side-assignees"[\s\S]*?<\/ul>/.exec(page)?.[0] ?? "",
      /title="ada\/builder-1"[^>]*>builder-1<\/a>/,
    );
    assert.doesNotMatch(page, /A hidden mention/);
    // The owner's issue types are the sidebar's Type picker, none picked yet.
    const typed = /id="side-type"[\s\S]*?<\/form>/.exec(page)?.[0] ?? "";
    assert.match(typed, /No type/);
    assert.match(typed, /name="type" value="Bug"/);
    assert.match(typed, /Apply type/);
    // Relationships: no parent yet, and a form to give it one by number.
    const family = /id="side-parent"[\s\S]*?<\/details>/.exec(page)?.[0] ?? "";
    assert.match(family, /Mark as blocked by/);
    assert.match(family, /name="action" value="parent"/);
    // The timeline draws the assignment, and the header counts the open pull requests.
    // In the sentence the agent reads by its own name; its link keeps the full one.
    assert.match(
      page,
      /assigned [\s\S]{0,4000}?title="ada\/builder-1"[^>]*>builder-1<\/a>/,
    );
    assert.match(
      page,
      /<span class="sr-only">, <\/span>2<span class="sr-only"> open<\/span>/,
    );
    // Notifications, after the facts: ada commented, so she's subscribed and is told why, and the
    // button unsubscribes (docs/using/notifications.md#subscriptions).
    const notify = /id="side-notify"[\s\S]*?<\/section>/.exec(page)?.[0] ?? "";
    assert.match(notify, /<h2[^>]*>Notifications<\/h2>/);
    assert.match(
      notify,
      /name="action" value="unsubscribe"[^>]*>[\s\S]*?Unsubscribe/,
    );
    assert.match(notify, /receiving notifications because you commented\./);
    assert.ok(
      page.indexOf('id="side-notify"') > page.indexOf('id="side-milestone"'),
    );
    const unsubscribed = await fetch(`${base}/acceptance/atlas/issues/5`, {
      method: "POST",
      body: new URLSearchParams({ action: "unsubscribe" }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.equal(unsubscribed.status, 303);
    assert.match(
      unsubscribed.headers.get("location")!,
      /done=Unsubscribed\..*#side-notify$/,
    );
    const pull = await fetch(`${base}/acceptance/atlas/issues/3`, {
      headers: { cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    assert.equal(pull.status, 301);
    assert.equal(pull.headers.get("location"), "/acceptance/atlas/pull/3");
    const posted = await fetch(`${base}/acceptance/atlas/issues/5`, {
      method: "POST",
      body: new URLSearchParams({ action: "comment", body: "Thanks @ada" }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.equal(posted.status, 303);
    assert.match(
      posted.headers.get("location")!,
      /done=Comment\+posted.*#issuecomment-52$/,
    );
  });

  void test("an issue says what it's blocked by and what it blocks, and the list says Blocked", async () => {
    const get = async (p: string) =>
      (
        await fetch(base + p, {
          headers: { cookie: `githost_session=${SESSION}` },
        })
      ).text();
    const page = await get("/acceptance/atlas/issues/5");
    const side = page.split('id="side-parent"')[1]?.split("</section>")[0];
    assert.match(side ?? "", /Blocked by[\s\S]*Open:[\s\S]*issues\/8"/);
    assert.match(side ?? "", /Closed:[\s\S]*issues\/2"/);
    assert.match(
      side ?? "",
      /Blocking[\s\S]*Closed as not planned:[\s\S]*issues\/9"/,
    );
    assert.match(side ?? "", /Remove: #8 no longer blocks #5/);
    assert.doesNotMatch(side ?? "", /you can(?:'|&#39;)t see/);
    const list = await get("/acceptance/atlas/issues");
    const rows = list.split('class="lr ').slice(1);
    assert.equal(rows.filter((r) => />Blocked</.test(r)).length, 1);
    assert.match(rows.find((r) => />Blocked</.test(r)) ?? "", /Empty input/);
  });

  void test("a pull request's commits are compare's, oldest first, from repo's pull", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/pull/3/commits`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    const older = page.indexOf("Add parse()");
    const newer = page.indexOf("parse: split on commas outside quotes");
    assert.ok(older > 0 && newer > older);
    assert.match(page, /Quote-aware CSV parsing/);
    const none = await fetch(`${base}/acceptance/atlas/pull/99/commits`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(none.status, 404);
  });

  void test("a pull request's files are compare's, with repo's threads on their lines, and a line comment posts", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/pull/3/files`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(page, /src\/parse\.ts/);
    assert.match(page, /Quotes inside quotes are doubled/);
    assert.match(page, /Commas inside quotes stay in their field/);
    // The head's check-run annotation, under the line it's on, linking its check run.
    assert.match(page, /fields is not defined/);
    assert.match(page, /href="\/acceptance\/atlas\/runs\/30"[^>]*>lint</);
    const posted = await fetch(`${base}/acceptance/atlas/pull/3/files`, {
      method: "POST",
      body: new URLSearchParams({
        action: "line-comment",
        body: "And a trailing comma?",
        path: "src/parse.ts",
        line: "3",
        side: "RIGHT",
      }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.equal(posted.status, 303);
    assert.match(posted.headers.get("location")!, /#discussion_r72$/);
    // A comment read at a head that has since moved isn't posted, and the page says why.
    const moved = await fetch(`${base}/acceptance/atlas/pull/3/files`, {
      method: "POST",
      body: new URLSearchParams({
        action: "line-comment",
        body: "And a trailing comma?",
        path: "src/parse.ts",
        line: "3",
        side: "RIGHT",
        head: "f".repeat(40),
      }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.match(
      decodeURIComponent(moved.headers.get("location") ?? "").replace(
        /\+/g,
        " ",
      ),
      /failed=The branch moved since this diff was drawn/,
    );
    // Applying a suggestion commits it onto the head (repo's /suggestions), and says so.
    const applied = await fetch(`${base}/acceptance/atlas/pull/3/files`, {
      method: "POST",
      body: new URLSearchParams({ action: "apply", comment: "71" }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.match(
      decodeURIComponent(applied.headers.get("location")!).replace(/\+/g, " "),
      /done=Suggestion applied as 5a5a5a5a: the pull request has a new head\./,
    );
  });

  void test("a thread cut at the page read's cap says so, and Files changed reads it whole", async () => {
    const get = (p: string) =>
      fetch(`${base}/acceptance/atlas/pull/3${p}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      }).then((r) => r.text());
    const conversation = await get("");
    assert.match(conversation, /1 later reply isn(?:'|&#39;)t shown here/);
    assert.match(
      conversation,
      /href="\/acceptance\/atlas\/pull\/3\/files\?replies=1#discussion_r71"/,
    );
    assert.doesNotMatch(conversation, /discussion_r73/);
    // Files changed, as first drawn, has the page read's threads: the cut one links to itself whole.
    const cut = await get("/files");
    assert.match(
      cut,
      /href="\/acceptance\/atlas\/pull\/3\/files\?replies=1#discussion_r71"[^>]*>Show every reply</,
    );
    const files = await get("/files?replies=1");
    assert.match(files, /id="discussion_r73"/);
    assert.doesNotMatch(files, /later repl/);
  });

  void test("the sidebar's verdicts count reviews outside the timeline window, and sentences name the agent by its own name", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/pull/3`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    const side = /id="side-reviewers"[\s\S]*?<\/section>/.exec(page)?.[0] ?? "";
    // ada approved before the window's comment: the approval stands, not "commented".
    assert.match(side, /[Aa]pproved/);
    assert.doesNotMatch(side, /commented/);
    assert.match(page, /Ask builder-1 to rebase/);
    // Notifications: ada isn't subscribed to this one, so the sidebar offers Subscribe.
    const notify = /id="side-notify"[\s\S]*?<\/section>/.exec(page)?.[0] ?? "";
    assert.match(
      notify,
      /name="action" value="subscribe"[^>]*>[\s\S]*?Subscribe/,
    );
    assert.match(
      notify,
      /not receiving notifications from this pull request\./,
    );
    // Other work on these files: overlap's group, its branch linked.
    assert.match(page, /Other branches changing these files/);
    assert.match(page, /agents\/builder-1\/quote-docs/);
    assert.match(page, /<span[^>]*>Someone<\/span>/);
    assert.match(page, /and others/);
    assert.doesNotMatch(page, /Ask ada\/builder-1 to rebase/);
  });

  void test("a merge queue is repo's, in line, and a branch without one has no queue page", async () => {
    const get = (b: string) =>
      fetch(`${base}/acceptance/atlas/queue/${b}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const page = await (await get("main")).text();
    assert.match(page, /Merges by squash/);
    // Each entry is its pull: its title and who opened it; who queued it only when that's someone
    // else (ada opened #2 and queued it).
    assert.match(page, /Document the parse API/);
    assert.doesNotMatch(page, /Pull request #2/);
    assert.match(
      page.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "),
      /Document the parse API #2 · (?:a )?ada · \d+ d ago/,
    );
    assert.doesNotMatch(page, /queued by/);
    assert.equal((await get("docs")).status, 404);
    // The queued pull's own page reads its entry from GET /pulls/:n: its place, linked to the queue.
    const ownHtml = await (
      await fetch(`${base}/acceptance/atlas/pull/2`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    const own = ownHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    assert.match(own, /In the merge queue · 1st in line for main/);
    // Its merge box agrees: queued, not built yet, and ada (who queued it) may take it out.
    assert.match(
      ownHtml,
      /Queued: 1st in line for <span class="ref"[^>]*><span class="ref-t"[^>]*>main<\/span><\/span>/,
    );
    assert.match(own, /Not built yet Built with the ones ahead of it\./);
    assert.doesNotMatch(own, /Merge into main/);
    assert.match(own, /Remove from queue/);
    assert.match(
      ownHtml,
      /href="\/acceptance\/atlas\/queue\/main"[^>]*>[\s\S]*?View <span class="ref"[^>]*><span class="ref-t"[^>]*>main<\/span><\/span>(?:&#39;|')s queue/,
    );
  });

  void test("a root issue file's one-segment address takes its forms, through the numbered issue's page", async () => {
    const r = await fetch(`${base}/acceptance/atlas/issues/roadmap.md`, {
      method: "POST",
      body: new URLSearchParams({ markdown: "Looks right." }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.equal(r.status, 303);
    assert.match(
      decodeURIComponent(r.headers.get("location") ?? "").replace(/\+/g, " "),
      /^\/acceptance\/atlas\/issues\/21\?done=Commented\.$/,
    );
  });

  void test("an issue file whose commit names someone else says who pushed it, never that they opened it", async () => {
    const r = await fetch(`${base}/acceptance/atlas/issues/roadmap.md`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    const page = await r.text();
    // A comment a CI job pushed is by its bot, which has no page to link.
    assert.match(
      page,
      /github-actions\[bot\][\s\S]{0,400}?commented[\s\S]*?The nightly build passed\./,
    );
    assert.doesNotMatch(page, /agents\/github-actions/);
    // Among those who took part, it's a bot, and nobody's agent.
    const people =
      /<section[^>]*aria-labelledby="side-people"[\s\S]*?<\/section>/.exec(
        page,
      )?.[0] ?? "";
    assert.match(people, /github-actions\[bot\][\s\S]*?people-kind[^>]*>bot</);
    assert.doesNotMatch(
      people,
      /github-actions\[bot\][\s\S]*?people-kind[^>]*>agent/,
    );
    const said = page
      .replace(/<(script|style)[\s\S]*?<\/\1>/g, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ");
    assert.match(
      said,
      /ada pushed this .{0,60}its commit names Lin Q\. as author/,
    );
    assert.match(said, /Its commit names Lin Q\. as author\./);
    assert.doesNotMatch(said, /opened this/);
  });

  void test("a project's status whose commit names someone else says who pushed it, never that they wrote it", async () => {
    const r = await fetch(`${base}/acceptance/atlas/projects/csv/overview`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    const said = (await r.text())
      .replace(/<(script|style)[\s\S]*?<\/\1>/g, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ");
    assert.match(
      said,
      /Pushed by .{0,20}ada\b.{0,40}its commit naming Lin Q\./,
    );
    assert.doesNotMatch(said, /Written by/);
    // Its change, as a log reads it: the commit's author, and who pushed it.
    assert.match(said, /Lin Q\..{0,80}pushed by ada\b/);
  });

  void test("an issue file is repo's record conversation, and its forms commit against the blob the page showed", async () => {
    const at = `${base}/acceptance/atlas/issues/csv/quoting.md`;
    const page = await (
      await fetch(at, { headers: { cookie: `githost_session=${SESSION}` } })
    ).text();
    assert.match(page, /Part of\s*<a[^>]*>CSV 1\.0<\/a>/);
    assert.match(page, /Backslash escapes/);
    assert.match(page, /1 of 2 done/);
    assert.match(page, /Started on the field splitter\./);
    // The head's count is repo's total, as a numbered issue's head says it.
    assert.match(
      page.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "),
      /opened this .{0,40}· 1 comment\b/,
    );
    // Its commit names Ada's own login: no one else to name.
    assert.doesNotMatch(page, /as author/);
    // The opening's unticked box, in its label, with its Convert to issue form after it.
    assert.match(
      page,
      /Doubled quotes<\/label><form[^>]*class="convert"[\s\S]*?value="Doubled quotes"/,
    );
    assert.match(page, new RegExp(`name="base" value="${"c1".repeat(20)}"`));
    // An agent in a sentence is its own name; its comment's head says whom it's for.
    const said = page.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    assert.doesNotMatch(said, /ada\/builder-1 (?:\(agent\) )?(?:moved|added)/);
    assert.match(said, /builder-1 \(agent\) moved this from Todo to Doing/);
    // Repo's history is oldest first; two commits in one second read in the order they were made.
    assert.match(
      page.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "),
      /moved this from Todo to Doing \S+ \S+ ago .{0,40}added the parser label/,
    );
    const send = (fields: Record<string, string>) =>
      fetch(at, {
        method: "POST",
        body: new URLSearchParams(fields),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie: `githost_session=${SESSION}`,
        },
        redirect: "manual",
      });
    const post = (fields: Record<string, string>) =>
      send(fields).then((r) =>
        decodeURIComponent(r.headers.get("location") ?? "").replace(/\+/g, " "),
      );
    assert.match(await post({ markdown: "Looks right." }), /done=Commented\./);
    assert.match(
      await post({ markdown: "Done.", action: "close", base: "c1".repeat(20) }),
      /done=Closed\./,
    );
    assert.match(
      await post({ action: "reopen", base: "c1".repeat(20) }),
      /done=Reopened\./,
    );
    // A close from a page with no blob is refused, and one from a page read before a change is
    // too: before its comment is written, with the page drawn again and the words kept.
    for (const fields of [
      { action: "close", markdown: "Shipping it." },
      { action: "close", markdown: "Shipping it.", base: "ab".repeat(20) },
    ]) {
      const r = await send(fields);
      assert.equal(r.status, 409);
      const again = await r.text();
      assert.match(
        again,
        /This issue changed since you opened it\. Reload, and your words are below\./,
      );
      assert.match(
        again,
        /<textarea[^>]*name="body"[^>]*>Shipping it\.<\/textarea>/,
      );
    }
    // A comment the branch was too busy for: why, and the words kept.
    const busy = await send({ markdown: "Busy." });
    assert.equal(busy.status, 409);
    const told = await busy.text();
    assert.match(
      told,
      /Other pushes to main kept arriving first, so nothing was committed; try again\./i,
    );
    assert.match(told, /<textarea[^>]*name="body"[^>]*>Busy\.<\/textarea>/);
    // An edit from a stale page too, and only an entry in this issue's folder.
    assert.equal(
      (
        await send({
          action: "edit-comment",
          entry: "issues/csv/quoting/1.md",
          markdown: "x",
          base: "ab".repeat(20),
        })
      ).status,
      409,
    );
    assert.match(
      await post({
        action: "delete-comment",
        entry: "issues/csv/other/1.md",
        base: "c2".repeat(20),
      }),
      /failed=That comment isn(?:'|’)t on this issue\./,
    );
    assert.match(
      await post({
        action: "edit-comment",
        entry: "issues/csv/quoting/1.md",
        markdown: "Started on the splitter.",
        base: "c2".repeat(20),
      }),
      /done=Comment updated\./,
    );
    assert.match(
      await post({
        action: "promote",
        item: "Doubled quotes",
        base: "c1".repeat(20),
      }),
      /done=Made an issue: Doubled quotes/,
    );
    // A promote from a page with no blob is refused: the issue may have changed since. Nothing typed
    // to keep, so it goes back to the page as it is now, saying why.
    assert.match(
      await post({ action: "promote", item: "Doubled quotes" }),
      /failed=This issue changed since you opened it\. Here it is as it is now: convert the line again if you still mean to\./,
    );
  });

  void test("a project's board and overview are repo's record, and the board's forms commit through repo", async () => {
    const at = `${base}/acceptance/atlas/projects/csv`;
    const get = (p: string) =>
      fetch(`${base}/acceptance/atlas/projects/${p}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const text = (html: string) =>
      html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    const board = text(await (await get("csv")).text());
    // What the board is for comes first, then the project's status, then the count.
    assert.match(
      board,
      /Work on the CSV parser\. .*Quoting is next\. Status and plan .*2 open issues and 1 done in csv/,
    );
    assert.match(board, /Part of Quote-aware fields Backslash escapes/);
    assert.match(board, /Quote-aware fields Due Dec 20 1 of 2 done/);
    assert.match(board, /Add column/);
    // An empty column still stands, with its head menu (old main's): its limit, its details, and,
    // being empty, a delete.
    assert.match(
      board,
      /Review 0 Set limit None Most issues in Review .* Edit details .* Delete column Review goes from the board and the schema/,
    );
    // A reader (builder-1 reads atlas) sees the board without its forms.
    const read = text(
      await (
        await fetch(at, {
          headers: { cookie: `githost_session=${AGENT_SESSION}` },
        })
      ).text(),
    );
    assert.match(read, /Quote-aware fields/);
    assert.doesNotMatch(read, /Add column|Move to top|Set limit|Edit details/);
    const overview = text(await (await get("csv/overview")).text());
    assert.match(
      overview,
      /Quoting is next: quote-aware fields, then escapes\./,
    );
    assert.match(
      overview,
      /Assigned to you .* Quote-aware fields Due Dec 20 · Doing/,
    );
    assert.match(overview, /csv: quoting is next/);
    assert.match(overview, /1 done · on the board/);
    assert.equal((await get("nope")).status, 404);
    assert.equal((await get("nope/overview")).status, 404);
    const send = (fields: Record<string, string>) =>
      fetch(at, {
        method: "POST",
        body: new URLSearchParams(fields),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie: `githost_session=${SESSION}`,
        },
        redirect: "manual",
      });
    const moved = (r: Response) =>
      new URL(r.headers.get("location") ?? "/", base).searchParams;
    // A move: the card's front matter rewritten against the blob it was read at.
    const move = await send({
      path: "issues/csv/quoting/escapes.md",
      column: "doing",
    });
    assert.equal(move.status, 303);
    assert.equal(moved(move).get("moved"), "issues/csv/quoting/escapes.md");
    const gone = text(
      await (await send({ path: "issues/csv/nope.md", to: "top" })).text(),
    );
    assert.match(
      gone,
      /That card isn(?:'|’|&#39;)t on this board any more, so it wasn(?:'|’|&#39;)t moved\. Here(?:'|’|&#39;)s the board as it stands\./,
    );
    const added = await send({ op: "add", value: "blocked" });
    assert.equal(moved(added).get("added"), "blocked");
    const renamed = moved(
      await send({ op: "rename", from: "todo", value: "backlog" }),
    );
    assert.equal(renamed.get("renamed"), "todo");
    assert.equal(renamed.get("n"), "2");
    // The column menu's other writes: a limit, the details, and a delete, each through repo.
    const limited = moved(
      await send({ op: "limit", from: "doing", limit: "3" }),
    );
    assert.equal(limited.get("edited"), "doing");
    assert.equal(limited.get("limit"), "3");
    const detailed = moved(
      await send({
        op: "details",
        from: "doing",
        value: "doing",
        color: "green",
        description: "In hand",
      }),
    );
    assert.equal(detailed.get("edited"), "doing");
    assert.equal(
      moved(await send({ op: "delete", from: "review" })).get("deleted"),
      "review",
    );
    const started = await fetch(`${base}/acceptance/atlas/projects/board`, {
      method: "POST",
      body: new URLSearchParams({ op: "start", name: "parsers", parent: "" }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.equal(moved(started).get("made"), "parsers/status.md");
  });

  void test("New issue opens one on repo and goes to it", async () => {
    const form = await (
      await fetch(`${base}/acceptance/atlas/issues/new`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    // atlas keeps a record, so the form files an issue file in one of its projects.
    assert.match(form, /action="\/acceptance\/atlas\/issues\/new\?kind=file"/);
    assert.match(form, /<option value="csv"/);
    // Who can be assigned is picked from repo's assignable read (the post still takes them typed).
    assert.match(form, /name="assignee" value="ada"/);
    assert.match(form, /name="assignee" value="ada\/builder-1"/);
    assert.doesNotMatch(form, /id="assignees_text"/);
    // The title's hint asks the page's own read of repo's similar open issues.
    assert.match(
      form,
      /endpoint&quot;:\[0,&quot;\/acceptance\/atlas\/similar&quot;\]/,
    );
    const like = await fetch(
      `${base}/acceptance/atlas/similar?similar=${encodeURIComponent("Quote aware fields")}`,
      { headers: { cookie: `githost_session=${SESSION}` } },
    );
    assert.equal(like.status, 200);
    assert.deepEqual(await like.json(), {
      similar: [
        {
          number: 102,
          title: "Quote-aware fields",
          pull: false,
        },
      ],
    });
    // Filed: one commit through repo, then the file's page.
    const filed = await fetch(`${base}/acceptance/atlas/issues/new?kind=file`, {
      method: "POST",
      body: new URLSearchParams({
        title: "Trailing commas",
        project: "csv",
        body: "Done when they parse.",
        labels: "bug, parser",
        assignee: "ada",
        assignees_text: "ADA",
      }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.equal(filed.status, 303);
    assert.match(
      filed.headers.get("location")!,
      /^\/acceptance\/atlas\/issues\/csv\/trailing-commas\.md\?done=Opened\+%E2%80%9CTrailing\+commas%E2%80%9D\.$/,
    );
    // A post without ?kind=file still opens a database issue.
    const posted = await fetch(`${base}/acceptance/atlas/issues/new`, {
      method: "POST",
      body: new URLSearchParams({
        title: "Trailing commas",
        body: "See @ada",
        label: "bug",
        assignees_text: "ada",
      }),
      headers: {
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.equal(posted.status, 303);
    assert.match(
      posted.headers.get("location")!,
      /^\/acceptance\/atlas\/issues\/6\?done=Opened\+issue\+%236\./,
    );
    const open = (fields: Record<string, string>) =>
      fetch(`${base}/acceptance/atlas/issues/new`, {
        method: "POST",
        body: new URLSearchParams({ title: "Assigned", body: "", ...fields }),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie: `githost_session=${SESSION}`,
        },
        redirect: "manual",
      });
    // The same person ticked and typed counts once against the cap.
    const twice = await open({ assignee: "ada", assignees_text: "ada, ADA" });
    assert.equal(twice.status, 303);
    // An agent named alone is refused with how to name it.
    const bare = await open({ assignees_text: "builder-1" });
    const said = await bare.text();
    assert.match(said, /Name an agent as owner\/name/);
  });

  void test("a file page's Watch says when the viewer already watches the file", async () => {
    const get = (ref: string) =>
      fetch(`${base}/acceptance/atlas/blob?ref=${ref}&path=README.md`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    // ada watches README.md on the default branch (repo's list for atlas): Watching, to unwatch.
    const watched = await get("refs/heads/main");
    const page = await watched.text();
    assert.match(page, /name="action" value="unwatch"/);
    assert.match(page, /aria-pressed="true"[\s\S]{0,800}?>Watching</);
    // identify, the unread count, the repository (2), its refs (2), the file, its latest commit,
    // its preview, and the viewer's watches here.
    assert.equal(watched.headers.get("x-githost-web-subrequests"), "10");
    // The same file on another branch, which that watch doesn't follow: Watch.
    const other = await (await get("refs/heads/topic/000")).text();
    assert.match(other, /name="action" value="watch"/);
  });

  void test("a ref picker listing 100 of its branches says so, and links them all", async () => {
    const page = await (
      await fetch(
        `${base}/acceptance/atlas/blob?ref=refs/heads/main&path=README.md`,
        {
          headers: { cookie: `githost_session=${SESSION}` },
        },
      )
    ).text();
    assert.match(
      page,
      /Showing 100, latest pushed first · (?:<\/span>)?<a href="\/acceptance\/atlas\/branches"[^>]*>View all branches<\/a>/,
    );
    assert.doesNotMatch(page, /Showing \d+, latest first/);
  });

  void test("a stranger's raw files are charged on their own limit, not as page views", async () => {
    // A README's images load through raw: ten on a page would spend a stranger's page views quickly.
    // Raw has its own limit (RawLimiter, 600 a minute), so 70 in a row pass.
    const statuses = new Set<number>();
    for (let i = 0; i < 70; i++) {
      const res = await fetch(
        `${base}/grace/notes/raw?ref=refs%2Fheads%2Fmain&path=img-${i}.png`,
        { redirect: "manual" },
      );
      await res.arrayBuffer();
      statuses.add(res.status);
    }
    assert.equal(statuses.has(429), false, [...statuses].join(","));
  });

  void test("raw files and archives download next to the pages, as bytes that set no cookie", async () => {
    const cookie = `githost_session=${SESSION}`;
    const raw = await fetch(
      `${base}/acceptance/atlas/raw?ref=refs%2Fheads%2Fmain&path=README.md`,
      { headers: { cookie }, redirect: "manual" },
    );
    assert.equal(raw.status, 200);
    assert.match(raw.headers.get("content-type") ?? "", /^text\/plain/);
    assert.equal(raw.headers.get("content-security-policy") !== null, true);
    assert.equal(raw.headers.get("set-cookie"), null);
    assert.match(await raw.text(), /^# atlas/);
    const missing = await fetch(
      `${base}/acceptance/atlas/raw?ref=refs%2Fheads%2Fmain&path=nope.txt`,
      { headers: { cookie }, redirect: "manual" },
    );
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), "404: Not Found\n");
    const zip = await fetch(
      `${base}/acceptance/atlas/archive/refs/heads/main.zip`,
      {
        headers: { cookie },
        redirect: "manual",
      },
    );
    assert.equal(zip.status, 200);
    assert.equal(zip.headers.get("content-type"), "application/zip");
    assert.match(
      zip.headers.get("content-disposition") ?? "",
      // An acceptance repository's archive is `<name>-<ref>`, as the gateway named it.
      /^attachment; filename=atlas-main\.zip$/,
    );
    assert.equal(zip.headers.get("set-cookie"), null);
    await zip.arrayBuffer();
  });

  void test("the org pages read the org's Tenant: its members with their roles, its teams, and the viewer's orgs", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const people = await get("/orgs/acceptance/people");
    assert.match(people, /href="\/ada"[^>]*>ada<\/a>/);
    assert.match(people, /grace/);
    // An agent is named owner/name and marked as one; a pending invitation isn't a member yet.
    assert.match(
      people,
      /acceptance\/scout<\/a><span class="label[^"]*"[^>]*>Agent/,
    );
    // To an owner it's listed after the members, as GitHub's pending invitations.
    assert.match(people, /Pending invitations[\s\S]*hopper/);
    assert.doesNotMatch(
      people.slice(0, people.indexOf("Pending invitations")),
      /hopper/,
    );
    assert.match(people, />Owner</);
    // By login, as main lists them.
    assert.match(people, /acceptance\/scout[\s\S]*>ada<[\s\S]*>grace</);
    // An owner invites someone here, as on GitHub's People tab.
    assert.match(people, /href="#invite"[\s\S]{0,3000}?Invite member/);
    assert.match(
      people,
      /<form method="post" action="\/orgs\/acceptance\/people"/,
    );
    const teams = await get("/orgs/acceptance/teams");
    assert.match(teams, /Core/);
    assert.match(teams, /2 members/);
    assert.match(teams, /Reviewers/);
    const mine = await get("/orgs");
    assert.match(mine, /href="\/acceptance"[^>]*>acceptance<\/a>/);
    assert.match(mine, /Owner/);
    // No such org: not found.
    const missing = await fetch(`${base}/orgs/no-such-org/people`, {
      headers: { cookie },
    });
    assert.equal(missing.status, 404);
  });

  void test("an org's page lists its repositories the viewer reaches, newest push first", async () => {
    const res = await fetch(`${base}/acceptance`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /href="\/acceptance\/atlas"[^>]*>atlas<\/a>/);
    assert.match(page, /A CSV toolkit written by agents\./);
    assert.match(page, /empty-repo/);
    assert.match(page, />Owner</);
    // A member reads the base role, and the Tenant's count of every repository.
    assert.match(page, /Base permissions<\/dt>\s*<dd[^>]*>Read</);
    assert.match(page, /Repositories[\s\S]{0,200}?>2</);
    // identify, the unread count, the org (3, and a member's base role), its repositories, and to a
    // member its team: members and their names (2), agents (1).
    assert.equal(res.headers.get("x-githost-web-subrequests"), "10");
    // An edited cursor is the first page, not an error.
    const edited = await fetch(`${base}/acceptance?cursor=nope`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(edited.status, 200);
    // No account at all is not found; a bare name that's an acceptance repository the viewer
    // reads goes to it.
    const nobody = await fetch(`${base}/no-such-login`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(nobody.status, 404);
    const bare = await fetch(`${base}/atlas`, {
      redirect: "manual",
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(bare.status, 302);
    assert.equal(bare.headers.get("location"), "/acceptance/atlas");
    // Signed out: the org's public face, Overview its only tab, its public repositories only.
    const stranger = await fetch(`${base}/acceptance`);
    assert.equal(stranger.status, 200);
    const face = await stranger.text();
    assert.match(face, /empty-repo/);
    assert.doesNotMatch(face, /href="\/acceptance\/atlas"/);
    assert.doesNotMatch(face, /\/orgs\/acceptance\/people/);
  });

  void test("the runners pages read auth's runners and each runner's queue, and show a new credential once", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const runnersPage = await get("/settings/runners");
    assert.match(runnersPage, /laptop/);
    // A computer that took itself off is still said, with who removed it.
    assert.match(runnersPage, /id="removed-h"[^>]*>Removed</);
    assert.match(runnersPage, /old laptop[\s\S]*Removed itself/);
    const one = await get("/settings/runners/r1");
    // The queue's view, its agents named through the directory, and who registered it.
    assert.match(one, /acceptance\/scout/);
    assert.match(one, /claude: not logged in on this machine/);
    assert.match(one, /120 GB/);
    assert.match(one, /by ada/);
    assert.match(await get("/orgs/acceptance/settings/runners"), /rack/);
    // Its key was found in a push: that it still works, and how to end it. ada's laptop says nothing of it.
    assert.match(
      await get("/orgs/acceptance/settings/runners/r2"),
      /The key for rack was in a push by scout to acme\/atlas, and it still works\.[\s\S]*githostd leave[\s\S]*confirm=remove#danger/,
    );
    assert.doesNotMatch(one, /The key for/);
    // An agent holds no runners, and signed in by its session it can't manage its tokens: each page
    // says whose they are, a 403 in words, and its settings list neither.
    const asAgent = (path: string, session = RUN_SESSION) =>
      fetch(`${base}${path}`, {
        headers: { cookie: `githost_session=${session}` },
        redirect: "manual",
      });
    for (const [path, title] of [
      ["/settings/runners", "Runners belong to ada"],
      ["/settings/tokens", "ada manages these tokens"],
    ] as const) {
      const r = await asAgent(path);
      const html = await r.text();
      assert.equal(r.status, 403, path);
      assert.match(html, new RegExp(`<h1[^>]*>${title}</h1>`));
      assert.match(html, /href="\/ada"[^>]*>Open ada</);
    }
    assert.equal(
      (await asAgent("/settings/runners/r1")).headers.get("location"),
      "/settings/runners",
    );
    // Signed in with its full token, its tokens are its own to manage, as its page links to.
    const own = await asAgent("/settings/tokens", AGENT_SESSION);
    assert.equal(own.status, 200);
    // Its browser was opened by a token, which makes no token: no button to a form auth refuses, and why.
    const ownHtml = await own.text();
    assert.doesNotMatch(ownHtml, /Generate new token/);
    assert.match(ownHtml, /A browser a token signed in makes no token/);
    const profile = await (await asAgent("/settings/profile")).text();
    assert.match(profile, /href="\/settings\/agents"/);
    assert.doesNotMatch(profile, /href="\/settings\/(tokens|runners)"/);
    // A runner that isn't yours is not found.
    const missing = await fetch(`${base}/settings/runners/r2`, {
      headers: { cookie },
    });
    assert.equal(missing.status, 404);
    // Registering shows the credential in this response, never in a URL.
    const made = await post("/settings/runners", {
      action: "register",
      name: "desk",
      capacity: "2",
    });
    assert.equal(made.status, 200);
    assert.match(await made.text(), /ghn_shownonce/);
    // identify, the unread count, auth's register, and its queue constructed (the stand-in refuses
    // a wrong owner or id), and the Claude key the page shows beside the runners.
    assert.equal(made.headers.get("x-githost-web-subrequests"), "7");
    // A new capacity is the queue's too, so lowering it bites.
    const sized = await post("/settings/runners/r1", {
      action: "capacity",
      id: "r1",
      capacity: "2",
    });
    assert.equal(sized.status, 303);
    assert.match(
      sized.headers.get("location") ?? "",
      /done=laptop\+runs\+up\+to\+2/,
    );
    assert.equal(sized.headers.get("x-githost-web-subrequests"), "4");
    // Who may start agents on it: whoever registered it adds and takes off, by name and by id.
    assert.match(one, /Who can start agents on it/);
    assert.match(one, /aria-label="Remove ada\/builder-1"/);
    assert.match(one, /value="allow"/);
    const asked = await get(
      `/settings/runners/r1?confirm=allowed-${2 ** 40 + 1}`,
    );
    assert.match(asked, /What they already started here keeps running/);
    assert.match(asked, /value="disallow"/);
    // Someone else's machine: the org's owner takes off, and isn't offered Add.
    const theirs = await get("/orgs/acceptance/settings/runners/r2");
    assert.match(theirs, /aria-label="Remove ada\/builder-1"/);
    assert.doesNotMatch(theirs, /value="allow"/);
    const told = async (form: Record<string, string>) => {
      const r = await post("/settings/runners/r1", { id: "r1", ...form });
      assert.equal(r.status, 303);
      const to = new URL(r.headers.get("location") ?? "", base);
      assert.equal(to.pathname, "/settings/runners/r1");
      return to.searchParams.get("done") ?? to.searchParams.get("failed");
    };
    assert.equal(
      await told({ action: "allow", login: "ada/builder-1" }),
      "ada/builder-1 can start agents on this computer.",
    );
    assert.equal(
      await told({ action: "allow", login: "nobody-here" }),
      "There's no person or agent called nobody-here.",
    );
    assert.equal(
      await told({ action: "allow", login: "acceptance" }),
      "acceptance is an organization: add its people or its agents by name.",
    );
    assert.equal(
      await told({
        action: "disallow",
        allowed: String(2 ** 40 + 1),
        login: "ada/builder-1",
      }),
      "ada/builder-1 can't start agents on this computer any more.",
    );
    // Removing it says first what it would leave there: who has a session, and work that wasn't saved.
    const leaving = (await get("/settings/runners/r1?confirm=remove"))
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ");
    assert.match(leaving, /acceptance\/scout has a session on it now\./);
    assert.match(leaving, /work they haven’t pushed is only there/);
    assert.match(
      leaving,
      /couldn’t be pushed when a session ended: ada\/builder-1 in acceptance\/atlas\./,
    );
    const removed = await post("/settings/runners/r1", {
      action: "remove",
      id: "r1",
      name: "laptop",
    });
    assert.equal(removed.status, 303);
    assert.match(
      removed.headers.get("location") ?? "",
      /done=laptop\+is\+removed/,
    );
    // Removed at the Account, and its queue revoked: it takes nothing more.
    assert.equal(removed.headers.get("x-githost-web-subrequests"), "4");
  });

  void test("the agents pages read and write the owner's agents on auth, and show a new token once", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const mine = await get("/settings/agents");
    assert.match(mine, /ada\/builder-1/);
    assert.match(mine, /Builder/);
    assert.match(mine, /ada\/old-bot/);
    // Each one's repositories and latest act, from ada's Tenant (GET /feed/agents).
    assert.match(
      mine,
      /Added to<\/dt><dd[^>]*><a[^>]*>2 repositories<\/a><\/dd><\/div>\s*<div[^>]*><dt[^>]*>Last active<\/dt><dd[^>]*><time/,
    );
    // Revoked last, as main lists them, saying when it was created: its grants stay while it's
    // revoked, so no count reads as none.
    assert.match(mine, /ada\/builder-1[\s\S]*ada\/old-bot/);
    assert.match(
      mine.slice(mine.indexOf(">ada/old-bot<")),
      // In the reader's zone: with no tz cookie, Cloudflare's guess, which Miniflare's stand-in cf
      // (scripts/workers.ts, cf: false) says is America/Chicago, where 00:00 UTC on Nov 3 is Nov 2.
      /^[\s\S]*?Created<\/dt><dd[^>]*><time[^>]*>Nov 2/,
    );
    // Paging links land on the list.
    assert.doesNotMatch(mine, /href="[^"]*after=[^"#]*"/);
    // An org's agents are its, as its apps are on GitHub: this page leads its owner to the org's own
    // Settings › Agents.
    assert.match(
      mine,
      /Your organizations’ agents[\s\S]*href="\/orgs\/acceptance\/settings\/agents"[^>]*>acceptance’s agents</,
    );
    // An org's agents, for its owner: the same panel, on the org's Account, in its settings.
    assert.match(
      await get("/orgs/acceptance/settings/agents"),
      /acceptance\/scout/,
    );
    const orgMade = await post("/orgs/acceptance/settings/agents", {
      action: "create",
      login: "triage",
      name: "",
    });
    assert.equal(orgMade.status, 200);
    const orgPage = await orgMade.text();
    assert.match(orgPage, /acceptance\/triage/);
    assert.match(orgPage, /ghp_shownonce/);
    const orgRevoked = await post("/orgs/acceptance/settings/agents", {
      action: "revoke",
      login: "acceptance/scout",
    });
    assert.equal(orgRevoked.status, 303);
    assert.match(orgRevoked.headers.get("location") ?? "", /done=/);
    // A post naming another owner's agent acts on none of the viewer's.
    const crafted = await post("/settings/agents", {
      action: "revoke",
      login: "acceptance/builder-1",
    });
    assert.equal(crafted.status, 303);
    assert.match(crafted.headers.get("location") ?? "", /failed=/);
    // Creating shows its first token in this response, never in a URL.
    const made = await post("/settings/agents", {
      action: "create",
      login: "deployer",
      name: "",
    });
    assert.equal(made.status, 200);
    const page = await made.text();
    assert.match(page, /ada\/deployer/);
    assert.match(page, /ghp_shownonce/);
    // What it can do, in words; its expiry, and where to change it.
    assert.match(page, /It can do whatever ada\/deployer is granted\./);
    assert.match(
      page,
      /Expires <time[^>]*>[A-Z][a-z]{2} \d{1,2}(, \d{4})?<\/time> · <a[^>]*>change it in Tokens/,
    );
    // A name in use is the form's error, as auth refuses it.
    const taken = await post("/settings/agents", {
      action: "create",
      login: "taken",
      name: "",
    });
    assert.equal(taken.status, 200);
    assert.match(await taken.text(), /That login won(&#39;|')t do/);
    const revoked = await post("/settings/agents", {
      action: "revoke",
      login: "ada/builder-1",
    });
    assert.equal(revoked.status, 303);
    assert.match(
      revoked.headers.get("location") ?? "",
      /done=ada%2Fbuilder-1\+is\+revoked/,
    );
    // Restoring shows its new token once, too.
    const restored = await post("/settings/agents", {
      action: "restore",
      login: "ada/old-bot",
    });
    assert.equal(restored.status, 200);
    assert.match(await restored.text(), /ghp_shownonce/);
  });

  void test("agents whose tokens end are carried on together, those to know first unticked; a paused one from its page", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: readonly (readonly string[])[]) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form.map(([k = "", v = ""]) => [k, v])),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const page = await get("/settings/tokens/ending");
    // One group for each day they end on: yesterday's, paused, then the rest.
    assert.match(page, /x-sync(?:'|&#39;)s token ended on/);
    assert.match(page, /The tokens of 10 agents end on/);
    const row = (login: string): string => {
      const of = page.split("<li").find((x) => x.includes(login));
      assert.ok(of !== undefined, login);
      return of;
    };
    const box = (login: string): string =>
      /<input type="checkbox"[^>]*>/.exec(row(login))?.[0] ?? "";
    for (const login of ["ada/builder-1", "acceptance/scout", "ada/x-sync"])
      assert.match(box(login), /checked/, login);
    // Made with a token since replaced, and never used: for her to know, and to tick.
    assert.doesNotMatch(box("ada/y-sync"), /checked|disabled/);
    assert.match(
      row("ada/y-sync"),
      /Made with a token you(&#39;|')ve since replaced or revoked\. Tick it only if you know it/,
    );
    // Those to think about, and three of the seven that start ticked; the rest folded, still sent.
    const fold = page.slice(page.indexOf("4 more, all ticked"));
    assert.equal(
      (fold.match(/<input type="checkbox"[^>]*checked/g) ?? []).length,
      4,
    );
    assert.ok(page.indexOf("ada/y-sync") < page.indexOf("ada/builder-1"));
    assert.doesNotMatch(box("ada/z-sync"), /checked|disabled/);
    assert.match(row("ada/z-sync"), /Never used\. Tick it only if you know it/);
    // Another organization's: only its owner can, said before she presses.
    assert.match(box("elsewhere/bot"), /disabled/);
    assert.match(row("elsewhere/bot"), /An owner of elsewhere can keep it/);
    const ends = /name="ends" value="(\d+)"/g;
    const last = [...page.matchAll(ends)].at(-1)?.[1] ?? "";
    const done = await post("/settings/tokens/ending", [
      ["ends", last],
      ["agent", "1"],
      ["agent", "2"],
    ]);
    assert.equal(done.status, 303);
    assert.match(
      new URL(done.headers.get("location") ?? "", base).searchParams.get(
        "done",
      ) ?? "",
      /^2 agents go on until \w+ \d+, with the tokens they have\.$/,
    );
    const none = await post("/settings/tokens/ending", [["ends", last]]);
    assert.match(none.headers.get("location") ?? "", /failed=Tick/);

    const paused = await get("/agents/ada/x-sync");
    assert.match(paused, /Paused\.<\/strong>[\s\S]*?Its token ended on/);
    assert.match(paused, /Keep it going until/);
    // Its goal with the brief withheld: who reads the brief is said, never an empty space.
    assert.match(
      paused,
      /class="goal-sentence"[^>]*>Sync keeps up with every push</,
    );
    assert.match(paused, /Only x-sync and those above it can read its brief\./);
    assert.doesNotMatch(paused, /class="goal-body/);
    const on = await post("/agents/ada/x-sync", [["action", "carry"]]);
    assert.match(
      new URL(on.headers.get("location") ?? "", base).searchParams.get(
        "done",
      ) ?? "",
      /^ada\/x-sync goes on until \w+ \d+, with the token it has\.$/,
    );
    // One whose token works isn't paused.
    assert.doesNotMatch(await get("/agents/ada/builder-1"), /Paused\./);
  });

  void test("the tokens page reads and writes auth's tokens, an owned agent's too, and shows a new one once", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = (path: string) =>
      fetch(`${base}${path}`, { headers: { cookie } });
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const mine = await (await get("/settings/tokens")).text();
    assert.match(mine, /laptop/);
    // A fine-grained token's repositories, named through the directory.
    assert.match(mine, /acceptance\/atlas/);
    // An ended token stays listed, marked.
    assert.match(mine, /old-laptop/);
    // Revoked, as old main wrote the state, and when: its expiry no longer means anything.
    assert.match(
      mine,
      /old-laptop<\/span> <span[^>]*>Full access<\/span> <span[^>]*>Revoked</,
    );
    assert.match(
      mine,
      /old-laptop[\s\S]{0,1500}?Revoked<\/dt>[\s\S]{0,500}?Last used<\/dt><dd[^>]*>Never/,
    );
    const oldLaptop = mine.slice(mine.indexOf("old-laptop<"));
    assert.doesNotMatch(
      oldLaptop.slice(0, oldLaptop.indexOf("</li>")),
      /Expires/,
    );
    assert.doesNotMatch(mine, /No expiration/);
    // Every token ends on a date; in its last two weeks the row warns, and says how to replace it.
    assert.match(
      mine,
      /Expires<\/dt>[\s\S]{0,300}?<time[^>]*>in\u00a06\u00a0days<\/time>/,
    );
    assert.match(mine, /generate its replacement first/);
    assert.match(
      await (await get("/settings/tokens?for=ada/builder-1")).text(),
      /deploy/,
    );
    // The org's agent: ada owns the org, so auth lets her manage its tokens.
    assert.match(
      await (await get("/settings/tokens?for=acceptance/scout")).text(),
      /scout-ci/,
    );
    // An agent nobody has: the page isn't found.
    assert.equal(
      (await get("/settings/tokens?for=acceptance/nobody")).status,
      404,
    );
    // A private repository she can't see is refused exactly as a missing one.
    const hidden = await post("/settings/tokens", {
      action: "create",
      name: "peek",
      repositories: "selected",
      repos: "hopper/diary",
      expires: "30",
      "perm-contents": "read",
    });
    assert.match(await hidden.text(), /No repository named hopper\/diary\./);
    // A repository since deleted is said, not shown as a number.
    assert.match(mine, /acceptance\/atlas, a deleted repository/);
    const made = await post("/settings/tokens", {
      action: "create",
      name: "deploy",
      "perm-contents": "write",
      repositories: "selected",
      repos: "acceptance/atlas",
      expires: "30",
    });
    assert.equal(made.status, 200);
    assert.match(await made.text(), /ghp_tokenonce/);
    // Full access is a choice of its own, a person's only: it says what it can do, and its token is
    // shown once. An agent's tokens don't offer it, whatever the form sends.
    const form = await (await get("/settings/tokens?new=1")).text();
    assert.match(form, /name="access" value="fine-grained" checked/);
    assert.match(form, /name="access" value="full"(?! checked)/);
    assert.match(
      form,
      /Everything you can do, including managing organizations and agents/,
    );
    const full = await post("/settings/tokens", {
      action: "create",
      name: "record",
      access: "full",
      expires: "7",
    });
    assert.equal(full.status, 200);
    assert.match(full.headers.get("cache-control") ?? "", /no-store/);
    assert.match(await full.text(), /It has full access[\s\S]*ghp_fullonce/);
    assert.doesNotMatch(
      await (await get("/settings/tokens?for=ada/builder-1&new=1")).text(),
      /name="access"/,
    );
    const agents = await post("/settings/tokens?for=ada/builder-1", {
      action: "create",
      name: "record",
      access: "full",
      expires: "7",
    });
    assert.match(await agents.text(), /Choose at least one permission/);
    // Another site's form, posted with her cookie, makes nothing.
    const crossed = await fetch(`${base}/settings/tokens`, {
      method: "POST",
      body: new URLSearchParams({
        action: "create",
        name: "stolen",
        access: "full",
        expires: "7",
      }),
      headers: {
        cookie,
        origin: "https://elsewhere.example",
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(crossed.status, 403);
    assert.doesNotMatch(await crossed.text(), /ghp_/);
    // The list tells a full-access token from a fine-grained one.
    assert.match(mine, /Full access<\/span>/);
    // A repository that isn't there is the form's error, before auth is asked.
    const missing = await post("/settings/tokens", {
      action: "create",
      name: "deploy",
      "perm-contents": "read",
      repositories: "selected",
      repos: "acceptance/nowhere",
      expires: "30",
    });
    assert.match(
      await missing.text(),
      /No repository named acceptance\/nowhere/,
    );
    // A token that manages an organization's agents, with no end, is read back whole before it's made.
    assert.match(form, /value="never"[^>]*>No expiration</);
    assert.match(
      form,
      /<option value="acceptance"[^>]*>Write, for acceptance</,
    );
    const enroll = {
      action: "create",
      name: "enroll-hosts",
      access: "fine-grained",
      "perm-contents": "write",
      "perm-metadata": "read",
      repositories: "selected",
      repos: "acceptance/atlas",
      org: "acceptance",
      expires: "never",
    };
    const check = await (await post("/settings/tokens", enroll)).text();
    assert.doesNotMatch(check, /ghp_/);
    const shown = (
      check.split('id="check-h"')[1]?.split("</section>")[0] ?? ""
    ).replace(/<[^>]+>/g, " ");
    assert.match(
      shown,
      /acceptance[\s\S]*acceptance\/atlas[\s\S]*Contents: write[\s\S]*Metadata: read[\s\S]*Never\./,
    );
    // Change goes back to the form with everything as it was.
    const back = await (
      await post("/settings/tokens", { ...enroll, action: "edit" })
    ).text();
    assert.match(back, /value="enroll-hosts"/);
    assert.match(back, /value="never" selected/);
    assert.match(back, /<option value="acceptance" selected/);
    assert.match(back, /acceptance\/atlas<\/textarea>/);
    const enrolled = await post("/settings/tokens", {
      ...enroll,
      checked: "1",
    });
    assert.match(await enrolled.text(), /ghp_tokenonce/);
    // An organization she doesn't own, and a full-access token with no end, are the form's errors.
    assert.match(
      await (
        await post("/settings/tokens", { ...enroll, org: "elsewhere" })
      ).text(),
      /own an organization named elsewhere/,
    );
    assert.match(
      await (
        await post("/settings/tokens", {
          ...enroll,
          access: "full",
        })
      ).text(),
      /A full-access token always ends/,
    );
    // The list says which organization's agents it manages. Revoking it counts the agents it made
    // that still work, leaves them by default, and says what else to look at if it leaked.
    assert.match(mine, /Can write<\/dt><dd[^>]*>[^<]*Agents of acceptance/);
    assert.match(mine, /Expires<\/dt><dd[^>]*>Never/);
    const asks = await (
      await get("/settings/tokens?confirm=revoke&id=t3")
    ).text();
    assert.match(asks, /It made 1 agent that(?:'|&#39;)s still working/);
    assert.match(asks, /name="agents" value="keep" checked/);
    assert.match(
      asks,
      /your agents, your runners and the people given access[\s\S]*href="\/docs\/using\/access#if-a-token-leaks"/,
    );
    const choose = await post("/settings/tokens", {
      action: "revoke",
      id: "t3",
      agents: "choose",
    });
    assert.match(choose.headers.get("location") ?? "", /agents=t3/);
    const theirs = await (await get("/settings/tokens?agents=t3")).text();
    const rows = theirs.split('id="agents-h"')[1]?.split("</section>")[0] ?? "";
    assert.match(rows, /acceptance\/scout/);
    assert.match(rows, /type="checkbox"[^>]* disabled/);
    assert.doesNotMatch(rows, / checked/);
    const none = await post("/settings/tokens", {
      action: "revoke-agents",
      id: "t3",
    });
    assert.match(none.headers.get("location") ?? "", /failed=Choose/);
    const gone = await post("/settings/tokens", {
      action: "revoke-agents",
      id: "t3",
      agent: String(2 ** 40 + 2),
    });
    assert.match(
      gone.headers.get("location") ?? "",
      /done=1\+agent\+is\+revoked/,
    );
    const revoked = await post("/settings/tokens", {
      action: "revoke",
      id: "t2",
    });
    assert.equal(revoked.status, 303);
    assert.match(
      revoked.headers.get("location") ?? "",
      /done=The\+token\+is\+revoked/,
    );
  });

  void test("an org's People, Teams and Member privileges read and change its Tenant: base permissions, members, invitations, teams", async () => {
    const cookie = `githost_session=${SESSION}`;
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const done = async (r: Response, re: RegExp) => {
      assert.equal(r.status, 303);
      assert.match(
        decodeURIComponent(
          (r.headers.get("location") ?? "").replaceAll("+", " "),
        ),
        re,
      );
    };
    // Member privileges: the base permissions the Tenant has, beside the org's other settings.
    const privileges = await get("/orgs/acceptance/settings/member-privileges");
    assert.match(privileges, /<option value="read" selected/);
    assert.match(
      privileges,
      /href="\/orgs\/acceptance\/settings\/member-privileges" aria-current="page"/,
    );
    assert.match(privileges, /href="\/orgs\/acceptance\/settings\/audit-log"/);
    // The audit log: everyone and every team by name, and only what moved, in words.
    const log = await get("/orgs/acceptance/settings/audit-log");
    for (const said of [
      "ada took team core’s Write on acceptance/atlas away",
      "hopper got Read on acceptance/atlas by accepting an invitation",
      "hopper accepted an invitation to acceptance/atlas",
      "feature/*",
    ])
      assert.ok(log.includes(said), said);
    assert.doesNotMatch(log, /refs\/heads\/feature|account \d+/);
    await done(
      await post("/orgs/acceptance/settings/member-privileges", {
        role: "write",
      }),
      /Members now get write/,
    );
    // People: its members, hopper's invitation; ada is the only owner, so she isn't offered a way to step down.
    const people = await get("/orgs/acceptance/people");
    assert.match(people, /acceptance\/scout/);
    assert.match(people, /hopper/);
    assert.match(people, /The only owner/);
    // Owners are people: grace (a member) is offered Make owner, the agent scout isn't.
    assert.match(people, /Make owner<span class="sr-only"[^>]*>: grace</);
    assert.doesNotMatch(
      people,
      /Make owner<span class="sr-only"[^>]*>: acceptance\/scout</,
    );
    const P = "/orgs/acceptance/people";
    await done(
      await post(P, { action: "member", login: "grace", role: "owner" }),
      /grace is an owner/,
    );
    await done(
      await post(P, { action: "member", login: "hopper", role: "member" }),
      /hopper is invited/,
    );
    await done(
      await post(P, { action: "remove-member", login: "grace" }),
      /grace is no longer a member/,
    );
    await done(
      await post(P, { action: "cancel-invite", id: "7", login: "hopper" }),
      /invitation is canceled/,
    );
    // Someone the directory doesn't know is refused in words.
    await done(
      await post(P, { action: "member", login: "nobody", role: "member" }),
      /there's no user or agent nobody/,
    );
    // An agent joins at once, and is never an owner: the Tenant's words say so.
    await done(
      await post(P, {
        action: "member",
        login: "ada/builder-1",
        role: "member",
      }),
      /builder-1 is a member of acceptance/,
    );
    await done(
      await post(P, {
        action: "member",
        login: "ada/builder-1",
        role: "owner",
      }),
      /Only a person can own an organization/,
    );
    // Teams: each leads to its page; an owner makes one there and lands on it.
    const teams = await get("/orgs/acceptance/teams");
    assert.match(teams, /href="\/orgs\/acceptance\/teams\/core"/);
    const made = await post("/orgs/acceptance/teams", { name: "Triage" });
    assert.equal(made.status, 303);
    assert.match(
      made.headers.get("location") ?? "",
      /^\/orgs\/acceptance\/teams\/triage\?done=/,
    );
    // A team's page: its members, and an owner's ways to change it.
    const core = await get("/orgs/acceptance/teams/core");
    assert.match(core, /Core/);
    assert.match(core, /Add to team/);
    // Its repositories, each with the team's role there.
    assert.match(core, /acceptance\/atlas<\/a>/);
    assert.match(core, /Write/);
    const T = "/orgs/acceptance/teams/core";
    await done(
      await post(T, { action: "team-member", login: "grace" }),
      /grace joined Core/,
    );
    // Each member's role on the team, and the way to change it.
    assert.match(core, />Maintainer</);
    assert.match(core, /Make member/);
    assert.match(core, /Make maintainer/);
    await done(
      await post(T, {
        action: "team-role",
        login: "grace",
        role: "maintainer",
      }),
      /grace now maintains Core/,
    );
    const renamed = await post(T, { action: "rename-team", name: "Core Team" });
    assert.equal(renamed.status, 303);
    assert.match(
      renamed.headers.get("location") ?? "",
      /^\/orgs\/acceptance\/teams\/core-team\?done=/,
    );
    await done(
      await post(T, { action: "team-repo", repo: "atlas", permission: "push" }),
      /Core now has Write on acceptance\/atlas/,
    );
    const deleted = await post(T, { action: "delete-team" });
    assert.equal(deleted.status, 303);
    assert.match(
      decodeURIComponent(deleted.headers.get("location") ?? "").replaceAll(
        "+",
        " ",
      ),
      /^\/orgs\/acceptance\/teams\?done=Team Core deleted/,
    );
    // A team the org doesn't have is no page.
    assert.equal(
      (
        await fetch(`${base}/orgs/acceptance/teams/nope`, {
          headers: { cookie },
        })
      ).status,
      404,
    );
  });

  void test("billing reads auth's plan and subscription, and sends the browser to Stripe", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    // ada's own: Free, past 80% of CI minutes, Team to buy; Settings lists Billing.
    const mine = await get("/settings/billing");
    assert.match(mine, /Free plan/);
    assert.match(mine, /85%/);
    assert.match(mine, /Team/);
    assert.match(mine, /href="\/settings\/billing"/);
    const checkout = await post("/settings/billing", {
      action: "billing-checkout",
      plan: "team",
    });
    assert.equal(checkout.status, 303);
    assert.equal(
      checkout.headers.get("location"),
      "https://checkout.stripe.test/c/1",
    );
    // No subscription yet: the portal refuses in words.
    const portal = await post("/settings/billing", {
      action: "billing-portal",
    });
    assert.match(
      decodeURIComponent(
        (portal.headers.get("location") ?? "").replaceAll("+", " "),
      ),
      /failed=That didn't work: no billing account yet/,
    );
    // The org's: Team, subscribed, on its own Billing and plans page; a checkout says so in words, as main did.
    const org = await get("/orgs/acceptance/settings/billing");
    assert.match(org, /Team plan/);
    // Its description is its Account's bio: set in General by its owners, shown on its page.
    assert.match(
      await get("/orgs/acceptance/settings"),
      /id="org-description"[^>]*value="Where the acceptance tests live\."/,
    );
    assert.match(
      await get("/acceptance"),
      /<p class="profile-bio"[^>]*>Where the acceptance tests live\.<\/p>/,
    );
    const described = await post("/orgs/acceptance/settings", {
      description: "Tests.",
    });
    assert.equal(described.status, 303);
    assert.match(described.headers.get("location") ?? "", /done=/);
    // auth's period end is Stripe's, in seconds.
    // In the reader's zone (America/Chicago here, Miniflare's guess): Jan 1, 2027 00:00 UTC is the
    // evening before.
    assert.match(org, /It renews on <time[^>]*>December 31, 2026<\/time>/);
    // General is about the org, not its plan.
    assert.doesNotMatch(await get("/orgs/acceptance/settings"), /Team plan/);
    const orgCheckout = await post("/orgs/acceptance/settings/billing", {
      action: "billing-checkout",
      plan: "team",
    });
    assert.equal(orgCheckout.status, 303);
    assert.match(
      decodeURIComponent(
        (orgCheckout.headers.get("location") ?? "").replaceAll("+", " "),
      ),
      /failed=That didn't work: already subscribed/,
    );
    // The portal is where its plan changes.
    const orgPortal = await post("/orgs/acceptance/settings/billing", {
      action: "billing-portal",
    });
    assert.equal(
      orgPortal.headers.get("location"),
      "https://billing.stripe.test/p/1",
    );
  });

  void test("a new repository is RepoService's create: owners, a name taken, a name held", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await (
      await fetch(`${base}/new`, { headers: { cookie } })
    ).text();
    // ada and the org she owns.
    assert.match(page, /<option value="ada"/);
    assert.match(page, /<option value="acceptance"/);
    const post = (form: Record<string, string>) =>
      fetch(`${base}/new`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const made = await post({
      owner: "acceptance",
      name: "rover",
      visibility: "private",
    });
    assert.equal(made.status, 303);
    assert.equal(made.headers.get("location"), "/acceptance/rover");
    const taken = await (
      await post({ owner: "acceptance", name: "atlas", visibility: "private" })
    ).text();
    assert.match(
      taken,
      /acceptance\/atlas can(&#39;|')t be created: name already exists/,
    );
    const held = await (
      await post({ owner: "ada", name: "old", visibility: "public" })
    ).text();
    assert.match(
      held,
      /ada\/old can(&#39;|')t be created: a deleted repository holds this name/,
    );
    // An owner she can't create for is refused before any call.
    const other = await (
      await post({ owner: "grace", name: "x", visibility: "private" })
    ).text();
    assert.match(other, /only for yourself or an organization you own/);
  });

  void test("a repository's People are its Tenant's, named from the directory, grouped by role", async () => {
    const page = await (
      await fetch(`${base}/acceptance/atlas/people`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    // Admin and Write, each by login; an agent for its owner; a direct grant's ref limit.
    assert.match(page, /Admin[\s\S]*ada[\s\S]*Write/);
    assert.match(page, /grace/);
    // ada's own agent, to ada, is its name alone (lib/format.ts ownerObvious).
    assert.match(page, />builder-1</);
    assert.doesNotMatch(
      page,
      />builder-1<[\s\S]{0,200}?\bfor\b[\s\S]{0,200}?>ada</,
    );
    assert.match(page, /acceptance\/scout|scout/);
    assert.match(page, /limited to/);
    assert.match(page, /via team/);
    // Each role its own group, in GitHub's order; the row doesn't repeat it at its side.
    const heads = [...page.matchAll(/id="people-(\w+)"/g)].map((m) => m[1]);
    assert.deepEqual(
      heads.filter((h) => h !== "none"),
      ["admin", "write", "read"],
    );
    assert.doesNotMatch(page, /pp-role/);
    // An agent's row says it's one, as the issue timeline does; a person's doesn't.
    const rowOf = (login: string) =>
      new RegExp(`data-login="${login}"[\\s\\S]*?</li>`).exec(page)?.[0] ?? "";
    assert.match(
      rowOf("acceptance/triage"),
      /class="[^"]*kind-label[^"]*"[^>]*>agent</,
    );
    assert.doesNotMatch(rowOf("ada"), /kind-label/);
    // An org's agent whose grant holds it below the role it was added with says both, and which won.
    const triage =
      /data-login="acceptance\/triage"[\s\S]*?<\/li>/.exec(page)?.[0] ?? "";
    assert.match(
      triage.replace(/<[^>]+>/g, "").replace(/\s+/g, " "),
      /added directly, limited to Read by its grant\s*·\s*team core's Maintain doesn't reach an organization's agents/,
    );
    assert.ok(
      page.indexOf('id="people-read"') <
        page.indexOf('data-login="acceptance/triage"'),
    );
    // A second source names its role as the headings spell it.
    assert.match(page, /also Read as a member of acceptance/);
    // ada is an owner of acceptance: admin through the org, said as an owner.
    assert.match(page, /as an owner of acceptance/);
    // empty-repo, which ada reads only because it's public: the Tenant refuses the list (403), and
    // the page shows its owner, as main did.
    const cut = await (
      await fetch(`${base}/acceptance/empty-repo/people`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(
      cut,
      /Everyone else here is visible only to users and agents with access\./,
    );
  });

  void test("a session's page reads the agent's Account: the session, the ones it renewed, its runner, its tail", async () => {
    const get = (path: string) =>
      fetch(`${base}${path}`, {
        headers: { cookie: `githost_session=${SESSION}` },
      });
    const live = await (await get("/agents/ada/builder-1/sessions/s2")).text();
    // The goal as its title, the runner by name, renewed from s1, what it reported, and the
    // island tailing it through web's own routes.
    assert.match(live, /<h1 class="ss-title"[^>]*><a [^>]*>[^<]*atlas#3/);
    assert.match(live, /href="\/settings\/runners\/r1"[^>]*>laptop</);
    assert.match(
      live,
      /Renewed from<\/dt><dd[^>]*><a href="\/agents\/ada\/builder-1\/sessions\/s1"/,
    );
    assert.match(live, /Reported use/);
    assert.match(
      live,
      /\/-\/read\/transcript\?agent=ada%2Fbuilder-1&amp;session=s2/,
    );
    // Under the live log, words to it: a comment on its goal, posting back here, saying who reads it.
    assert.match(live, /role="tab"[^>]*>Comment on #3</);
    assert.match(
      live,
      /Only you, builder-1 and those above it can read this\./,
    );
    assert.match(
      live,
      /<form method="post" action="\/agents\/ada\/builder-1\/sessions\/s2"/,
    );
    assert.match(live, /Anyone who can see [\w-]+\/atlas can read this\./);
    const ended = await (await get("/agents/ada/builder-1/sessions/s1")).text();
    assert.doesNotMatch(ended, /id="write-h"/);
    assert.match(
      ended,
      /Renewed as<\/dt><dd[^>]*><a href="\/agents\/ada\/builder-1\/sessions\/s2"/,
    );
    // Where its work went: the ended branch and its commit, linked; and why another wasn't kept.
    assert.match(ended, />Its work<\/h2>/);
    assert.match(
      ended,
      /href="\/acceptance\/atlas\/tree\?ref=ended%2Fada%2Fbuilder-1%2F20261209T090000Z"/,
    );
    assert.match(
      ended,
      /href="\/acceptance\/atlas\/commit\/0123456789abcdef0123456789abcdef01234567"[^>]*>0123456</,
    );
    assert.match(ended, /couldn(&#39;|')t be kept/);
    assert.match(ended, /githost refused the push/);
    assert.equal((await get("/agents/ada/builder-1/sessions/s9")).status, 404);
    // Waiting on someone reads as attention, never danger: asleep, not getting messages, out of budget.
    for (const [path, word] of [
      ["/agents/ada/builder-1/sessions/s3", "Asleep"],
      ["/agents/ada/builder-1/sessions/s4", "Not getting messages"],
      ["/agents/acceptance/scout/sessions/s5", "Waiting for budget"],
    ] as const) {
      const waiting = await (await get(path)).text();
      assert.match(waiting, new RegExp(word));
      // s3's page was cut mid-line: its whole first line shows, and the cut one waits for the tail.
      if (path.endsWith("/s3")) {
        // Asleep reads as done for now, with what wakes it (agent-programs' staffing trial).
        assert.match(
          waiting,
          /Asleep: nothing for it to do now\. A comment, a message or an assignment wakes it\./,
        );
      }
    }
    // Asleep with something against it, it says what, and what starts it again; never "nothing to do".
    const refused = await (
      await get("/agents/ada/builder-1/sessions/s6")
    ).text();
    assert.match(
      refused,
      /Asleep: Claude refused its last turn\. A comment, a message or an assignment starts it again\./,
    );
    assert.doesNotMatch(refused, /nothing for it to do now/);
    const limited = await (
      await get("/agents/ada/builder-1/sessions/s7")
    ).text();
    assert.match(
      limited,
      /Asleep: out of Claude usage\. It starts again by itself <time/,
    );
    // On a person's own machine nothing here wakes it, so the page doesn't offer to.
    const there = await (await get("/agents/ada/builder-1/sessions/s8")).text();
    assert.match(
      there,
      /Asleep: Claude Code isn(&#39;|')t open on its machine, and githost can(&#39;|')t start it there\./,
    );
    assert.doesNotMatch(there, /value="wake"/);
    // Just funded and resumed (the Fund form's redirect says when), scout reads Working, in its
    // header and its session's row, never Out of budget beside a Wake; an old one doesn't.
    const stateOf = (html: string): string =>
      html.split('class="ah-state"')[1]?.split("</span></span>")[0] ?? "";
    const funded = await (
      await get(
        `/agents/acceptance/scout?tab=sessions&funded=${String(Date.now())}`,
      )
    ).text();
    assert.match(stateOf(funded), />Working</);
    assert.doesNotMatch(funded, />Out of budget</);
    assert.doesNotMatch(funded, /value="wake"/);
    const stale = await (
      await get(
        `/agents/acceptance/scout?funded=${String(Date.now() - 10 * 60_000)}`,
      )
    ).text();
    assert.match(stateOf(stale), />Out of budget</);
    // Out of budget has its card, as Stopped has, with the one act; the box says what's written waits.
    assert.match(stale, /id="spent-h"[^>]*>Out of budget<\/h2>/);
    assert.match(stale, /href="[^"]*fund=1#fund"[^>]*>Fund…/);
    assert.match(stale, /scout reads it once it(?:'|&#39;)s funded\./);
    // The tail: a chunk of the transcript, and the session's state with the agent's acts.
    const chunk = (await (
      await get("/-/read/transcript?agent=ada/builder-1&session=s2&from=0")
    ).json()) as { final: boolean; end: number };
    assert.deepEqual(chunk, {
      from: 0,
      rows: [],
      answers: [],
      line: 1,
      next: null,
      final: false,
      end: 0,
    });
    // A page cut mid-line comes back to its last newline; the next chunk starts the cut line.
    assert.deepEqual(
      await (
        await get("/-/read/transcript?agent=ada/builder-1&session=s3&from=0")
      ).json(),
      {
        from: 0,
        rows: [],
        answers: [],
        line: 2,
        next: 47,
        final: false,
        end: 47,
      },
    );
    const tick = (await (
      await get("/-/read/session?agent=ada/builder-1&session=s2")
    ).json()) as { state: string; events: { repo: string }[] };
    assert.equal(tick.state, "running");
    // Its acts from its home, kept where the viewer still reads them: atlas's.
    assert.ok(tick.events.length > 0);
    assert.ok(tick.events.every((e) => e.repo === "acceptance/atlas"));
    assert.equal(
      (await get("/-/read/transcript?agent=ada/builder-1&session=s9&from=0"))
        .status,
      404,
    );
  });

  void test("a comment box reads how an agent it mentions stands, signed in by the page's cookie", async () => {
    const read = (agent: string, repo = "acceptance/atlas", cookie = true) =>
      fetch(`${base}/-/read/reach?${new URLSearchParams({ agent, repo })}`, {
        headers: cookie ? { cookie: `githost_session=${SESSION}` } : {},
      });
    const r = await read("ada/builder-1");
    assert.equal(r.status, 200);
    const got = (await r.json()) as Record<string, unknown>;
    assert.equal(got.login, "ada/builder-1");
    assert.equal(got.state, "working");
    assert.equal(got.owner, "ada");
    assert.equal(got.manage, true);
    // A bare name is the repository owner's agent: acceptance has none of that name.
    assert.equal((await read("builder-1")).status, 404);
    // A repository that isn't there has no answer, a bare name is no repository, a stranger no read.
    assert.equal((await read("ada/builder-1", "acceptance/none")).status, 404);
    assert.equal((await read("ada/builder-1", "atlas")).status, 400);
    assert.equal(
      (await read("ada/builder-1", "acceptance/atlas", false)).status,
      401,
    );
  });

  void test("Agents reads what each agent last said, newest first, with what stopped by itself; for an administrator everyone", async () => {
    const getAs = async (path: string, session: string) =>
      (
        await fetch(`${base}${path}`, {
          headers: { cookie: `githost_session=${session}` },
        })
      ).text();
    const rowOf = (html: string, href: string) => {
      const at = html.indexOf(`href="${href}"`);
      assert.ok(at >= 0, href);
      return html.slice(at, html.indexOf("</li>", at));
    };
    const res = await fetch(`${base}/agents`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(res.status, 200);
    // However many agents (lib/account/spoke.ts).
    assert.ok(Number(res.headers.get("x-githost-web-subrequests")) <= 18);
    const mine = await res.text();
    // What each agent last said, newest first; one that's never spoken where it was made.
    const order = ["builder-1", "ledger-bot", "quiet", "new-hand"].map((n) =>
      mine.indexOf(`id="a-${n}"`),
    );
    assert.ok(
      order.every((n, i) => n > 0 && (i === 0 || n > order[i - 1]!)),
      `out of order: ${order.join(",")}`,
    );
    const part = (name: string): string => {
      const at = mine.indexOf(`id="a-${name}"`);
      const end = mine.indexOf('id="a-', at + 5);
      return mine.slice(at, end === -1 ? undefined : end);
    };
    assert.match(part("builder-1"), /Large files stream now\./);
    assert.match(
      part("builder-1"),
      /href="\/acceptance\/atlas\/issues\/3"[^>]*>acceptance\/atlas#3</,
    );
    assert.match(part("new-hand"), /It hasn't said anything yet/);
    // ledger-bot stopped by itself: the top names it, and its row says why, who has said something
    // about it since, and where to fund it.
    // Her two out of budget are one line, and what would fund one (builder-1, working) isn't named
    // as stopped.
    assert.match(
      mine.slice(0, order[0]),
      /href="#a-ledger-bot"[^>]*>ledger-bot<\/a> and <a[^>]*>1 more<\/a> stopped: ran out of budget\./,
    );
    assert.doesNotMatch(mine.slice(0, order[0]), /builder-1/);
    assert.match(part("ledger-bot"), /Stopped by itself/);
    assert.match(
      part("ledger-bot"),
      /builder-1<[\s\S]*I asked for more budget for ledger-bot\./,
    );
    assert.match(part("ledger-bot"), /Add to its budget…/);
    // Each goal is a line under the words. builder-1 says its goal, which ada set, is done: the
    // question is open, with her two answers. ledger-bot's, set by builder-1, is shut, with her last
    // answer inside, and nothing for her to answer.
    assert.match(
      part("builder-1"),
      /<details class="gl gl-asks[^"]*"[^>]*open/,
    );
    assert.match(
      part("builder-1"),
      /Says it&#39;s done: Atlas&#39;s index loads|Says it's done: Atlas's index loads/,
    );
    // Each answer asks its reason, which the agent reads and the goal keeps.
    assert.match(
      part("builder-1"),
      /Done…[\s\S]*name="verdict" value="done"[\s\S]*What shows it(&#39;|')s done\?[\s\S]*name="reason"[\s\S]*Not yet…[\s\S]*name="verdict" value="not_yet"/,
    );
    assert.match(
      part("builder-1"),
      /<input type="hidden" name="agent" value="1099511627777"/,
    );
    // The goal as she saw it, so an answer never settles one set since.
    assert.match(part("builder-1"), /name="version" value="3"/);
    assert.doesNotMatch(
      part("builder-1"),
      /hasn&#39;t answered yet|hasn't answered yet/,
    );
    assert.match(part("ledger-bot"), /<details class="gl"[^>]*>/);
    assert.doesNotMatch(
      part("ledger-bot"),
      /<details class="gl[^"]*"[^>]*open/,
    );
    assert.match(part("ledger-bot"), /Two refunds are still missing\./);
    assert.doesNotMatch(part("ledger-bot"), /name="verdict"/);
    assert.doesNotMatch(part("quiet"), /class="gl/);
    // "Done" goes to auth with its reason and back to the row, opened; an answer with no reason asks
    // for one; an answer auth refuses says so on the row.
    const answer = (fields: Record<string, string>) =>
      fetch(`${base}/agents`, {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({ action: "goal-call", ...fields }),
        headers: { cookie: `githost_session=${SESSION}`, origin: base },
      });
    const done = await answer({
      agent: String(2 ** 40 + 1),
      login: "ada/builder-1",
      verdict: "done",
      reason: "It loads in 0.4 s on the big index.",
    });
    assert.equal(done.status, 303);
    assert.equal(
      done.headers.get("location"),
      "/agents?answered=ada%2Fbuilder-1#a-builder-1",
    );
    const bareDone = await answer({
      agent: String(2 ** 40 + 1),
      login: "ada/builder-1",
      verdict: "done",
    });
    assert.equal(bareDone.status, 200);
    assert.match(
      await bareDone.text(),
      /<details class="gl-not" open[\s\S]*Say what shows it/,
    );
    const bare = await answer({
      agent: String(2 ** 40 + 1),
      login: "ada/builder-1",
      verdict: "not_yet",
      reason: " ",
    });
    assert.equal(bare.status, 200);
    assert.match(
      await bare.text(),
      /<details class="gl-not" open[\s\S]*Say what&#39;s missing|<details class="gl-not" open[\s\S]*Say what's missing/,
    );
    const refused = await answer({
      agent: String(2 ** 40 + 5),
      login: "ada/ledger-bot",
      verdict: "done",
      reason: "Balanced.",
    });
    assert.equal(refused.status, 200);
    assert.match(await refused.text(), /That answer didn(&#39;|')t go through/);
    // Her own agents' goals change in place, whether or not a session is live: ledger-bot is
    // stopped, so it starts on a goal set now when it's next started. A change keeps its brief.
    assert.match(
      part("ledger-bot"),
      /<summary class="btn btn-sm"[^>]*>Change goal…<\/summary>/,
    );
    assert.match(
      part("ledger-bot"),
      /name="action" value="goal-set"[\s\S]*name="keep" value="1"/,
    );
    assert.match(
      part("ledger-bot"),
      /ledger-bot starts on this when it(&#39;|')s next started\./,
    );
    assert.match(part("builder-1"), /name="verdict"/);
    const changed = await answer({
      action: "goal-set",
      agent: String(2 ** 40 + 5),
      login: "ada/ledger-bot",
      sentence: "The March and April ledgers balance",
      keep: "1",
    });
    assert.equal(changed.status, 303);
    assert.equal(
      changed.headers.get("location"),
      "/agents?answered=ada%2Fledger-bot#a-ledger-bot",
    );
    // No words is the form again, open, saying so; a goal it may not set says it didn't go through.
    const blank = await (
      await answer({
        action: "goal-set",
        agent: String(2 ** 40 + 5),
        login: "ada/ledger-bot",
        sentence: "  ",
        keep: "1",
      })
    ).text();
    assert.match(
      blank,
      /<details class="gl-not gl-set" open[\s\S]*Say what it(&#39;|')s for, in a sentence\./,
    );
    const theirs = await (
      await answer({
        action: "goal-set",
        agent: String(2 ** 40 + 5),
        login: "ada/ledger-bot",
        sentence: "Refused, as the test asks",
        keep: "1",
      })
    ).text();
    assert.match(
      theirs,
      /That didn(&#39;|')t go through: it may not be yours to set now\./,
    );
    // A stop ada chose is said as hers, and nothing went wrong.
    assert.match(
      part("quiet"),
      /Stopped by ada[\s\S]*the ledger moved to books/,
    );
    assert.doesNotMatch(part("quiet"), /Stopped by itself|Restart…/);
    // No list of what's ready for her.
    assert.doesNotMatch(mine, /Ready for you|Needs you/);
    // Signed out, both pages send you to sign in and back.
    for (const path of ["/agents", "/agents/tree"]) {
      const out = await fetch(`${base}${path}`, { redirect: "manual" });
      assert.equal(out.status, 303, path);
      assert.equal(
        out.headers.get("location"),
        `/signin?next=${encodeURIComponent(path)}`,
      );
    }
    // Her agent builder-1 opens it too, with no org switcher.
    const agent = await getAs("/agents", AGENT_SESSION);
    assert.match(agent, />Agents<\/h1>/);
    assert.doesNotMatch(agent, /Whose agents/);
    // An organization she isn't in is nobody's: 404. (Her own, acceptance, is the one the API hides:
    // ACCEPTANCE_ORG.)
    const org = await fetch(`${base}/agents?org=nobody-here`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(org.status, 404);
    assert.match(mine, /Whose agents[\s\S]*href="\/agents\?org=acceptance"/);
    // A site administrator's "Everyone here": every agent in the directory by owner/name and every
    // person by login, with how many repositories each person owns, as main had it.
    const own = await getAs("/agents", SESSION);
    assert.match(own, /href="\/agents\?everyone=1"[\s\S]{0,200}?Everyone here/);
    const admin = await getAs("/agents?everyone=1", SESSION);
    const everyone = admin.slice(admin.indexOf('id="people-h"'));
    const agentsList = admin.slice(0, admin.indexOf('id="people-h"'));
    assert.match(
      agentsList,
      /href="\/agents\/acceptance\/scout"[\s\S]*?href="\/agents\/ada\/builder-1"/,
    );
    // A revoked agent says so, from the directory's copy of its owner's list.
    assert.match(
      rowOf(agentsList, "/agents/ada/old-bot"),
      />Revoked<[\s\S]*?No token works until it(?:'|&#39;)s restored/,
    );
    const builder = rowOf(agentsList, "/agents/ada/builder-1");
    assert.doesNotMatch(builder, /No token works/);
    // How many repositories each reaches, as its home last counted (the directory's copy), as
    // main's account_reach: none until counted.
    assert.match(builder, /In 2 repositories/);
    assert.doesNotMatch(
      agentsList.slice(0, agentsList.indexOf('href="/agents/ada/builder-1"')),
      /In \d+ repositor/,
    );
    // A page at a time by owner/name; a key that isn't one reads from the start.
    const after = await getAs(
      "/agents?everyone=1&aafter=acceptance/scout",
      SESSION,
    );
    assert.doesNotMatch(after, /href="\/agents\/acceptance\/scout"/);
    assert.match(after, /href="\/agents\/ada\/builder-1"/);
    assert.match(
      await getAs(
        "/agents?everyone=1&aafter=" + encodeURIComponent("<x>"),
        SESSION,
      ),
      /href="\/agents\/acceptance\/scout"/,
    );
    assert.match(
      everyone,
      />ada<[\s\S]*?>grace<[\s\S]*?In 1 repository[\s\S]*?>hopper<[\s\S]*?administrator/,
    );
  });

  void test("Repositories lists the viewer's from repo's merged reads, with recent activity", async () => {
    const page = await (
      await fetch(`${base}/repos`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(page, /1 repository<\/span>|1 repository/);
    assert.match(
      page,
      /href="\/acceptance\/atlas"[^>]*>acceptance\/atlas<\/a>/,
    );
    assert.match(page, /Your role: <\/span>admin/);
    assert.match(page, /Pushed <time/);
    // From repo's facts: who pushed last, and the open pull requests; no ref names or ref counts,
    // which in a repository agents work in are plumbing.
    assert.match(
      page,
      /Pushed <time[^>]*>[^<]*<\/time> by <span class="who"[\s\S]{0,8000}?>ada</,
    );
    assert.doesNotMatch(page, /latest to |3 refs/);
    assert.match(page, /2 open pull requests/);
    assert.match(page, /Recent activity/);
    // Sources the reads left out are said beside the rows, not dropped.
    const cut = await (
      await fetch(`${base}/repos?after=c1.some`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(
      cut,
      /Repositories under 2 more accounts aren.{1,6}t included here\./,
    );
    // A later page read by cursor: back to the newer page, never Previous and Next.
    assert.match(cut, /rel="prev"[^>]*>[\s\S]{0,2000}?Newer/);
    assert.doesNotMatch(cut, />Previous</);
    // A later page with nothing left says so, not "No repositories yet", and no hint alone.
    const end = await (
      await fetch(`${base}/repos?after=c1.more`, {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(end, /No more repositories\./);
    assert.doesNotMatch(end, /No repositories yet/);
    assert.doesNotMatch(end, /more accounts aren/);
    // A 403 the page doesn't catch is a refusal page, not "Something went wrong" with "Forbidden".
    const refused = await fetch(`${base}/repos?after=c1.refused`, {
      headers: { cookie: `githost_session=${SESSION}` },
    });
    assert.equal(refused.status, 403);
    const said = await refused.text();
    assert.match(said, /Not yours to see/);
    assert.doesNotMatch(said, /Something went wrong|Forbidden/);
  });

  void test("notification settings read and change the viewer's Inbox: devices, mutes, watches", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await (
      await fetch(`${base}/settings/notifications`, { headers: { cookie } })
    ).text();
    // The device with its quiet hours; the three mutes, a subject's as people say it; the count
    // of watches from one page; and push off on this instance.
    assert.match(page, /Pixel 8/);
    assert.match(page, /Quiet hours<\/dt><dd[^>]*>22:00–07:00/);
    assert.match(page, /Flaky checkout test/);
    assert.match(page, /Issue #12 in/);
    assert.match(page, /Pull request #3 in/);
    assert.match(page, /The whole repository/);
    assert.match(page, /3 watches/);
    assert.match(page, /aren't set up on this instance/);
    const post = (form: Record<string, string>) =>
      fetch(`${base}/settings/notifications`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const done = async (r: Response, re: RegExp) => {
      assert.equal(r.status, 303);
      assert.match(
        decodeURIComponent(
          (r.headers.get("location") ?? "").replaceAll("+", " "),
        ),
        re,
      );
    };
    await done(
      await post({
        action: "save",
        id: "d1",
        name: "Work phone",
        quiet: "on",
        quiet_was: "on",
        start: "21:00",
        end: "06:30",
        zone: "Europe/Berlin",
      }),
      /done=Saved Work phone/,
    );
    await done(
      await post({
        action: "save",
        id: "d1",
        name: "Work phone",
        quiet: "on",
        quiet_was: "on",
        start: "9pm",
        end: "06:30",
        zone: "Europe/Berlin",
      }),
      /failed=That didn't work: quiet_hours.start must be a time/,
    );
    await done(
      await post({ action: "test", id: "d1", name: "Pixel 8" }),
      /done=Sent a test to Pixel 8/,
    );
    await done(
      await post({ action: "remove", id: "d1", name: "Pixel 8" }),
      /done=Removed Pixel 8/,
    );
    await done(
      await post({
        action: "unmute",
        kind: "subject",
        target: "7|PullRequest|3",
        name: "“Add a cache”",
      }),
      /done=Unmuted “Add a cache”/,
    );
    // Push is off here: subscribing is refused in words.
    await done(
      await post({ action: "subscribe", subscription: "{}" }),
      /failed=That didn't work: push notifications aren't set up/,
    );
  });

  void test("a repository's General settings read and change its Repo object: about, visibility, delete", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    // A new name takes the page with it; a refused one comes back as typed, with why.
    assert.match(
      await get("/ada/notes/settings"),
      /id="repo-name"[^>]*value="notes"/,
    );
    const rename = (name: string) =>
      post("/ada/notes/settings", { action: "rename", name });
    assert.match(
      where(await rename("field-notes")),
      /^\/ada\/field-notes\/settings\?done=ada\/notes is now ada\/field-notes\. The old name leads here\./,
    );
    assert.equal(where(await rename("notes")), "/ada/notes/settings");
    const taken = await (await rename("old-notes")).text();
    assert.match(
      taken,
      /ada already has a repository named old-notes, or had one deleted/,
    );
    assert.match(taken, /id="repo-name"[^>]*value="old-notes"/);
    assert.match(await (await rename("my notes")).text(), /letters, digits/);
    assert.match(
      await (await rename("notes.wiki")).text(),
      /can.{1,6}t end in \.git or \.wiki/,
    );
    // atlas is the acceptance org's: editable, never deleted or made public here.
    const atlas = await get("/acceptance/atlas/settings");
    assert.match(atlas, /value="A CSV toolkit written by agents\."/);
    assert.match(atlas, /<option value="main"/);
    assert.match(atlas, /Acceptance repositories can.{1,6}t be deleted/);
    assert.doesNotMatch(atlas, /Change visibility/);
    assert.match(
      where(
        await post("/acceptance/atlas/settings", {
          action: "about",
          description: "CSV, by agents.",
          default_branch: "main",
        }),
      ),
      /done=Saved\./,
    );
    // A form without a field it sets changes nothing: read as empty, it would clear it.
    assert.match(
      where(await post("/acceptance/atlas/settings", { action: "about" })),
      /failed=That form had no description or default branch, so nothing changed\./,
    );
    // Pull requests: how they merge, as atlas's settings say; at least one way stays allowed.
    assert.match(atlas, /<h2 id="pulls-h"[^>]*>Pull requests<\/h2>/);
    assert.match(atlas, /name="squash" checked/);
    // What each box showed goes with the form (BoxWas.astro).
    const boxes = Object.fromEntries(
      [...atlas.matchAll(/name="(\w+_was)" value="(on|off)"/g)].map((m) => [
        m[1] ?? "",
        m[2] ?? "",
      ]),
    );
    assert.equal(boxes.squash_was, "on");
    assert.equal(boxes.auto_merge_was, "off");
    assert.doesNotMatch(atlas, /name="auto_merge" checked/);
    assert.match(
      where(
        await post("/acceptance/atlas/settings", {
          action: "merging",
          squash: "on",
          auto_merge: "on",
          ...boxes,
        }),
      ),
      /done=Saved\./,
    );
    // A form that came without its boxes doesn't read as every one of them off.
    assert.match(
      where(
        await post("/acceptance/atlas/settings", {
          action: "merging",
          squash: "on",
        }),
      ),
      /failed=That form had no merge commit box/,
    );
    assert.match(
      where(await post("/acceptance/atlas/settings", { action: "wiki" })),
      /failed=That form had no wiki box, so nothing changed\./,
    );
    assert.match(
      where(
        await post("/acceptance/atlas/settings", {
          action: "merging",
          auto_merge: "on",
          ...boxes,
        }),
      ),
      /failed=Pull requests need at least one way to merge: nothing was changed\./,
    );
    // A branch atlas doesn't have is refused before the edit.
    assert.match(
      where(
        await post("/acceptance/atlas/settings", {
          action: "about",
          description: "",
          default_branch: "nope",
        }),
      ),
      /failed=nope isn't a branch of acceptance\/atlas: push it first\./,
    );
    // Its protected branches, from the Repo object's view: main, the default.
    const branches = await get("/acceptance/atlas/settings/branches");
    assert.match(branches, /1 rule/);
    assert.match(branches, />main<\/a><span[^>]*> default<\/span>/);
    // ada's own notes: visibility and delete, behind their confirmations.
    const notes = await get("/ada/notes/settings");
    assert.match(notes, /Change visibility/);
    assert.match(
      notes,
      /For 90 days it can be restored, its name stays taken and it still counts toward storage; after that it.{1,6}s gone for good, or sooner from there\./,
    );
    assert.match(
      where(await post("/ada/notes/settings", { action: "visibility" })),
      /done=ada\/notes is now public\./,
    );
    assert.match(
      where(
        await post("/ada/notes/settings", {
          action: "delete",
          verify: "ada/note",
        }),
      ),
      /confirm=delete&failed=Type ada\/notes exactly/,
    );
    assert.match(
      where(
        await post("/ada/notes/settings", {
          action: "delete",
          verify: "ada/notes",
        }),
      ),
      /^\/repos\?done=ada\/notes is deleted\. For 90 days it can be restored from Settings › Repositories, its name stays taken, and it counts toward storage until it's gone for good\./,
    );
  });

  void test("deleted repositories are listed to their owner and restored on the Repo object", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    // ada's own: old-notes, with Restore… behind its confirmation.
    const mine = await get("/settings/repositories");
    assert.match(mine, /ada\/old-notes/);
    assert.match(mine, /Restorable until<\/dt><dd[^>]*><time/);
    assert.doesNotMatch(mine, /acceptance\/retired/);
    assert.match(
      await get("/settings/repositories?confirm=restore&id=11"),
      /Restore ada\/old-notes\?/,
    );
    const back = await post("/settings/repositories", {
      action: "restore",
      id: "11",
    });
    assert.equal(where(back), "/settings/repositories?restored=ada/old-notes");
    // The flash links to the repository.
    assert.match(
      await get("/settings/repositories?restored=ada/old-notes"),
      /<a href="\/ada\/old-notes">ada\/old-notes<\/a> is back as it was/,
    );
    // The org's, for its owners; a delete still settling says so, as attention: it's expected.
    const org = await get("/orgs/acceptance/settings/repositories");
    assert.match(org, /acceptance\/retired/);
    const settling = where(
      await post("/orgs/acceptance/settings/repositories", {
        action: "restore",
        id: "12",
      }),
    );
    assert.match(settling, /settling=1/);
    assert.match(
      await get(settling.replace(/^https?:\/\/[^/]+/, "")),
      /flash-attention[\s\S]*It.s still being deleted\. Try again in a minute\./,
    );
    assert.match(
      await get("/orgs/acceptance/settings"),
      /href="\/orgs\/acceptance\/settings\/repositories"/,
    );
    // Delete for good: offered beside Restore…, behind a confirmation that asks for the name typed.
    assert.match(mine, /Delete for good…/);
    const asking = await get("/settings/repositories?confirm=purge&id=11");
    assert.match(asking, /Delete ada\/old-notes for good\?/);
    assert.match(asking, /Its storage stops counting/);
    assert.match(
      asking,
      /To confirm, type <strong class="mono"[^>]*>ada\/old-notes<\/strong>/,
    );
    const purge = (verify: string) =>
      post("/settings/repositories", {
        action: "purge",
        id: "11",
        name: "old-notes",
        verify,
      });
    const typo = where(await purge("ada/old-note"));
    assert.equal(
      typo,
      "/settings/repositories?confirm=purge&id=11&typed=ada/old-note#purge",
    );
    assert.match(
      await get(
        "/settings/repositories?confirm=purge&id=11&typed=ada%2Fold-note",
      ),
      /value="ada\/old-note" aria-invalid="true" aria-describedby="purge-wrong"[\s\S]*id="purge-wrong"[^>]*>That isn.t its name\./,
    );
    const gone = await purge("ada/old-notes");
    assert.equal(where(gone), "/settings/repositories?purged=ada/old-notes");
    // It says so, and leaves it out, though the directory lists it until its delete settles.
    const after = await (
      await fetch(`${base}/settings/repositories?purged=ada%2Fold-notes`, {
        headers: {
          cookie: `githost_session=${SESSION}; ${(gone.headers.get("set-cookie") ?? "").split(";")[0] ?? ""}`,
        },
      })
    ).text();
    assert.match(
      after,
      /Deleted for good\.[\s\S]*ada\/old-notes is gone\. Its storage no longer counts/,
    );
    assert.doesNotMatch(after, /confirm=purge&(amp;|#38;)?id=11/);
    // A link anyone could write hides nothing.
    const link = await get("/settings/repositories?purged=ada%2Fold-notes");
    assert.doesNotMatch(link, /Deleted for good\./);
    assert.match(link, /confirm=purge&(amp;|#38;)?id=11/);
    // An organization's administrator who isn't its owner is told who may.
    assert.match(
      where(
        await post("/orgs/acceptance/settings/repositories", {
          action: "purge",
          id: "12",
          name: "retired",
          verify: "acceptance/retired",
        }),
      ),
      /failed=Only acceptance's owners can delete its repositories for good\./,
    );
  });

  void test("an org's issue types are listed to its owners, and each form is one Tenant write", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: Record<string, string>) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    const page = await get("/orgs/acceptance/settings/issue-types");
    assert.match(page, /<h1 class="it-h"[^>]*>Issue types<\/h1>/);
    assert.match(page, /Task[\s\S]*A specific piece of work/);
    assert.match(page, /Bug<\/span>\s*<span[^>]*>Disabled<\/span>/);
    // Each row's buttons name their type to a screen reader.
    assert.match(page, />Enable<span class="sr-only"[^>]*> Bug<\/span>/);
    assert.match(page, /Add type/);
    assert.match(
      await get("/orgs/acceptance/settings"),
      /href="\/orgs\/acceptance\/settings\/issue-types"/,
    );
    const made = where(
      await post("/orgs/acceptance/settings/issue-types", {
        action: "create",
        name: "Feature",
        description: "",
        color: "blue",
      }),
    );
    assert.match(made, /done=Feature added\./);
    const refused = where(
      await post("/orgs/acceptance/settings/issue-types", {
        action: "create",
        name: "Task",
        color: "",
      }),
    );
    assert.match(refused, /failed=an issue type named Task exists/);
    assert.match(
      where(
        await post("/orgs/acceptance/settings/issue-types", {
          action: "enable",
          id: "2",
          name: "Bug",
          description: "",
          color: "red",
        }),
      ),
      /done=Bug enabled\./,
    );
    assert.match(
      where(
        await post("/orgs/acceptance/settings/issue-types", {
          action: "delete",
          id: "1",
          name: "Task",
        }),
      ),
      /done=Task deleted\./,
    );
  });

  void test("a branch rule reads and writes the Repo object's protection, keeping the rest of the rule", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (path: string, form: [string, string][]) =>
      fetch(`${base}${path}`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    const main = await get("/acceptance/atlas/settings/branches/main");
    // Its own rule: test required, from githost's runner; build offered as a workflow job, lint
    // (someone's report) isn't.
    assert.match(main, /What a change must meet to land/);
    assert.match(main, /name="check" value="test"/);
    assert.match(main, /<option value="runner" selected/);
    assert.match(main, /<option value="build"/);
    assert.doesNotMatch(main, /<option value="lint"/);
    // Adding build keeps the rule's reviews and bypass team (the stand-in refuses a rule that
    // loses them) and starts build as githost's.
    assert.match(
      where(
        await post("/acceptance/atlas/settings/branches/main", [
          ["check", "test"],
          ["source:test", "runner"],
          ["context", "build"],
          // As the page sends it: the up-to-date box as it was drawn, left alone.
          ["strict_was", "off"],
          ["action", "add"],
        ]),
      ),
      /done=build is required, and githost runs it/,
    );
    // A branch no rule covers: a new rule.
    const fresh = await get("/acceptance/atlas/settings/branches/release/*");
    assert.match(fresh, /Not protected yet/);
    assert.match(
      where(
        await post("/acceptance/atlas/settings/branches/release/*", [
          ["strict_was", "off"],
          ["action", "save"],
        ]),
      ),
      /done=release\/\* is protected\./,
    );
  });

  void test("a repository's Access settings read and change its owner's Tenant: grants, invitations, teams", async () => {
    const cookie = `githost_session=${SESSION}`;
    const get = async (path: string) =>
      (await fetch(`${base}${path}`, { headers: { cookie } })).text();
    const post = (form: Record<string, string>) =>
      fetch(`${base}/acceptance/atlas/settings/access`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    const page = await get("/acceptance/atlas/settings/access");
    // scout's direct grant, limited to feature branches; builder-1's and hopper's invitations;
    // the core team; the org's other team offered.
    assert.match(page, /acceptance\/scout/);
    assert.match(page, /limited to <span[^>]*>branches under feature\/</);
    // The folders and files it may change, too, and Change starts from them: saving the form sends
    // the grant whole, so a limit it didn't show would be lifted.
    assert.match(
      page,
      /, changing only <code[^>]*>docs\/<\/code>, <code[^>]*>AGENTS\.md<\/code>/,
    );
    assert.match(
      await get("/acceptance/atlas/settings/access?edit=acceptance/scout"),
      /name="paths"[^>]*>docs\/\nAGENTS\.md<\/textarea>/,
    );
    // An agent's grant capped to nothing by its owner's own role here leads with that, as
    // attention, naming the owner.
    assert.match(
      page,
      /label-attention[^>]*>no access<\/span> <a href="\/hopper"[^>]*>hopper<\/a> has none here/,
    );
    assert.doesNotMatch(page, /Limited to what/);
    // An agent scout made acts with scout's role, and says so; another is shut out, to let back in.
    assert.match(
      page,
      /Through <a href="[^"]*scout"[^>]*>acceptance\/scout<\/a>, which made it/,
    );
    assert.match(page, /aria-label="Remove acceptance\/lookout’s access"/);
    // The visible words lead the name (WCAG 2.5.3); whose is said to screen readers after them.
    assert.match(
      page,
      /Let back in…<span class="sr-only"[^>]*> acceptance\/courier<\/span>/,
    );
    const shutting = await get(
      "/acceptance/atlas/settings/access?confirm=remove&login=acceptance%2Flookout",
    );
    assert.match(shutting, /acceptance\/scout keeps its own/);
    assert.match(
      where(
        await post({
          action: "remove",
          login: "acceptance/lookout",
          maker: "acceptance/scout",
        }),
      ),
      /done=acceptance\/lookout no longer has access here\./,
    );
    assert.match(
      await get("/acceptance/atlas/settings/access?edit=acceptance%2Fcourier"),
      /Let acceptance\/courier back in<\/h2>/,
    );
    assert.doesNotMatch(page, /grace<\/a>/);
    assert.match(page, /2 waiting to accept/);
    assert.match(page, /hopper/);
    // The stand-in's invitations are dated past their expiry: said as attention, not "Expires".
    assert.match(page, /label-attention[^>]*>Expired</);
    assert.match(page, /Expired<\/dt><dd[^>]*><time/);
    assert.doesNotMatch(page, /Expires<\/dt>/);
    assert.match(page, /set-name"[^>]*>Core<\/span> <span[^>]*>team/);
    assert.match(page, /Write<\/span> · pushes to any branch/);
    assert.match(page, /<option value="reviewers"[^>]*>Reviewers/);
    assert.doesNotMatch(page, /<option value="core"/);
    // An agent is granted at once; a person is invited, with their limits.
    assert.match(
      where(
        await post({
          action: "add",
          login: "ada/builder-1",
          permission: "push",
          patterns: "",
          paths: "",
        }),
      ),
      /done=ada\/builder-1 can now reach the repository as Write\./,
    );
    assert.match(
      where(
        await post({
          action: "add",
          login: "hopper",
          permission: "push",
          patterns: "refs/heads/hopper/*",
          paths: "",
        }),
      ),
      /done=hopper is invited as Write\. They can reach the repository once they accept\. Their pushes are limited from then\./,
    );
    // An organization's own agent does here what its grant says: a role added here would do nothing.
    const own = await post({
      action: "add",
      login: "acceptance/lookout",
      permission: "push",
      patterns: "refs/heads/cloud/*",
      paths: "docs/",
    });
    assert.equal(own.status, 200);
    const refused = await own.text();
    assert.match(
      refused,
      /acceptance\/lookout is acceptance’s own agent, and its grant alone decides what it can do here\./,
    );
    assert.match(refused, /How to change its grant<\/a>/);
    assert.match(refused, /value="acceptance\/lookout"/);
    // A role sent without its limits isn't taken as having none.
    assert.match(
      where(
        await post({
          action: "change",
          login: "acceptance/scout",
          permission: "push",
        }),
      ),
      /failed=That form had no branches or folders, so nothing changed\./,
    );
    assert.match(
      where(await post({ action: "remove", login: "acceptance/scout" })),
      /done=acceptance\/scout no longer has direct access\./,
    );
    assert.match(
      where(await post({ action: "cancel-invite", id: "11", login: "hopper" })),
      /done=hopper's invitation is canceled\./,
    );
    assert.match(
      where(
        await post({
          action: "add-team",
          team: "reviewers",
          permission: "pull",
        }),
      ),
      /done=The reviewers team now has Read\./,
    );
    assert.match(
      where(await post({ action: "remove-team", team: "core" })),
      /done=The core team no longer has access\./,
    );
  });

  void test("a repository's invitation page answers the viewer's agents' invitations on its owner's Tenant", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await (
      await fetch(`${base}/acceptance/atlas/invitations`, {
        headers: { cookie },
      })
    ).text();
    // builder-1's, which ada answers; hopper's isn't hers, and org invitations aren't this page's.
    assert.match(page, /Invitation to atlas/);
    assert.match(
      page,
      /invited <strong[^>]*>builder-1<\/strong> to write to <strong[^>]*>atlas/,
    );
    assert.match(page, /You can accept for <strong[^>]*>builder-1/);
    assert.match(page, /value="accept"/);
    assert.doesNotMatch(page, /hopper/);
    assert.doesNotMatch(page, /scout/);
    const post = (action: string, id: string) =>
      fetch(`${base}/acceptance/atlas/invitations`, {
        method: "POST",
        body: new URLSearchParams({ action, id, invitee: "ada/builder-1" }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    const accepted = await post("accept", "10");
    assert.equal(accepted.status, 303);
    assert.match(
      where(accepted),
      /^\/acceptance\/atlas\?done=builder-1 is now a collaborator on atlas\./,
    );
    const declined = await post("decline", "10");
    assert.match(
      where(declined),
      /^\/notifications\?done=Declined builder-1's invitation to atlas\./,
    );
    const expired = await post("accept", "12");
    assert.match(
      where(expired),
      /withdrawn, has expired, or was already answered/,
    );
    // A repository the directory doesn't name: nothing to answer.
    const none = await fetch(`${base}/acceptance/nothing/invitations`, {
      headers: { cookie },
    });
    assert.equal(none.status, 404);
    assert.match(await none.text(), /No invitation here/);
  });

  void test("an org's invitation page answers the viewer's own agents' invitations on its Tenant", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await (
      await fetch(`${base}/orgs/acceptance/invitation`, { headers: { cookie } })
    ).text();
    // builder-1 is ada's; scout's invitation and hopper's aren't hers to answer.
    assert.match(page, /invited <strong[^>]*>builder-1<\/strong> to join/);
    assert.match(page, /grace/);
    // An agent doesn't join by invitation: its person is told so first, and offered only Decline.
    assert.match(page, /class="flash flash-attention/);
    assert.match(page, /builder-1 can't join acceptance by invitation/);
    assert.doesNotMatch(page, /value="accept"/);
    assert.doesNotMatch(page, /scout/);
    assert.doesNotMatch(page, /hopper/);
    const post = (action: string, id: string) =>
      fetch(`${base}/orgs/acceptance/invitation`, {
        method: "POST",
        body: new URLSearchParams({ action, id, invitee: "ada/builder-1" }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const where = (r: Response) =>
      decodeURIComponent(
        (r.headers.get("location") ?? "").replaceAll("+", " "),
      );
    // An invitation waiting shows on the viewer's organizations, with who sent it and a way to answer.
    const orgs = await (
      await fetch(`${base}/orgs`, { headers: { cookie } })
    ).text();
    assert.match(orgs, /grace<\/a> invited you as an owner/);
    assert.match(orgs, /href="\/orgs\/acceptance\/invitation"/);
    // Accepting her own leads to the organization's page, which says she's in.
    const joined = await fetch(`${base}/orgs/acceptance/invitation`, {
      method: "POST",
      body: new URLSearchParams({ action: "accept", id: "21", invitee: "ada" }),
      headers: {
        cookie,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    const joinedStamp = /githost_flash=([^;]*)/.exec(
      joined.headers.get("set-cookie") ?? "",
    )?.[1];
    const opened = await (
      await fetch(new URL(joined.headers.get("location") ?? "", base), {
        headers: { cookie: `${cookie}; githost_flash=${joinedStamp}` },
      })
    ).text();
    assert.ok(
      /You.{1,6}re now a member of acceptance\./.test(opened),
      "the organization's page says she joined",
    );
    const accepted = await post("accept", "8");
    assert.equal(accepted.status, 303);
    assert.match(
      where(accepted),
      /builder-1 can't join acceptance: an agent isn't invited to an organization\. An owner of acceptance who owns it adds it/,
    );
    // The stop reads as attention, not danger.
    const stop = await (
      await fetch(new URL(accepted.headers.get("location") ?? "", base), {
        headers: { cookie: `githost_session=${SESSION}` },
      })
    ).text();
    assert.match(stop, /class="flash flash-attention/);
    const declined = await post("decline", "8");
    assert.equal(declined.status, 303);
    assert.match(
      where(declined),
      /^\/notifications\?done=Declined builder-1's invitation to acceptance/,
    );
    // One the Tenant no longer has.
    const gone = await post("accept", "70");
    assert.match(
      where(gone),
      /withdrawn, has expired, or was already answered/,
    );
  });

  void test("a new secret never takes a name that's set, and a link asking for one opens its form", async () => {
    const cookie = `githost_session=${SESSION}`;
    const save = (path: string, name: string, more = {}) =>
      fetch(base + path, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          action: "save",
          sealing: "1",
          name,
          encrypted_value: "sealed",
          key_id: "1",
          visibility: "all",
          ...more,
        }),
      });
    for (const [list, form, edit] of [
      [
        "/settings/codespaces",
        "/settings/codespaces/secrets/new",
        "/settings/codespaces/secrets/NPM_TOKEN/edit",
      ],
      ...["/orgs/acceptance", "/acceptance/atlas"].flatMap((at) =>
        ["actions", "codespaces"].map((kind) => {
          const page = `${at}/settings/secrets/${kind}`;
          return [page, `${page}/new`, `${page}/NPM_TOKEN`] as const;
        }),
      ),
    ] as const) {
      const taken = await save(form, "npm_token");
      assert.equal(taken.status, 409, form);
      const html = await taken.text();
      assert.match(html, /NPM_TOKEN is already set here\./, form);
      assert.ok(html.includes(`href="${edit}?already=1"`), form);
      const free = await save(form, "OTHER_TOKEN");
      assert.equal(free.status, 303, form);
      assert.ok(
        (free.headers.get("location") ?? "").startsWith(`${list}?`),
        form,
      );
      const asked = await fetch(
        `${base}${form}?name=NPM_TOKEN&thread=acceptance/atlas%233`,
        { redirect: "manual", headers: { cookie } },
      );
      assert.equal(asked.status, 303, form);
      assert.equal(
        asked.headers.get("location"),
        `${edit}?already=1&thread=acceptance%2Fatlas%233`,
      );
    }
    // A link asking for held back, where the form doesn't offer it, still leaves a form that saves.
    const login = await save(
      "/settings/codespaces/secrets/new",
      "REMOTE_CONTROL_CREDENTIALS_JSON",
      { asks_held: "1", agents: "selected" },
    );
    assert.equal(login.status, 303);
  });

  void test("Watching lists the viewer's Inbox watches by repository, and unwatches one in its repository", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await (
      await fetch(`${base}/settings/watching`, { headers: { cookie } })
    ).text();
    // Named through the directory, linked as a folder on its branch and as the whole repository.
    assert.match(page, /acceptance\/atlas/);
    assert.match(page, />src\/</);
    assert.match(page, />Everything</);
    assert.match(page, /Last notified/);
    // A watch whose repository is gone is listed last, unlinked: its Repo can't end it, so
    // there's no Unwatch to press.
    assert.match(page, /Deleted repositories[\s\S]*Its repository was deleted/);
    assert.doesNotMatch(page, /value="w3"/);
    const gone = await fetch(`${base}/settings/watching`, {
      method: "POST",
      body: new URLSearchParams({
        action: "unwatch",
        repo: "acceptance/atlas",
        repoId: "7",
        id: "w1",
      }),
      headers: {
        cookie,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(gone.status, 303);
    assert.match(
      gone.headers.get("location") ?? "",
      /done=Unwatched\+in\+acceptance%2Fatlas/,
    );
  });

  void test("Watch and Unwatch on a page go to the repository, and back to the page", async () => {
    const cookie = `githost_session=${SESSION}`;
    const send = (action: string, glob: string) =>
      fetch(`${base}/acceptance/atlas/watch`, {
        method: "POST",
        body: new URLSearchParams({
          action,
          glob,
          ref: "refs/heads/main",
          base: "main",
          back: "/acceptance/atlas/tree/main/src",
        }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    for (const [action, glob] of [
      ["watch", "docs/"],
      // The repository's own list has src/** on main: Unwatch finds it there and deletes it.
      ["unwatch", "src/"],
    ] as const) {
      const r = await send(action, glob);
      assert.equal(r.status, 303);
      assert.equal(
        r.headers.get("location"),
        "/acceptance/atlas/tree/main/src",
      );
    }
  });

  void test("the profile reads and writes the viewer's own Account on auth", async () => {
    const cookie = `githost_session=${SESSION}`;
    const page = await (
      await fetch(`${base}/settings/profile`, { headers: { cookie } })
    ).text();
    assert.match(page, /Ada Lovelace/);
    assert.match(page, />Administrator</);
    assert.match(page, /Writes the first programs\./);
    const save = (bio: string) =>
      fetch(`${base}/settings/profile`, {
        method: "POST",
        body: new URLSearchParams({ name: "Ada", bio }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const saved = await save("Counts things.");
    assert.equal(saved.status, 303);
    assert.match(saved.headers.get("location") ?? "", /done=Your\+profile/);
    // auth's refusal of a bio past its bound comes back as the page's flash, not an error page.
    const refused = await save("x".repeat(161));
    assert.equal(refused.status, 303);
    assert.match(refused.headers.get("location") ?? "", /failed=Not\+saved/);
  });

  void test("the sign-in settings read auth: linked identities, and the instance's settings for an administrator", async () => {
    const cookie = `githost_session=${SESSION}`;
    const methods = await (
      await fetch(`${base}/settings/sign-in`, { headers: { cookie } })
    ).text();
    assert.match(methods, /ada@example\.com/);
    assert.match(methods, /Your only sign-in method/);
    // Signed in with a token, she's told why she can't make one (tests/signin: nor link a provider).
    const byToken = { cookie: `githost_session=${TOKEN_SESSION}` };
    const noForm = await (
      await fetch(`${base}/settings/tokens?new=1`, { headers: byToken })
    ).text();
    assert.doesNotMatch(noForm, /id="token-name"/);
    assert.match(noForm, /You signed in with a token/);
    const instance = await (
      await fetch(`${base}/settings/instance/sign-in?claimed=1`, {
        headers: { cookie },
      })
    ).text();
    assert.match(instance, /Instance claimed\./);
    const renamed = await fetch(`${base}/settings/instance/sign-in`, {
      method: "POST",
      body: new URLSearchParams({ action: "name", name: "Acme" }),
      headers: {
        cookie,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "manual",
    });
    assert.equal(renamed.status, 303);
    assert.match(renamed.headers.get("location") ?? "", /done=Saved/);
    // A sign-in link is shown once, in the response that makes it.
    const links = (form: Record<string, string>) =>
      fetch(`${base}/settings/instance/sign-in`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const link = await links({ action: "link", login: "grace", hours: "1" });
    assert.equal(link.status, 200);
    assert.match(link.headers.get("cache-control") ?? "", /no-store/);
    assert.match(await link.text(), /signin\/link\?code=onceonly/);
    const nobody = await links({ action: "link", login: "zed", hours: "24" });
    assert.match(nobody.headers.get("location") ?? "", /failed=.*No\+such/);
    const ended = await links({ action: "unlink", login: "grace" });
    assert.match(ended.headers.get("location") ?? "", /done=Revoked\+the/);
  });

  void test("an administrator names an owner of an organization nobody can run", async () => {
    const page = `${base}/settings/instance/organizations`;
    const cookie = `githost_session=${SESSION}`;
    const html = await (await fetch(page, { headers: { cookie } })).text();
    assert.match(html, />orchard<\/a>/);
    assert.doesNotMatch(html, />acceptance<\/a><\/p>/);
    assert.doesNotMatch(html, /Some may be missing/);
    const name = (login: string) =>
      fetch(page, {
        method: "POST",
        body: new URLSearchParams({ org: "orchard", login }),
        headers: {
          cookie,
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "manual",
      });
    const done = await name("grace");
    assert.equal(done.status, 303);
    assert.match(
      done.headers.get("location") ?? "",
      /done=grace\+is\+an\+owner\+of\+orchard/,
    );
    // Each refusal says why, with the name still typed.
    for (const [login, why] of [
      ["ines", /account is revoked/],
      ["hopper", /has an owner who can sign in/],
      ["nobody", /no person here called nobody/],
      ["acceptance", /no person here called acceptance/],
    ] as const) {
      const r = await name(login);
      assert.equal(r.status, 200, login);
      const said = await r.text();
      assert.match(said, why);
      assert.match(said, new RegExp(`value="${login}"`));
    }
    const stranger = await fetch(page, { redirect: "manual" });
    assert.notEqual(stranger.status, 200);
  });

  void test("sign-in never redirects off-site", async () => {
    const headers = {
      origin: base,
      "content-type": "application/x-www-form-urlencoded",
    };
    const res = await fetch(`${base}/signin?next=//evil.example/`, {
      method: "POST",
      body: new URLSearchParams({ name: "ada", token: TOKEN }),
      headers,
      redirect: "manual",
    });
    assert.equal(res.headers.get("location"), "/");
  });

  void test("cross-origin form posts are refused", async (t) => {
    if (await skipPending(t, "/acceptance/atlas/pull/2")) return;
    const res = await fetch(`${base}/acceptance/atlas/pull/2`, {
      method: "POST",
      body: new URLSearchParams({ action: "merge" }),
      headers: {
        origin: "http://evil.example",
        "content-type": "application/x-www-form-urlencoded",
        cookie: `githost_session=${SESSION}`,
      },
      redirect: "manual",
    });
    assert.equal(res.status, 403);
  });

  void test("review actions post, then redirect with the outcome", async (t) => {
    if (await skipPending(t, "/acceptance/atlas/pull/2")) return;
    const post = (id: number, body: Record<string, string>) =>
      fetch(`${base}/acceptance/atlas/pull/${id}`, {
        method: "POST",
        body: new URLSearchParams(body),
        headers: {
          origin: base,
          "content-type": "application/x-www-form-urlencoded",
          cookie: `githost_session=${SESSION}`,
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
    // The page after shows the outcome its redirect stamped (lib/flash.ts), and only that one.
    const stampOf = /githost_flash=([^;]*)/.exec(
      ok.headers.get("set-cookie") ?? "",
    )?.[1];
    assert.ok(stampOf !== undefined, "the redirect stamps its outcome");
    const unstamped = await fetch(`${base}${ok.headers.get("location")!}`, {
      headers: { cookie: `githost_session=${SESSION}` },
      redirect: "manual",
    });
    assert.equal(unstamped.status, 303);
    assert.equal(unstamped.headers.get("location"), "/acceptance/atlas/pull/2");
    const page = await fetch(`${base}${ok.headers.get("location")!}`, {
      headers: {
        cookie: `githost_session=${SESSION}; githost_flash=${stampOf}`,
      },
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
    // Any other island, signed out, draws nothing: sent to sign in, its fetch put the sign-in page,
    // h1 and all, inside a public repository's.
    const other = await fetch(`${base}/_server-islands/RulesHere?e=x&p=y&s=z`, {
      redirect: "manual",
    });
    assert.equal(other.status, 200);
    assert.equal(await other.text(), "");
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
      headers: { cookie: `githost_session=${SESSION}` },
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
      // A page web doesn't serve yet: its area isn't ported (src/lib/pending-pages.ts).
      if ((await pendingAt(path)) !== undefined) continue;
      const res = await fetch(base + path, {
        headers: cookiesOf(who),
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
        value: SESSION,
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
        const joining = await browser.newContext({
          colorScheme: scheme,
          viewport: { width, height: width < 600 ? 844 : 900 },
        });
        await joining.addCookies([
          {
            name: "githost_join",
            value: "pending",
            domain: new URL(base).hostname,
            path: "/",
            httpOnly: true,
          },
        ]);
        const joiningPage = await joining.newPage();
        const failures: string[] = [];
        for (const [path, heading, who] of PAGES) {
          // A page web doesn't serve yet: its area isn't ported (src/lib/pending-pages.ts).
          if ((await pendingAt(path)) !== undefined) continue;
          const page =
            who === "signed out"
              ? signedOutPage
              : who === "joining"
                ? joiningPage
                : signedInPage;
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
        await joining.close();
        assert.deepEqual(failures, [], `\n${failures.join("\n")}`);
      });
    }

  void test("keyboard: the first Tab reaches a visible skip link that moves focus to the content", async (t) => {
    if (await skipPending(t, "/acceptance/atlas")) return;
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

  void test("the activity island hydrates and polls the merged feed's tail", async (t) => {
    if (await skipPending(t, "/activity")) return;
    if (browser === undefined) return t.skip(browserError);
    const ctx = await signedIn("light");
    const page = await ctx.newPage();
    const polled = page.waitForRequest(
      (r) =>
        r.url().includes("/-/read/events?") && r.url().includes("after=c1."),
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
