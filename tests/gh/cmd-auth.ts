// tests/gh: gh auth login, by the device flow, as a person signs gh in to a host. gh asks for a code
// (POST /login/device/code), prints it, and polls; the person types it on /login/device, reads who
// asked, and approves; gh's next poll takes a token, which it stores and then uses as that person.
// The page is driven as a browser would: form POSTs with the person's session cookie and the
// host's own Origin (Astro's origin check). A wrong code, and a denial, are held to as well.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { GhCtx } from "./types.ts";

/** How long gh may take to print its code, and to finish once approved: it polls every 5 s. */
const WAIT_MS = 60_000;

/** A running `gh auth login`: its code once printed, and how it ended. */
interface Login {
  readonly code: Promise<string>;
  readonly done: Promise<{ code: number | null; stderr: string }>;
  readonly child: ChildProcess;
}

export default async function auth(t: GhCtx) {
  const { BASE, tmp, owner, ownerSession, check, eq } = t;
  const expect: GhCtx["expect"] = t.expect; // an assertion function must be called through an annotated name
  if (ownerSession === null) {
    console.log("INFO group auth: skipped (no OWNER_SESSION to approve with)");
    return;
  }
  let n = 0;
  /** gh's environment in a HOME of its own: no token, so it signs in. */
  const homeEnv = (): Record<string, string> => {
    const home = join(tmp, `home-auth-${String(++n)}`);
    mkdirSync(join(home, ".config/gh"), { recursive: true });
    const env = t.ghEnv(home);
    delete env["GH_TOKEN"];
    delete env["GH_ENTERPRISE_TOKEN"];
    delete env["GH_DEBUG"];
    return env;
  };
  const login = (env: Record<string, string>): Login => {
    const child = spawn(
      t.GH,
      [
        "auth",
        "login",
        "--hostname",
        "github.localhost",
        "--web",
        "--git-protocol",
        "https",
        "--skip-ssh-key",
        "--insecure-storage",
      ],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    let found: (code: string) => void = () => undefined;
    const code = new Promise<string>((resolve, reject) => {
      found = resolve;
      setTimeout(
        () => reject(new Error(`gh printed no code: ${stderr}`)),
        WAIT_MS,
      ).unref();
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      const m = /one-time code: ([A-Z]{4}-[A-Z]{4})/.exec(stderr);
      if (m?.[1] !== undefined) found(m[1]);
    });
    child.stdout.resume();
    const done = new Promise<{ code: number | null; stderr: string }>(
      (resolve) => {
        const timer = setTimeout(() => child.kill(), WAIT_MS);
        child.on("close", (exit) => {
          clearTimeout(timer);
          resolve({ code: exit, stderr });
        });
      },
    );
    return { code, done, child };
  };
  /** A POST of /login/device's form, as the person's browser sends it: the page's HTML. */
  const page = async (
    fields: Record<string, string>,
  ): Promise<{ status: number; html: string }> => {
    const res = await fetch(BASE + "/login/device", {
      method: "POST",
      redirect: "manual",
      headers: {
        Cookie: `githost_session=${ownerSession}`,
        Origin: BASE,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    });
    return { status: res.status, html: await res.text() };
  };
  /** gh with `env`'s stored login: its exit and output. */
  const ghWith = (env: Record<string, string>, args: string[]) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(t.GH, args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (c: string) => (out += c));
      child.stderr.on("data", (c: string) => (out += c));
      child.on("close", (code) => resolve({ code, out }));
    });

  await check(
    "a wrong code on /login/device says only that there's no such code",
    async () => {
      const r = await page({ code: "BBBB-BBBB", action: "look" });
      eq(r.status, 404, "status");
      expect(r.html.includes("No such code"), "says no such code");
    },
  );

  await check(
    "gh auth login signs in by the device flow once the person approves",
    async () => {
      const env = homeEnv();
      const run = login(env);
      const code = await run.code;
      const looked = await page({ code, action: "look" });
      eq(looked.status, 200, "look");
      for (const words of [
        "says it's GitHub CLI",
        "for 90 days",
        "Deny",
        "Approve",
      ])
        expect(looked.html.includes(words), `the page says ${words}`);
      const approved = await page({
        code,
        action: "approve",
        repositories: "all",
      });
      eq(approved.status, 200, "approve");
      expect(approved.html.includes("Device approved"), "approved");
      const ended = await run.done;
      eq(ended.code, 0, `gh auth login's exit (${ended.stderr.slice(-2000)})`);
      const who = await ghWith(env, ["api", "user", "--jq", ".login"]);
      eq(who.code, 0, `gh api user (${who.out})`);
      eq(who.out.trim(), owner.login, "signed in as");
      const status = await ghWith(env, [
        "auth",
        "status",
        "--hostname",
        "github.localhost",
      ]);
      eq(status.code, 0, `gh auth status (${status.out})`);
      expect(
        !status.out.includes("Missing required token scopes"),
        `no missing scopes: ${status.out}`,
      );
    },
  );

  await check(
    "gh auth login fails, saying so, when the person denies the code",
    async () => {
      const run = login(homeEnv());
      const code = await run.code;
      const denied = await page({ code, action: "deny" });
      eq(denied.status, 200, "deny");
      expect(denied.html.includes("Device denied"), "denied");
      const ended = await run.done;
      expect(ended.code !== 0, "gh auth login failed");
      expect(
        /denied|access_denied/i.test(ended.stderr),
        `says denied: ${ended.stderr.slice(-1000)}`,
      );
    },
  );
}
