// The gate's proof that it catches what it is for, run before every check (tests/ui/run.mjs):
// planted fill+bar, a bar on a rounded box and a hover that adds both must each fail the state
// rule; the clean controls beside them (an underline tab, a filled pill, rounded bordered buttons
// and cards, a focus ring) must pass; a name 3px low and a ref whose ellipsis box drops its baseline
// must fail the baseline rule while a clean line passes; and a 1px shift must fail the visual diff
// while an unchanged reshoot passes. No host needed: fixtures in a blank page. Returns a list of failures (empty = ok).
import { baselineRule } from "./rule.mjs";
import { AGREE_FRAMES, capture, captures, checkStates, compare, settle } from "./shoot.mjs";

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
  /* the baseline rule: a name and a ref in running text, on the line's baseline */
  .who { display: inline-flex; align-items: baseline; gap: 4px; max-width: 100%; }
  .who > .mark { align-self: center; display: inline-grid; place-items: center; width: 20px; height: 20px; font-size: 10px; line-height: 1; background: #446; color: #fff; }
  .who > a { min-width: 0; overflow: clip; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .ref { display: inline-block; max-width: 100%; overflow: clip; text-overflow: ellipsis; white-space: nowrap; font: 12px/18px ui-monospace, monospace; padding: 0 4px; background: #eef; }
  /* planted: the name 3px low */
  .low .who { position: relative; top: 3px; }
  /* planted: the old ellipsis box (overflow: hidden puts an inline-block's baseline at its bottom edge) */
  .hidden .ref { overflow: hidden; }
  .count { display: inline-block; padding: 0 6px; border-radius: 9px; font-size: 12px; line-height: 18px; background: #eee; vertical-align: 0.1em; }
  /* planted: a count 3px below the cap-height middle of its line */
  .countlow .count { position: relative; top: 3px; }
  /* an icon in text, centered on the cap height of 14px text (its middle 8px above its bottom) */
  .ico { width: 16px; height: 16px; vertical-align: -3px; }
  /* planted: the icon 3px low */
  .iconlow .ico { position: relative; top: 3px; }
  /* planted: a mark 3px below the name's middle */
  .sunk .who > .mark { position: relative; top: 3px; }
`;

const page = (body) => `<!doctype html><html><head><style>${CSS}</style></head><body>${body}</body></html>`;
const CLEAN = `
  <nav aria-label="clean tabs"><a class="tab" href="#a" aria-current="page">Code</a><a class="tab" href="#b">Issues</a></nav>
  <nav aria-label="clean pills"><a class="pill" href="#c" aria-current="page">Open</a><a class="pill" href="#d">Closed</a></nav>
  <p><button class="btn">Save</button> <button class="btn ring" aria-pressed="true">Watch</button></p>
  <div class="card"><a href="#e">A link in a card</a></div>`;
/** Captures the self-test takes: base, unchanged reshoot, 1px shift, faint fill, late raster and its
 * reference, a page that never settles (tests/ui/run.mjs --dry-run). */
export const SELFTEST_CAPTURES = 7;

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
    // The baseline rule: names and refs on the line's baseline pass; 3px low, or an ellipsis box
    // that puts its baseline at its bottom edge, fails.
    const line = (cls) => `<p class="${cls}">Merged by <span class="who"><span class="mark">A</span><a href="#n">ada-lovelace</a></span> into <code class="ref">main</code> today.</p><p class="${cls}">Open <span class="count">3</span></p><p class="${cls}"><svg class="ico" aria-hidden="true" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/></svg> 2 comments</p>`;
    await p.setContent(page(line("")));
    const ok = await p.evaluate(baselineRule, {});
    if (ok.length) fails.push(`baseline rule on a clean line: ${JSON.stringify(ok)}`);
    for (const [cls, name, want] of [["low", "a name 3px low", ".who"], ["hidden", "a ref with overflow: hidden", ".ref"], ["sunk", "a mark 3px below its name's middle", ".mark"], ["countlow", "a count 3px below its line's cap-height middle", ".count"], ["iconlow", "an icon 3px below its line's cap-height middle", "svg"]]) {
      await p.setContent(page(line(cls)));
      const found = await p.evaluate(baselineRule, {});
      if (!found.some((v) => v.selector.includes(want))) fails.push(`planted ${name}: not caught by the baseline rule (found: ${JSON.stringify(found)})`);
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
    // A planted flake: the first frame comes before a late raster (the card's text drawn after it,
    // as a code block's text was under load). capture() must retake and return the complete page,
    // the same as a capture of it at rest; a page that changes after every frame must fail it.
    const card = () => `<div class="card" style="width: 200px">A card</div>`;
    const lateText = () => p.evaluate(() => { document.querySelector(".card").append(" and its late text"); });
    await p.setContent(page(card()));
    await lateText();
    await settle(p);
    const complete = await capture(p);
    await p.setContent(page(card()));
    await settle(p);
    const before = captures.retakes;
    const late = await capture(p, { onFrame: (i) => i === 0 && lateText() });
    if (captures.retakes === before) fails.push("planted late raster: the frame before it was accepted without a retake");
    const lateDiff = compare(late, complete);
    if (!lateDiff.ok) fails.push(`planted late raster: capture() returned the incomplete frame (${lateDiff.why})`);
    let n = 0;
    const unsettled = await capture(p, { onFrame: () => p.evaluate((k) => { document.querySelector(".card").style.width = `${200 + k}px`; }, ++n) }).then(() => null, (e) => e);
    if (!unsettled) fails.push(`planted unsettled page: capture() accepted a frame though no two of ${AGREE_FRAMES} agreed`);
  } finally {
    await ctx.close();
  }
  return fails;
}
