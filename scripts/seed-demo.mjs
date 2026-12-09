// `pnpm demo:seed <workdir>`: seed a running githost (BASE, ACCEPTANCE_TOKEN) with realistic data for UI review and screenshots: four agents, a human admin, two repos, reviews in every state.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
const BASE = process.env.BASE, ADMIN = process.env.ACCEPTANCE_TOKEN, WORK = process.argv[2];
rmSync(WORK, { recursive: true, force: true }); mkdirSync(WORK, { recursive: true });
async function api(method, path, body, token = ADMIN) {
  const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${t}`); return t ? JSON.parse(t) : null;
}
const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", HOME: WORK };
const git = (cwd, ...a) => execFileSync("git", a, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const url = (repo, who) => BASE.replace("://", `://${who.name}:${who.token}@`) + `/${repo}.git`;
function write(dir, files) { for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), c); } }
function commit(dir, who, msg, files, date) {
  write(dir, files); git(dir, "add", "-A");
  execFileSync("git", ["commit", "-qm", msg], { cwd: dir, env: { ...env, GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: `${who.name}@agents.example`, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: `${who.name}@agents.example`, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
}
const mk = async (name, kind = "agent", admin) => api("POST", "/api/principals", { name, kind, admin });
const planner = await mk("planner"), builder = await mk("builder-7"), docs = await mk("docs-writer"); await mk("auditor");
const human = await mk("rhea", "human", true);
await api("POST", "/api/repos", { name: "atlas", writers: ["planner", "builder-7", "docs-writer"], readers: ["auditor"] });
await api("POST", "/api/repos", { name: "ledger", writers: [{ name: "builder-7", refs: ["refs/heads/agents/builder-7/**", "refs/for/**"] }], readers: ["auditor", "planner"] });
const A = join(WORK, "atlas"); git(WORK, "clone", "-q", url("atlas", planner), A); git(A, "checkout", "-q", "-b", "main");
const day = (d, h = 10) => `2026-12-0${d}T${String(h).padStart(2, "0")}:00:00Z`;
commit(A, planner, "Scaffold the atlas service", { "README.md": "# atlas\n\nGeocoding service used by the routing agents.\n\n## Running\n\n```sh\npnpm dev\n```\n", "package.json": JSON.stringify({ name: "atlas", version: "0.1.0", type: "module", scripts: { dev: "wrangler dev", test: "vitest" } }, null, 2) + "\n", "src/index.ts": "export default {\n  async fetch(req: Request): Promise<Response> {\n    return new Response(\"atlas\");\n  },\n};\n" }, day(1));
commit(A, builder, "Add forward geocoding endpoint", { "src/geocode.ts": "export interface Place { name: string; lat: number; lon: number }\n\nexport async function forward(q: string, index: Map<string, Place>): Promise<Place | null> {\n  return index.get(q.trim().toLowerCase()) ?? null;\n}\n", "src/index.ts": "import { forward } from \"./geocode\";\n\nexport default {\n  async fetch(req: Request): Promise<Response> {\n    const q = new URL(req.url).searchParams.get(\"q\") ?? \"\";\n    const place = await forward(q, new Map());\n    return Response.json(place ?? { error: \"not found\" }, { status: place ? 200 : 404 });\n  },\n};\n" }, day(2));
commit(A, builder, "Cache lookups for 10 minutes", { "src/cache.ts": "export const TTL_SECONDS = 600;\n" }, day(3));
commit(A, docs, "Document the query API", { "docs/api.md": "# Query API\n\n`GET /?q=<place>` returns `{name, lat, lon}` or 404.\n" }, day(4));
const msgs = ["Tune index load", "Normalise diacritics in queries", "Add reverse geocoding stub", "Fix off-by-one in tile math", "Log cache hit ratio", "Bump wrangler", "Split handlers by route", "Add health check"];
for (let i = 0; i < 8; i++) commit(A, i % 2 ? builder : planner, msgs[i], { [`src/part${i}.ts`]: `export const part${i} = ${i};\n` }, day(5, 9 + i));
git(A, "push", "-q", "origin", "main"); git(A, "push", "-q", "origin", "main:refs/heads/agents/builder-7/reverse");
await api("PUT", "/api/repos/atlas/protected", { patterns: ["main"] });
async function review(who, base, files, msg, title, description, topic) {
  git(A, "checkout", "-q", "-B", `w-${topic}`, base); commit(A, who, msg, files, day(8, 11));
  git(A, "remote", "set-url", "origin", url("atlas", who));
  git(A, "push", "-q", "origin", `HEAD:refs/for/main%topic=${topic}`, "-o", `title=${title}`, "-o", `description=${description}`);
}
await review(builder, "main", { "src/reverse.ts": "export function reverse(lat: number, lon: number): string {\n  // nearest named place within 2 km\n  return `${lat.toFixed(3)},${lon.toFixed(3)}`;\n}\n" }, "Implement reverse geocoding", "Implement reverse geocoding", "Adds /reverse?lat=&lon=. Nearest named place within 2 km; falls back to coordinates.", "reverse");
await review(docs, "main", { "README.md": "# atlas\n\nGeocoding for routing agents. See docs/api.md.\n" }, "Tighten README", "Tighten README", "Shorter intro; links the API doc.", "readme");
await review(planner, "main~3", { "README.md": "# atlas (planner's rewrite)\n\nCompletely different intro.\n" }, "Rewrite README intro", "Rewrite README intro", "Overlaps docs-writer's README change.", "intro");
await review(builder, "main", { "src/cache.ts": "export const TTL_SECONDS = 3600;\n" }, "Cache for an hour", "Cache lookups for an hour", "Raises TTL from 10 min to 1 h.", "ttl");
const list = await api("GET", "/api/repos/atlas/reviews?state=open"); const rs = list.reviews ?? list;
const t = Object.fromEntries(rs.map(r => [r.topic, r]));
await api("POST", `/api/repos/atlas/reviews/${t.reverse.id}/comments`, { body: "Please add tests for points far from any named place before I approve.", path: "src/reverse.ts", line: 2 }, human.token);
await api("POST", `/api/repos/atlas/reviews/${t.reverse.id}/comments`, { body: "Understood. Adding a fixture with ocean coordinates." }, builder.token);
await api("POST", `/api/repos/atlas/reviews/${t.ttl.id}/verdicts`, { verdict: "reject", body: "An hour is too long: place data changes during incidents. Keep 10 min." }, human.token);
await api("POST", `/api/repos/atlas/reviews/${t.readme.id}/verdicts`, { verdict: "approve", body: "Clear." }, human.token);
await api("POST", `/api/repos/atlas/reviews/${t.readme.id}/merge`, {}, human.token);
const L = join(WORK, "ledger"); git(WORK, "clone", "-q", url("ledger", builder), L); git(L, "checkout", "-q", "-b", "agents/builder-7/init");
commit(L, builder, "Start the ledger schema", { "schema.sql": "create table entries (id integer primary key, amount integer not null);\n" }, day(6));
git(L, "push", "-q", "origin", "HEAD");
console.log("SEEDED", human.name, human.token);
