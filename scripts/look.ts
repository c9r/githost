// `node scripts/look.ts [--as <who>] [--walk <file.ts>] [--widths 1440,390] [--themes light,dark] <path>...`:
// pictures of a running githost's pages with a real team in it, on a machine with nothing set up. It starts
// scripts/demo-team.ts (the split system, seeded with mara's team), signs in, opens each path at both widths in
// both themes, and prints a line per view: its status, whether it fits its width, any script error. The pictures
// come last, as WebP in base64, so a machine whose only way out is its log (a GitHub runner) can hand them over:
//
//   LOOK <file name> <base64, 8,000 characters a line>
//
// - <who>: mara (the default), one of her agents as `harbor/lead`, or `nobody` for signed out.
// - A path may name a seeded pull request or issue by its key in scripts/seed-team.ts, whatever its number:
//   /harbor/host/pull/{pull:listing}, /harbor/host/issues/{issue:floor},
//   /agents/harbor/lead/sessions/{session:lead} (a long transcript).
// - --walk runs a module of yours, signed in, after the paths: to click, type and check. Its default export gets
//   a Walk (below). `shot` takes a picture; `check` says whether something held. A failed check fails the run.
// - LOOK_OUT=<folder> writes the pictures there instead of printing them.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type BrowserContext, chromium, type Page } from "playwright-core";

/** What a walk works with. */
export interface Walk {
  /** A page signed in as --as, at 1440 in light; resize it or emulate dark as you need. */
  page: Page;
  context: BrowserContext;
  base: string;
  /** What the seed made: `pulls` and `issues` by key, mara's `token`. */
  seed: Seeded;
  /** The page as it stands, as <name>.webp; `full` for the whole page. */
  shot: (name: string, full?: boolean) => Promise<void>;
  check: (what: string, ok: boolean, saw?: unknown) => void;
}
interface Seeded {
  token: string;
  session: string;
  pulls: Record<string, number>;
  issues: Record<string, number>;
  /** Each agent's newest session, by its short name. */
  sessions: Record<string, string>;
}

// tests/ui is checked under its own config, with the DOM lib: imported by a name tsc doesn't follow, as
// scripts/ui-shots.ts does.
interface Capture {
  capture: (page: Page, opts?: { full?: boolean }) => Promise<Buffer>;
}
const captureModule = "../tests/ui/capture.ts";
const { capture } = (await import(captureModule)) as Capture;

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const opts: Record<string, string> = {
  as: "mara",
  walk: "",
  widths: "1440,390",
  themes: "light,dark",
};
const paths: string[] = [];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const a = args[i] ?? "";
  const name = a.slice(2);
  if (!a.startsWith("--")) paths.push(a);
  else if (name in opts) opts[name] = args[++i] ?? "";
  else throw new Error(`look: no such option: ${a}`);
}
const { as: who = "mara", walk = "" } = opts;
if (paths.length === 0 && walk === "")
  throw new Error("usage: node scripts/look.ts [--as who] <path>...");
for (const p of paths)
  if (!p.startsWith("/")) throw new Error(`look: a path starts with /: ${p}`);

const port = await new Promise<number>((done, fail) => {
  const s = createServer();
  s.on("error", fail);
  s.listen(0, "127.0.0.1", () => {
    const at = s.address();
    s.close(() => {
      done(typeof at === "object" && at !== null ? at.port : 0);
    });
  });
});
const base = `http://127.0.0.1:${String(port)}`;
const work = mkdtempSync(join(tmpdir(), "look-"));

let bad = 0;
const check = (what: string, ok: boolean, saw?: unknown): void => {
  if (!ok) bad++;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${what}${saw === undefined ? "" : `  ${JSON.stringify(saw)}`}`,
  );
};

const demo = spawn(
  process.execPath,
  [join(root, "scripts/demo-team.ts"), work],
  {
    cwd: root,
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "inherit"],
  },
);
process.on("exit", () => demo.kill("SIGTERM"));
await new Promise<void>((ready, fail) => {
  demo.on("exit", (c) => {
    fail(new Error(`look: demo-team exited ${String(c)}`));
  });
  createInterface({ input: demo.stdout }).on("line", (l) => {
    console.log(l);
    if (l.startsWith("demo-team: http")) ready();
  });
});

const seed = JSON.parse(
  readFileSync(join(work, "seed.json"), "utf8"),
) as Seeded;
const named = (path: string): string =>
  path.replace(
    /\{(pull|issue|session):([^}]+)\}/g,
    (all, kind: string, key: string) => {
      const of: Record<string, number | string> =
        kind === "pull"
          ? seed.pulls
          : kind === "issue"
            ? seed.issues
            : seed.sessions;
      const n = of[key];
      if (n === undefined)
        throw new Error(
          `look: ${all} isn't seeded; there are ${Object.keys(of).join(", ")}`,
        );
      return String(n);
    },
  );

/** The githost_session cookie for `who`; undefined signed out. */
function session(): string | undefined {
  if (who === "nobody") return undefined;
  if (who === "mara") return seed.session;
  const out = execFileSync(
    process.execPath,
    [
      join(root, "scripts/demo-signin.ts"),
      base,
      "--agent",
      who,
      "--seed",
      join(work, "seed.json"),
    ],
    { encoding: "utf8" },
  );
  return /githost_session=(\S+)/.exec(out)?.[1];
}

/** The tallest picture, in pixels. */
const PIECE = 1800;
const pictures: { file: string; webp: Buffer }[] = [];
try {
  const cookie = session();
  const browser =
    process.env.PROGRAM_BROWSER !== undefined &&
    process.env.PROGRAM_BROWSER !== ""
      ? await chromium.connectOverCDP(process.env.PROGRAM_BROWSER)
      : await chromium.launch({ channel: "chrome" });
  const blank = await browser.newPage();
  /**
   * Keep a picture, as WebP through Chrome's canvas: a fifth of a PNG's size, and no image library. A long
   * page is cut into pieces of at most PIECE, <name>.1.webp and on, since an agent can't read a taller one.
   */
  const keep = async (name: string, png: Buffer): Promise<void> => {
    const urls: unknown = await blank.evaluate(`(async () => {
      const img = new Image();
      img.src = "data:image/png;base64,${png.toString("base64")}";
      await img.decode();
      const out = [];
      for (let y = 0; y < img.height; y += ${String(PIECE)}) {
        const c = document.createElement("canvas");
        c.width = img.width;
        c.height = Math.min(img.height - y, ${String(PIECE)});
        c.getContext("2d").drawImage(img, 0, -y);
        out.push(c.toDataURL("image/webp", 0.8));
      }
      return out;
    })()`);
    if (!Array.isArray(urls)) throw new Error("look: the browser made no WebP");
    urls.forEach((url: unknown, i) => {
      if (typeof url !== "string" || !url.startsWith("data:image/webp"))
        throw new Error("look: the browser made no WebP");
      pictures.push({
        file: `${name}${urls.length > 1 ? `.${String(i + 1)}` : ""}.webp`,
        webp: Buffer.from(url.slice(url.indexOf(",") + 1), "base64"),
      });
    });
  };
  const open = async (
    width: number,
    theme: string,
  ): Promise<{ context: BrowserContext; page: Page; errors: string[] }> => {
    const context = await browser.newContext({
      viewport: { width, height: width < 600 ? 844 : 900 },
      colorScheme: theme === "dark" ? "dark" : "light",
    });
    if (cookie !== undefined)
      await context.addCookies([
        { name: "githost_session", value: cookie, url: base },
      ]);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    return { context, page, errors };
  };

  for (const width of (opts.widths ?? "").split(",").map(Number))
    for (const theme of (opts.themes ?? "").split(",")) {
      const { context, page, errors } = await open(width, theme);
      for (const given of paths) {
        const slug = given.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "");
        const file = `${slug === "" ? "home" : slug}.${String(width)}.${theme}`;
        const what = `${given} at ${String(width)} in ${theme}`;
        errors.length = 0;
        try {
          const r = await page.goto(base + named(given), { waitUntil: "load" });
          // What arrives after load (islands, live parts) settles before the picture.
          await page.waitForTimeout(800);
          const wide = Number(
            await page.evaluate("document.documentElement.scrollWidth"),
          );
          // A long page's frame now and then comes back too narrow: once more, then it's a failure.
          const png = await capture(page, { full: true }).catch(() =>
            capture(page, { full: true }),
          );
          await keep(file, png);
          const status = r?.status() ?? 0;
          check(
            what,
            status < 400 && wide <= width && errors.length === 0,
            status < 400 && wide <= width && errors.length === 0
              ? undefined
              : { status, scrollWidth: wide, errors },
          );
        } catch (e) {
          check(what, false, e instanceof Error ? e.message : String(e));
        }
      }
      await context.close();
    }

  if (walk !== "") {
    const { context, page } = await open(1440, "light");
    page.on("pageerror", (e) => {
      check("no script error", false, e.message);
    });
    try {
      const module = (await import(
        pathToFileURL(resolve(root, walk)).href
      )) as { default: (w: Walk) => Promise<void> };
      await module.default({
        page,
        context,
        base,
        seed,
        check,
        shot: async (name, full = false) => {
          await keep(name, await capture(page, { full }));
        },
      });
    } catch (e) {
      check(
        `the walk stopped at ${page.url()}`,
        false,
        e instanceof Error ? e.message : String(e),
      );
      await keep("walk-stopped", await capture(page));
    }
  }
  await browser.close();
} finally {
  demo.removeAllListeners("exit");
  demo.kill("SIGTERM");
}

const dir = process.env.LOOK_OUT ?? "";
if (dir !== "") mkdirSync(dir, { recursive: true });
for (const p of pictures) {
  if (dir !== "") {
    writeFileSync(join(dir, p.file), p.webp);
    continue;
  }
  const b = p.webp.toString("base64");
  for (let i = 0; i < b.length; i += 8000)
    console.log(`LOOK ${p.file} ${b.slice(i, i + 8000)}`);
}
console.log(`look: ${String(pictures.length)} pictures, ${String(bad)} failed`);
// A pipe is written in the background: leave only once the log has the last picture.
await new Promise<void>((done) => {
  process.stdout.write("", () => {
    done();
  });
});
process.exit(bad === 0 ? 0 : 1);
