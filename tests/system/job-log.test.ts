// A running job's log on `pnpm serve:system`, as someone watching its page has it: a private
// repository, the real runner, and nothing but the session cookie. New output comes to the page's
// live read while the job runs, and the log ends whole. In a browser ($PROGRAM_BROWSER; skipped
// without one), the open page shows it without a reload.
import { match, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const BROWSER = process.env.PROGRAM_BROWSER ?? "";
const CODE = randomBytes(32).toString("base64url");
const WORKFLOW = `name: CI
on: push
jobs:
  soak:
    runs-on: ubuntu-latest
    steps:
      - name: Say hello
        run: echo hello
      - name: Tick
        run: |
          for i in $(seq 1 20); do echo "tick $i"; sleep 1; done
          echo "all ticked"
`;
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-log-"));
const run = promisify(execFile);
let serve: ChildProcess | undefined;
let closeIdp: (() => Promise<unknown>) | undefined;
let base = "";
let ada = { token: "", session: "" };

const field = (v: unknown, k: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;
const list = (v: unknown, k: string): readonly unknown[] => {
  const l = field(v, k);
  return Array.isArray(l) ? l : [];
};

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

async function api(path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${base}/api/v3${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${ada.token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  ok(res.ok, `${path}: ${String(res.status)} ${text}`);
  return JSON.parse(text);
}

async function until<T>(
  what: string,
  seconds: number,
  read: () => Promise<T | undefined>,
): Promise<T> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const found = await read();
    if (found !== undefined) return found;
    ok(Date.now() < end, `no ${what} in ${String(seconds)} s`);
    await sleep(500);
  }
}

before(async () => {
  const port = await servePort("");
  base = `http://127.0.0.1:${String(port)}`;
  const idp = await claimIdp(base, ["ada"]);
  closeIdp = idp.close;
  const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      ADMIN_CLAIM: CODE,
      GITHOST_RUNNER_ALLOW_UNISOLATED: "1",
      ...idp.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serve = child;
  let tail = "";
  const up = await new Promise<boolean>((resolve) => {
    const seen = (l: string) => {
      tail = (tail + l + "\n").slice(-4000);
      if (l.includes("runner listening on")) resolve(true);
    };
    createInterface({ input: child.stdout }).on("line", seen);
    createInterface({ input: child.stderr }).on("line", seen);
    child.on("exit", () => {
      resolve(false);
    });
  });
  ok(up, `serve exited before its runner listened:\n${tail}`);
  ada = await claimFirstAdminSession(base, CODE, "ada");
});

after(async () => {
  const child = serve;
  if (child !== undefined && child.exitCode === null) {
    const exited = new Promise((r) => child.on("exit", r));
    child.kill("SIGTERM");
    await exited;
  }
  await closeIdp?.();
  rmSync(tmp, { recursive: true, force: true });
});

void describe("a running job's log on serve:system", () => {
  void it("grows on the page of a private repository's job, read with the session alone", async (t) => {
    const made = await api("/user/repos", { name: "soak", private: true });
    const url = String(field(made, "clone_url")).replace(
      "://",
      `://ada:${encodeURIComponent(ada.token)}@`,
    );
    const work = join(tmp, "soak");
    mkdirSync(join(work, ".github/workflows"), { recursive: true });
    await git(work, "init", "-q", "-b", "main");
    writeFileSync(join(work, ".github/workflows/ci.yml"), WORKFLOW);
    await git(work, "add", ".");
    await git(work, "commit", "-qm", "Soak");
    await git(work, "push", "-q", url, "main");

    const repo = "/repos/ada/soak/actions";
    const job = await until("running job", 60, async () => {
      for (const r of list(await api(`${repo}/runs`), "workflow_runs"))
        for (const j of list(
          await api(`${repo}/runs/${String(field(r, "id"))}/jobs`),
          "jobs",
        ))
          if (field(j, "status") === "in_progress")
            return String(field(j, "id"));
      return undefined;
    });
    const path = `/ada/soak/actions/jobs/${job}`;
    const cookie = `githost_session=${ada.session}`;

    const watched = async (): Promise<string> => {
      if (BROWSER === "") {
        t.diagnostic("$PROGRAM_BROWSER isn't set: no browser watched the page");
        return "";
      }
      const chrome = await chromium.connectOverCDP(BROWSER);
      try {
        const context = await chrome.newContext();
        await context.addCookies([
          { name: "githost_session", value: ada.session, url: base },
        ]);
        const page = await context.newPage();
        await page.goto(base + path, { waitUntil: "load" });
        const bar = page.locator(".job-log-bar");
        await page.getByText("Live: new output appears").waitFor();
        // Lines that weren't there when the page loaded, with no reload.
        const at = await page.locator(".job-log tr[id^=L]").count();
        await page.waitForFunction(
          `document.querySelectorAll(".job-log tr[id^=L]").length > ${String(at)}`,
          undefined,
          { timeout: 30_000 },
        );
        await page.getByText("The job finished").waitFor({ timeout: 60_000 });
        // A step closes when it succeeds: its lines are there, folded.
        match(
          (await page.locator(".job-log").textContent()) ?? "",
          /tick 1[\s\S]*tick 20[\s\S]*all ticked/,
        );
        return (await bar.textContent()) ?? "";
      } finally {
        await chrome.close();
      }
    };

    const read = async () => {
      let after = 0;
      let text = "";
      const ticks: { status: unknown; text: string }[] = [];
      const progress = await until("end of the log", 90, async () => {
        const res = await fetch(`${base}${path}/live?after=${String(after)}`, {
          headers: { cookie },
        });
        strictEqual(res.status, 200);
        const tick: unknown = await res.json();
        after = Number(field(tick, "next"));
        const more = String(field(tick, "text"));
        text += more;
        ticks.push({ status: field(field(tick, "job"), "status"), text: more });
        const p = field(tick, "progress");
        return p === "live" ? undefined : p;
      });
      return { progress, text, ticks };
    };

    const [got, note] = await Promise.all([read(), watched()]);
    strictEqual(got.progress, "whole");
    match(got.text, /hello[\s\S]*tick 1\n[\s\S]*tick 20\n[\s\S]*all ticked/);
    const running = got.ticks.filter(
      (x) => x.status === "in_progress" && x.text !== "",
    );
    ok(
      running.length > 1,
      `output came in ${String(running.length)} reads while the job ran`,
    );
    if (BROWSER !== "") match(note, /The job finished: .*Its log is complete/);

    // Nobody else reads it: not a stranger, and not the API with a page's cookie.
    strictEqual((await fetch(`${base}${path}/live`)).status, 404);
    strictEqual(
      (
        await fetch(`${base}/api/v3${repo}/jobs/${job}/logs/live`, {
          headers: { cookie },
        })
      ).status,
      404,
    );
  });
});
