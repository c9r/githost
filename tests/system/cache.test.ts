// Strangers' repository pages on `pnpm serve:system` (edge-cache decision A): a public repository's
// page, asked for by a stranger, goes to web's cache-enabled entrypoint ("pages") once repo's
// beacon says public, and is still charged; a signed-in reader, or any cookie at all, never does;
// made private, strangers get a 404 at once. Set up as an operator and a person do: the instance
// claimed through the mock IdP, the repository made and made private by its owner.
//
// Locally Workers Caching never hits and a purge does nothing, so what's checked is the route, not
// the cache. The beacon's own answers (public with its tag, private with no-store) are
// apps/repo/test/beacon.test.ts's.
import { ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { BUDGET } from "../../apps/web/src/lib/budget.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { servePort } from "../port.ts";

const ROOT = join(import.meta.dirname, "../..");
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-cache-"));
const CODE = randomBytes(32).toString("base64url");
const OWNER = "ada";
const REPO = "kiosk";
// A repository's page that web has ported to the system: its front page, /<owner>/<repo>, is still
// on lib/pending-pages.ts's list at this tip and answers 404 to everyone until it comes off.
const PAGE = `/${OWNER}/${REPO}/blob?ref=main&path=README.md`;
let serve: ChildProcess | undefined;
let idp: { close: () => Promise<unknown> } | undefined;
let base = "";
let ada = { token: "", session: "" };

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<void> {
  await run("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: tmp,
      GIT_AUTHOR_NAME: "ada",
      GIT_AUTHOR_EMAIL: "ada@example.invalid",
      GIT_COMMITTER_NAME: "ada",
      GIT_COMMITTER_EMAIL: "ada@example.invalid",
    },
    timeout: 120_000,
  });
}

/** A page as a stranger sees it: no cookie, an address of its own (each is charged by address). */
let address = 0;
async function stranger(
  extra: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; html: string }> {
  const r = await fetch(`${base}${PAGE}`, {
    headers: {
      "cf-connecting-ip": `198.51.100.${String(++address)}`,
      ...extra,
    },
    redirect: "manual",
  });
  return { status: r.status, headers: r.headers, html: await r.text() };
}

before(async () => {
  const port = await servePort("");
  base = `http://127.0.0.1:${String(port)}`;
  const provider = await claimIdp(base, [OWNER]);
  idp = provider;
  const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      ADMIN_CLAIM: CODE,
      ...provider.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serve = child;
  let tail = "";
  createInterface({ input: child.stderr }).on("line", (l) => {
    tail = (tail + l + "\n").slice(-4000);
  });
  const ready = await new Promise<boolean>((resolve) => {
    createInterface({ input: child.stdout }).on("line", (l) => {
      if (l.includes("ready")) resolve(true);
    });
    child.on("exit", () => {
      resolve(false);
    });
  });
  ok(ready, `serve exited before ready:\n${tail}`);

  ada = await claimFirstAdminSession(base, CODE, OWNER);
  const made = await fetch(`${base}/api/v3/user/repos`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ada.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: REPO, private: false }),
  });
  strictEqual(made.status, 201, await made.text());
  const work = join(tmp, REPO);
  await git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "README.md"), "# kiosk\n\nOpen hours.\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "Kiosk opens");
  await git(
    work,
    "push",
    "-q",
    `${base}/${OWNER}/${REPO}.git`.replace(
      "://",
      `://${OWNER}:${encodeURIComponent(ada.token)}@`,
    ),
    "main",
  );
});

after(async () => {
  const child = serve;
  if (child !== undefined && child.exitCode === null) {
    const exited = new Promise((r) => child.on("exit", r));
    child.kill("SIGTERM");
    await exited;
  }
  await idp?.close();
  rmSync(tmp, { recursive: true, force: true });
});

void describe("strangers' repository pages on serve:system", () => {
  void it("forwards a stranger's page to pages: charged, three calls in the default entry, the render's own within its budget", async () => {
    const r = await stranger();
    strictEqual(r.status, 200);
    strictEqual(r.headers.get("x-githost-cache"), "pages");
    ok(r.html.includes("Open hours."), "the page has the README");
    // The default entry's calls: the page-view charge, the beacon, the forward.
    strictEqual(r.headers.get("x-githost-web-subrequests"), "3");
    const rendered = r.headers.get("x-githost-pages-subrequests");
    ok(rendered !== null, "no x-githost-pages-subrequests");
    const n = Number(rendered);
    ok(
      Number.isInteger(n) && n >= 0 && n <= BUDGET,
      `the render made ${rendered} calls, past its budget of ${String(BUDGET)}`,
    );
  });

  void it("never forwards a signed-in reader, nor anyone carrying a cookie", async () => {
    const own = await fetch(`${base}${PAGE}`, {
      headers: { cookie: `githost_session=${ada.session}` },
      redirect: "manual",
    });
    await own.text();
    strictEqual(own.status, 200);
    strictEqual(own.headers.get("x-githost-cache"), null);
    const crumbs = await stranger({ cookie: "x=1" });
    strictEqual(crumbs.status, 200);
    strictEqual(crumbs.headers.get("x-githost-cache"), null);
  });

  void it("treats a request claiming to be a cached render as any stranger's: forwarded and charged", async () => {
    // The default entry strips x-githost-cached-render, so a client can't skip its own charge.
    const r = await stranger({ "x-githost-cached-render": "1" });
    strictEqual(r.status, 200);
    strictEqual(r.headers.get("x-githost-cache"), "pages");
    strictEqual(r.headers.get("x-githost-web-subrequests"), "3");
  });

  void it("stops at once when the repository is made private: a stranger's next look is a 404", async () => {
    const made = await fetch(`${base}/${OWNER}/${REPO}/settings`, {
      method: "POST",
      headers: {
        cookie: `githost_session=${ada.session}`,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ action: "visibility" }),
      redirect: "manual",
    });
    await made.text();
    strictEqual(made.status, 303, "the owner's visibility change");
    ok(
      (made.headers.get("location") ?? "").includes("private"),
      `went to ${made.headers.get("location") ?? "nowhere"}`,
    );
    const gone = await stranger();
    strictEqual(gone.status, 404);
    strictEqual(gone.headers.get("x-githost-cache"), null);
  });
});
