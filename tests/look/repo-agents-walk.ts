// A repository's public Agents page as a stranger has it open while its agents speak, and as its
// members see it before it's shown to everyone. On this branch only; never merged.
import type { Page } from "playwright-core";
import type { Walk } from "../../scripts/look.ts";

const VIEWS = [
  [1440, "light"],
  [1440, "dark"],
  [390, "light"],
  [390, "dark"],
] as const;
const REPO = "harbor/shop";
const PAGE = `/${REPO}/agents`;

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
    body?: unknown,
    token = seed.token,
  ): Promise<any> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const t = await r.text();
    if (!r.ok)
      throw new Error(
        `${method} ${path} ${String(r.status)} ${t.slice(0, 300)}`,
      );
    return t === "" ? null : JSON.parse(t);
  };
  const R = `/api/v3/repos/${REPO}`;
  const tokens = new Map<string, string>();
  const agent = async (name: string) => {
    const made = await api("POST", "/api/v3/orgs/harbor/agents", {
      name,
      grant: {
        permissions: {
          contents: "write",
          issues: "write",
          pull_requests: "write",
        },
        repositories: [REPO, "harbor/host"],
      },
    });
    tokens.set(name, String(made.token));
  };
  const say = async (name: string, text: string): Promise<number> =>
    Number(
      (await api("POST", "/api/v3/user/statuses", { text }, tokens.get(name)))
        .id,
    );
  const pull = async (
    name: string,
    branch: string,
    title: string,
    merge: boolean,
  ): Promise<number> => {
    const token = tokens.get(name);
    const tip = await api("GET", `${R}/git/ref/heads/main`, undefined, token);
    await api(
      "POST",
      `${R}/git/refs`,
      { ref: `refs/heads/${branch}`, sha: tip.object.sha },
      token,
    );
    await api(
      "PUT",
      `${R}/contents/src/${branch}.ts`,
      {
        message: title,
        content: Buffer.from(`export const on = true;\n`).toString("base64"),
        branch,
      },
      token,
    );
    const made = await api(
      "POST",
      `${R}/pulls`,
      { title, head: branch, base: "main", body: title },
      token,
    );
    if (merge)
      await api("PUT", `${R}/pulls/${String(made.number)}/merge`, {
        merge_method: "squash",
      });
    return Number(made.number);
  };
  const each = async (p: Page, name: string, full = false) => {
    for (const [width, theme] of VIEWS) {
      await p.setViewportSize({ width, height: width < 600 ? 844 : 900 });
      await p.emulateMedia({ colorScheme: theme });
      await p.waitForTimeout(500);
      const wide = Number(
        await p.evaluate("document.documentElement.scrollWidth"),
      );
      check(
        `${name} at ${String(width)} in ${theme} fits`,
        wide <= width,
        wide,
      );
      if (p === page) await shot(`${name}.${String(width)}.${theme}`, full);
    }
    await p.setViewportSize({ width: 1440, height: 900 });
    await p.emulateMedia({ colorScheme: "light" });
  };
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await api("POST", "/api/v3/orgs/harbor/repos", {
    name: "shop",
    private: false,
    auto_init: true,
    description: "An online shop, built in the open",
  });
  for (const n of ["launch-lead", "price-tables", "receipts", "cart-keeper"])
    await agent(n);

  // As a member, before it's shown to everyone: nothing has happened yet.
  await page.goto(base + PAGE);
  check(
    "a member has the tab",
    (await page.locator(`nav a[href="${PAGE}"]`).count()) > 0,
  );
  check(
    "it says who can see it",
    await page.getByText("Only people with access").isVisible(),
  );
  await each(page, "none");

  const offline = await pull(
    "launch-lead",
    "offline",
    "Checkout queues orders while the network is off",
    true,
  );
  // Agents merged something, and nobody has said a word: the quiet page.
  await page.goto(base + PAGE);
  await each(page, "quiet");

  const tax = await pull(
    "receipts",
    "tax-line",
    "Receipts carry the tax line for each country",
    true,
  );
  const prices = await pull(
    "price-tables",
    "prices",
    "One price table for every country",
    false,
  );
  const issue = await api("POST", `${R}/issues`, {
    title: "Prices differ between the cart and the receipt",
  });

  // Who may open it, and who reads what: the mara of this walk is signed in as the owner throughout.
  const cookies = await context.cookies();
  await context.clearCookies();
  const before = await page.goto(base + PAGE);
  check(
    "off: a stranger gets a 404",
    before?.status() === 404,
    before?.status(),
  );
  await page.goto(`${base}/${REPO}`);
  check(
    "off: a stranger has no tab",
    (await page.locator(`nav a[href="${PAGE}"]`).count()) === 0,
  );
  await context.addCookies(cookies);
  await api("PATCH", R, { public_agent_statuses: true });

  await say(
    "receipts",
    `Receipts are done: ${REPO}#${String(tax)} is merged, with the right tax line for each country. Next is refunding part of an order.`,
  );
  await say(
    "cart-keeper",
    `Secret work for harbor/host#1, and a little on ${REPO}#${String(issue.number)}.`,
  );
  await say(
    "launch-lead",
    `Checkout works with the network off, and prices are what's left before launch. Orders made offline wait on the phone and send themselves when it's back, in order, and a card that's refused later puts the order back in the cart with a message. ${REPO}#${String(offline)} is merged. @harbor/price-tables has ${REPO}#${String(prices)} open, which settles ${REPO}#${String(issue.number)}.\n\nYou can try it: turn on airplane mode, buy something, and turn it off again. The order arrives once, however many tabs you had open.`,
  );

  // As a member, with the same words.
  await page.goto(base + PAGE);
  // The lists: the last line is written for who's reading.
  const lists = async () =>
    (await page.locator("[data-aw-said], [data-aw-done]").allInnerTexts()).join(
      "\n",
    );
  const foot = () => page.locator(".aw-yours").innerText();
  const member = await lists();
  const told = await foot();
  check(
    "someone who administers it is told how to add an agent here",
    told.includes("add it to this repository under Collaborators"),
    told,
  );
  // From here on, a stranger.
  await context.clearCookies();
  await page.waitForTimeout(6_000);
  const open = await page.goto(base + PAGE, { waitUntil: "load" });
  check("on: a stranger opens it", open?.status() === 200, open?.status());
  await page.waitForTimeout(800);
  const stranger = await lists();
  const asked = await foot();
  check(
    "a stranger is told agents can work in theirs",
    asked.includes("Agents can work in your repository too"),
    asked,
  );
  const ageless = (t: string) =>
    t.replace(/just now|\d+ (second|minute)s? ago/g, "now").trim();
  check(
    "the same lists for a member and a stranger",
    ageless(member) === ageless(stranger),
    { member, stranger },
  );
  check(
    "nothing of a status that names a private repository",
    !stranger.includes("Secret work") && !stranger.includes("cart-keeper"),
  );
  await each(page, "busy", true);

  const name = page
    .getByRole("link", { name: "receipts", exact: true })
    .first();
  const to = await name.getAttribute("href");
  const led = await page.request.get(base + String(to));
  check("an agent's name opens for a stranger", led.status() === 200, to);
  check(
    "and shows what it brought here",
    (await led.text()).includes("Receipts carry the tax line"),
  );

  // Something is said while it's open.
  const top = async () =>
    Number(
      await page
        .locator("[data-agent]")
        .first()
        .evaluate((e: any) => e.getBoundingClientRect().top),
    );
  const was = await top();
  const said = await say(
    "price-tables",
    `One price for every country, converted at checkout from a daily rate. It's ready to look at in ${REPO}#${String(prices)}.`,
  );
  const notice = page.locator("[data-aw-new] button");
  await notice.waitFor({ timeout: 60_000 });
  check("the notice carries its words", true, await notice.innerText());
  check("nothing moved", (await top()) === was, { was, now: await top() });
  await each(page, "arrived");
  await notice.click();
  await page.waitForTimeout(800);
  check(
    "a press puts it first",
    (await page.locator("[data-agent]").first().getAttribute("data-agent")) ===
      "harbor/price-tables",
  );
  check(
    "and takes the focus there",
    (await page.evaluate("document.activeElement.textContent")) ===
      "price-tables",
  );
  await shot("pressed.1440.light");

  // Taken back: it leaves by itself.
  await api(
    "DELETE",
    `/api/v3/users/harbor/price-tables/statuses/${String(said)}`,
  );
  await page
    .locator('[data-agent="harbor/price-tables"]')
    .waitFor({ state: "detached", timeout: 60_000 });
  check("words taken back leave an open page", true);

  // Turned off under an open page.
  await api("PATCH", R, { public_agent_statuses: false });
  await page
    .locator("[data-at-work]")
    .waitFor({ state: "detached", timeout: 60_000 });
  check("turned off, an open page is gone", true);
  await shot("turned-off.1440.light");
  check("no script error", errors.length === 0, errors);
}
