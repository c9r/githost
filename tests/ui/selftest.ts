// The gate's proof that it catches what it is for, run before every check (tests/ui/run.ts):
// a name 3px low, a ref whose ellipsis box drops its baseline, a mark, count and icon 3px off
// their text's middle, and a row's label centered on the chip beside it must fail the baseline
// rule while a clean line passes; a pill hanging under the heading beside it must fail the seat
// rule; a page wider than its
// viewport must fail the overflow check while clean controls (tabs, pills, buttons, a card) pass;
// and a 1px shift must fail the visual diff while an unchanged reshoot passes. No host needed:
// fixtures in a blank page. Returns a list of failures (empty = ok).
import type { Browser } from "playwright-core";
import {
  baselineRule,
  centerRule,
  overflowRule,
  seatRule,
  tagHidden,
  trailRule,
} from "./rule.ts";
import { AGREE_FRAMES, capture, captures, compare, settle } from "./shoot.ts";

const CSS = `
  body { margin: 0; padding: 24px; font: 14px/20px system-ui, sans-serif; background: #fff; color: #111; }
  nav { display: flex; gap: 8px; margin: 12px 0; border-bottom: 1px solid #ccc; }
  nav a { position: relative; display: inline-block; padding: 8px 12px; color: inherit; text-decoration: none; }
  /* clean controls: an underline tab, a filled pill, bordered buttons, a card */
  .tab[aria-current]::after { content: ""; position: absolute; left: 8px; right: 8px; bottom: -1px; height: 2px; background: #c33; }
  .pill { border-radius: 999px; }
  .pill[aria-current] { background: #dde; }
  .pill:hover { background: #eef; }
  .btn { display: inline-block; border: 1px solid #999; border-radius: 6px; padding: 4px 12px; background: #f6f6f6; }
  .btn:focus-visible { outline: 2px solid #36c; outline-offset: 2px; }
  .card { border: 1px solid #ccc; border-radius: 8px; padding: 12px; }
  /* the baseline rule: a name and a ref in running text, on the line's baseline */
  .who { display: inline-flex; align-items: baseline; gap: 4px; max-width: 100%; }
  .who > .mark { align-self: baseline; display: inline-grid; place-items: center; width: 20px; height: 20px; font-size: 10px; line-height: 1; background: #446; color: #fff; }
  .who > a { min-width: 0; overflow: clip; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .ref { display: inline-block; max-width: 100%; overflow: clip; text-overflow: ellipsis; white-space: nowrap; font: 12px/18px ui-monospace, monospace; padding: 0 4px; background: #eef; }
  /* planted: the name 3px low */
  .low .who { position: relative; top: 3px; }
  /* planted: the old ellipsis box (overflow: hidden puts an inline-block's baseline at its bottom edge) */
  .hidden .ref { overflow: hidden; }
  .count { display: inline-block; padding: 0 6px; border-radius: 9px; font-size: 12px; line-height: 18px; background: #eee; vertical-align: baseline; }
  /* planted: a count 3px below its line's baseline */
  .countlow .count { position: relative; top: 3px; }
  /* an icon in text, centered on the cap height of 14px text (its middle 8px above its bottom) */
  .ico { width: 16px; height: 16px; vertical-align: -3px; }
  /* planted: the icon 3px low */
  .iconlow .ico { position: relative; top: 3px; }
  /* a row: a label beside a chip with an avatar, the texts on one baseline, the avatar centered */
  .row-t { display: flex; align-items: baseline; gap: 6px; }
  .chip { display: inline-flex; align-items: baseline; gap: 4px; padding: 2px 8px 2px 2px; border-radius: 999px; background: #eef; font-size: 12px; line-height: 18px; }
  .chip > .av { align-self: center; width: 24px; height: 24px; border-radius: 50%; background: #446; }
  /* planted: the row centered, as Blame's "Pushed by" strip was */
  .rowcenter .row-t, .rowcenter .chip { align-items: center; }
  /* planted: a mark 3px below the name's middle */
  .sunk .who > .mark { position: relative; top: 3px; }
`;

const page = (body: string): string =>
  `<!doctype html><html><head><style>${CSS}</style></head><body>${body}</body></html>`;
const CLEAN = `
  <nav aria-label="clean tabs"><a class="tab" href="#a" aria-current="page">Code</a><a class="tab" href="#b">Issues</a></nav>
  <nav aria-label="clean pills"><a class="pill" href="#c" aria-current="page">Open</a><a class="pill" href="#d">Closed</a></nav>
  <p><button class="btn">Save</button> <button class="btn" aria-pressed="true">Watch</button></p>
  <div class="card"><a href="#e">A link in a card</a></div>`;
/** Captures the self-test takes: base, unchanged reshoot, 1px shift, faint fill, late raster and its
 * reference, a page that never settles (tests/ui/run.ts --dry-run). */
export const SELFTEST_CAPTURES = 7;

export async function selfTest(browser: Browser): Promise<string[]> {
  const fails: string[] = [];
  const ctx = await browser.newContext({
    viewport: { width: 640, height: 400 },
    deviceScaleFactor: 1,
  });
  ctx.setDefaultTimeout(120_000); // a loaded machine (the gate runs beside its other suites)
  try {
    const p = await ctx.newPage();
    // Overflow: clean controls fit 640px; a 900px-wide box in them doesn't, and is named.
    await p.setContent(page(CLEAN));
    const fits = await p.evaluate(overflowRule);
    if (fits !== null)
      fails.push(
        `clean controls reported as overflowing: ${JSON.stringify(fits)}`,
      );
    await p.setContent(
      page(CLEAN + `<pre class="wide" style="width: 900px">a long line</pre>`),
    );
    const wide = await p.evaluate(overflowRule);
    if (wide === null)
      fails.push(
        "planted a page wider than its viewport: not caught by the overflow check",
      );
    else if (!wide.culprits.some((c) => c.includes("pre.wide")))
      fails.push(
        `planted a page wider than its viewport: the culprit isn't named (${JSON.stringify(wide)})`,
      );
    // The baseline rule: names and refs on the line's baseline pass; 3px low, or an ellipsis box
    // that puts its baseline at its bottom edge, fails.
    const line = (cls: string): string =>
      `<p class="${cls}">Merged by <span class="who"><span class="mark">A</span><a href="#n">ada-lovelace</a></span> into <code class="ref">main</code> today.</p><p class="${cls}">Open <span class="count">3</span></p><p class="${cls}"><svg class="ico" aria-hidden="true" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/></svg> 2 comments</p><div class="${cls}"><div class="row-t"><span>Pushed by</span><span class="chip"><span class="av"></span><span>builder-7</span></span></div></div>`;
    await p.setContent(page(line("")));
    const ok = await p.evaluate(baselineRule, {});
    if (ok.length > 0)
      fails.push(`baseline rule on a clean line: ${JSON.stringify(ok)}`);
    for (const [cls, name, want] of [
      ["low", "a name 3px low", ".who"],
      ["hidden", "a ref with overflow: hidden", ".ref"],
      ["sunk", "a mark whose letter is 3px below its name's baseline", ".mark"],
      ["countlow", "a count 3px below its line's baseline", ".count"],
      ["iconlow", "an icon 3px below its line's cap-height middle", "svg"],
      ["rowcenter", "a label centered on the chip beside it in a row", ".chip"],
    ] as const) {
      await p.setContent(page(line(cls)));
      const found = await p.evaluate(baselineRule, {});
      if (!found.some((v) => v.selector.includes(want)))
        fails.push(
          `planted ${name}: not caught by the baseline rule (found: ${JSON.stringify(found)})`,
        );
    }
    // A pill beside a heading: words on its baseline, box inside its line from cap height to
    // descenders, passes; a 32px pill whose words share the baseline but whose box hangs under the
    // heading's descenders (the session page's "Out of budget", 2026-12-14) fails the seat rule.
    const head = (pad: number): string =>
      `<main><div style="display:flex;align-items:baseline;gap:12px"><h1 style="margin:0;font-size:24px;line-height:30px">atlas: duplicates.md</h1><span class="state" style="display:inline-flex;align-items:baseline;padding:${pad}px 12px;border:1px solid #c96;border-radius:999px;font-size:14px;line-height:18px">Out of budget</span></div></main>`;
    await p.setContent(page(head(0)));
    const seated = await p.evaluate(seatRule, {});
    if (seated.length > 0)
      fails.push(
        `seat rule on a pill inside its heading's line: ${JSON.stringify(seated)}`,
      );
    await p.setContent(page(head(6)));
    if ((await p.evaluate(seatRule, {})).length === 0)
      fails.push(
        "planted a 32px pill hanging under its heading's descenders: not caught by the seat rule",
      );
    // A label beside a list row's 16px name, centered on its own words, passes: it can't fit inside
    // the name's line and stay legible (rule.ts, seatRule).
    await p.setContent(
      page(
        `<main><p style="margin:0;font-size:16px;line-height:24px"><a href="#">orbit</a> <span class="label" style="display:inline-flex;align-items:baseline;padding:0 8px;min-height:20px;border:1px solid #999;border-radius:999px;font-size:12px;line-height:18px">admin</span></p></main>`,
      ),
    );
    const row = await p.evaluate(seatRule, {});
    if (row.length > 0)
      fails.push(
        `seat rule on a label beside a list row's name: ${JSON.stringify(row)}`,
      );
    // An icon button whose name is visually hidden (clip-path: inset(50%), 1px, kept for screen
    // readers) passes the center rule: the 1px name isn't measured. Shown, the same words sitting
    // 8px low fail it.
    const display = (hidden: boolean): string =>
      `<main><button style="display:inline-flex;align-items:flex-start;height:32px;padding:0 8px;border:1px solid #999;background:#eee"><svg width="16" height="16" style="align-self:center"></svg><span style="${hidden ? "position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap" : "margin-top:14px;font-size:12px;line-height:16px"}">Display</span></button></main>`;
    await p.setContent(page(display(true)));
    await p.evaluate(tagHidden);
    const hiddenName = await p.evaluate(centerRule, {});
    if (hiddenName.length > 0)
      fails.push(
        `center rule on an icon button whose name is visually hidden: ${JSON.stringify(hiddenName)}`,
      );
    await p.setContent(page(display(false)));
    await p.evaluate(tagHidden);
    if ((await p.evaluate(centerRule, {})).length === 0)
      fails.push(
        "planted a button whose shown words sit 8px below its middle: not caught by the center rule",
      );
    // A board column's head over its cards: the title 12px in and its + button's box on the cards'
    // outer edge passes (the cards draw the column's edge); a + beside an undrawn 28px slot (a
    // rename pencil's, hidden) ends 36px in from it, and fails the trailing-edge rule (the owner's
    // catch, 2026-12-14).
    const column = (slot: boolean): string =>
      `<main><div class="page"><section style="width:300px"><div style="display:flex;align-items:center;gap:8px;padding:0 0 0 12px;height:32px"><h2 style="margin:0;font-size:16px">Doing</h2><span class="count" style="font-size:14px">3</span><button style="margin-left:auto;width:28px;height:28px">+</button>${slot ? '<span style="width:28px;height:28px;display:inline-block;visibility:hidden"><button style="width:28px;height:28px">e</button></span>' : ""}</div><ol style="margin:0;padding:0;list-style:none"><li style="border:1px solid #999;border-radius:8px;padding:8px">A card</li></ol></section></div></main>`;
    await p.setContent(page(column(false)));
    const trails = await p.evaluate(trailRule, {});
    if (trails.length > 0)
      fails.push(
        `trailing-edge rule on a column head whose + ends on its cards' edge: ${JSON.stringify(trails)}`,
      );
    await p.setContent(page(column(true)));
    if ((await p.evaluate(trailRule, {})).length === 0)
      fails.push(
        "planted a column head whose + sits beside an undrawn slot, 36px in from its cards' edge: not caught by the trailing-edge rule",
      );
    // An empty column: its head over a muted note, no cards, ends where its neighbors' heads do (on
    // the edge cards would draw), and isn't held to the note (projects-ux, 2026-12-16).
    await p.setContent(
      page(
        `<main><div class="page"><section style="width:300px"><div style="display:flex;align-items:center;gap:8px;padding:0 0 0 21px;height:32px"><h2 style="margin:0;font-size:16px">Waiting</h2><span class="count" style="font-size:14px">0</span><button style="margin-left:auto;width:28px;height:28px">+</button></div><p class="muted" style="margin:0;font-size:13px">No issues here</p></section></div></main>`,
      ),
    );
    const note = await p.evaluate(trailRule, {});
    if (note.length > 0)
      fails.push(
        `trailing-edge rule on an empty column's head over its muted note: ${JSON.stringify(note)}`,
      );
    // The visual diff: an unchanged reshoot passes, a box moved 1px down fails.
    const shot = async (shift: number): Promise<Buffer> => {
      await p.setContent(
        page(
          `<div class="card" style="position: relative; top: ${shift}px; width: 200px">A card</div>`,
        ),
      );
      await settle(p);
      return capture(p);
    };
    const base = await shot(0);
    const same = compare(await shot(0), base);
    if (!same.ok) fails.push(`unchanged reshoot failed the diff: ${same.why}`);
    const moved = compare(await shot(1), base);
    if (moved.ok) fails.push("a 1px shift passed the diff");
    // A faint fill (a token a few steps lighter) must fail too.
    await p.setContent(
      page(
        `<div class="card" style="position: relative; top: 0px; width: 200px; background: rgb(250, 250, 251)">A card</div>`,
      ),
    );
    await settle(p);
    const faint = compare(await capture(p), base);
    if (faint.ok) fails.push("a faint background change passed the diff");
    // A planted flake: the first frame comes before a late raster (the card's text drawn after it,
    // as a code block's text was under load). capture() must retake and return the complete page,
    // the same as a capture of it at rest; a page that changes after every frame must fail it.
    const card = () => `<div class="card" style="width: 200px">A card</div>`;
    const lateText = () =>
      p.evaluate(() => {
        const c = document.querySelector(".card");
        if (c === null) throw new Error("no .card");
        c.append(" and its late text");
      });
    await p.setContent(page(card()));
    await lateText();
    await settle(p);
    const complete = await capture(p);
    await p.setContent(page(card()));
    await settle(p);
    const before = captures.retakes;
    const late = await capture(p, { onFrame: (i) => i === 0 && lateText() });
    if (captures.retakes === before)
      fails.push(
        "planted late raster: the frame before it was accepted without a retake",
      );
    const lateDiff = compare(late, complete);
    if (!lateDiff.ok)
      fails.push(
        `planted late raster: capture() returned the incomplete frame (${lateDiff.why})`,
      );
    let n = 0;
    const refused = await capture(p, {
      onFrame: () =>
        p.evaluate((k) => {
          const c = document.querySelector<HTMLElement>(".card");
          if (c === null) throw new Error("no .card");
          c.style.width = `${200 + k}px`;
        }, ++n),
    }).then(
      () => false,
      () => true,
    );
    if (!refused)
      fails.push(
        `planted unsettled page: capture() accepted a frame though no two of ${AGREE_FRAMES} agreed`,
      );
  } finally {
    await ctx.close();
  }
  return fails;
}
