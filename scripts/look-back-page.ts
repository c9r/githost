// back-page's frames on the seeded demo, for a shared turn. This branch only; never merged.
// node scripts/look-back-page.ts <base> <seed.json> <out folder> <folder of playwright-core> <folder of playwright-core for WebKit>
// A browser that can't start, or a page that fails, is printed, and the rest go on.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const [base = "", seedPath = "", outDir = "", pwDir = "", wkDir = pwDir] = process.argv.slice(2);
const BASE = base.replace(/\/$/, "");
const OUT = resolve(outDir);
mkdirSync(OUT, { recursive: true });
const seed = JSON.parse(readFileSync(seedPath, "utf8")) as { token: string; pulls: { radius: number } };
const pull = `/geo/atlas/pull/${seed.pulls.radius}`;

type Jar = Map<string, string>;
const cookie = (j: Jar) => [...j].map(([k, v]) => `${k}=${v}`).join("; ");
async function call(j: Jar, method: string, url: string, form?: Record<string, string>) {
  const r = await fetch(new URL(url, BASE), {
    method, redirect: "manual",
    headers: { cookie: cookie(j), origin: BASE, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    ...(form ? { body: new URLSearchParams(form).toString() } : {}),
  });
  if (new URL(url, BASE).origin === BASE)
    for (const c of r.headers.getSetCookie()) { const kv = c.split(";")[0]!; const i = kv.indexOf("="); j.set(kv.slice(0, i), kv.slice(i + 1)); }
  return r;
}
async function signIn(who: string): Promise<Jar> {
  const j: Jar = new Map();
  const idp = (await call(j, "POST", "/signin/oidc", { intent: "signin" })).headers.get("location") ?? "";
  const back = (await call(j, "GET", `${idp}&mock_user=${who}`)).headers.get("location") ?? "";
  console.log("sign in", who, (await call(j, "GET", back)).status);
  return j;
}

const browsers: Record<string, any> = {};
for (const [name, dir, start] of [
  ["chromium", pwDir, (p: any) => p.chromium.connectOverCDP(process.env["PROGRAM_BROWSER"])],
  ["webkit", wkDir, (p: any) => p.webkit.connect(process.env["PROGRAM_WEBKIT"])],
] as const)
  try { browsers[name] = await start(createRequire(join(resolve(dir), "x.js"))("playwright-core")); }
  catch (e) { console.log("NO", name, String(e).slice(0, 300)); }

async function shoot(j: Jar, path: string, label: string, widths: number[], only?: string) {
  for (const [engine, b] of Object.entries(browsers)) {
    if (only !== undefined && only !== engine) continue;
    for (const colorScheme of ["light", "dark"]) for (const width of widths) {
      const file = `${label}.${engine}.${colorScheme}.${width}.png`;
      let ctx: any;
      try {
        ctx = await b.newContext({ viewport: { width, height: 900 }, colorScheme });
        await ctx.addCookies([...j].map(([name, value]) => ({ name, value, url: BASE })));
        const p = await ctx.newPage();
        const errs: string[] = [];
        p.on("console", (m: any) => m.type() === "error" && errs.push(m.text()));
        const r = await p.goto(BASE + path, { waitUntil: "load" });
        await p.evaluate(() => document.fonts.ready);
        const m = await p.evaluate(() => ({ h: document.documentElement.scrollHeight, over: document.documentElement.scrollWidth - innerWidth }));
        await p.setViewportSize({ width, height: Math.min(m.h, 6000) });
        if (engine === "webkit") writeFileSync(join(OUT, file), await p.screenshot());
        else {
          const c = await ctx.newCDPSession(p);
          const frame = new Promise<string>((ok) => c.on("Page.screencastFrame", (f: any) => ok(f.data)));
          await p.waitForTimeout(300);
          await c.send("Page.startScreencast", { format: "png" });
          await p.evaluate(() => { document.body.style.opacity = ".999"; });
          writeFileSync(join(OUT, file), Buffer.from(await Promise.race([frame, new Promise<never>((_, no) => setTimeout(() => no(new Error("no frame in 20 s")), 20_000))]), "base64"));
        }
        console.log(file, r.status(), "overflow", m.over, "height", m.h, errs.join(" | "));
      } catch (e) { console.log("FAILED", file, String(e).slice(0, 300)); }
      await ctx?.close().catch(() => {});
    }
  }
}

/** A live session for scout on a computer of ines's, as the web suite makes one. */
async function startScout(j: Jar) {
  const list = "/settings/runners";
  const made = await (await call(j, "POST", list, { action: "register", name: "desk", capacity: "2" })).text();
  const token = /value="(ghn_[^"]+)"/.exec(made)?.[1];
  const id = new RegExp(`href="${list}/([0-9a-f]{16})"`).exec(await (await call(j, "GET", list)).text())?.[1] ?? "";
  const s = await call(j, "POST", "/agents/ines/scout?tab=sessions", { action: "start", runner: id, goal: "", message: "Warm the tiles." });
  console.log("computer", id, token !== undefined, "start", s.status);
  const runner = async (path: string, body: unknown) => {
    const r = await fetch(`${BASE}/api/runner${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    console.log(path, r.status);
    return r.status === 200 ? ((await r.json()) as any) : {};
  };
  const { job } = await runner("/jobs/take", { wait: 0 });
  if (job) await runner(`/jobs/${job.id}/ack`, { ok: true, native_id: "n-1", workdir: "/tmp/x" });
}

const ines = await signIn("ines");
for (const path of ["/agents", "/geo/orbit/standing", pull]) {
  const r = await call(ines, "GET", path);
  console.log(path, r.status, [...r.headers].filter(([k]) => /subrequest/i.test(k)).map(([k, v]) => `${k}: ${v}`).join(" "));
}
await shoot(ines, "/agents", "mix", [390, 1440]);
await shoot(ines, "/agents?all=1", "all", [1440], "chromium");
await shoot(ines, "/geo/orbit/standing", "standing", [390, 1440]);
const ok = await fetch(`${BASE}/api/v3/repos/geo/atlas/pulls/${seed.pulls.radius}/reviews`, { method: "POST", headers: { authorization: `Bearer ${seed.token}`, "content-type": "application/json" }, body: JSON.stringify({ event: "APPROVE" }) });
console.log("approve", ok.status);
await shoot(ines, pull, "merge", [360, 1440]);
// rhea's one agent has said nothing and has nothing open.
await shoot(await signIn("rhea"), "/agents", "quiet", [390, 1440]);
await startScout(ines).catch((e: unknown) => console.log("FAILED start", String(e)));
await shoot(ines, "/agents", "label", [390, 1440], "chromium");
for (const b of Object.values(browsers)) await b.close();
