// An administrator chooses who reads what agents say about a repository (Settings, General), and a
// stranger's issue page follows. On this branch only; never merged.
import type { Walk } from "../../scripts/look.ts";

const VIEWS = [
  [1440, "light"],
  [1440, "dark"],
  [390, "light"],
  [390, "dark"],
] as const;

export default async function walk({
  page,
  context,
  base,
  seed,
  shot,
  check,
}: Walk): Promise<void> {
  const api = async (
    method: string,
    path: string,
    body: unknown,
    token = seed.token,
  ): Promise<any> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const t = await r.text();
    if (!r.ok)
      throw new Error(
        `${method} ${path} ${String(r.status)} ${t.slice(0, 300)}`,
      );
    return t === "" ? null : JSON.parse(t);
  };
  const each = async (name: string, path: string, at: string) => {
    for (const [width, theme] of VIEWS) {
      await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(base + path, { waitUntil: "load" });
      await page.locator(at).scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);
      const wide = Number(
        await page.evaluate("document.documentElement.scrollWidth"),
      );
      check(
        `${name} at ${String(width)} in ${theme} fits`,
        wide <= width,
        wide,
      );
      await shot(`${name}.${String(width)}.${theme}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  await api("POST", "/api/v3/orgs/harbor/repos", {
    name: "shop",
    private: false,
    auto_init: true,
    description: "An online shop, built in the open.",
  });
  const made = await api("POST", "/api/v3/orgs/harbor/agents", {
    name: "receipts",
    grant: {
      permissions: {
        contents: "write",
        issues: "write",
        pull_requests: "write",
      },
      repositories: ["harbor/shop"],
    },
  });
  const issue = await api("POST", "/api/v3/repos/harbor/shop/issues", {
    title: "Receipts leave out the tax line",
  });
  const WORDS = "Adding the tax line for each country to receipts";
  const said = await api(
    "POST",
    "/api/v3/user/statuses",
    { text: `${WORDS}, for harbor/shop#${String(issue.number)}.` },
    String(made.token),
  );
  check("the agent is told who reads it", true, said.readers);

  const settings = "/harbor/shop/settings";
  // Signed out: a context of its own, with no cookie.
  const stranger = await context.browser()!.newContext();
  const out = await stranger.newPage();
  const strangerSees = async (): Promise<boolean> => {
    await out.waitForTimeout(6_000);
    const r = await out.goto(
      `${base}/harbor/shop/issues/${String(issue.number)}`,
      { waitUntil: "load" },
    );
    check("a stranger opens the issue", r?.status() === 200, r?.status());
    return (await out.content()).includes(WORDS);
  };

  await each("private", "/harbor/host/settings", "#agents");
  check(
    "a private repository offers no way to show it",
    (await page.goto(`${base}/harbor/host/settings`)) !== null &&
      (await page.getByRole("link", { name: "Show to everyone…" }).count()) ===
        0,
  );
  await each("off", settings, "#agents");
  check("off: a stranger doesn't see it", !(await strangerSees()));
  await page.goto(base + settings);
  await page.getByRole("link", { name: "Show to everyone…" }).click();
  await page.getByRole("button", { name: "Show to everyone" }).waitFor();
  await each("asking", `${settings}?confirm=statuses`, "#statuses");
  await page.goto(`${base}${settings}?confirm=statuses`);
  await page.getByRole("link", { name: "Cancel" }).click();
  check(
    "Cancel asks no more",
    (await page.getByRole("button", { name: "Show to everyone" }).count()) ===
      0,
  );
  await page.goto(`${base}${settings}?confirm=statuses`);
  await page.getByRole("button", { name: "Show to everyone" }).click();
  await page.getByRole("button", { name: "Stop showing" }).waitFor();
  await shot("just-on.1440.light");
  check("on: a stranger sees it", await strangerSees());
  await each("on", settings, "#agents");
  await page.goto(base + settings);
  await page.getByRole("button", { name: "Stop showing" }).click();
  await page.getByRole("link", { name: "Show to everyone…" }).waitFor();
  await shot("just-off.1440.light");
  check("off again: a stranger doesn't see it", !(await strangerSees()));
  await stranger.close();
}
