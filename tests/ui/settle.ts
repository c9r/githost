// The docs' illustrations (scripts/docs-shots.ts, through scripts/ui-shots.ts --docs): a page read
// as it would be at the seed's own "now", and a fingerprint of its first screen, so a later run on
// another commit can tell whether the shot would change without comparing pixels.
import { createHash } from "node:crypto";
import type { Page } from "playwright-core";
import { freezeTimes } from "./shoot.ts";

/** The host a docs illustration shows in place of the serve's 127.0.0.1:<port>. */
export const SHOWN_HOST = "githost.example";

/**
 * What differs between two seedings of the same commit, made to read the same: relative times
 * read at `now` (the seed's SEED_NOW), and the serve's port in clone URLs. Unlike the UI gate's
 * normalize(), nothing is masked and text stays smoothed: these images are for people.
 */
export async function settle(page: Page, now: number): Promise<void> {
  // A client island renders after load; the first screen's must have before anything is read.
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("astro-island[ssr]")].every((el) => {
        const r = el.getBoundingClientRect();
        return r.bottom <= 0 || r.top >= innerHeight;
      }),
    undefined,
    // Generous: four pages load at once, on a machine that may be busy.
    { timeout: 60000 },
  );
  // Content still being drawn (a Mermaid diagram) says so with aria-busy, as the UI gate waits for.
  await page.waitForFunction(
    () => document.querySelector('[aria-busy="true"]') === null,
    undefined,
    { timeout: 60000 },
  );
  await freezeTimes(page, now);
  await page.evaluate((host) => {
    const fix = (t: string): string =>
      t.replace(/\b(127\.0\.0\.1|localhost):\d+/g, host);
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n !== null; n = walk.nextNode()) {
      const t = n as Text;
      const v = fix(t.data);
      if (v !== t.data) t.data = v;
    }
    for (const el of document.querySelectorAll<
      HTMLInputElement | HTMLTextAreaElement
    >("input, textarea")) {
      const v = fix(el.value);
      if (v !== el.value) el.value = v;
    }
  }, SHOWN_HOST);
}

/**
 * A digest of what the first screen shows: for each element in the viewport, its tag, box, own
 * text, the styles that color and set it, its pseudo-elements, and what an image or icon draws.
 * Two pages with the same digest draw the same first screen, give or take anti-aliasing. Text the
 * host makes on its own clock (ids of the commits it makes, elapsed times) is left out of the text;
 * a box it widens still counts. Every <time> is measured with the same words: the host's clock runs
 * on in real time while the seed works, so "1 min ago" can be "2 min ago" in another seeding of
 * the same commit. `lines` is what was hashed, one element a line, to see what changed.
 */
export async function fingerprint(
  page: Page,
): Promise<{ digest: string; lines: string }> {
  const lines = await page.evaluate(() => {
    // Every <time> measured with the same words, then given its own back (the shot shows those).
    const times = [...document.querySelectorAll("time")].map(
      (t) => [t, t.textContent] as const,
    );
    for (const [t] of times) t.textContent = "time";
    const STYLES = [
      "display",
      "visibility",
      "opacity",
      "color",
      "background-color",
      "background-image",
      "border-top",
      "border-right",
      "border-bottom",
      "border-left",
      "border-radius",
      "box-shadow",
      "outline",
      "font-family",
      "font-size",
      "font-weight",
      "font-style",
      "line-height",
      "letter-spacing",
      "text-decoration-line",
      "text-transform",
      "fill",
      "stroke",
    ];
    const fix = (t: string): string =>
      t
        .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g, (m) =>
          "0".repeat(m.length),
        )
        .replace(/\b\d+ h \d\d m\b/g, "H")
        .replace(/\b\d+ m \d\d s\b/g, "M")
        .replace(/\s+/g, " ")
        .trim();
    const out: string[] = [];
    for (const el of document.body.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      const offScreen =
        r.width === 0 ||
        r.height === 0 ||
        r.bottom <= 0 ||
        r.top >= innerHeight ||
        r.right <= 0 ||
        r.left >= innerWidth;
      if (offScreen) continue;
      // Inside a diagram (below): the diagram's own line stands for it.
      const owner = el instanceof SVGElement ? el.ownerSVGElement : null;
      if (owner !== null) {
        const o = owner.getBoundingClientRect();
        if (o.width > 64 || o.height > 64) continue;
      }
      const cs = getComputedStyle(el);
      const text = [...el.childNodes]
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent ?? "")
        .join("");
      const pseudo = (["::before", "::after"] as const)
        .map((p) => {
          const s = getComputedStyle(el, p);
          return s.content === "none" || s.content === "normal"
            ? ""
            : `${p}${s.content} ${s.color} ${s.backgroundColor}`;
        })
        .join("");
      const drawn =
        el instanceof HTMLImageElement
          ? new URL(el.currentSrc, location.href).pathname
          : el instanceof SVGSVGElement && (r.width > 64 || r.height > 64)
            ? // A diagram (Mermaid's hand-drawn look draws its strokes at random each time): its
              // words and box count, its paths don't.
              `svg:${el.textContent ?? ""}`
            : el instanceof SVGSVGElement
              ? // An icon's ids are made fresh each render (IdentityMark's clip and filter): they
                // name, they don't draw.
                el.innerHTML
                  .replace(/\sid="[^"]*"/g, "")
                  .replace(/url\(#[^)]*\)/g, "url(#)")
              : el instanceof HTMLInputElement ||
                  el instanceof HTMLTextAreaElement
                ? `${fix(el.value)}|${el.placeholder}`
                : "";
      out.push(
        [
          el.tagName,
          // The box as far as the first screen shows it: what runs on below the fold isn't in the shot.
          Math.round(Math.max(r.left, 0)),
          Math.round(Math.max(r.top, 0)),
          Math.round(Math.min(r.right, innerWidth)),
          Math.round(Math.min(r.bottom, innerHeight)),
          // An id that's all digits has no letter to tell it from a number: in a link to a commit,
          // any 7-40 hex token is an id (as the UI gate's normalize() has it).
          el.closest(
            'a[href*="/commit/"], a[href*="/commits/"], a[href*="/tree/"], a[href*="/blob/"]',
          ) === null
            ? fix(text)
            : fix(text).replace(/\b[0-9a-f]{7,40}\b/g, (m) =>
                "0".repeat(m.length),
              ),
          STYLES.map((k) => cs.getPropertyValue(k)).join("|"),
          pseudo,
          drawn,
        ].join("\t"),
      );
    }
    for (const [t, text] of times) t.textContent = text;
    return out.join("\n");
  });
  return {
    digest: createHash("sha256").update(lines).digest("hex").slice(0, 32),
    lines,
  };
}

/** Each relative <time> that reads forward ("in 6 min"), with its datetime: what a shot read at
 * SEED_NOW shows of anything recorded after the seed's story ends. */
export async function futureTimes(page: Page): Promise<string[]> {
  return await page.evaluate(() =>
    [...document.querySelectorAll("time[datetime]")]
      .filter((t) => /^in[ \u00a0]/.test((t.textContent ?? "").trim()))
      .map(
        (t) =>
          `"${(t.textContent ?? "").trim()}" (${t.getAttribute("datetime") ?? ""}) in "${(t.closest("li, tr, article, section")?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80)}"`,
      ),
  );
}
