// Critter avatars: each person's and agent's creature, from brand's colony kit (./colony.ts). Pure: a
// name in, SVG out, the same bytes on the server and in an island, so a page of avatars costs no
// subrequests and stays inline (about 2 KB a person or agent with both moods, and gzip folds repeats).
//
// Both moods are drawn and CSS shows the one for the page's scheme (components.css, ".mark.critter"):
// the day creature by day, the night one by night, each drawn for its own light. The kit clips each to
// its kind's shape (round for a person, a slab for an agent), and the mark's ground, a 4% wash of our ink
// over whatever is beneath it, fills that shape (tokens.css --critter-ground), so the shape is there
// without color. By night the kit's tile glow is left out (glow: false): on githost's charcoal it read
// as a lit box behind every agent; the creature's own lights still bloom.
import { individual } from "./colony";

/** A person's or an agent's creature at a size, day and night, as two SVG strings. Decorative (aria-hidden). */
export function critter(
  name: string,
  person: boolean,
  size: number,
  id: string,
): { day: string; night: string } {
  const draw = (mode: "day" | "night") =>
    individual(name, person ? "person" : "agent", mode, size, {
      ground: "none",
      shape: person ? "round" : "slab",
      glow: false,
      id: `${id}${mode[0]}`,
    }).replace("<svg ", `<svg class="cr-${mode}" `);
  return { day: draw("day"), night: draw("night") };
}

// One id per drawn avatar, so a creature never borrows its clip or blur from a copy of itself in a
// closed menu or in the other mood's hidden SVG.
let seq = 0;
export const critterId = (): string =>
  `cr${(seq = (seq + 1) % 0x7fffffff).toString(36)}`;

/**
 * A page's creatures, each drawn once: the middleware opens it before a page renders and writes it
 * before `</body>` as the page streams out (withSprite), and every IdentityMark of the same name, kind
 * and size is then a `<use>` of that one drawing, day and night. A long page drew each agent once per
 * row (124 marks, 339 KB of a 544 KB issue list); now once per page. Where none is open (a server
 * island, an error page), or once it's written, a mark is drawn inline as before.
 *
 * Written as the stream passes `</body>`, not by Layout: Astro renders a page's components ahead of
 * the layout around them, so neither a layout's frontmatter nor its last line sees every mark first.
 * Everything before `</body>` in the stream has rendered, so every mark in it is in the sprite.
 */
export class CritterSprite {
  readonly #symbols = new Map<string, string>();
  readonly #ids = new Map<string, string>();
  #seq = 0;
  #closed = false;

  /** The `<use>` pair for a creature, drawing it into the sprite the first time; undefined once written. */
  use(
    name: string,
    person: boolean,
    size: number,
  ): { day: string; night: string } | undefined {
    if (this.#closed) return undefined;
    const key = `${person ? "p" : "a"}${size}:${name}`;
    let id = this.#ids.get(key);
    if (id === undefined) {
      id = `crs${(this.#seq += 1).toString(36)}`;
      this.#ids.set(key, id);
      const drawn = critter(name, person, size, id);
      this.#symbols.set(
        id,
        symbolOf(drawn.day, `${id}-d`) + symbolOf(drawn.night, `${id}-n`),
      );
    }
    const box = `viewBox="0 0 100 100" width="${size}" height="${size}" aria-hidden="true" focusable="false"`;
    return {
      day: `<svg class="cr-day" ${box}><use href="#${id}-d"/></svg>`,
      night: `<svg class="cr-night" ${box}><use href="#${id}-n"/></svg>`,
    };
  }

  /** The sprite's markup, once; after this every mark draws inline. */
  close(): string {
    this.#closed = true;
    if (this.#symbols.size === 0) return "";
    return `<svg class="critter-sprite" aria-hidden="true" focusable="false"><defs>${[...this.#symbols.values()].join("")}</defs></svg>`;
  }
}

/** A drawn creature's `<svg …>inner</svg>` as a `<symbol>` with its box, under `id`. */
function symbolOf(svg: string, id: string): string {
  const open = svg.indexOf(">");
  const inner = svg.slice(open + 1, svg.lastIndexOf("</svg>"));
  return `<symbol id="${id}" viewBox="0 0 100 100">${inner}</symbol>`;
}

/** `res` with `sprite` written just before its `</body>` (or at its end), when it's HTML. */
export function withSprite(res: Response, sprite: CritterSprite): Response {
  const type = res.headers.get("content-type") ?? "";
  if (res.body === null || !type.startsWith("text/html")) return res;
  const END = "</body>";
  let carry = "";
  let written = false;
  const insert = new TransformStream<string, string>({
    transform(chunk, out) {
      if (written) return out.enqueue(chunk);
      carry += chunk;
      const at = carry.indexOf(END);
      if (at >= 0) {
        out.enqueue(carry.slice(0, at) + sprite.close() + carry.slice(at));
        carry = "";
        written = true;
      } else if (carry.length > END.length) {
        out.enqueue(carry.slice(0, -END.length));
        carry = carry.slice(-END.length);
      }
    },
    flush(out) {
      out.enqueue(written ? carry : carry + sprite.close());
    },
  });
  const body = res.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(insert)
    .pipeThrough(new TextEncoderStream());
  const out = new Response(body, res);
  out.headers.delete("content-length");
  return out;
}
