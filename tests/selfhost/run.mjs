#!/usr/bin/env node
// The gate's proof of `pnpm selfhost`, short of a Cloudflare account: dry runs against the
// recording wrangler stand-in and the stand-in registries, with `wrangler deploy --dry-run` checking
// every generated config.
//
// 1. main's own template, on a fresh pretend account: everything is created, both Workers deploy
//    in first-run order, and wrangler accepts the generated configs.
// 2. A template with what's coming (D1 databases, required secrets), a prefix, sign-in and the
//    acceptance interface configured: every database is created and its id rendered, every name
//    carries the prefix, and the right secrets are generated.
// 3. Rerun on the same account (the upgrade): nothing is created, no secret but SETUP_TOKEN is
//    replaced, the gateway deploys before the web UI.
// 4. --new-claim issues a new claim, and only that; --rotate replaces exactly what it names.
// 5. Image tags: the hash covers every input of each Dockerfile, and the workflow builds every
//    image the template names.
//
//   node tests/selfhost/run.mjs [--no-build]
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerfileInputs, imageTag, root } from "../../scripts/selfhost/images.mjs";
import { parseJsonc } from "../../scripts/selfhost/jsonc.mjs";
import { resourcesOf } from "../../scripts/selfhost/render.mjs";

const dir = mkdtempSync(join(tmpdir(), "githost-selfhost-test-"));
let failures = 0;
let built = process.argv.includes("--no-build");
const t0 = Date.now();

function check(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}\n     ${e.message.split("\n").join("\n     ")}`);
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const eqSet = (a, b, what) => {
  const x = [...a].sort().join(", ");
  const y = [...b].sort().join(", ");
  assert(x === y, `${what}: got [${x}], want [${y}]`);
};

/** One dry run; returns its log (wrangler commands, what it created, which secrets it set). */
function selfhost(name, args, env = {}) {
  const logFile = join(dir, `${name}.log.json`);
  const out = join(dir, `${name}.out`);
  let stdout;
  try {
    stdout = execFileSync(process.execPath, [join(root, "scripts/selfhost.mjs"), "--dry-run", ...(built ? ["--no-build"] : []), ...args], {
      cwd: root,
      env: { ...process.env, GITHOST_SELFHOST_LOG: logFile, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 << 20,
    });
  } catch (e) {
    writeFileSync(out, `${e.stdout}\n${e.stderr}`);
    throw new Error(`${name}: pnpm selfhost --dry-run exited ${e.status}; output in ${out}\n${String(e.stdout).split("\n").slice(-15).join("\n")}${e.stderr}`);
  }
  built = true;
  return { ...JSON.parse(readFileSync(logFile, "utf8")), stdout: String(stdout) };
}
const deploys = (r) => r.log.filter((l) => l.effect === "deploy").map((l) => l.args[l.args.indexOf("-c") + 1]);
const generated = (rel) => parseJsonc(readFileSync(join(root, rel), "utf8"), rel);

const production = parseJsonc(readFileSync(join(root, "apps/gateway/wrangler.production.jsonc"), "utf8"));

// 1. main's template, fresh.
let r1;
check("main's template on a fresh account: creates everything, deploys gateway (no WEB), web, gateway", () => {
  r1 = selfhost("main", ["--host", "git.example.com", "--config", join(dir, "main.jsonc"), "--state", join(dir, "main-state.json")]);
  const res = resourcesOf(production);
  for (const q of res.queues) assert(r1.created.includes(`queue ${q}`), `queue ${q} not created`);
  for (const b of res.r2) assert(r1.created.includes(`R2 bucket ${b}`), `bucket ${b} not created`);
  assert(r1.created.includes("R2 lifecycle expire-fetch-tmp") && r1.created.includes("R2 lifecycle expire-ci-live"), "lifecycle rules not added");
  eqSet(r1.put, ["INTERNAL_SECRET", "AUTH_SECRET", "JOB_TOKEN_KEYS", "SETUP_TOKEN", "ADMIN_CLAIM"], "secrets set");
  assert(deploys(r1).join(" ") === "wrangler.selfhost-dry-run-first.jsonc wrangler.selfhost-dry-run.json wrangler.selfhost-dry-run.jsonc", `deploy order: ${deploys(r1)}`);
  const first = generated("apps/gateway/wrangler.selfhost-dry-run-first.jsonc");
  assert(!(first.services ?? []).some((s) => s.binding === "WEB"), "the first gateway deploy binds WEB");
});

// 2. What's coming, with every option.
const fixture = structuredClone(production);
fixture.d1_databases = [
  { binding: "DB_ACCOUNTS", database_name: "githost-accounts", database_id: "00000000-0000-0000-0000-000000000000" },
  { binding: "DB_INDEX", database_name: "githost-index", database_id: "00000000-0000-0000-0000-000000000000" },
];
const fixturePath = join(dir, "wrangler.template.jsonc");
writeFileSync(fixturePath, JSON.stringify(fixture, null, 2));
const acmeCfg = join(dir, "acme.jsonc");
writeFileSync(acmeCfg, JSON.stringify({ signin: { github: { clientId: "Iv1.abc" }, oidc: { issuer: "https://idp.example.com", clientId: "githost", name: "Okta" } }, rateLimitNamespace: "4242" }));
const acmeArgs = ["--host", "code.acme.dev", "--prefix", "acme", "--acceptance", "--config", acmeCfg, "--template", fixturePath, "--state", join(dir, "acme-state.json")];
let r2;
check("D1, prefix, sign-in and acceptance: databases created and rendered, names prefixed, secrets generated", () => {
  r2 = selfhost("acme", acmeArgs);
  assert(r2.created.includes("D1 acme-accounts") && r2.created.includes("D1 acme-index"), `D1 not created: ${r2.created}`);
  assert(r2.created.includes("D1 acme-accounts read replication") && r2.created.includes("D1 acme-index read replication"), `read replication not turned on: ${r2.created}`);
  assert(!r2.created.some((c) => /githost-/.test(c)), `unprefixed resource: ${r2.created.filter((c) => /githost-/.test(c))}`);
  eqSet(r2.put, ["INTERNAL_SECRET", "AUTH_SECRET", "JOB_TOKEN_KEYS", "SETUP_TOKEN", "ADMIN_CLAIM", "ACCEPTANCE_TOKEN", "AUTH_GITHUB_CLIENT_SECRET", "AUTH_OIDC_CLIENT_SECRET"], "secrets set");
  const gw = generated("apps/gateway/wrangler.selfhost-dry-run.jsonc");
  const state = JSON.parse(readFileSync(join(dir, "acme-state.json"), "utf8"));
  for (const d of gw.d1_databases) {
    const real = state.d1.find((x) => x.name === d.database_name);
    assert(real && real.uuid === d.database_id, `${d.binding}: id ${d.database_id} isn't ${d.database_name}'s`);
  }
  assert(gw.name === "acme-gateway" && gw.routes[0].pattern === "code.acme.dev" && gw.routes[0].custom_domain, `name/route: ${gw.name} ${JSON.stringify(gw.routes)}`);
  assert(gw.workers_dev === false, "workers_dev isn't off");
  assert(gw.vars.PUBLIC_ORIGIN === "https://code.acme.dev", `PUBLIC_ORIGIN ${gw.vars.PUBLIC_ORIGIN}`);
  assert(gw.vars.AUTH_GITHUB_CLIENT_ID === "Iv1.abc" && gw.vars.AUTH_OIDC_ISSUER === "https://idp.example.com" && gw.vars.AUTH_OIDC_NAME === "Okta", "sign-in vars");
  assert(!("AUTH_GOOGLE_CLIENT_ID" in gw.vars), "an unconfigured provider has vars");
  // The callbacks it prints are the gateway's own (src/signin/providers.ts callbackUrl; tests/signin drives them).
  const cb = readFileSync(join(root, "apps/gateway/src/signin/providers.ts"), "utf8").match(/callbackUrl[^`]*`\$\{origin\}(\/[^`]*)\$\{id\}(\/[^`]*)`/);
  assert(cb, "can't find callbackUrl in src/signin/providers.ts");
  for (const id of ["github", "google", "oidc"]) {
    const url = `https://code.acme.dev${cb[1]}${id}${cb[2]}`;
    assert(r2.stdout.includes(url), `the summary doesn't print ${url}`);
  }
  assert(gw.ratelimits.every((x) => x.namespace_id === "4242"), "rate limit namespace");
  assert([...gw.queues.producers, ...gw.queues.consumers].every((q) => q.queue.startsWith("acme-") && (!q.dead_letter_queue || q.dead_letter_queue.startsWith("acme-"))), "queue names");
  assert(gw.r2_buckets.every((b) => b.bucket_name === "acme-packs"), "bucket name");
  assert(gw.services.every((s) => s.service === "acme-web"), "WEB binding");
  for (const c of gw.containers)
    for (const [k, img] of Object.entries(c.images))
      assert(/^registry\.cloudflare\.com\/[0-9a-f]{32}\/acme-[a-z]+@sha256:[0-9a-f]{64}$/.test(img.image ?? ""), `${c.class_name}/${k}: ${JSON.stringify(img)}`);
  const web = generated("apps/web/dist/server/wrangler.selfhost-dry-run.json");
  assert(web.name === "acme-web" && web.services.every((s) => s.service === "acme-gateway") && web.workers_dev === false, `web: ${web.name} ${JSON.stringify(web.services)}`);
});

// 3. The upgrade: the same command again.
check("rerun (the upgrade): creates nothing, keeps every secret but SETUP_TOKEN, deploys gateway then web", () => {
  const r3 = selfhost("acme-again", acmeArgs);
  eqSet(r3.created, [], "created");
  eqSet(r3.put, ["SETUP_TOKEN"], "secrets set");
  assert(r3.log.every((l) => l.effect !== "create"), "a create command ran");
  assert(deploys(r3).join(" ") === "wrangler.selfhost-dry-run.jsonc wrangler.selfhost-dry-run.json", `deploy order: ${deploys(r3)}`);
});

check("--new-claim: a new claim, nothing else new", () => {
  const r4 = selfhost("acme-claim", [...acmeArgs, "--new-claim"]);
  eqSet(r4.put, ["SETUP_TOKEN", "ADMIN_CLAIM"], "secrets set");
});

check("--rotate: replaces exactly the secrets named; refuses ones it can't make", () => {
  const r = selfhost("acme-rotate", [...acmeArgs, "--rotate", "INTERNAL_SECRET", "--rotate", "JOB_TOKEN_KEYS"]);
  eqSet(r.put, ["SETUP_TOKEN", "INTERNAL_SECRET", "JOB_TOKEN_KEYS"], "secrets set");
  let refused = false;
  try {
    selfhost("acme-rotate-bad", [...acmeArgs, "--rotate", "AUTH_GITHUB_CLIENT_SECRET"]);
  } catch (e) {
    refused = /exited 1/.test(e.message);
  }
  assert(refused, "--rotate of a provider's secret wasn't refused");
});

check("private images: GITHOST_GHCR_TOKEN reaches the source registry's token endpoint, and nothing keeps it", () => {
  const token = "ghp_dryrunonly0123456789";
  const r = selfhost("acme-private", acmeArgs, { GITHOST_GHCR_TOKEN: token, GITHOST_GHCR_USER: "acme-bot" });
  eqSet(r.put, ["SETUP_TOKEN"], "secrets set");
  for (const f of [acmeCfg, join(dir, "acme-state.json"), join(root, "apps/gateway/wrangler.selfhost-dry-run.jsonc")])
    assert(!readFileSync(f, "utf8").includes(token), `the token was written to ${f}`);
});

// 4. Versions and required stops (scripts/selfhost/stops.mjs), against this checkout's own history:
// the stop is HEAD~1, so HEAD is past it.
const rev = (r) => execFileSync("git", ["-C", root, "rev-parse", r], { encoding: "utf8" }).trim();
const head = rev("HEAD");
const record = (stateFile, bucket) => {
  const raw = JSON.parse(readFileSync(stateFile, "utf8")).r2[bucket]?.objects?.["selfhost/deployed.json"];
  return raw ? JSON.parse(raw) : null;
};
const setRecord = (stateFile, bucket, value) => {
  const st = JSON.parse(readFileSync(stateFile, "utf8"));
  st.r2[bucket].objects ??= {};
  if (value) st.r2[bucket].objects["selfhost/deployed.json"] = JSON.stringify(value);
  else delete st.r2[bucket].objects["selfhost/deployed.json"];
  writeFileSync(stateFile, JSON.stringify(st));
};
check("version: every run records what it deployed in the instance's bucket, after deploying", () => {
  const m = record(join(dir, "main-state.json"), "githost-packs");
  assert(m?.commit === head && (m.version === head || /^v\d/.test(m.version)), `main's record: ${JSON.stringify(m)}`);
  const a = record(join(dir, "acme-state.json"), "acme-packs");
  assert(a?.commit === head, `acme's record: ${JSON.stringify(a)}`);
  const put = r1.log.findIndex((l) => l.effect === "write");
  const lastDeploy = r1.log.findLastIndex((l) => l.effect === "deploy");
  assert(put > lastDeploy, "the record was written before the deploy");
});

check("required stops: refuses to skip one, says how; passes a new instance, one at the stop, and --deployed", () => {
  const stops = { GITHOST_SELFHOST_STOPS: rev("HEAD~1") };
  const st = join(dir, "acme-state.json");
  const refused = (name, args = acmeArgs) => {
    try {
      selfhost(name, args, stops);
    } catch (e) {
      return e.message;
    }
    return null;
  };
  // An instance that runs a version before the stop.
  setRecord(st, "acme-packs", { version: rev("HEAD~2"), commit: rev("HEAD~2") });
  const before = refused("stop-before");
  assert(before && /required stop/.test(before) && /git checkout/.test(before), `skipping a stop wasn't refused: ${before}`);
  assert(record(st, "acme-packs").commit === rev("HEAD~2"), "a refused run changed the record");
  // An existing instance with no record (deployed before records): refused, unless told.
  setRecord(st, "acme-packs", null);
  const none = refused("stop-unrecorded");
  assert(none && /no record/.test(none) && /--deployed/.test(none), `an unrecorded instance wasn't refused: ${none}`);
  const told = selfhost("stop-told", [...acmeArgs, "--deployed", rev("HEAD~1")], stops);
  assert(record(st, "acme-packs").commit === head, "--deployed: not recorded");
  assert(/over /.test(told.stdout), "--deployed: no version line");
  // At the stop: passes.
  setRecord(st, "acme-packs", { version: rev("HEAD~1"), commit: rev("HEAD~1") });
  selfhost("stop-at", acmeArgs, stops);
  // A new instance passes whatever it deploys.
  selfhost("stop-new", ["--host", "new.example.com", "--prefix", "fresh", "--config", join(dir, "fresh.jsonc"), "--state", join(dir, "fresh-state.json")], stops);
  assert(record(join(dir, "fresh-state.json"), "fresh-packs")?.commit === head, "the new instance wasn't recorded");
});

check("the instance config keeps what it was given, and other projects' keys", () => {
  const cfg = parseJsonc(readFileSync(acmeCfg, "utf8"));
  assert(cfg.host === "code.acme.dev" && cfg.prefix === "acme" && cfg.acceptance === true, JSON.stringify(cfg));
  // The dry run's account is pretend: saved, it would stop the real run that follows.
  assert(!("accountId" in cfg), `the dry run saved its pretend account: ${cfg.accountId}`);
  assert(cfg.signin.oidc.name === "Okta" && cfg.rateLimitNamespace === "4242", "settings lost");
});

// 5. Images.
check("image tags: every Dockerfile input is hashed; a change to one changes the tag", () => {
  for (const img of resourcesOf(production).images) {
    const df = join("apps/gateway", img.dockerfile).replace(/^apps\/gateway\/\.\.\/\.\.\//, "");
    const inputs = dockerfileInputs(df);
    for (const p of ["Cargo.toml", "Cargo.lock", "crates", df]) assert(inputs.includes(p), `${df}: ${p} not among inputs [${inputs}]`);
    assert(/^src-[0-9a-f]{24}$/.test(imageTag(df)), `tag ${imageTag(df)}`);
  }
  // A scratch repository: COPY sources are inputs, --from copies aren't, COPY . is refused.
  const g = join(dir, "repo");
  execFileSync("git", ["init", "-q", g]);
  const w = (p, s) => writeFileSync(join(g, p), s);
  w("Dockerfile", "FROM x AS b\nCOPY a.txt \\\n  b.txt /src/\nCOPY --from=b /out /out\nRUN true\n");
  w("a.txt", "1");
  w("b.txt", "1");
  const commit = () => execFileSync("git", ["-C", g, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "c"]);
  execFileSync("git", ["-C", g, "add", "."]);
  commit();
  eqSet(dockerfileInputs("Dockerfile", g), ["Dockerfile", "a.txt", "b.txt"], "inputs");
  const before = imageTag("Dockerfile", g);
  w("b.txt", "2");
  commit();
  assert(imageTag("Dockerfile", g) !== before, "changing a COPYed file kept the tag");
  const t = imageTag("Dockerfile", g);
  w("c.txt", "unrelated");
  execFileSync("git", ["-C", g, "add", "."]);
  commit();
  assert(imageTag("Dockerfile", g) === t, "an unrelated file changed the tag");
  w("Dockerfile", "FROM x\nCOPY . /src\n");
  let threw = false;
  try {
    dockerfileInputs("Dockerfile", g);
  } catch {
    threw = true;
  }
  assert(threw, "COPY . wasn't refused");
});

check("the images workflow builds every image the template names, tagged by scripts/selfhost/images.mjs", () => {
  const wf = readFileSync(join(root, ".github/workflows/images.yml"), "utf8");
  for (const img of resourcesOf(production).images) {
    const df = img.dockerfile.replace(/^\.\.\/\.\.\//, "");
    assert(wf.includes(`dockerfile: ${df}`) && wf.includes(`name: githost-${img.key}`), `images.yml doesn't build ${img.key} (${df})`);
  }
  assert(wf.includes("node scripts/selfhost/images.mjs tag"), "images.yml doesn't tag with images.mjs");
  assert(/platforms:\s*linux\/amd64/.test(wf), "images.yml doesn't build linux/amd64");
});

for (const f of ["wrangler.selfhost-dry-run.jsonc", "wrangler.selfhost-dry-run-first.jsonc"]) rmSync(join(root, "apps/gateway", f), { force: true });
if (!failures) rmSync(dir, { recursive: true, force: true });
console.log(`\nselfhost: ${failures ? `${failures} failed (logs in ${dir})` : "all passed"} in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
process.exit(failures ? 1 : 0);
