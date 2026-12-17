// Which of the gate's suites a change can make fail, from the files it touches (scripts/gate.ts).
//
// Each changed file is matched against RULES, first match wins, and the suites the matching rule
// names are the ones that file can reach. A file no rule claims reaches every suite: an unknown
// file is treated as able to break anything, so a new directory costs time, never a missed
// failure. The suites that read every file (tsc, fmt, lint, and the preflight scans) run for any
// change and aren't named here.
//
// The point is the machine: a full gate is about nine serving suites and the engine's cargo tests,
// and most changes can reach two or three of them. A stylesheet runs unit, web, ui and signin, not
// the git battery, the API shards or cargo. `--all` (the nightly run, and anyone who wants it)
// runs every suite whatever changed.

/** A suite's name as scripts/gate.ts has it; "api" covers every api shard. */
export type SuiteName =
  | "paths"
  | "plugin"
  | "brand"
  | "unit"
  | "cargo"
  | "api"
  | "web"
  | "battery"
  | "backup"
  | "backup-scheduled"
  | "signin"
  | "gh"
  | "billing"
  | "ui"
  | "serve"
  | "selfhost"
  | "rows";

/** Every suite: what a file under the shared machinery, or one no rule claims, reaches. */
export const EVERY: readonly SuiteName[] = [
  "paths",
  "plugin",
  "brand",
  "unit",
  "cargo",
  "api",
  "web",
  "battery",
  "backup",
  "backup-scheduled",
  "signin",
  "gh",
  "billing",
  "ui",
  "serve",
  "selfhost",
  "rows",
];

// What serves githost: a change to the gateway or the engine can break anything served.
const SERVED: readonly SuiteName[] = [
  "unit",
  "api",
  "web",
  "battery",
  "backup",
  "backup-scheduled",
  "signin",
  "gh",
  "billing",
  "ui",
  "serve",
  "selfhost",
  "rows",
];

/** A path prefix ("dir/") or exact file, and the suites a change to it can make fail. */
interface Rule {
  paths: readonly string[];
  suites: readonly SuiteName[];
}

const RULES: readonly Rule[] = [
  // The shared machinery: how everything is built, served, installed, typed and gated.
  {
    paths: [
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "tsconfig.json",
      "tsconfig.base.json",
      ".oxlintrc.json",
      "scripts/build.ts",
      "scripts/bin-cache.ts",
      "scripts/env.ts",
      "scripts/workers.ts",
      "scripts/system.ts",
      "scripts/serve-system.ts",
      "scripts/prebuild.ts",
      "config/",
      "scripts/gh-local.ts",
      "scripts/vapid-keys.ts",
      "scripts/gate.ts",
      "scripts/gate-reach.ts",
      "scripts/turns.ts",
      "tests/port.ts",
    ],
    suites: EVERY,
  },
  // The engine, runner and wire: cargo's own tests, and everything a serve runs them under.
  {
    paths: [
      "crates/",
      "Cargo.toml",
      "Cargo.lock",
      ".cargo/",
      "rust-toolchain",
      "rust-toolchain.toml",
    ],
    suites: ["cargo", ...SERVED],
  },
  // What makes the web UI's Worker and its config (dist/server/wrangler.json): the selfhost dry run
  // renders its production config from that and deploys it.
  {
    paths: [
      "apps/web/wrangler.jsonc",
      "apps/web/astro.config.ts",
      "apps/web/package.json",
    ],
    suites: ["unit", "web", "ui", "signin", "selfhost"],
  },
  // The mark and its kit (brand/render.ts draws them all from brand/mark/): the kit's own test, and for the files
  // the web UI serves, the web UI's suites too.
  { paths: ["brand/"], suites: ["brand"] },
  {
    paths: [
      "apps/web/public/",
      "apps/web/src/assets/brand/",
      "apps/web/src/lib/critters/colony.ts",
    ],
    suites: ["brand", "unit", "web", "ui", "signin"],
  },
  // The web UI: its own tests, the pages, and sign-in's pages. Not selfhost: web and ui build and
  // serve the UI already, and the dry run checks the Worker's production config, not its pages.
  { paths: ["apps/web/"], suites: ["unit", "web", "ui", "signin"] },
  // Rendered by the web UI as its docs pages.
  { paths: ["docs/"], suites: ["web", "ui"] },
  { paths: ["plugins/githost/"], suites: ["plugin"] },
  {
    paths: [
      "tests/paths/",
      "tests/build/",
      "scripts/paths.ts",
      "scripts/sources.ts",
    ],
    suites: ["paths"],
  },
  // Each suite's own tests.
  { paths: ["tests/api/"], suites: ["api"] },
  { paths: ["tests/web/"], suites: ["web"] },
  { paths: ["tests/battery/"], suites: ["battery"] },
  { paths: ["tests/backup/"], suites: ["backup", "backup-scheduled"] },
  { paths: ["tests/signin/"], suites: ["signin"] },
  // The catalog is also the gateway's: unit plans every recorded GraphQL text against its ceiling.
  { paths: ["tests/gh/"], suites: ["gh", "unit"] },
  { paths: ["tests/billing/"], suites: ["billing"] },
  { paths: ["tests/serve/"], suites: ["serve"] },
  {
    paths: [
      "tests/system/rows.ts",
      "tests/system/rows.test.ts",
      "tests/system/rows.json",
    ],
    suites: ["rows"],
  },
  // Fixtures and stand-ins other suites share.
  { paths: ["tests/markdown/"], suites: ["web", "ui"] },
  { paths: ["tests/push/", "tests/images/"], suites: ["unit", "web"] },
  { paths: ["tests/vectors/"], suites: ["unit"] },
  // The parity record: apps/web/test/gaps.test.ts holds it to GAPS.
  { paths: ["tests/parity/"], suites: ["unit"] },
  {
    paths: [
      "tests/ui/",
      "scripts/ui-pages.ts",
      "scripts/seed-demo.ts",
      "scripts/seed-ci.ts",
    ],
    suites: ["ui"],
  },
  {
    paths: [
      "tests/selfhost/",
      "scripts/selfhost-system.ts",
      "scripts/selfhost/",
    ],
    suites: ["selfhost"],
  },
  {
    paths: ["scripts/backup.ts"],
    suites: ["backup", "backup-scheduled", "api"],
  },
  // The scheduled backup's run, its upload and its image (tests/backup/scheduled.ts).
  {
    paths: [
      "scripts/backup-scheduled.ts",
      "scripts/backup-upload.ts",
      "scripts/backup.Dockerfile",
    ],
    suites: ["backup-scheduled"],
  },
  // Read only by tsc, fmt and lint, which run for every change: prose, tools no suite runs, CI's files.
  {
    paths: [
      "README.md",
      "CHANGELOG.md",
      "ARCHITECTURE.md",
      "AGENTS.md",
      "LICENSE",
      ".github/",
      ".gitignore",
      ".git-blame-ignore-revs",
      ".dockerignore",
      ".oxfmtrc.json",
      ".claude/",
      ".claude-plugin/",
      "scripts/ui-shots.ts",
      "scripts/ui-same.ts",
      "scripts/docs-shots.ts",
      "scripts/notify-stats.ts",
      "scripts/stripe-check.ts",
      "scripts/fmt-rebase.ts",
      // The .astro type check: it runs in tsc's suite (pnpm typecheck), which runs for every change.
      "apps/astro-check/",
    ],
    suites: [],
  },
];

const matches = (file: string, path: string): boolean =>
  path.endsWith("/") ? file.startsWith(path) : file === path;

/** The suites one file can reach: its first matching rule's, or every suite when none matches. */
export function reachOf(file: string): readonly SuiteName[] {
  const rule = RULES.find((r) => r.paths.some((p) => matches(file, p)));
  return rule === undefined ? EVERY : rule.suites;
}

/** The suites a change touching `files` can reach. */
export function reached(files: readonly string[]): Set<SuiteName> {
  const out = new Set<SuiteName>();
  for (const f of files) for (const s of reachOf(f)) out.add(s);
  return out;
}
