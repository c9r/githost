// The gate's proof that it catches what it is for, run before every check (tests/ui/run.mjs):
// planted fill+bar, a bar on a rounded box and a hover that adds both must each fail the state
// rule; the clean controls beside them (an underline tab, a filled pill, rounded bordered buttons
// and cards, a focus ring) must pass; and a 1px shift must fail the visual diff while an unchanged
// reshoot passes. No host needed: fixtures in a blank page. Returns a list of failures (empty = ok).
import { capture, checkStates, compare, settle } from "./shoot.mjs";

const CSS = `
  body { margin: 0; padding: 24px; font: 14px/20px system-ui, sans-serif; background: #fff; color: #111; }
  nav { display: flex; gap: 8px; margin: 12px 0; border-bottom: 1px solid #ccc; }
  nav a { position: relative; display: inline-block; padding: 8px 12px; color: inherit; text-decoration: none; }
  /* clean: the underline tab, a bar on a straight edge, no fill */
  .tab[aria-current]::after { content: ""; position: absolute; left: 8px; right: 8px; bottom: -1px; height: 2px; background: #c33; }
  /* clean: a filled pill, no bar */
  .pill { border-radius: 999px; }
  .pill[aria-current] { background: #dde; }
  .pill:hover { background: #eef; }
  /* clean: rounded bordered button, card; focus ring as an outline and as a spread shadow */
  .btn { display: inline-block; border: 1px solid #999; border-radius: 6px; padding: 4px 12px; background: #f6f6f6; }
  .btn:focus-visible { outline: 2px solid #36c; outline-offset: 2px; }
  .ring:focus-visible { box-shadow: 0 0 0 3px #36c; }
  .card { border: 1px solid #ccc; border-radius: 8px; padding: 12px; }
  /* planted: fill and bar */
  .fillbar[aria-current] { background: #dde; }
  .fillbar[aria-current]::after { content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 2px; background: #c33; }
  /* planted: a bar on a rounded box */
  .roundbar { border-radius: 6px; }
  .roundbar[aria-current] { box-shadow: inset 0 -2px 0 #c33; }
  /* planted: a bar with rounded ends (the pinched underline) */
  .pinched[aria-current]::after { content: ""; position: absolute; left: 8px; right: 8px; bottom: -1px; height: 2px; background: #c33; border-radius: 2px; }
  /* planted: a hover that adds a fill and a bar to an item at rest */
  .hoverboth:hover { background: #eee; border-bottom: 2px solid #c33; }
`;

const page = (body) => `<!doctype html><html><head><style>${CSS}</style></head><body>${body}</body></html>`;
const CLEAN = `
  <nav aria-label="clean tabs"><a class="tab" href="#a" aria-current="page">Code</a><a class="tab" href="#b">Issues</a></nav>
  <nav aria-label="clean pills"><a class="pill" href="#c" aria-current="page">Open</a><a class="pill" href="#d">Closed</a></nav>
  <p><button class="btn">Save</button> <button class="btn ring" aria-pressed="true">Watch</button></p>
  <div class="card"><a href="#e">A link in a card</a></div>`;
/** Captures the self-test takes: base, unchanged reshoot, 1px shift, faint fill (tests/ui/run.mjs --dry-run). */
export const SELFTEST_CAPTURES = 4;

const PLANTS = [
  { name: "fill and bar on a current item", body: `<nav><a class="fillbar" href="#x" aria-current="page">Pulls</a></nav>`, want: "fill and bar" },
  { name: "bar on a rounded box", body: `<nav><a class="roundbar" href="#y" aria-current="page">Actions</a></nav>`, want: "bar on a rounded element" },
  { name: "bar with rounded ends", body: `<nav><a class="pinched" href="#w" aria-current="page">Wiki</a></nav>`, want: "bar with rounded ends" },
  { name: "hover adds fill and bar", body: `<nav><a class="hoverboth" href="#z">Wiki</a></nav>`, want: "fill and bar", state: "hover" },
];

export async function selfTest(browser) {
  const fails = [];
  const ctx = await browser.newContext({ viewport: { width: 640, height: 400 }, deviceScaleFactor: 1 });
    ctx.setDefaultTimeout(120_000); // a loaded machine (the gate runs beside its other suites)
  try {
    const p = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    await p.setContent(page(CLEAN));
    const clean = await checkStates(p, cdp);
    if (clean.length) fails.push(`clean controls reported: ${clean.map((v) => `${v.selector} ${v.problem} (${v.indicators.join(", ")})`).join("; ")}`);
    for (const t of PLANTS) {
      await p.setContent(page(CLEAN + t.body));
      const found = await checkStates(p, cdp);
      const hit = found.find((v) => v.problem === t.want && (!t.state || v.states.includes(t.state)));
      if (!hit) fails.push(`planted ${t.name}: not caught (found: ${JSON.stringify(found)})`);
      else if (found.length !== 1) fails.push(`planted ${t.name}: expected one violation, found ${found.length}`);
    }
    // The visual diff: an unchanged reshoot passes, a box moved 1px down fails.
    const shot = async (shift) => {
      await p.setContent(page(`<div class="card" style="position: relative; top: ${shift}px; width: 200px">A card</div>`));
      await settle(p);
      return capture(p);
    };
    const base = await shot(0);
    const same = compare(await shot(0), base);
    if (!same.ok) fails.push(`unchanged reshoot failed the diff: ${same.why}`);
    const moved = compare(await shot(1), base);
    if (moved.ok) fails.push("a 1px shift passed the diff");
    // A faint fill (a token a few steps lighter) must fail too.
    await p.setContent(page(`<div class="card" style="position: relative; top: 0px; width: 200px; background: rgb(250, 250, 251)">A card</div>`));
    await settle(p);
    const faint = compare(await capture(p), base);
    if (faint.ok) fails.push("a faint background change passed the diff");
  } finally {
    await ctx.close();
  }
  return fails;
}
