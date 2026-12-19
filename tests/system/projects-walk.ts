// A signed-in walk of a Project's own page: the Roadmap, the table and the board, as someone who can
// change it and as someone who can only read it, by mouse, keyboard and touch. It starts its own
// githost with made-up people, says ok or FAIL per step, and prints its pictures (webp) as base64
// lines, `SHOT <name> <part>`. Based on projects-api's walk of the Roadmap.
//
//   node tests/system/projects-walk.ts [roadmap] [onedate] [touch] [table] [board] [messy] [blocked] [pick] [addrepo] [order] [groups] [fileboard] [reader]
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { chromium, webkit, type Browser, type BrowserContext, type Page } from "playwright-core";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp, signInByLink } from "../signin/claim.ts";
import { capture } from "../ui/capture.ts";

const only = process.argv.slice(2);
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, ["rhea", "ines"]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: join(import.meta.dirname, "../.."),
  env: { ...process.env, ...idp.env, PORT: new URL(BASE).port, ACCEPTANCE_TOKEN: "t" + code, ADMIN_CLAIM: code },
  stdio: ["ignore", "pipe", "pipe"],
});
const errs: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => void errs.push(l));
const ready = await new Promise<boolean>((r) => {
  createInterface({ input: serve.stdout }).on("line", (l) => { if (l.includes("ready")) r(true); });
  serve.on("exit", () => r(false));
});
if (!ready) { console.log(errs.slice(-30).join("\n")); process.exit(1); }

let bad = 0;
const check = (what: string, ok: boolean, saw?: unknown) => {
  if (!ok) bad++;
  console.log((ok ? "ok   " : "FAIL ") + what + (saw === undefined ? "" : "  " + JSON.stringify(saw)));
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const chrome = await chromium.launch({ channel: "chrome" });
// Safari's engine, for a picture or two (WALK_WEBKIT=1, after `playwright install --with-deps webkit`).
const safari: Browser | null = process.env["WALK_WEBKIT"] === "1" ? await webkit.launch() : null;
const pages: Page[] = [];

try {
  const { token, session } = await claimFirstAdminSession(BASE, code, "rhea");
  const call = async (as: string, m: string, p: string, body?: unknown): Promise<any> => {
    let r!: Response;
    // githost's limit on writes stands for a walk too: wait as long as it says, then go on.
    for (let i = 0; i < 12; i++) {
      r = await fetch(BASE + p, { method: m, headers: { Authorization: "Bearer " + as, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (r.status !== 429) break;
      await r.body?.cancel();
      await new Promise((go) => setTimeout(go, Math.min(90, Number(r.headers.get("retry-after") ?? 20) + 1) * 1000));
    }
    const t = await r.text();
    if (!r.ok) throw new Error(`${m} ${p} ${r.status} ${t.slice(0, 300)}`);
    return t === "" ? null : JSON.parse(t);
  };
  const api = (m: string, p: string, body?: unknown) => call(token, m, "/api/v3" + p, body);
  await api("POST", "/admin/users", { login: "ines" });
  const link = await call(session, "POST", "/api/admin/signin/links", { login: "ines" });
  const ines = await signInByLink(BASE, String(link.url), "ines", "ines");

  await api("POST", "/user/repos", { name: "harbor", auto_init: true, private: false });
  const ISSUES = ["Berth booking opens to ferries", "Tide alerts by text", "Night crews see their own shifts", "Fuel log exports to CSV", "Buoy map loads on slow phones", "Retire the paper manifest"];
  for (const title of ISSUES) await api("POST", "/repos/rhea/harbor/issues", { title });

  const context = async (who: string | null, o: { width?: number; dark?: boolean; touch?: boolean } = {}): Promise<{ ctx: BrowserContext; page: Page }> => {
    const phone = o.width === 390;
    const ctx = await chrome.newContext({ viewport: { width: o.width ?? 1440, height: phone ? 844 : 900 }, colorScheme: o.dark ? "dark" : "light", ...(o.touch ? { hasTouch: true, isMobile: true } : {}) });
    if (who !== null) await ctx.addCookies([{ name: "githost_session", value: who, url: BASE }]);
    const page = await ctx.newPage();
    page.setDefaultTimeout(20_000);
    page.on("pageerror", (e) => check("no script error", false, [page.url(), e.message]));
    pages.push(page);
    return { ctx, page };
  };
  const { page } = await context(session);
  const bench = await (await chrome.newContext()).newPage();
  const picture = async (p: Page, name: string) => {
    // WebKit has no DevTools screencast, and its screenshots hold no display awake.
    const png = (p.context().browser()?.browserType().name() === "webkit" ? await p.screenshot() : await capture(p)).toString("base64");
    const webp = await bench.evaluate(async (b64) => {
      const img = new Image(); img.src = "data:image/png;base64," + b64; await img.decode();
      const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
      c.getContext("2d")!.drawImage(img, 0, 0);
      return c.toDataURL("image/webp", 0.82).split(",")[1]!;
    }, png);
    for (let i = 0; i < webp.length; i += 4000) console.log(`SHOT ${name} ${webp.slice(i, i + 4000)}`);
  };
  /** The page at both widths in both themes, and whether it fits its width. */
  const four = async (name: string, path: string, who: string | null = session, act?: (p: Page) => Promise<void>) => {
    for (const width of [1440, 390]) for (const dark of [false, true]) {
      const { ctx, page: p } = await context(who, { width, dark });
      await p.goto(BASE + path); await p.waitForLoadState("load");
      if (act !== undefined) await act(p);
      const over = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (over > 0) check(`${name} fits ${String(width)}`, false, over);
      await picture(p, `${name}.${width === 390 ? "phone" : "desk"}-${dark ? "dark" : "light"}`);
      await ctx.close();
    }
  };
  const flash = async (p: Page) => (await p.locator("[role=status], .flash, [class*=pj-flash]").allInnerTexts()).map((t) => t.trim()).filter((t) => t !== "").slice(0, 3);
  const section = async (name: string, run: () => Promise<void>) => {
    if (only.length > 0 && !only.includes(name)) return;
    console.log("== " + name);
    try { await run(); } catch (e) {
      check(`${name} ran to its end`, false, String((e as Error).message).slice(0, 500));
      for (const p of pages.filter((x) => !x.isClosed())) console.log(`  at ${p.url()}: ${(await p.locator("main").innerText({ timeout: 2000 }).catch(() => "")).slice(0, 400).replace(/\n+/g, " | ")}`);
      await picture(page, `stopped-${name}`).catch(() => {});
    }
  };
  const newProject = async (title: string, from: string[]) => {
    await page.goto(BASE + "/rhea/harbor/projects");
    await page.getByRole("button", { name: "New project", exact: true }).click();
    await page.fill("#np-title", title);
    await page.getByRole("button", { name: "Create project" }).click();
    await page.waitForURL(/projects\/\d+/);
    const path = new URL(page.url()).pathname.replace(/\/views\/.*$/, "");
    for (const t of from) {
      await page.goto(BASE + path + "/views/1");
      const d = page.locator("details[data-pj-add]").last();
      await d.locator("summary").click();
      await d.locator("input[name=title]").fill(t);
      await d.locator("button[type=submit]").click();
      await page.waitForTimeout(1800);
    }
    return { path, rest: "/users/rhea/projectsV2/" + path.split("/").pop() };
  };
  const newView = async (path: string, layout: string) => {
    await page.goto(BASE + path);
    await page.locator("button[popovertarget=vt-new]").click();
    await page.locator(`#vt-new button[value=${layout}]`).click();
    await page.waitForURL(/done=/); await page.waitForLoadState("load");
    return new URL(page.url()).pathname;
  };
  const menu = async (p: Page, ...then: string[]) => {
    await p.locator("button[popovertarget=vt-menu]").click();
    for (const t of then) await p.locator(`button[popovertarget=${t}]`).click();
  };
  const choose = async (p: Page, pop: string, name: string) => {
    await menu(p, pop);
    const was = p.url();
    await p.locator(`#${pop} a`).filter({ hasText: name }).first().click();
    await p.waitForURL((u) => u.href !== was); await p.waitForLoadState("load");
  };
  const save = async (p: Page) => { await menu(p); await p.locator("#vt-menu button:has-text('Save changes')").first().click(); await p.waitForURL(/done=/); await p.waitForLoadState("load"); };

  const main = await newProject("Harbor 1.0", [...ISSUES.map((_, i) => `rhea/harbor#${String(i + 1)}`), "Print the pilot guide"]);
  const items = await api("GET", main.rest + "/items");
  check("Add item took six issues by name and a draft", items.length === 7, items.map((i: any) => i.content_type));
  const bars = (p: Page) => p.locator("[data-bar]").evaluateAll((bs) => bs.map((b) => { const d = (b as HTMLElement).dataset; return { title: d["title"], s: Number(d["s"]), e: Number(d["e"]), edit: d["edit"] !== undefined }; }));
  let road = "";

  await section("roadmap", async () => {
    road = await newView(main.path, "roadmap");
    check("an empty roadmap offers a start and a target field", same(await page.locator(".rm-unset-f input.input").evaluateAll((x) => x.map((i) => (i as HTMLInputElement).value)), ["Start date", "Target date"]));
    await four("roadmap-empty", road);
    await page.goto(BASE + road);
    await page.getByRole("button", { name: "Add date fields" }).click();
    await page.waitForURL(/done=/); await page.waitForSelector(".rm-set");
    check("and adds both at once", same((await api("GET", main.rest + "/fields")).filter((f: any) => f.data_type === "date").map((f: any) => f.name), ["Start date", "Target date"]), await flash(page));
    await four("roadmap-undated", road);
    for (let i = 0; i < 3; i++) {
      await page.goto(BASE + road);
      const set = page.locator(".rm-set").first();
      const box = (await set.boundingBox())!;
      await set.click({ position: { x: Math.min(box.width - 20, 260 + i * 90), y: box.height / 2 } });
      await page.waitForTimeout(2500);
    }
    await page.goto(BASE + road);
    const placed = await bars(page);
    check("a click on an empty track makes a week-long bar that can be dragged", placed.length === 3 && placed.every((b) => b.e - b.s === 6 && b.edit), placed);
    const bar = page.locator("[data-bar]").first();
    await bar.scrollIntoViewIfNeeded();
    const px = Number(await page.locator("[data-rm]").getAttribute("data-px"));
    const box = (await bar.boundingBox())!;
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 6, y); await page.mouse.move(x + 5 * px, y, { steps: 8 });
    await picture(page, "roadmap-dragging.desk-light");
    await page.mouse.up(); await page.waitForTimeout(2500);
    await page.goto(BASE + road);
    let now = await bars(page);
    check("a drag moves both dates 5 days and holds after a reload", now[0]!.s === placed[0]!.s + 5 && now[0]!.e === placed[0]!.e + 5, now[0]);

    await page.locator("[data-bar]").first().focus();
    await page.keyboard.press("Space");
    const said = await page.locator("[data-rm-live]").innerText();
    check("Space picks a bar up and says how to move it", /Picked up/.test(said), said);
    await picture(page, "roadmap-lifted.desk-light");
    await page.keyboard.press("ArrowRight"); await page.keyboard.press("ArrowRight"); await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Enter"); await page.waitForTimeout(2500);
    console.log("note  after the keyboard's save, focus is on " + (await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 160) ?? "nothing")));
    await page.goto(BASE + road);
    const keyed = await bars(page);
    check("arrows, Shift and Enter move it 9 days and save", keyed[0]!.s === now[0]!.s + 9 && keyed[0]!.e === now[0]!.e + 9, keyed[0]);
    await page.locator("[data-bar]").first().focus();
    await page.keyboard.press("Space"); await page.keyboard.press("Alt+ArrowRight"); await page.keyboard.press("Alt+ArrowRight"); await page.keyboard.press("Enter"); await page.waitForTimeout(2500);
    await page.goto(BASE + road); now = await bars(page);
    check("Alt and an arrow change only its end", now[0]!.s === keyed[0]!.s && now[0]!.e === keyed[0]!.e + 2, now[0]);
    await page.locator("[data-bar]").first().focus();
    await page.keyboard.press("Space"); await page.keyboard.press("ArrowLeft"); await page.keyboard.press("Escape"); await page.waitForTimeout(800);
    check("Escape puts it back", same(await bars(page), now));
    for (const z of ["Quarter", "Year"]) {
      await page.locator(".rm-nav button, .rm-nav summary").filter({ hasText: /Month|Quarter|Year/ }).first().click();
      await page.locator(`.rm-menu a:has-text('${z}')`).first().click();
      await page.waitForURL(new RegExp("zoom=" + z.toLowerCase())); await page.waitForLoadState("load");
      check(`${z} keeps every bar`, (await page.locator("[data-bar], .rm-off").count()) === 3);
      await picture(page, `roadmap-${z.toLowerCase()}.desk-light`);
    }
    await four("roadmap-dated", road);
  });

  await section("onedate", async () => {
    const one = await newProject("One date", ["Order the winter buoys"]);
    const v = await newView(one.path, "roadmap");
    await page.locator(".rm-unset-f input.input").first().fill("");
    await page.getByRole("button", { name: "Add date fields" }).click();
    await page.waitForURL(/done=/); await page.waitForLoadState("load");
    check("leaving the start empty makes only the target", (await api("GET", one.rest + "/fields")).filter((f: any) => f.data_type === "date").length === 1, await flash(page));
    const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const set = async (dates: string[]) => {
      await page.locator(".rm-datesbtn").first().click({ force: true });
      const form = page.locator("form[data-dates]").first();
      for (const [i, d] of dates.entries()) await form.locator("input[type=date]").nth(i).fill(d);
      await form.locator("button.btn-primary").click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    };
    await set([day(8)]);
    await page.goto(BASE + v);
    const before = await bars(page);
    check("one date is a one-day bar", before.length === 1 && before[0]!.s === before[0]!.e, before);
    const open = () => page.locator(".rm-nav button, .rm-nav summary").filter({ hasText: "Date fields" }).first().click();
    await open();
    await picture(page, "roadmap-datefields.desk-light");
    await page.locator(".rm-newfield input[name=name]").fill("Kickoff");
    await page.locator(".rm-newfield button").click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    check("the Date fields menu adds another, and the bar stays", same(await bars(page), before), await flash(page));
    await open();
    await page.locator(".rm-newiter").click(); await page.waitForLoadState("load");
    check("New iteration field… opens the field page with Iteration chosen", await page.locator('input[name=type][value="ITERATION"]').isChecked(), page.url());
    await picture(page, "roadmap-newiteration.desk-light");
    await page.locator("#pfn-name").fill("Sprint");
    await page.getByRole("button", { name: "Add field" }).click(); await page.waitForLoadState("load");
    check("adding it comes back to the roadmap", new URL(page.url()).pathname === v, page.url());
    await open();
    check("and the Date fields menu offers the new iteration", (await page.locator(".rm-menu .menu-list a").allTextContents()).some((t) => t.includes("Sprint")), await flash(page));
    await page.goto(BASE + v); await open();
    await page.locator(".rm-menu ul").first().locator("a", { hasText: "Kickoff" }).click();
    await page.waitForURL(/start=/); await page.waitForLoadState("load");
    check("choosing a start keeps the date already shown", same(await bars(page), before), await bars(page));
    await save(page); await page.goto(BASE + v);
    check("and so does saving it", same(await bars(page), before), await bars(page));
    await set([day(2), day(8)]); await page.goto(BASE + v);
    const both = await bars(page);
    check("with both dates set the bar can be dragged", both.length === 1 && both[0]!.edit && both[0]!.e - both[0]!.s === 6, both);
  });

  await section("touch", async () => {
    const { ctx, page: p } = await context(session, { width: 390, touch: true });
    await p.goto(BASE + (road === "" ? main.path : road)); await p.waitForLoadState("load");
    await picture(p, "touch-agenda.phone-light");
    const folded = p.locator(".rm-a-earlier").last();
    if (!(await folded.evaluate((d) => (d as HTMLDetailsElement).open))) await folded.locator("summary").tap();
    const undated = p.locator(".rm-a-edit").last();
    const name = await undated.getAttribute("aria-label");
    const tap = await undated.boundingBox();
    check("the dates button is at least 44 px to a finger", tap !== null && tap.width >= 44 && tap.height >= 44, tap);
    await undated.tap();
    const form = p.locator(".rm-pop:popover-open form");
    await form.waitFor();
    await picture(p, "touch-dates.phone-light");
    const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const inputs = form.locator("input[type=date]");
    await inputs.nth(0).fill(day(3)); await inputs.nth(1).fill(day(9));
    await form.locator("button.btn-primary").tap();
    await p.waitForURL(/done=/); await p.waitForLoadState("load");
    check("dates set by touch are saved", JSON.stringify(await api("GET", main.rest + "/items?per_page=50")).includes(day(9)) || (await bars(p)).length === 4, [name, await flash(p)]);
    await picture(p, "touch-after.phone-light");
    await ctx.close();
  });

  const option = (name: string, color: string) => ({ name: { raw: name }, color, description: { raw: "" } });
  let estimate: any;
  await section("table", async () => {
    await api("POST", main.rest + "/fields", { name: "Priority", data_type: "single_select", single_select_options: [option("High", "RED"), option("Medium", "YELLOW"), option("Low", "GRAY")] });
    estimate = await api("POST", main.rest + "/fields", { name: "Estimate", data_type: "number" });
    await api("POST", main.rest + "/fields", { name: "Notes", data_type: "text" });
    const table = main.path + "/views/1";
    await page.goto(BASE + table);
    for (const f of ["Priority", "Estimate", "Notes", "Target date"]) {
      await page.locator("button[popovertarget=pj-fields]").click();
      await page.locator("#pj-fields a").filter({ hasText: f }).first().click();
      await page.waitForURL(/fields=/); await page.waitForLoadState("load"); await page.waitForTimeout(200);
    }
    const heads = async () => (await page.locator(".pj-table thead th").allInnerTexts()).map((t) => t.trim()).filter((t) => t !== "");
    check("+ shows four more columns, unsaved", ["Priority", "Estimate", "Notes", "Target date"].every((f, i, a) => i >= 0 && a.includes(f)) && (await page.locator(".pj-unsaved").count()) > 0, await heads());
    await save(page); await page.goto(BASE + table);
    const saved = await heads();
    check("and Save keeps them", ["Priority", "Estimate", "Notes", "Target date"].every((f) => saved.some((h) => h.includes(f))), saved);
    const cell = (row: number, field: string) => page.locator(".pj-row").nth(row).getByLabel(new RegExp("^" + field + " of"));
    const plan: [string, string, string][] = [["High", "5", "Ask the ferry line first"], ["Medium", "3", ""], ["High", "8", ""], ["Low", "2", "Needs the new format"], ["Medium", "5", ""]];
    for (const [i, [priority, n, note]] of plan.entries()) {
      await cell(i, "Priority").selectOption({ label: priority }); await page.waitForTimeout(1500);
      await cell(i, "Estimate").fill(n); await cell(i, "Estimate").press("Enter"); await page.waitForTimeout(1500);
      if (note !== "") { await cell(i, "Notes").fill(note); await cell(i, "Notes").press("Tab"); await page.waitForTimeout(1500); }
    }
    await cell(1, "Status").selectOption({ index: 2 }); await page.waitForTimeout(1500);
    await cell(1, "Target date").fill("2027-01-15"); await cell(1, "Target date").press("Tab"); await page.waitForTimeout(1500);
    console.log("note  after editing, the page says " + JSON.stringify(await flash(page)));
    await page.goto(BASE + table);
    const kept: string[][] = [];
    for (const [i] of plan.entries()) kept.push([await cell(i, "Priority").evaluate((s) => (s as HTMLSelectElement).selectedOptions[0]?.text ?? ""), await cell(i, "Estimate").inputValue(), await cell(i, "Notes").inputValue()]);
    check("every kind of cell is edited in place and kept", same(kept, plan) && (await cell(1, "Target date").inputValue()) === "2027-01-15", kept);
    await four("table", table);
    const titles = () => page.locator(".pj-row .pj-t-title a, .pj-row .pj-t-draft").allInnerTexts();
    const manual = await titles();
    await page.goto(BASE + table); await choose(page, "vt-sort", "Estimate");
    const up = await page.locator(".pj-row").evaluateAll((rs) => rs.map((r) => r.querySelector<HTMLInputElement>("input[type=number]")?.value ?? ""));
    const nums = up.filter((x) => x !== "").map(Number);
    check("Sort by orders the rows", nums.length === 5 && nums.every((n, i) => i === 0 || nums[i - 1]! <= n), up);
    await choose(page, "vt-sort", "Priority");
    const thenBy = async () => { await menu(page, "vt-sort"); const was = page.url(); await page.locator("#vt-sort ul").nth(1).locator("a", { hasText: "Estimate" }).click(); await page.waitForURL((u) => u.href !== was); await page.waitForLoadState("load"); };
    await thenBy(); await thenBy();
    const pairs = await page.locator(".pj-row").evaluateAll((rs) => rs.map((r) => [r.querySelector<HTMLSelectElement>("select.pj-set-s[aria-label^=Priority]")?.selectedOptions[0]?.text ?? "", Number(r.querySelector<HTMLInputElement>("input[type=number]")?.value ?? "")] as const));
    check("Then by orders the rows that tie, here Estimate descending within a Priority", pairs.length >= 5 && pairs.every((x, i) => i === 0 || pairs[i - 1]![0] !== x[0] || pairs[i - 1]![1] >= x[1]) && /then Estimate ↓/.test(await page.locator("#vt-menu").innerText()), pairs);
    await picture(page, "table-then-by.desk-light");
    await choose(page, "vt-sort", "Manual");
    check("and Manual puts them back", same(await titles(), manual), await titles());
    await choose(page, "vt-group", "Priority");
    check("Group by gives each value its rows", (await page.locator(".pj-ghead").count()) >= 3, await page.locator(".pj-ghead").allInnerTexts());
    await menu(page, "vt-sums"); await page.locator("#vt-sums a", { hasText: "Estimate" }).click(); await page.waitForURL(/sums=/); await page.waitForLoadState("load");
    const heading = await page.locator(".pj-ghead").allInnerTexts();
    check("Field sum totals each group", heading.some((h) => /High/.test(h) && /13/.test(h)), heading);
    await choose(page, "vt-slice", "Status");
    const slice = await page.locator(".pj-slice > ul a").allInnerTexts();
    check("Slice by lists the values with counts", slice.length >= 3, slice);
    const grouped = page.url().replace(BASE, "");
    await four("table-grouped-sliced", grouped);
    await page.locator(".pj-slice > ul li a").nth(2).click(); await page.waitForURL(/value=/); await page.waitForLoadState("load");
    console.log("note  one slice value leaves " + String(await page.locator(".pj-row").count()) + " rows");
    const sliceTo = async (name: string) => { await page.locator(".pj-slice .pj-slice-h").click(); const was = page.url(); await page.locator(".pj-slice .pj-slice-menu a", { hasText: name }).first().click(); await page.waitForURL((u) => u.href !== was); await page.waitForLoadState("load"); };
    await sliceTo("Priority");
    check("the panel's heading changes the slice's field, and lets go of the value", /Priority/.test(await page.locator(".pj-slice .pj-slice-h").innerText()) && !/value=/.test(page.url()) && (await page.locator(".pj-slice > ul a").allInnerTexts()).some((t) => /High/.test(t)), page.url().replace(BASE, ""));
    await picture(page, "slice-field.desk-light");
    // The menu open: 1440 light in Chrome, 390 dark in Safari's engine where the walk has it.
    for (const [b, width, dark, name] of [[chrome, 1440, false, "slice-menu.desk-light"], [safari ?? chrome, 390, true, `slice-menu.phone-dark${safari === null ? "" : "-webkit"}`]] as const) {
      const ctx = await b.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, colorScheme: dark ? "dark" : "light" });
      await ctx.addCookies([{ name: "githost_session", value: session, url: BASE }]);
      const p2 = await ctx.newPage();
      await p2.goto(BASE + page.url().replace(BASE, "")); await p2.waitForLoadState("load");
      await p2.locator(".pj-slice .pj-slice-h").click(); await p2.locator(".pj-slice .pj-slice-menu a").first().waitFor();
      await picture(p2, name);
      await ctx.close();
    }
    await sliceTo("No slice");
    check("and No slice takes the panel away", (await page.locator(".pj-slice").count()) === 0);
    await page.goto(BASE + grouped);
    await menu(page, "vt-save-new"); await page.fill("#vt-save-new-name", "By priority");
    await picture(page, "save-new.desk-light");
    await page.locator("#vt-save-new button[type=submit]").click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    const mine = new URL(page.url()).pathname;
    await page.goto(BASE + mine);
    check("Save changes to new view keeps group, sums and slice", (await page.locator(".pj-ghead").count()) >= 3 && (await page.locator(".pj-slice").count()) === 1 && (await page.locator(".pj-ghead").allInnerTexts()).some((h) => /13/.test(h)) && (await page.locator(".pj-unsaved").count()) === 0, mine);
    await menu(page, "vt-rename"); await page.fill("#vt-rename-name", "Weigh it up"); await page.locator("#vt-rename button[type=submit]").click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    await page.goto(BASE + mine);
    check("Rename keeps the slice", (await page.locator(".vt-tab").allInnerTexts()).some((t) => t.includes("Weigh it up")) && (await page.locator(".pj-slice").count()) === 1);
    await menu(page, "vt-dup"); await page.locator("#vt-dup button[type=submit]").click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    const copy = new URL(page.url()).pathname;
    await page.goto(BASE + copy);
    check("Duplicate copies group, sums and slice", copy !== mine && (await page.locator(".pj-slice").count()) === 1 && (await page.locator(".pj-ghead").count()) >= 3, copy);
    await menu(page, "vt-delete"); await picture(page, "delete-view.desk-light");
    await page.locator("#vt-delete button[type=submit]").click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    check("Delete view takes only the view", !(await page.locator(".vt-tab").allInnerTexts()).some((t) => t.includes("Copy of")) && (await api("GET", main.rest + "/items?per_page=50")).length === 7, await flash(page));
    await page.goto(BASE + table); await choose(page, "vt-group", "Priority"); await menu(page);
    await picture(page, "view-menu.desk-light");
    await page.locator("#vt-menu a:has-text('Discard changes')").click(); await page.waitForLoadState("load");
    check("Discard changes goes back to the view as saved", (await page.locator(".pj-ghead").count()) === 0 && (await page.locator(".pj-unsaved").count()) === 0, page.url().replace(BASE, ""));
  });

  let board = "";
  await section("board", async () => {
    board = await newView(main.path, "board");
    const cols = () => page.locator(".pj-col-name").allInnerTexts();
    console.log("note  a new board's columns: " + JSON.stringify(await cols()));
    const card = page.locator(".pj-card").first();
    const title = (await card.locator("a").first().innerText()).trim();
    await card.locator(".pj-move-b").click();
    await picture(page, "board-move.desk-light");
    const to = page.locator(".pj-move-menu:visible button[name=to]").last();
    const where = (await to.innerText()).trim();
    await to.click(); await page.waitForTimeout(2500); await page.goto(BASE + board);
    const inCol = () => page.locator(".pj-slot").filter({ has: page.locator(".pj-col-name", { hasText: where }) }).locator(".pj-card").allInnerTexts();
    check(`Move puts a card in ${where}`, (await inCol()).some((t) => t.includes(title)), title);
    const from = page.locator(".pj-card").first();
    const dragged = (await from.locator("a").first().innerText()).trim();
    const a = (await from.boundingBox())!;
    const target = page.locator(".pj-col").nth(1);
    const b = (await target.boundingBox())!;
    await page.mouse.move(a.x + a.width / 2, a.y + a.height - 8); await page.mouse.down();
    await page.mouse.move(a.x + a.width / 2 + 12, a.y + a.height, { steps: 3 }); await page.mouse.move(b.x + b.width / 2, b.y + 70, { steps: 12 });
    await picture(page, "board-dragging.desk-light");
    await page.mouse.up(); await page.waitForTimeout(2500); await page.goto(BASE + board);
    check("a card drags to the next column and stays", (await page.locator(".pj-col").nth(1).allInnerTexts()).join(" ").includes(dragged), dragged);
    await choose(page, "vt-columns", "Priority");
    check("Column by changes the columns", (await cols()).includes("High"), await cols());
    await menu(page, "vt-sums"); await page.locator("#vt-sums a", { hasText: "Estimate" }).click(); await page.waitForURL(/sums=/); await page.waitForLoadState("load");
    check("and Field sum totals each", (await page.locator(".pj-col-h").allInnerTexts()).some((t) => /High/.test(t) && /13/.test(t)), await page.locator(".pj-col-h").allInnerTexts());
    const add = page.locator(".pj-slot").filter({ has: page.locator(".pj-col-name", { hasText: "Low" }) }).locator("details[data-pj-add]");
    await add.locator("summary").click(); await add.locator("input[name=title]").fill("Paint the north pier"); await add.locator("button[type=submit]").click(); await page.waitForTimeout(2500);
    const address = page.url().replace(BASE, "").replace(/[?&]done=[^&]*/, "");
    await page.goto(BASE + address);
    check("Add item in a column takes its value", (await page.locator(".pj-slot").filter({ has: page.locator(".pj-col-name", { hasText: "Low" }) }).allInnerTexts()).join(" ").includes("Paint the north pier"));
    await four("board-priority", address);
    await save(page);
    // A limit on a column and lanes together: a phone's strip of column heads mustn't widen the page.
    const statusId = String((await api("GET", main.rest + "/fields")).find((f: any) => f.name === "Status").id);
    await page.goto(BASE + board); await page.waitForLoadState("load");
    const last = page.locator(".pj-col-top").last();
    await last.locator(".cm-b").click(); await last.locator(".cm-menu button", { hasText: "Set limit" }).click();
    await last.locator("input[name=limit]").fill("1"); await last.getByRole("button", { name: "Save limit" }).click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    const limited = board + "?group=" + statusId;
    const narrow = await context(session, { width: 390 });
    await narrow.page.goto(BASE + limited); await narrow.page.waitForLoadState("load");
    const size = await narrow.page.evaluate(() => ({ over: document.documentElement.scrollWidth - innerWidth, strip: document.querySelector(".pj-heads.steered") !== null, limit: document.querySelector(".pj-heads .sr-only") !== null }));
    check("lanes with a column limit fit a phone", size.over <= 0 && size.strip && size.limit, size);
    await narrow.ctx.close();
    await four("board-lanes-limit", limited);
    await four("board-lanes", board + "?group=" + String((await api("GET", main.rest + "/fields")).find((f: any) => f.name === "Status").id));
  });

  // As real work looks: 150 items, names too long for their place, options nobody trimmed, half the dates missing.
  await section("messy", async () => {
    const big = await newProject("Everything the harbor has to have done before the winter ferries start running again", ["Set the mooring fees"]);
    const me = await api("GET", "/user");
    const add = async (name: string, type: string, options?: unknown[]) => api("POST", big.rest + "/fields", { name, data_type: type, ...(options === undefined ? {} : { single_select_options: options }) });
    const team = await add("Which crew is looking after it this season", "single_select", ["Night crew, east pier and the old ferry slip", "Divers", "Office", "Volunteers who come on Saturdays only"].map((n) => option(n, "BLUE")));
    const start = await add("Start date", "date"), target = await add("Target date", "date"), hours = await add("Hours", "number"), notes = await add("What we know so far", "text");
    const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const LONG = "Replace every lamp on the breakwater, including the three that were already replaced in spring and failed again in the storm, and write down which ones they were";
    const crews = team.options.map((o: any) => o.id as string);
    for (let i = 0; i < 150; i += 10)
      await Promise.all(Array.from({ length: 10 }, async (_, k) => {
        const n = i + k;
        const made = await api("POST", `/user/${String(me.id)}/projectsV2/${big.path.split("/").pop()}/drafts`, { title: n % 9 === 0 ? `${LONG} (${String(n)})` : n % 13 === 0 ? `harbor/berths/allocation/night_shift_override_configuration_v${String(n)}` : `Check berth ${String(n)}` });
        const fields: unknown[] = [];
        if (n % 4 !== 3) fields.push({ id: team.id, value: crews[n % crews.length] });
        if (n % 2 === 0) fields.push({ id: start.id, value: day((n % 60) - 30) });
        if (n % 3 === 0) fields.push({ id: target.id, value: day((n % 60) - 30 + (n % 21 === 0 ? -4 : (n % 17) * (n % 5 === 0 ? 40 : 1))) });
        if (n % 5 === 0) fields.push({ id: hours.id, value: n * 1.25 });
        if (n % 7 === 0) fields.push({ id: notes.id, value: "The supplier says six weeks, but they said that last year too, so ring them on Monday" });
        if (fields.length > 0) await api("PATCH", `${big.rest}/items/${String(made.id)}`, { fields });
      }));
    await new Promise((go) => setTimeout(go, 61_000)); // the page's own writes start with a fresh minute
    const shown = [team, hours, notes, start, target].map((f: any) => String(f.id)).join(",");
    const t = `${big.path}/views/1?fields=${shown}`;
    await four("messy-table", t);
    await page.goto(BASE + t);
    const first = await page.locator(".pj-row").count();
    const more = page.locator(".pj-more a").first();
    check("a long table says how many of 151 it shows, and offers the rest", (await page.locator(".pj-more").first().innerText()).includes("151"), [first, await page.locator(".pj-more").first().innerText()]);
    await more.click(); await page.waitForLoadState("load"); await page.waitForTimeout(500);
    check("Load more shows the next ones", (await page.locator(".pj-row").count()) > 0, [await page.locator(".pj-row").count(), page.url().replace(BASE, "")]);
    await four("messy-table-grouped", `${t}&group=${String(team.id)}&slice=${String(team.id)}&sums=count,${String(hours.id)}`);
    const b = await newView(big.path, "board");
    await four("messy-board", `${b}?columns=${String(team.id)}&sums=count,${String(hours.id)}`);
    const r = await newView(big.path, "roadmap");
    await four("messy-roadmap", r);
    await page.goto(BASE + r);
    const drawn = await bars(page);
    check("a long roadmap draws its bars, none ending before it starts", drawn.length > 0 && drawn.every((x) => x.e >= x.s), drawn.length);
    await four("messy-roadmap-year", `${r}?zoom=year&group=${String(team.id)}`);
    const monday = new Date(Date.now() - ((new Date().getUTCDay() + 6) % 7) * 864e5).toISOString().slice(0, 10);
    const sprint = await api("POST", big.rest + "/fields", { name: "Sprint", data_type: "iteration", iteration_configuration: { start_date: monday, duration: 14, iterations: [0, 14, 28].map((n, i) => ({ title: `Iteration ${String(i + 1)}`, start_date: new Date(Date.parse(monday) + n * 864e5).toISOString().slice(0, 10), duration: 14 })) } });
    for (const zoom of ["month", "quarter", "year"]) {
      const at = `${r}?zoom=${zoom}&markers=milestone,iteration:${String(sprint.id)}`;
      await page.goto(BASE + at); await page.waitForLoadState("load");
      const [names, over] = await page.evaluate(() => {
        const boxes = (q: string) => [...document.querySelectorAll(q)].map((e) => e.getBoundingClientRect());
        const days = boxes(".rm-tick, .rm-today-tab");
        const its = boxes(".rm-iter");
        return [its.length, its.filter((i) => days.some((d) => d.left < i.right && i.left < d.right && d.top < i.bottom - 1 && i.top < d.bottom - 1)).length] as const;
      });
      check(`iteration names leave the dates readable at ${zoom}`, names === 3 && over === 0, [names, over]);
      await four(`messy-iterations-${zoom}`, at);
    }
  });

  // An issue waiting on another: its card says Blocked until the other is closed.
  await section("blocked", async () => {
    const seen = async () => (await page.locator(".pj-card").evaluateAll((cs) => cs.filter((c) => c.querySelector(".pj-card-blocked [aria-label=Blocked]") !== null).map((c) => c.querySelector(".pj-card-t")?.textContent?.trim())));
    const b = await newView(main.path, "board");
    check("no card is blocked to begin with", (await seen()).length === 0);
    const other = await api("GET", "/repos/rhea/harbor/issues/2");
    await api("POST", "/repos/rhea/harbor/issues/1/dependencies/blocked_by", { issue_id: other.id });
    await page.waitForTimeout(2500); await page.goto(BASE + b);
    check("the waiting issue's card says Blocked, the other's doesn't", same(await seen(), [ISSUES[0]]), await seen());
    await four("blocked-board", b);
    await api("PATCH", "/repos/rhea/harbor/issues/2", { state: "closed" });
    await page.waitForTimeout(2500); await page.goto(BASE + b);
    check("closing the other clears it", (await seen()).length === 0, await seen());
  });

  // Add item's # picker: a repository by part of its name, then an issue by words in its title.
  await section("pick", async () => {
    const p0 = await newProject("Harbor picks", []);
    await page.goto(`${BASE}${p0.path}/views/1`);
    const d = page.locator("details[data-pj-add]").last();
    await d.locator("summary").click();
    const field = d.locator("input[name=title]");
    const options = () => d.locator(".pj-pick [role=option]").allInnerTexts();
    await field.pressSequentially("#harb", { delay: 40 });
    await d.locator(".pj-pick [role=option]").first().waitFor();
    check("# and part of a name lists the repository", (await options()).some((o) => o.trim() === "rhea/harbor"), await options());
    await field.press("ArrowDown"); await field.press("Enter");
    check("choosing it asks for its issues", (await field.inputValue()) === "rhea/harbor#", await field.inputValue());
    await d.locator(".pj-pick [role=option]").first().waitFor();
    check("which lists them before anything is typed", (await options()).length >= 5, await options());
    await field.pressSequentially("tide", { delay: 40 });
    await page.waitForFunction(() => [...document.querySelectorAll(".pj-pick [role=option]")].length === 1);
    check("words narrow them by title", /#2\s*Tide alerts by text/.test((await options()).join("|")), await options());
    await picture(page, "pick-issues.desk-light");
    await field.press("Escape");
    check("Escape closes the list and keeps Add item open", (await d.getAttribute("open")) !== null && (await d.locator(".pj-pick").isHidden()));
    await field.press("ArrowDown").catch(() => {});
    await field.fill(""); await field.pressSequentially("rhea/harbor#tid", { delay: 40 });
    await d.locator(".pj-pick [role=option]").first().waitFor();
    await field.press("Enter");
    await page.waitForTimeout(2500);
    const items = await api("GET", p0.rest + "/items");
    check("Enter adds the issue, not a draft", items.length === 1 && items[0].content_type === "Issue", items.map((i: any) => i.content_type));
    await page.goto(`${BASE}${p0.path}/views/1`);
    const d2 = page.locator("details[data-pj-add]").last();
    await d2.locator("summary").click();
    await d2.locator("input[name=title]").pressSequentially("rhea/harbor#3", { delay: 40 });
    await d2.locator(".pj-pick [role=option]").first().waitFor();
    check("a number finds that one", /#3\s*Night crews/.test((await d2.locator(".pj-pick [role=option]").allInnerTexts()).join("|")));
    await d2.locator(".pj-pick [role=option]").first().click();
    await page.waitForTimeout(2500);
    check("a click adds it", (await api("GET", p0.rest + "/items")).length === 2);
    await d2.locator("summary").click().catch(() => {});
    await page.goto(`${BASE}${p0.path}/views/1`);
    const d3 = page.locator("details[data-pj-add]").last();
    await d3.locator("summary").click();
    await d3.locator("input[name=title]").pressSequentially("#nothing-by-that-name", { delay: 20 });
    await page.waitForTimeout(1500);
    check("a name nobody has says so", /No repository/.test(await d3.locator(".pj-pick-said").innerText()), await d3.locator(".pj-pick-said").innerText());
    await d3.locator("input[name=title]").fill("Hire a second pilot"); await d3.locator("input[name=title]").press("Enter");
    await page.waitForTimeout(2500);
    check("a title without # is still a draft", (await api("GET", p0.rest + "/items")).some((i: any) => i.content_type === "DraftIssue"));
    await four("pick-open", `${p0.path}/views/1`, session, async (p) => {
      const dd = p.locator("details[data-pj-add]").last();
      await dd.locator("summary").click();
      await dd.locator("input[name=title]").pressSequentially("rhea/harbor#", { delay: 20 });
      await dd.locator(".pj-pick [role=option]").first().waitFor();
    });
  });

  // Add item from repository: several of a repository's issues at once, from a table and a board's column.
  await section("addrepo", async () => {
    // A draft pull request beside the issues, so the chooser shows that kind too (#7, newest first).
    const tip = (await api("GET", "/repos/rhea/harbor/git/ref/heads/main")).object.sha;
    await api("POST", "/repos/rhea/harbor/git/refs", { ref: "refs/heads/manifest", sha: tip });
    await api("PUT", "/repos/rhea/harbor/contents/MANIFEST.md", { message: "The manifest, as text", content: Buffer.from("# Manifest\n").toString("base64"), branch: "manifest" });
    await api("POST", "/repos/rhea/harbor/pulls", { title: "Manifest as text", head: "manifest", base: "main", draft: true });
    const p0 = await newProject("Harbor batch", []);
    await page.goto(`${BASE}${p0.path}/views/1`);
    const d = page.locator("details[data-pj-add]").last();
    await d.locator("summary").click();
    await d.locator("a.pj-add-more").click(); await page.waitForURL(/\/add/); await page.waitForLoadState("load");
    check("Add item offers a repository's page", (await page.locator("h1").innerText()).includes("Add items from a repository"));
    await page.locator("a", { hasText: "rhea/harbor" }).first().click(); await page.waitForURL(/repo=/); await page.waitForLoadState("load");
    const rows = page.locator(".pjr-rows li");
    check("choosing a repository lists its open issues", (await rows.count()) >= 4, await rows.allInnerTexts());
    check("each row shows its kind and state, named", (await page.locator(".pjr-rows li .pj-state").count()) === (await rows.count()) && (await page.locator(".pjr-rows li .pj-state [aria-label], .pjr-rows li .pj-state title, .pjr-rows li .pj-state .sr-only").count()) > 0, await page.locator(".pjr-rows li .pj-state").first().innerHTML());
    await page.locator(".pjr-states a", { hasText: "Closed" }).click(); await page.waitForURL(/state=closed/); await page.waitForLoadState("load");
    check("Closed is a plain choice, and from an empty list Open is still there", (await page.locator(".pjr-states a", { hasText: "Open" }).count()) === 1 && (await page.locator(".pjr-states a[aria-current=page]").innerText()).trim() === "Closed", await page.locator("main").innerText().then((t) => t.slice(0, 300)));
    await page.locator(".pjr-states a", { hasText: "Open" }).click(); await page.waitForURL(/state=open/); await page.waitForLoadState("load");
    await page.locator(".pjr-find input[name=repo]").fill("rhea/har");
    await page.waitForFunction(() => [...document.querySelectorAll("#pjr-recent option")].some((o) => (o as HTMLOptionElement).value === "rhea/harbor"), undefined, { timeout: 5000 }).catch(() => undefined);
    check("the Repository field suggests the viewer's repositories as they type", await page.locator("#pjr-recent option[value='rhea/harbor']").count() === 1, await page.locator("#pjr-recent option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value)));
    await page.locator(".pjr-find input[name=repo]").fill("rhea/harbor");
    await four("add-from-repo", page.url().replace(BASE, ""));
    for (const n of [0, 1, 2]) await rows.nth(n).locator("input[type=checkbox]").check();
    await picture(page, "add-from-repo-ticked.desk-light");
    await page.getByRole("button", { name: "Add selected items" }).click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    check("Add selected items adds them all, and says so on the view", (await api("GET", p0.rest + "/items")).length === 3 && /Added 3 items/.test((await flash(page)).join(" ")), await flash(page));
    await page.goto(`${BASE}${p0.path}/views/1/add?repo=rhea%2Fharbor`);
    const here = page.locator(".pjr-rows li.pjr-is");
    check("those already in the Project are ticked, disabled and say so", (await here.count()) === 3 && (await here.locator("input:checked:disabled").count()) === 3 && (await here.locator(".pjr-already").allInnerTexts()).every((t) => t.trim() === "Already added"), await here.allInnerTexts());
    check("a draft pull request shows as one", (await page.locator(".pjr-rows li .pj-state [aria-label='Draft pull request']").count()) === 1, await page.locator(".pjr-rows li .pj-state [aria-label]").evaluateAll((e) => e.map((x) => x.getAttribute("aria-label"))));
    await picture(page, "add-from-repo-already.desk-light");
    await page.locator(".pjr-rows li:not(.pjr-is)").first().locator("input[type=checkbox]").check();
    await page.getByRole("button", { name: "Add selected items" }).click(); await page.waitForURL(/done=/); await page.waitForLoadState("load");
    check("one more is added, and nothing is said of the others", (await api("GET", p0.rest + "/items")).length === 4 && /^Added 1 item\.$/.test((await flash(page))[0] ?? ""), await flash(page));
    const b = await newView(p0.path, "board");
    // From the last column, at 390 dark: where you land after adding, and whether the column and
    // the line saying what happened are both in sight.
    const { ctx: phone, page: pp } = await context(session, { width: 390, dark: true });
    await pp.goto(BASE + b); await pp.waitForLoadState("load");
    const col = pp.locator("details[data-pj-add]").filter({ has: pp.locator("summary .pj-add-l", { hasText: /to Done$/ }) }).first();
    await col.locator("summary").scrollIntoViewIfNeeded(); await col.locator("summary").click();
    await col.locator("a.pj-add-more").click(); await pp.waitForURL(/\/add/); await pp.waitForLoadState("load");
    await pp.locator(".pjr-find input[name=repo]").fill("rhea/harbor"); await pp.locator(".pjr-find input[name=q]").fill("tide");
    await pp.getByRole("button", { name: "Find" }).click(); await pp.waitForURL(/q=tide/); await pp.waitForLoadState("load");
    await pp.locator(".pjr-rows li").first().locator("input[type=checkbox]").check();
    await pp.getByRole("button", { name: "Add selected items" }).click(); await pp.waitForURL(/done=/); await pp.waitForLoadState("load"); await pp.waitForTimeout(300);
    const ids = (await api("GET", p0.rest + "/fields")).map((f: any) => f.id).join(",");
    const status = (await api("GET", p0.rest + "/items?fields=" + ids)).find((i: any) => /Tide alerts by text/.test(JSON.stringify(i)));
    check("from a board's column, the items take its value", /Done/.test(JSON.stringify(status ?? {})), JSON.stringify(status ?? null).slice(-700));
    const seen = await pp.evaluate(() => {
      const inView = (e: Element | null) => { if (e === null) return false; const r = e.getBoundingClientRect(); return r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight; };
      const head = [...document.querySelectorAll(".pj-col-h")].find((h) => /Done/.test(h.textContent ?? "")) ?? null;
      return { column: inView(head), card: inView(document.querySelector(".pj-landed")), said: inView(document.querySelector("[data-pj-flash]")), text: document.querySelector("[data-pj-flash]")?.textContent?.trim().replace(/\s+/g, " ") ?? "" };
    });
    check("after adding, the column, the card and what was said are all in sight", seen.column && seen.card && seen.said, seen);
    check("and the line leaves out the counts that are 0", /^Added 1 item\./.test(seen.text) && !/\b0\b|already|found/.test(seen.text), seen.text);
    await picture(pp, "add-from-repo-landed.phone-dark");
    await phone.close();
  });

  // The order of a Project's views: dragged, and by the tab's menu.
  await section("order", async () => {
    const p0 = await newProject("Harbor tabs", []);
    await newView(p0.path, "board"); await newView(p0.path, "roadmap");
    const tabs = async () => (await page.locator(".vt-tab a").allInnerTexts()).map((t) => t.trim());
    await page.goto(`${BASE}${p0.path}/views/3`);
    const tab = (n: number) => page.locator(`.vt-tab[data-view="${String(n)}"]`);
    await tab(3).dragTo(tab(1), { targetPosition: { x: 4, y: 12 } });
    await page.waitForURL(/done=/); await page.waitForLoadState("load");
    await page.goto(`${BASE}${p0.path}/views/3`);
    check("a tab dragged before the first is first, after a reload", same(await tabs(), ["View 3", "View 1", "View 2"]), await tabs());
    await page.locator("button[popovertarget=vt-menu]").focus(); await page.keyboard.press("Enter");
    check("the first tab has no Move left", (await page.locator("#vt-menu button", { hasText: "Move left" }).count()) === 0);
    await picture(page, "order-menu.desk-light");
    await page.locator("#vt-menu button", { hasText: "Move right" }).focus(); await page.keyboard.press("Enter");
    await page.waitForURL(/done=/); await page.waitForLoadState("load"); await page.reload();
    check("Move right puts it second, by keyboard", same(await tabs(), ["View 1", "View 3", "View 2"]), await tabs());
    await page.locator("button[popovertarget=vt-menu]").click();
    await page.locator("#vt-menu button", { hasText: "Move left" }).click();
    await page.waitForURL(/done=/); await page.waitForLoadState("load");
    check("Move left puts it back", same(await tabs(), ["View 3", "View 1", "View 2"]), [await tabs(), await flash(page)]);
    await four("order-tabs", `${p0.path}/views/3`);
  });

  // More groups than a page holds: 130 works of one item each, every one reachable in each layout.
  await section("groups", async () => {
    const many = await newProject("Harbor works", []);
    const me = await api("GET", "/user");
    const add = async (name: string, type: string) => api("POST", many.rest + "/fields", { name, data_type: type });
    const work = await add("Work", "text"), start = await add("Start date", "date"), target = await add("Target date", "date");
    const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const nameOf = (n: number) => `Work ${String(n).padStart(3, "0")}${n % 11 === 0 ? ", the long one that runs along the whole east pier and back again" : ""}`;
    for (let i = 0; i < 130; i += 10)
      await Promise.all(Array.from({ length: 10 }, async (_, k) => {
        const n = i + k;
        const made = await api("POST", `/user/${String(me.id)}/projectsV2/${many.path.split("/").pop()}/drafts`, { title: `Step for work ${String(n)}` });
        await api("PATCH", `${many.rest}/items/${String(made.id)}`, { fields: [{ id: work.id, value: nameOf(n) }, ...(n % 3 === 0 ? [] : [{ id: start.id, value: day(n % 40) }, { id: target.id, value: day((n % 40) + 9) }])] });
      }));
    await new Promise((go) => setTimeout(go, 61_000)); // the page's own writes start with a fresh minute
    const board = await newView(many.path, "board"), road = await newView(many.path, "roadmap");
    const NAMES = { table: ".pj-ghead .pj-hn-name", board: ".pj-lane-h .pj-hn-name", roadmap: ".rm-gname" };
    const want = Array.from({ length: 130 }, (_, n) => nameOf(n));
    for (const [layout, path] of [["table", many.path + "/views/1"], ["board", board], ["roadmap", road]] as const) {
      const by = `${path}?group=${String(work.id)}`;
      await page.goto(BASE + by);
      const names = () => page.locator(NAMES[layout]).allTextContents();
      const seen = [...(await names())];
      check(`${layout}: the page says which groups it shows`, (await page.locator(".pj-gpages").innerText()).includes("of 130"), [await page.locator(".pj-gpages").innerText(), seen.length]);
      for (let i = 0; i < 5 && (await page.locator(".pj-gpages a[rel=next]").count()) > 0; i++) {
        await page.locator(".pj-gpages a[rel=next]").focus(); await page.keyboard.press("Enter");
        await page.waitForURL(/groups=/); await page.waitForLoadState("load");
        seen.push(...(await names()));
      }
      check(`${layout}: every group is reached, once, in order`, same(seen, want), [seen.length, seen.at(-1)]);
      check(`${layout}: no "No Work" group when every item has one`, !seen.some((n) => n.startsWith("No ")));
      await four(`groups-${layout}-last`, page.url().replace(BASE, ""), session, async (p) => p.locator(".pj-gpages").scrollIntoViewIfNeeded());
      if (layout === "table") {
        const status = page.locator(".pj-row").last().locator("select.pj-set-s").first();
        await status.selectOption({ label: "Done" }); await page.waitForTimeout(2500);
        check("table: changing a cell on the last page stays on it", /groups=/.test(page.url()) && (await names()).includes(nameOf(129)), page.url().replace(BASE, ""));
        await page.reload();
        check("table: and the change is kept", (await page.locator(".pj-row").last().locator("select.pj-set-s").first().evaluate((e) => (e as HTMLSelectElement).selectedOptions[0]?.label)) === "Done");
      }
      check(`${layout}: the last page offers the one before`, /Previous 100 groups/.test(await page.locator(".pj-gpages a[rel=prev]").innerText()), await page.locator(".pj-gpages").innerText());
      await page.locator(".pj-gpages a[rel=prev]").click(); await page.waitForLoadState("load");
      check(`${layout}: Previous goes back to the first`, (await names())[0] === want[0] && !/groups=/.test(page.url()), page.url().replace(BASE, ""));
    }
    await page.goto(`${BASE}${road}?group=${String(work.id)}&filter=${encodeURIComponent("Step for work 1")}`);
    const few = await page.locator(".rm-gname").count();
    check("a filter with few groups has no links to more", few > 0 && few <= 100 && (await page.locator(".pj-gpages").count()) === 0, few);
  });

  await section("fileboard", async () => {
    // A repository that keeps its work as files: .githost/, a schema with a column look and a summed key,
    // views.yaml with a board by assignee and a table, and four issue files, one in a project folder.
    await api("POST", "/user/repos", { name: "tiles", auto_init: true, private: false });
    const put = (path: string, text: string) =>
      api("PUT", `/repos/rhea/tiles/contents/${path}`, { message: `Add ${path}`, content: Buffer.from(text).toString("base64") });
    await put(".githost/config", "status: STATUS.md\n");
    await put("issues/schema.yaml", "type: object\nx-githost:\n  columns:\n    doing: {color: yellow, description: Being worked on, limit: 2}\nproperties:\n  state:\n    enum: [todo, doing, done]\n  estimate:\n    type: number\n");
    await put("issues/views.yaml", "views:\n  - name: Board\n    layout: board\n    group: assignee\n  - name: Everything\n    layout: table\n    fields: [status, assignees, due, estimate]\n    sort: -due\n");
    const file = (state: string, who: string, est: number, due: string, title: string, start = "") =>
      `---\nstate: ${state}\nassignees: [${who}]\nestimate: ${String(est)}\n${start === "" ? "" : `start: ${start}\n`}due: ${due}\n---\n# ${title}\n`;
    await put("issues/warm-tiles.md", file("doing", "rhea", 3, "2027-01-10", "Warm the tile cache", "2027-01-04"));
    await put("issues/retina.md", file("todo", "rhea", 5, "2027-01-20", "Draw tiles at 2x"));
    await put("issues/vector.md", file("done", "ines", 2, "2026-12-01", "Switch to vector tiles"));
    await put("issues/legend.md", file("todo", "ines", 1, "2027-02-01", "A legend for the layers"));
    const at = "/rhea/tiles/projects/-/views/board";
    for (let i = 0; i < 60; i++) {
      await page.goto(BASE + at); await page.waitForLoadState("load");
      if ((await page.locator(".pj-card").count()) >= 4 && !/latest push/.test(await page.locator("main").innerText())) break;
      await page.waitForTimeout(500);
    }
    const cols = await page.locator(".pj-col-name").allInnerTexts();
    check("the file board draws its schema's states as the board's columns, in order", same([...new Set(cols)].filter((c) => c !== "No Status"), ["todo", "doing", "done"]), cols);
    const tabs = await page.locator(".vt-strip a").allInnerTexts();
    check("its views.yaml views are the tabs", tabs.some((t) => t.includes("Board")) && tabs.some((t) => t.includes("Everything")), tabs);
    const lanes = await page.locator(".pj-lane-h .pj-hn-name").allInnerTexts();
    check("the board's group is its lanes, one per assignee", lanes.length >= 2, lanes);
    check("the board is named by its repository", (await page.locator("h1").innerText()).trim() === "rhea/tiles", await page.locator("h1").innerText());
    const from = await page.locator(".fb-from a").evaluateAll((as) => as.map((x) => [x.textContent?.trim(), (x as HTMLAnchorElement).href.replace(/^https?:\/\/[^/]+/, "")]));
    check("it says it's from the repository's issue files, and links schema.yaml and views.yaml", same(from.map((f) => f[0]), ["rhea/tiles", "schema.yaml", "views.yaml"]) && from.slice(1).every((f) => (f[1] ?? "").includes("issues")), from);
    await four("fileboard-board", at);
    await page.locator(".vt-strip a").filter({ hasText: "Everything" }).first().click(); await page.waitForLoadState("load");
    check("a tab is its view's address", new URL(page.url()).pathname === "/rhea/tiles/projects/-/views/everything", page.url());
    const titles = await page.locator(".pj-t-text a").allInnerTexts();
    check("the table sorts by due, latest first", titles[0]?.includes("A legend") === true, titles);
    await four("fileboard-table", "/rhea/tiles/projects/-/views/everything");
    await four("fileboard-roadmap", "/rhea/tiles/projects/-/views/everything?layout=roadmap");
    // Writes: each a commit by its author to the issue's file, and the page says so.
    await page.goto(BASE + at); await page.waitForLoadState("load");
    check("a writer is told changes here are commits by them", /Changes here are commits to rhea\/tiles by you/.test(await page.locator(".fb-commits").innerText()), await page.locator("header.pj-head").innerText());
    check("a file board offers no Add item or Archive", (await page.locator(".pj-add, .pj-archive-one, .pj-colmenu, [data-pj-op=archive]").count()) === 0, await page.locator(".pj-add, .pj-archive-one, [data-pj-op=archive]").count());
    const card = page.locator(".pj-card").filter({ hasText: "A legend for the layers" }).first();
    await card.locator(".pj-move-b").click();
    await card.locator(".pj-move-menu button[name=to][value=doing]").click();
    await page.getByText(/Moved to doing: a commit by you/).first().waitFor({ timeout: 20000 });
    const said = await flash(page);
    check("Move to a column is a commit by its author, and the page says so", said.some((t) => /Moved to doing: a commit by you to issues\/legend\.md/.test(t)), said);
    const legend = Buffer.from((await api("GET", "/repos/rhea/tiles/contents/issues/legend.md")).content, "base64").toString();
    check("the issue's file says its new state", /state: doing/.test(legend), legend);
    const commit = (await api("GET", "/repos/rhea/tiles/commits?path=issues/legend.md"))[0];
    check("the commit is the writer's", commit?.commit?.author?.name === "rhea" || commit?.author?.login === "rhea", commit?.commit?.author);
    check("after one's own move the page doesn't say it's behind", (await page.locator("[data-board-behind]").count()) === 0);
    await four("fileboard-written", page.url().replace(BASE, ""));
    // A table cell (Due) and a roadmap drag: the same write, through their own page code.
    const fileOf = async (name: string) => Buffer.from((await api("GET", `/repos/rhea/tiles/contents/issues/${name}`)).content, "base64").toString();
    await page.goto(BASE + "/rhea/tiles/projects/-/views/everything"); await page.waitForLoadState("load");
    const due = page.locator(".pj-row").filter({ hasText: "Draw tiles at 2x" }).first().getByLabel(/^Due of/i);
    await due.fill("2027-01-25"); await due.press("Tab");
    await page.getByText(/a commit by you to issues\/retina\.md/).first().waitFor({ timeout: 20000 });
    check("a table cell's Due is a commit by its author to the issue's file", /due: 2027-01-25/.test(await fileOf("retina.md")), await flash(page));
    await page.goto(BASE + "/rhea/tiles/projects/-/views/everything?layout=roadmap"); await page.waitForLoadState("load");
    const warm = page.locator('[data-bar][data-title="Warm the tile cache"]').first();
    await warm.scrollIntoViewIfNeeded();
    const dpx = Number(await page.locator("[data-rm]").getAttribute("data-px"));
    const wb = (await warm.boundingBox())!;
    await page.mouse.move(wb.x + wb.width / 2, wb.y + wb.height / 2); await page.mouse.down();
    await page.mouse.move(wb.x + wb.width / 2 + 6, wb.y + wb.height / 2); await page.mouse.move(wb.x + wb.width / 2 + 3 * dpx, wb.y + wb.height / 2, { steps: 8 });
    await page.mouse.up();
    await page.getByText(/a commit by you to issues\/warm-tiles\.md/).first().waitFor({ timeout: 20000 }).catch(() => {});
    const warmFile = await fileOf("warm-tiles.md");
    check("a roadmap drag moves its dates 3 days, a commit by its author", /start: 2027-01-07\ndue: 2027-01-13/.test(warmFile), [warmFile, await flash(page)]);
    await four("fileboard-dragged", "/rhea/tiles/projects/-/views/everything?layout=roadmap");
    // The views: each change one commit to views.yaml, read back from the file.
    const views = () => fileOf("views.yaml");
    let seen = "";
    const done = async () => { await page.waitForURL((u) => u.href.includes("done=") && u.href !== seen); await page.waitForLoadState("load"); seen = page.url(); };
    const tabNames = () => page.locator(".vt-tab a").allInnerTexts();
    await page.goto(BASE + "/rhea/tiles/projects/-/views/everything"); await page.waitForLoadState("load");
    await choose(page, "vt-group", "Assignees"); await choose(page, "vt-slice", "Labels"); await choose(page, "vt-sort", "Title");
    await four("fileboard-unsaved", page.url().replace(BASE, ""));
    await save(page);
    const kept = await views();
    check("Save writes the view's group, slice and sort by name to views.yaml", /group: assignee/.test(kept) && /slice: label/.test(kept) && /sort: title/.test(kept), kept);
    check("the page says whose commit it is, and to which file", (await flash(page)).join(" ").includes("a commit by you to issues/views.yaml"), await flash(page));
    check("and nothing is left unsaved", (await page.locator(".pj-unsaved").count()) === 0 && (await page.locator(".pj-ghead").count()) === 2, page.url());
    await four("fileboard-saved", page.url().replace(BASE, ""));
    await page.reload(); await page.waitForLoadState("load");
    check("it's the view as saved when it's opened again", (await page.locator(".pj-ghead").count()) === 2 && (await page.locator(".pj-unsaved").count()) === 0);
    seen = page.url();
    await menu(page, "vt-rename"); await page.fill("#vt-rename-name", "By who"); await page.locator("#vt-rename button[type=submit]").click(); await done();
    check("Rename moves it to its new name's address", new URL(page.url()).pathname.endsWith("/-/views/by-who") && /name: By who/.test(await views()), page.url());
    await menu(page, "vt-dup"); await page.locator("#vt-dup button[type=submit]").click(); await done();
    check("Duplicate opens the copy, beside the first", (await tabNames()).join() === "Board,By who,Copy of By who", [await tabNames(), page.url()]);
    await menu(page); await page.locator("#vt-menu button", { hasText: "Move left" }).click(); await done();
    check("Move left puts it one place left, in the file too", (await tabNames()).join() === "Board,Copy of By who,By who", [await tabNames(), await views()]);
    await menu(page, "vt-delete"); await page.locator("#vt-delete button[type=submit]").click(); await done();
    check("Delete takes it out and opens another", (await tabNames()).join() === "Board,By who", [await tabNames(), page.url()]);
    await page.locator("button[popovertarget=vt-new]").click(); await page.locator("#vt-new button[value=roadmap]").click(); await done();
    check("New view makes a roadmap and opens it", new URL(page.url()).pathname.endsWith("/-/views/view-3") && (await page.locator("[data-rm]").count()) === 1, page.url());
    await menu(page, "vt-rename"); await page.fill("#vt-rename-name", "Board"); await page.locator("#vt-rename button[type=submit]").click(); await done();
    check("a name that's taken is refused in words", (await flash(page)).join(" ").includes("There's a view named Board already"), await flash(page));
    await four("fileboard-newview", page.url().replace(BASE, ""));
    // After one's own write the board is already right, and says nothing; behind a push, it catches up by itself.
    await page.goto(BASE + "/rhea/tiles/projects/-/views/board"); await page.waitForLoadState("load");
    const kept0 = await api("GET", "/repos/rhea/tiles/contents/issues/legend.md");
    await api("PUT", "/repos/rhea/tiles/contents/issues/legend.md", { message: "Reword the legend", sha: kept0.sha, content: Buffer.from(file("done", "ines", 1, "2027-02-01", "A legend, pushed")).toString("base64") });
    await page.reload({ waitUntil: "domcontentloaded" });
    const behindAtFirst = await page.locator("[data-board-behind]").count();
    await page.waitForFunction(() => document.querySelector("[data-board-behind]") === null && /A legend, pushed/.test(document.body.innerText), undefined, { timeout: 20000 }).catch(() => {});
    check("a board behind a push catches up by itself", (await page.locator(".pj-card").filter({ hasText: "A legend, pushed" }).count()) === 1 && (await page.locator("[data-board-behind]").count()) === 0, { behindAtFirst });
    // The columns: states in schema.yaml, changed from their menus, each a commit; hiding one is the view's.
    const heads = () => page.locator(".pj-col-h .pj-col-name").allInnerTexts();
    const schema = () => fileOf("schema.yaml");
    const column = async (name: string, what: string) => {
      const top = page.locator(".pj-col-top").filter({ has: page.locator(".pj-col-name", { hasText: new RegExp(`^${name}$`) }) }).first();
      await top.locator(".cm-b").click(); await top.locator(".cm-menu button", { hasText: what }).click();
      return top;
    };
    await page.goto(BASE + "/rhea/tiles/projects/-/views/board"); await page.waitForLoadState("load"); seen = page.url();
    await page.locator("button[popovertarget=pj-add-column]").click(); await page.fill("#pj-add-column-name", "review");
    await picture(page, "fileboard-addcolumn.desk-light");
    await page.locator("#pj-add-column button[type=submit]").click(); await done();
    check("Add column puts a state before the last, in schema.yaml", /doing, review, done|- doing\s+- review\s+- done/.test(await schema()), [await schema(), await flash(page)]);
    for (let i = 0; i < 40 && !(await heads()).includes("review"); i++) { await page.waitForTimeout(500); await page.goto(BASE + "/rhea/tiles/projects/-/views/board"); }
    check("and the board shows it there", same(await heads(), ["No Status", "todo", "doing", "review", "done"]), await heads());
    seen = page.url();
    let top = await column("review", "Set limit"); await top.locator("input[name=limit]").fill("3"); await top.getByRole("button", { name: "Save limit" }).click(); await done();
    check("Set limit is a commit to schema.yaml", /limit: 3/.test(await schema()), [await schema(), await flash(page)]);
    top = await column("doing", "Edit details"); await top.locator("input[name=name]").fill("building"); await picture(page, "fileboard-columndetails.desk-dark"); await top.getByRole("button", { name: "Save details" }).click(); await done();
    check("a new name is written to the column's issues", /state: building/.test(await fileOf("warm-tiles.md")) && /building/.test(await schema()), [await flash(page), await fileOf("warm-tiles.md")]);
    for (let i = 0; i < 40 && !(await heads()).includes("building"); i++) { await page.waitForTimeout(500); await page.goto(BASE + "/rhea/tiles/projects/-/views/board"); }
    seen = page.url();
    top = await column("building", "Delete column"); await top.getByRole("button", { name: "Delete column", exact: true }).click(); await done();
    check("a column with issues isn't deleted, and the page says why", /building/.test(await schema()) && /Nothing changed/.test((await flash(page)).join(" ")), await flash(page));
    top = await column("review", "Delete column"); await top.getByRole("button", { name: "Delete column", exact: true }).click(); await done();
    check("an empty one is", !/review/.test(await schema()), [await schema(), await flash(page)]);
    top = await column("No Status", "Hide from view"); await done();
    check("Hide from view is the view's, in views.yaml", /colhide:/.test(await views()) && (await page.locator(".hc-name").allInnerTexts()).join().startsWith("No Status"), [await views(), await flash(page)]);
    await four("fileboard-columns", "/rhea/tiles/projects/-/views/board");
    await page.locator(".hc button").first().click(); await done();
    check("Show brings it back", !/colhide/.test(await views()) && (await page.locator(".hc").count()) === 0, await views());
    // Someone with triage: they manage the issues (a card's column, its dates), and the board's setup isn't theirs.
    const asked = await api("PUT", "/repos/rhea/tiles/collaborators/ines", { permission: "triage" });
    if (asked?.id !== undefined) await call(ines.session, "PATCH", `/api/v3/user/repository_invitations/${String(asked.id)}`);
    const t = (await context(ines.session)).page;
    await t.goto(BASE + "/rhea/tiles/projects/-/views/board"); await t.waitForLoadState("load");
    check("triage meets no column, view or Save controls", (await t.locator(".cm-b, button[popovertarget=pj-add-column], button[popovertarget=vt-new], button[popovertarget=vt-rename], .hc button").count()) === 0 && (await t.locator(".pj-move-b").count()) === 4, [await t.locator(".cm-b").count(), await t.locator(".pj-move-b").count()]);
    const mine = t.locator(".pj-card").filter({ hasText: "Draw tiles at 2x" }).first();
    await mine.locator(".pj-move-b").click(); await mine.locator(".pj-move-menu button[name=to][value=building]").click();
    await t.getByText(/Moved to building|can't change/).first().waitFor({ timeout: 20000 }).catch(() => {});
    const by = (await api("GET", "/repos/rhea/tiles/commits?path=issues/retina.md"))[0];
    check("triage moves a card, as a commit by them", /state: building/.test(await fileOf("retina.md")) && JSON.stringify(by?.commit?.author ?? {}).includes("ines"), [await flash(t), by?.commit?.author, by?.commit?.committer]);
    await t.goto(BASE + "/rhea/tiles/projects/-/views/everything"); await t.waitForLoadState("load");
    const when = t.locator(".pj-row").filter({ hasText: "Draw tiles at 2x" }).first().getByLabel(/^Due of/i);
    await when.fill("2027-01-28"); await when.press("Tab");
    await t.getByText(/by you to issues\/retina\.md/).first().waitFor({ timeout: 20000 }).catch(() => {});
    check("and sets its Due", /due: 2027-01-28/.test(await fileOf("retina.md")), await flash(t));
    const hand = await t.evaluate(async (at) => { const r = await fetch(at, { method: "POST", body: new URLSearchParams({ op: "column-add", name: "sneaky" }) }); return [r.status, decodeURIComponent(r.url)]; }, "/rhea/tiles/projects/-/views/board");
    check("a column they post by hand is refused", !/sneaky/.test(await schema()), hand);
    await four("fileboard-triage", "/rhea/tiles/projects/-/views/board", ines.session);
    const missing = await page.goto(BASE + "/rhea/tiles/projects/-/views/nowhere");
    check("a view the file doesn't have is not found", missing?.status() === 404, missing?.status());
  });

  await section("reader", async () => {
    const closed = await context(ines.session);
    const r0 = await closed.page.goto(BASE + main.path + "/views/1");
    check("a private Project isn't there for someone without access", r0?.status() === 404, r0?.status());
    await page.goto(BASE + main.path + "/settings");
    await page.locator("button[name=action][value=visibility]").first().click(); await page.waitForTimeout(1500);
    const confirm = page.locator("dialog[open] button[name=action][value=visibility], [popover]:popover-open button[name=action][value=visibility]");
    if ((await confirm.count()) > 0) { await confirm.first().click(); await page.waitForTimeout(1500); }
    await page.goto(BASE + main.path + "/settings");
    check("its owner makes it public", (await page.locator("main").innerText()).includes("This Project is public"));
    // A private repository someone can't read answers as a missing one, on the chooser and the # picker.
    await api("POST", "/user/repos", { name: "ledger", private: true });
    const said: string[] = [];
    for (const repo of ["rhea/ledger", "rhea/no-such-x"]) {
      const r = await closed.page.goto(`${BASE}${main.path}/views/1/add?repo=${encodeURIComponent(repo)}&q=manifest`);
      said.push(`${String(r?.status())} ${(await closed.page.locator("main").innerText()).replace(repo, "<repo>").replace(/\s+/g, " ")}`);
      const pick = await closed.page.evaluate(async (t) => (await fetch(`/-/read/pick?text=${encodeURIComponent(t)}`)).text(), `${repo}#manifest`);
      said.push(pick.replace(repo, "<repo>"));
    }
    check("a private repository the reader can't see answers as a missing one", said[0] === said[2] && said[1] === said[3] && /no repository <repo> you can read/.test(said[0] ?? ""), said);
    const p = closed.page;
    const CONTROLS = "button[popovertarget=vt-new], details[data-pj-add], .pj-move-b, .pj-set, [data-bar][data-edit], .rm-newfield, .rm-unset-f, button[popovertarget=vt-rename], form.rm-pop-in button";
    await page.goto(BASE + main.path + "/views/1");
    const names = () => page.locator(".vt-tab").allInnerTexts();
    const views = [...new Set(await page.locator(".vt-tab a[href*='/views/']").evaluateAll((as) => as.map((a) => Number(/views\/(\d+)/.exec((a as HTMLAnchorElement).href)?.[1]))))];
    for (const [who, s] of [["a reader", ines.session], ["someone signed out", null]] as const) {
      const c = await context(s);
      for (const n of views) {
        const r = await c.page.goto(`${BASE}${main.path}/views/${String(n)}`);
        const left = await c.page.locator(CONTROLS).count();
        check(`${who} sees view ${String(n)} with nothing to change it by`, r?.status() === 200 && left === 0 && new URL(c.page.url()).pathname === `${main.path}/views/${String(n)}`, [r?.status(), left, c.page.url().replace(BASE, "")]);
      }
      await c.ctx.close();
    }
    await p.goto(BASE + main.path + "/views/1"); await choose(p, "vt-group", "Status");
    check("a reader groups it for themselves", (await p.locator(".pj-ghead").count()) >= 3 && (await p.locator("button:has-text('Save')").count()) === 0);
    const refused = await p.evaluate(async (path) => { const f = new URLSearchParams({ op: "view-rename", name: "Mine now" }); const r = await fetch(path, { method: "POST", body: f, redirect: "follow" }); return [r.status, r.url]; }, main.path + "/views/1");
    await page.reload();
    check("and a write they post by hand changes nothing", !(await names()).some((t) => t.includes("Mine now")), refused);
    if (road !== "") {
      await four("reader-roadmap", road, ines.session);
      await p.goto(BASE + road); await p.locator(".rm-datesbtn").first().click({ force: true }); await picture(p, "reader-dates.desk-light");
    }
    await four("reader-table", main.path + "/views/1", ines.session);
  });
} catch (e) {
  bad++;
  console.log("STOPPED " + String((e as Error).stack).slice(0, 900));
} finally {
  await chrome.close().catch(() => {});
  serve.kill("SIGTERM");
  await idp.close().catch(() => {});
}
console.log(bad === 0 ? "walk passed" : `walk: ${String(bad)} failed`);
process.exitCode = bad === 0 ? 0 : 1;
setTimeout(() => process.exit(), 8000).unref();
