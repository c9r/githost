import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { chromium, type Page } from "playwright-core";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { capture } from "../ui/capture.ts";
const OUT = join(import.meta.dirname, "../../walk-shots"); mkdirSync(OUT, { recursive: true });
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, ["rhea"]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], { cwd: join(import.meta.dirname, "../.."), env: { ...process.env, ...idp.env, PORT: new URL(BASE).port, ACCEPTANCE_TOKEN: "t" + code, ADMIN_CLAIM: code }, stdio: ["ignore", "pipe", "pipe"] });
const errs: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => { errs.push(l); });
const ready = await new Promise<boolean>((r) => { createInterface({ input: serve.stdout }).on("line", (l) => { if (l.includes("ready")) r(true); }); serve.on("exit", () => { r(false); }); });
if (!ready) { console.log(errs.slice(-30).join("\n")); process.exit(1); }
let bad = 0;
const check = (what: string, ok: boolean, saw?: unknown) => { if (!ok) bad++; console.log((ok ? "ok   " : "FAIL ") + what + (saw === undefined ? "" : "  " + JSON.stringify(saw))); };
let chrome;
try {
  const { token, session } = await claimFirstAdminSession(BASE, code, "rhea");
  const api = async (m: string, p: string, body?: unknown): Promise<any> => {
    const r = await fetch(BASE + "/api/v3" + p, { method: m, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const t = await r.text(); if (!r.ok) throw new Error(`${m} ${p} ${r.status} ${t.slice(0, 300)}`); return t === "" ? null : JSON.parse(t);
  };
  await api("POST", "/user/repos", { name: "harbor", auto_init: true });
  for (const title of ["Berth booking opens to ferries", "Tide alerts by text"]) await api("POST", "/repos/rhea/harbor/issues", { title });
  chrome = process.env.PROGRAM_BROWSER ? await chromium.connectOverCDP(process.env.PROGRAM_BROWSER, { timeout: 180_000 }) : await chromium.launch({ channel: "chrome" });
  const ctx = await chrome.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addCookies([{ name: "githost_session", value: session, url: BASE }]);
  const page: Page = await ctx.newPage(); page.setDefaultTimeout(30_000);
  page.on("pageerror", (e) => { check("no script error", false, e.message); });
  const shot = async (n: string) => { writeFileSync(join(OUT, n + ".png"), await capture(page)); };
  const settle = () => page.waitForLoadState("load");
  await page.goto(BASE + "/rhea/harbor/projects");
  await page.getByRole("button", { name: "New project", exact: true }).click();
  await page.fill("#np-title", "Harbor 1.0");
  await page.getByRole("button", { name: "Create project" }).click(); await page.waitForURL(/projects\/\d+/);
  check("New project opens it", true, new URL(page.url()).pathname);
  const P = new URL(page.url()).pathname.replace(/\/views\/.*$/, "");
  const apiP = "/users/rhea/projectsV2/" + P.split("/").pop();
  for (const t of ["rhea/harbor#1", "Print the pilot guide"]) {
    const d = page.locator("details[data-pj-add]").first();
    if (!(await d.evaluate((x) => (x as HTMLDetailsElement).open))) await d.locator("summary").click();
    await d.locator("input[name=title]").fill(t); await d.locator("button[type=submit]").click();
    await page.waitForTimeout(2500); await page.reload();
  }
  let items = await api("GET", apiP + "/items"); check("Add item took an issue and a draft", items.length === 2, items.map((i: any) => i.content_type));
  await shot("1-table");
  await page.locator("button[popovertarget=vt-new]").click();
  await page.locator("#vt-new button[value=roadmap]").click(); await page.waitForSelector("[data-rm]"); await settle();
  const V = new URL(page.url()).pathname; check("New view makes a Roadmap", /views\/2$/.test(V), V); await shot("2-empty");
  await page.getByRole("button", { name: "Add date field" }).click(); await page.waitForSelector(".rm-set"); await settle(); await shot("3-field");
  await page.locator(".rm-set").first().click(); await page.waitForTimeout(400);
  check("with the one field the page offers, a click sets a date", (await page.locator("[data-bar]").count()) + (await page.locator("[popover]:popover-open input[type=date]").count()) > 0);
  await page.goto(BASE + V);
  const f = await api("POST", apiP + "/fields", { name: "Start date", data_type: "date" });
  await page.reload();
  await page.locator(".rm-nav summary, .rm-nav button").filter({ hasText: "Date fields" }).first().click();
  await page.locator(`.rm-menu a:has-text("Start date")`).first().click(); await page.waitForURL(/start=/); await settle();
  console.log("note  choosing Start date alone leaves the target at " + (await page.locator(".rm-menu a[aria-current=true]").allInnerTexts()).join(", "));
  await page.locator(".rm-nav button").filter({ hasText: "Date fields" }).first().click();
  await page.locator(`.rm-menu a:has-text("Target date")`).nth(1).click(); await page.waitForURL(/target=/); await settle();
  await page.locator("button[popovertarget=vt-menu]").click(); await page.locator("#vt-menu button:has-text('Save changes')").first().click(); await settle(); await page.waitForTimeout(800);
  let views = await api("GET", apiP + "/views"); const rm = () => views.find((v: any) => v.number === 2); check("the date field is saved with the view", JSON.stringify(rm()).includes(String(f.id)), rm().roadmap);
  const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  for (const [i, [a, b]] of [[2, 12], [8, 20]].entries()) {
    const form = page.locator("form[data-dates]").nth(i); const id = await form.getAttribute("data-dates");
    await page.locator(`.rm-datesbtn[popovertarget="${await form.evaluate((x) => x.closest("[popover]")!.id)}"]`).click({ force: true });
    const inputs = form.locator("input[type=date]"); await inputs.nth(0).fill(day(a!)); await inputs.nth(1).fill(day(b!));
    await form.locator("button.btn-primary").click(); await page.waitForSelector(`[data-bar][data-item="${id}"]`); await settle();
  }
  const barOf = async () => page.locator("[data-bar]").first().evaluate((b) => [(b as HTMLElement).dataset.item, Number((b as HTMLElement).dataset.s), Number((b as HTMLElement).dataset.e)]);
  await page.goto(BASE + V); const before = await barOf(); await shot("4-dated");
  const stale = await ctx.newPage(); await stale.goto(BASE + V);
  const drag = async (p: Page, days: number) => { const px = Number(await p.locator("[data-rm]").getAttribute("data-px")); const bar = p.locator("[data-bar]").first(); await bar.scrollIntoViewIfNeeded(); const box = (await bar.boundingBox())!; const x = box.x + box.width / 2, y = box.y + box.height / 2; await p.mouse.move(x, y); await p.mouse.down(); await p.mouse.move(x + 6, y); await p.mouse.move(x + days * px, y, { steps: 8 }); await p.mouse.up(); await p.waitForTimeout(3000); };
  await drag(page, 5); await page.goto(BASE + V); const after = await barOf();
  check("a drag moves both dates 5 days and holds after reload", after[1] === (before[1] as number) + 5 && after[2] === (before[2] as number) + 5, { before, after });
  await drag(stale, 9); await shot("5-dragged"); writeFileSync(join(OUT, "6-stale.png"), await capture(stale)); check("a stale drag says so", /changed/i.test(await stale.locator("body").innerText()), (await stale.locator("[role=status],.flash,[class*=pj-flash]").allInnerTexts()).slice(0, 3)); await page.goto(BASE + V);
  check("and changes nothing", JSON.stringify(await barOf()) === JSON.stringify(after), await barOf());
  const status = (await api("GET", apiP + "/fields")).find((x: any) => x.name === "Status").id;
  await api("PATCH", apiP + "/views/2", { slice_by: status });
  await page.goto(BASE + V); await page.locator("button[popovertarget=vt-menu]").click(); await page.locator("button[popovertarget=vt-rename]").click(); await page.fill("#vt-rename-name", "Plan"); await page.locator("#vt-rename button[type=submit]").click(); await settle(); await page.waitForTimeout(1000);
  views = await api("GET", apiP + "/views"); check("a rename keeps the slice", rm().name === "Plan" && rm().slice_by === status, [rm().name, rm().slice_by]);
  await page.goto(BASE + V); await page.locator("button[popovertarget=vt-menu]").click(); await page.locator("button[popovertarget=vt-dup]").click(); await page.locator("#vt-dup button[type=submit]").click(); await page.waitForURL(/views\/3/); await settle();
  views = await api("GET", apiP + "/views"); const strip = (v: any) => { const { id, number, name, created_at, updated_at, html_url, url, node_id, position, ...rest } = v; return JSON.stringify(rest); };
  check("Duplicate view copies everything, the slice and the date fields too", strip(views.find((v: any) => v.number === 3)) === strip(rm()), views.find((v: any) => v.number === 3));
  await page.goto(BASE + V); await page.locator(`.rm-nav :text("Month"), .rm-nav :text("Quarter")`).first().click(); await page.locator(".rm-menu a:has-text('Year')").click(); await page.waitForURL(/zoom=year/); await page.locator("button[popovertarget=vt-menu]").click(); await page.locator("button[popovertarget=vt-save-new]").click(); await page.locator("#vt-save-new button[type=submit]").click(); await page.waitForURL(/views\/4/); await settle();
  views = await api("GET", apiP + "/views"); const v4 = views.find((v: any) => v.number === 4); check("Save to new view keeps the change and the slice, and the old view as it was", v4.roadmap.zoom === "year" && v4.slice_by === status && rm().roadmap.zoom !== "year", v4.roadmap);
  await page.goto(BASE + V + "?slice=none&sums=count"); await page.locator("button[popovertarget=vt-menu]").click(); await page.locator("button[popovertarget=vt-save-new]").click(); await page.locator("#vt-save-new button[type=submit]").click(); await page.waitForURL(/views\/5/); await settle();
  views = await api("GET", apiP + "/views"); const v5 = views.find((v: any) => v.number === 5); check("Save to new view takes a slice cleared and sums chosen in the address; the old view keeps its slice", v5.slice_by === null && JSON.stringify(v5.field_sums ?? v5.sums ?? null).includes("true") && rm().slice_by === status, [v5.slice_by, v5.field_sums ?? v5.sums]);
  await page.setViewportSize({ width: 390, height: 844 }); await page.emulateMedia({ colorScheme: "dark" }); await page.goto(BASE + V); await shot("7-phone-dark");
} catch (e) { bad++; console.log("STOPPED " + String((e as Error).stack).slice(0, 900)); for (const c of chrome?.contexts() ?? []) for (const p of c.pages()) console.log("STOPPED at " + p.url() + " " + (await p.locator("main").innerText().catch(() => "")).slice(0, 700).replace(/\n+/g, " | ")); }
finally { await chrome?.close().catch(() => {}); serve.kill("SIGTERM"); await idp.close().catch(() => {}); }
for (const n of ["2-empty", "4-dated", "5-dragged", "6-stale", "7-phone-dark"]) {
  try { const b = readFileSync(join(OUT, n + ".png")).toString("base64"); for (let i = 0; i < b.length; i += 4000) console.log(`SHOT ${n} ${b.slice(i, i + 4000)}`); } catch { /* the walk stopped before it */ }
}
console.log(bad === 0 ? "walk passed" : `walk: ${bad} failed`); process.exitCode = bad === 0 ? 0 : 1; setTimeout(() => process.exit(), 8000).unref();
