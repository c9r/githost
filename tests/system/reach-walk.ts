// A walk of reach, used as a person uses it, on a githost of its own with the team seed
// (scripts/seed-team.ts): the line under comment and review boxes, the marks a sent review and reply
// carry, and who woke a session. Not a suite: it's run on GitHub's machines for its pictures, which it
// prints into the log (`SHOT <name> <base64>`), so everything in it is made up.
//
//   node tests/system/reach-walk.ts
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type Browser, chromium, type Page } from "playwright-core";
import { servePort } from "../port.ts";
import { claimIdp, signInByLink } from "../signin/claim.ts";
import { capture } from "../ui/capture.ts";

const ROOT = join(import.meta.dirname, "../..");
const WORK = mkdtempSync(join(tmpdir(), "reach-walk-"));
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, ["mara", "ines"]);
const code = randomBytes(24).toString("base64url");

let bad = 0;
const check = (what: string, ok: boolean, saw?: unknown): void => {
  if (!ok) bad++;
  console.log(
    (ok ? "ok   " : "FAIL ") +
      what +
      (saw === undefined ? "" : "  " + JSON.stringify(saw)),
  );
};
const shots: [string, Buffer][] = [];

interface Seed {
  readonly token: string;
  readonly session: string;
  readonly pulls: Readonly<Record<string, number>>;
  readonly live: readonly {
    readonly session: string;
    readonly agent: string;
    readonly state: string;
  }[];
}

const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    GITHOST_STATE_DIR: join(WORK, "state"),
    ADMIN_CLAIM: code,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const errs: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  errs.push(l);
});
const ready = await new Promise<boolean>((done) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    if (l.includes("ready")) done(true);
  });
  serve.on("exit", () => {
    done(false);
  });
});

const VIEWS = [
  ["light", 1440],
  ["light", 390],
  ["dark", 1440],
  ["dark", 390],
] as const;
/** The comment box at the foot of the conversation, and the review sheet's note. */
const COMMENT = "section.composer form";
const REVIEW = ".rf-form";

let chrome: Browser | undefined;
try {
  if (!ready)
    throw new Error("serve didn't start\n" + errs.slice(-30).join("\n"));
  execFileSync(process.execPath, ["scripts/seed-team.ts", WORK], {
    cwd: ROOT,
    env: {
      ...process.env,
      BASE,
      ADMIN_CLAIM: code,
      SEED_ADMIN: "mara",
      SEED_TAIL: "0",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const seed = JSON.parse(
    readFileSync(join(WORK, "seed.json"), "utf8"),
  ) as Seed;
  const api = async (
    method: string,
    path: string,
    body?: unknown,
    bearer = seed.token,
  ): Promise<Record<string, unknown>> => {
    const r = await fetch(BASE + path, {
      method,
      headers: {
        authorization: "Bearer " + bearer,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(
        `${method} ${path} ${String(r.status)} ${text.slice(0, 300)}`,
      );
    return (text === "" ? {} : JSON.parse(text)) as Record<string, unknown>;
  };

  // ines is in no organization: she reads harbor's one public repository, and nothing else of its.
  await api("POST", "/api/v3/admin/users", { login: "ines", name: "Ines" });
  const link = await api(
    "POST",
    "/api/admin/signin/links",
    { login: "ines" },
    seed.session,
  );
  const ines = await signInByLink(BASE, String(link.url), "ines", "ines");
  await api("POST", "/api/v3/orgs/harbor/repos", {
    name: "guide",
    auto_init: true,
  });
  const issue = await api("POST", "/api/v3/repos/harbor/guide/issues", {
    title: "Say how to moor at low tide",
  });
  // An agent that works on the public repository, and nowhere else.
  await api("POST", "/api/v3/orgs/harbor/agents", {
    name: "guide-keeper",
    grant: {
      permissions: { contents: "write", issues: "write" },
      repositories: ["harbor/guide"],
    },
  });

  chrome = await chromium.launch({ channel: "chrome" });
  const open = async (
    session: string,
    scheme: "light" | "dark" = "light",
    width = 1440,
  ): Promise<Page> => {
    const ctx = await chrome!.newContext({
      colorScheme: scheme,
      viewport: { width, height: width === 390 ? 844 : 900 },
    });
    await ctx.addCookies([
      { name: "githost_session", value: session, url: BASE },
    ]);
    const page = await ctx.newPage();
    page.setDefaultTimeout(30_000);
    page.on("pageerror", (e) => {
      check("no script error", false, e.message);
    });
    return page;
  };
  const shot = async (page: Page, name: string, at?: string): Promise<void> => {
    if (at !== undefined)
      await page
        .locator(at)
        .first()
        .evaluate((e) => {
          (
            e as unknown as { scrollIntoView(o: { block: string }): void }
          ).scrollIntoView({ block: "center" });
        });
    const wide = await page.evaluate(
      "document.documentElement.scrollWidth - document.documentElement.clientWidth",
    );
    if (Number(wide) > 0) check(`${name} fits its width`, false, wide);
    shots.push([name, await capture(page)]);
  };
  /** Types a draft in the box `form`, waits for its reads to answer, and says the lines under it. */
  const lines = async (
    page: Page,
    form: string,
    names: readonly string[],
    words = "please look at the retry path.",
  ): Promise<string[]> => {
    const asked = Promise.all(
      names.map((a) =>
        page.waitForResponse(
          (r) => {
            const u = new URL(r.url());
            return (
              u.pathname === "/-/read/reach" &&
              u.searchParams.get("agent") === a
            );
          },
          { timeout: 15_000 },
        ),
      ),
    );
    await page
      .locator(`${form} textarea`)
      .first()
      .fill(`${names.map((a) => "@" + a).join(" ")} ${words} `);
    await asked;
    await page.waitForTimeout(300);
    return (await page.locator(`${form} .reach-state`).allInnerTexts()).map(
      (s) => s.replace(/\s+/g, " ").trim(),
    );
  };

  const n = seed.pulls.agentpage;
  const pull = `${BASE}/harbor/host/pull/${String(n)}`;
  const asleep = seed.live.filter((l) => l.state === "asleep");
  const [byMention, byHand] = asleep;
  if (n === undefined || byMention === undefined || byHand === undefined)
    throw new Error("the seed has no such pull request or asleep agents");

  // ---- mara, who answers for harbor's agents, in both boxes.
  for (const [box, form] of [
    ["comment", COMMENT],
    ["review", REVIEW],
  ] as const) {
    const page = await open(seed.session);
    const says = async (
      what: string,
      names: readonly string[],
      want: number,
    ): Promise<void> => {
      await page.goto(pull);
      const got = await lines(page, form, names);
      check(
        `${box} box, ${what}: ${String(want)} line`,
        got.length === want,
        got,
      );
    };
    await says("@harbor/lead", ["harbor/lead"], 1);
    await says("@lead, with no owner", ["lead"], 1);
    await says("both names of one agent", ["lead", "harbor/lead"], 1);
    await says("an asleep agent", [byMention.agent], 1);
    await says("a name that's nobody's", ["harbor/nobody"], 0);
    await page.context().close();
    for (const [scheme, width] of VIEWS) {
      const p = await open(seed.session, scheme, width);
      await p.goto(pull);
      await lines(p, form, ["harbor/lead", byMention.agent]);
      await shot(p, `1-${box}-${scheme}-${String(width)}`, `${form} textarea`);
      await p.context().close();
    }
  }

  // ---- ines, who only reads harbor/guide.
  {
    const page = await open(ines.session);
    const here = `${BASE}/harbor/guide/issues/${String(issue.number)}`;
    const says = async (
      what: string,
      name: string,
      want: number,
    ): Promise<void> => {
      await page.goto(here);
      const got = await lines(page, COMMENT, [name]);
      check(
        `a reader, ${what}: ${String(want)} line`,
        got.length === want,
        got,
      );
    };
    await says("an agent that works there", "harbor/guide-keeper", 1);
    await shot(page, "2-reader-sees", `${COMMENT} textarea`);
    await says("one that works elsewhere", "harbor/lead", 0);
    await shot(page, "2-reader-sees-none", `${COMMENT} textarea`);
    await says("a made-up name", "harbor/nobody", 0);
    const raw = async (agent: string): Promise<string> => {
      const r = await fetch(
        `${BASE}/-/read/reach?${new URLSearchParams({ agent, repo: "harbor/guide" }).toString()}`,
        { headers: { cookie: `githost_session=${ines.session}` } },
      );
      return `${String(r.status)} ${await r.text()}`;
    };
    const [unseen, nobody] = [
      await raw("harbor/lead"),
      await raw("harbor/nobody"),
    ];
    check(
      "an agent she can't see answers as a made-up name does",
      unseen === nobody && unseen.startsWith("404"),
      [unseen, nobody],
    );
    await page.context().close();
  }

  // ---- A review that asks an asleep agent, a line comment, and a reply.
  {
    const page = await open(seed.session);
    await page.goto(pull);
    await page
      .locator(`${REVIEW} input[value="REQUEST_CHANGES"]`)
      .check({ force: true });
    await lines(
      page,
      REVIEW,
      [byMention.agent],
      "the spend row still reads $0 for an agent that never landed. Say it hasn't landed yet.",
    );
    await page.locator(".rf-send").click();
    await page.waitForLoadState("load");
    await page.goto(pull);
    const marks = await page.locator(".comment-verb").allInnerTexts();
    check(
      "the review says whom it asked",
      marks.some((t) => t.includes(`asked ${byMention.agent} to look now`)),
      marks,
    );

    await page.goto(`${pull}/files`);
    await page.locator('a[aria-label^="Comment on new line"]').nth(2).click();
    await page.waitForSelector(".line-form textarea");
    const onLine = await lines(
      page,
      ".line-form",
      ["harbor/lead"],
      "is this row worth its own query?",
    );
    check("a line comment's box: 1 line", onLine.length === 1, onLine);
    await shot(page, "3-line-form", ".line-form textarea");
    await page.getByRole("button", { name: "Add single comment" }).click();
    await page.waitForSelector(".thread-reply");
    await page.goto(`${pull}/files`);
    await page.locator(".thread-reply summary").first().click();
    const inReply = await lines(
      page,
      ".thread-reply",
      ["harbor/lead"],
      "and the same for the total below it.",
    );
    check("a reply's box: 1 line", inReply.length === 1, inReply);
    await page.locator(".thread-reply button[type=submit]").first().click();
    await page.waitForLoadState("load");
    await page.goto(`${pull}/files`);
    const asked = await page.locator(".tc-asked").allInnerTexts();
    check(
      "the reply says whom it asked",
      asked.some((t) => t.includes("asked harbor/lead to look now")),
      asked,
    );
    await page.context().close();
  }

  // ---- Who woke a session: by the review above, and by hand.
  const sessionOf = (l: { agent: string; session: string }): string =>
    `${BASE}/agents/${l.agent}/sessions/${l.session}`;
  {
    const page = await open(seed.session);
    await page.goto(sessionOf(byHand));
    await page.getByRole("button", { name: "Wake", exact: true }).click();
    await page.waitForLoadState("load");
    for (const [how, l] of [
      ["by hand", byHand],
      ["by the review", byMention],
    ] as const) {
      let facts = "";
      for (let i = 0; i < 15 && !facts.includes("Woken by"); i++) {
        await page.goto(sessionOf(l));
        facts = (await page.locator(".ss-facts").first().innerText()).replace(
          /\s+/g,
          " ",
        );
        if (!facts.includes("Woken by")) await page.waitForTimeout(1000);
      }
      check(
        `a session woken ${how} says by whom`,
        facts.includes("Woken by mara"),
        facts,
      );
    }
    await page.context().close();
  }

  for (const [scheme, width] of VIEWS) {
    const v = `${scheme}-${String(width)}`;
    const page = await open(seed.session, scheme, width);
    await page.goto(pull);
    await shot(page, `4-review-mark-${v}`, ".comment-reached");
    await page.goto(`${pull}/files`);
    await shot(page, `5-thread-${v}`, ".tc-asked");
    await page.goto(sessionOf(byHand));
    await shot(page, `6-session-${v}`);
    await page.context().close();
  }
} catch (e) {
  bad++;
  console.log("STOPPED " + String((e as Error).stack).slice(0, 1200));
  for (const c of chrome?.contexts() ?? [])
    for (const p of c.pages()) {
      const text = await p
        .locator("main")
        .innerText({ timeout: 3000 })
        .catch(() => "");
      console.log(
        `STOPPED at ${p.url()} ${text.slice(0, 900).replace(/\n+/g, " | ")}`,
      );
      await capture(p).then(
        (b) => shots.push(["stopped", b]),
        () => undefined,
      );
    }
} finally {
  await chrome?.close().catch(() => undefined);
  serve.kill("SIGTERM");
  await idp.close().catch(() => undefined);
}
for (const [name, png] of shots) {
  const b = png.toString("base64");
  for (let i = 0; i < b.length; i += 4000)
    console.log(`SHOT ${name} ${b.slice(i, i + 4000)}`);
}
console.log(bad === 0 ? "walk passed" : `walk: ${String(bad)} failed`);
process.exitCode = bad === 0 ? 0 : 1;
setTimeout(() => process.exit(), 8000).unref();
