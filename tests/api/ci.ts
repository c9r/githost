// CI's API checks (docs/api/ci.md, "Actions, checks and statuses"), run from run.ts. The fake
// runner (fake-runner.ts) receives dispatches; these checks then play the runner's side of the
// contract through /internal/ci/* with the gateway's secret (the fake runner made it; serve took it).
import { execFileSync, spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import { staleBinary, targetDir } from "../../scripts/build.ts";
import { must } from "./types.ts";
import { defaultOrder } from "./order.ts";
import type { Helpers, Principal, Resp } from "./types.ts";

// The API shapes this part reads (only the fields it checks), named where the JSON edge is crossed.
interface Login {
  login: string;
  type?: string;
  agent_owner?: { login: string; type: string | null } | undefined;
}
interface Repo {
  id: number;
  node_id: string;
  full_name: string;
}
interface PublicKey {
  key_id: string;
  key: string;
}
interface Secret {
  name: string;
}
interface Secrets {
  total_count: number;
  secrets: Secret[];
}
interface Variable {
  name: string;
  value: string;
  created_at: string;
  updated_at: string;
}
interface Variables {
  total_count: number;
  variables: Variable[];
}
interface Workflow {
  id: number;
  name: string;
  path: string;
  state: string;
}
interface Workflows {
  workflows: Workflow[];
}
interface WorkflowRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  event: string;
  head_sha: string;
  head_branch: string;
  run_number: number;
  run_attempt: number;
  actor: Login;
  triggering_actor: Login;
  approved_by: Login | null;
  path: string;
  created_at: string;
  check_suite_id: number;
  repository: Repo;
  previous_attempt_url?: string;
  waiting_for_runner?: { tries: number; last_error: string } | null;
}
interface Runs {
  total_count: number;
  workflow_runs: WorkflowRun[];
}
interface Step {
  name: string;
  status: string;
  conclusion: string | null;
}
interface Job {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  run_id: number;
  run_attempt: number;
  workflow_name: string;
  key: string;
  needs: string[];
  steps: Step[];
  url: string;
  summary_url: string | null;
}
interface Jobs {
  total_count: number;
  jobs: Job[];
}
interface LiveLog {
  text: string;
  next: number;
  complete: boolean;
  parts: number;
}
interface Artifact {
  id: number;
  name: string;
  size_in_bytes: number;
  expired: boolean;
  digest: string;
  url: string;
  archive_download_url: string;
  expires_at: string;
  created_at: string;
  workflow_run: { id: number; head_sha: string; head_branch: string };
}
interface Artifacts {
  total_count: number;
  artifacts: Artifact[];
}
interface Annotation {
  path: string;
  start_line: number;
  end_line: number;
  start_column: number;
  end_column: number;
  annotation_level: string;
  title: string;
  message: string;
  raw_details: string;
  blob_href: string;
}
interface CheckOutput {
  title?: string;
  summary?: string;
  annotations_count: number;
  annotations_url: string;
}
interface CheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  completed_at: string;
  app: { slug: string };
  creator: Login;
  output: CheckOutput;
  check_suite: { id: number };
  workflow_name: string;
  event: string;
}
interface CheckRuns {
  total_count: number;
  check_runs: CheckRun[];
}
interface CheckSuite {
  status: string;
  conclusion: string | null;
  workflow_run_id: number;
  latest_check_runs_count: number;
  repository?: Repo;
}
interface CheckSuites {
  total_count: number;
  check_suites: CheckSuite[];
}
interface CommitStatus {
  state: string;
  context: string;
  creator: Login;
  target_url: string;
}
interface CombinedStatus {
  state: string;
  total_count: number;
  sha: string;
  statuses: CommitStatus[];
  repository: Repo;
}
interface CommitStates {
  states: Record<string, { state: string; total: number; failing: number }>;
}
interface CommitAnnotations {
  total_count: number;
  dropped: number;
  annotations: {
    path: string;
    start_line: number;
    check_run: { name: string };
  }[];
}
interface CiEvent {
  type: string;
  action: string;
  seq: number;
  actor?: Login;
  payload?: { workflow_run?: { id: number; repository?: Repo } };
}
interface Decision {
  id: number;
  kind: string;
  state: string;
  asked_by: Login;
  subject: { id: number };
  holder: Login;
  decided_by?: Login;
  delegated_by: unknown[];
}
interface Caches {
  total_count: number;
  actions_caches: {
    key: string;
    ref?: string;
    id?: number;
    size_in_bytes?: number;
    version?: string;
    created_at: string;
    last_accessed_at: string;
  }[];
}
interface Pull {
  number: number;
  mergeable_state: string;
  merge_blockers: { rule: string; reason: string }[];
  head: { sha: string };
  merged?: boolean;
  message?: string;
}
interface Notification {
  reason: string;
  subject: { type: string; title: string };
  repository: { full_name: string };
}
interface FileAnnotation {
  annotation_level: string;
  path: string;
  start_line: number;
  end_line: number;
  start_column: number;
  end_column: number;
  title: string;
  message: string;
}
interface Invitation {
  invitation: { id: number };
}
interface NewUser {
  name: string;
  token: string;
}
/** A dispatch the fake runner recorded (the fields these checks read). */
interface Dispatch extends Record<string, unknown> {
  dispatchId: string;
  repo: string;
  event: string;
  sha: string;
  ref: string;
  actor: string;
  workflow: string;
  inputs: unknown;
  token: string;
  vars?: unknown;
  rerun?: { runId: number; jobs?: string[] | undefined } | undefined;
  pr?: { fork: boolean; author: string; number: number } | undefined;
}
/** What the runner's door answers a registration with. */
interface Registration {
  runId: number;
  runNumber: number;
  attempt: number;
  cancelled: boolean;
  approval?: string;
  secrets: Record<string, string>;
  jobIds: Record<string, number>;
  concurrency?: string;
  serverUrl?: string;
}
/** The id `reg` gave the job `key`: a job the test registered, so a missing one fails it. */
const jobOf = (reg: Registration, key: string): number =>
  must(reg.jobIds[key], `job id ${key}`);
interface JobUpdate {
  cancel: boolean;
  token?: string;
}
interface Upload {
  artifactId: number;
  uploadId: string;
  partSize: number;
  url: string;
}
interface CacheReservation {
  cacheId: number;
  uploadId: string;
  scope: string;
}
interface CacheHit {
  id: number;
}
interface RefLog {
  agent: string;
  ref: string;
}
interface Merge {
  message?: string;
  merged?: boolean;
}
interface Claims {
  r: string;
  v: number;
  repo: string;
  run: number;
  job: number;
  att: number;
  perms: unknown;
  exp: number;
}
/** The sodium-style box the gateway's own tweetnacl provides. */
interface Nacl {
  box: {
    (
      msg: Uint8Array,
      nonce: Uint8Array,
      pk: Uint8Array,
      sk: Uint8Array,
    ): Uint8Array;
    keyPair(): { publicKey: Uint8Array; secretKey: Uint8Array };
  };
}

interface Blake2 {
  blake2b: (msg: Uint8Array, opts: { dkLen: number }) => Uint8Array;
}

// crypto_box_seal, as `gh secret set` does it, from the gateway's own dependencies.
const gw = join(dirname(fileURLToPath(import.meta.url)), "../../apps/gateway");
const nacl = createRequire(join(gw, "package.json"))("tweetnacl") as Nacl;
async function seal(text: string, keyB64: string) {
  const { blake2b } = (await import(
    pathToFileURL(join(gw, "node_modules/@noble/hashes/blake2.js")).href
  )) as Blake2;
  const pk = Buffer.from(keyB64, "base64");
  const e = nacl.box.keyPair();
  const nonce = blake2b(Buffer.concat([e.publicKey, pk]), { dkLen: 24 });
  const box = nacl.box(new TextEncoder().encode(text), nonce, pk, e.secretKey);
  return Buffer.concat([e.publicKey, box]).toString("base64");
}

const SECRET_VALUE = "s3cr3t-value-that-must-never-come-back";
const SEALED_VALUE = "sealed-s3cr3t-also-never-comes-back";

export async function ciChecks(t: Helpers) {
  const {
    BASE,
    call,
    ok,
    check,
    eq,
    git,
    sh,
    remote,
    bearer,
    tmp,
    mk,
    runner,
    R: stamp,
    TOKEN,
  } = t;
  const expect: Helpers["expect"] = t.expect; // an assertion function must be called through an annotated name
  const dispatches = runner.dispatches as Dispatch[]; // the same array, its entries named by the fields these checks read
  const R = `ci${stamp}`;
  const alice = await mk("ci-alice"); // writer
  const rita = await mk("ci-rita"); // reader
  const olga = await mk("ci-olga"); // outsider
  const dlg = await mk("ci-dlg"); // writer, a delegate for fork-run approval
  await ok("POST", "/api/repos", {
    body: { name: R, writers: [alice.name, dlg.name], readers: [rita.name] },
  });
  const work = join(tmp, "ci");
  await git(tmp, "init", "-q", "-b", "main", work);
  mkdirSync(join(work, ".github/workflows"), { recursive: true });
  writeFileSync(
    join(work, ".github/workflows/ci.yml"),
    "name: CI\non: [push, workflow_dispatch]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n",
  );
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "ci");
  await git(work, "push", "-q", remote(R, alice), "main");
  const c1 = await git(work, "rev-parse", "HEAD");

  const V3 = `/api/v3/repos/acceptance/${R}`;
  const seen: string[] = []; // every API response body, to prove no secret value ever comes back
  const BUDGET_API = 10;
  // The subrequest audit: every CI request's count (main's counter, x-githost-subrequests), the
  // most seen per route. The header must be there; the ceilings are asserted per route below.
  const costs = new Map<string, number>();
  const routeOf = (method: string, path: string) =>
    `${method} ${path
      .replace(/\?.*/s, "")
      .replace(V3, "{repo}")
      .replace(`acceptance/${R}`, "{repo}")
      .replace(/\/commits\/[^/]+/, "/commits/{ref}")
      .replace(/\/statuses\/[0-9a-f]{40}$/, "/statuses/{sha}")
      .replace(
        /^(\/internal\/ci\/workflows\/\{repo\})\/[0-9a-f]{40}$/,
        "$1/{sha}",
      )
      .replace(/\/secrets\/(?!public-key)[^/]+/, "/secrets/{name}")
      .replace(/\/variables\/[^/]+/, "/variables/{name}")
      .replace(/\/workflows\/[^/]*\.[a-z]+/, "/workflows/{file}")
      .replace(/\/\d+(?=\/|$)/g, "/{n}")}`;
  // Each route's fixed ceiling: what it was measured at, at the worst cases below (a 256-job
  // run, 1 MiB live part, 50 artifacts, cancel and re-run of every job). Why each is fixed:
  // the table in the program repo, projects/ci/notebooks/gateway.md. A route not listed fails.
  const CEILINGS: Record<string, number> = {
    // Delegation's routes this part calls (platform's ceilings: tests/api/budget.ts).
    "GET {repo}/decisions": 4,
    "GET {repo}/decisions/{n}": 4,
    "POST {repo}/decisions/{n}": 4,
    "GET {repo}/actions/runs": 4,
    "GET {repo}/actions/runs/{n}": 4,
    "GET {repo}/actions/runs/{n}/jobs": 4,
    "GET {repo}/actions/runs/{n}/attempts/{n}/jobs": 4,
    "GET {repo}/actions/runs/{n}/artifacts": 4,
    "GET {repo}/actions/runs/{n}/logs": 5,
    "GET {repo}/actions/jobs/{n}": 4,
    "GET {repo}/actions/jobs/{n}/logs": 5,
    "GET {repo}/actions/jobs/{n}/logs/live": 5,
    "GET {repo}/actions/jobs/{n}/summary": 5,
    "GET {repo}/actions/workflows": 4,
    "GET {repo}/actions/workflows/{n}": 4,
    "GET {repo}/actions/workflows/{file}": 4,
    "GET {repo}/actions/workflows/{file}/runs": 4,
    "GET {repo}/actions/artifacts": 4,
    "GET {repo}/actions/artifacts/{n}": 4,
    "GET {repo}/actions/artifacts/{n}/zip": 5,
    "GET {repo}/actions/artifacts/{n}/tar": 3,
    "DELETE {repo}/actions/artifacts/{n}": 5,
    "DELETE {repo}/actions/runs": 1,
    "GET {repo}/actions/events": 4,
    "GET {repo}/actions/commit-states": 4,
    "GET {repo}/actions/secrets": 4,
    "GET {repo}/actions/secrets/public-key": 4,
    "GET {repo}/actions/secrets/{name}": 4,
    "PUT {repo}/actions/secrets/{name}": 4,
    "DELETE {repo}/actions/secrets/{name}": 4,
    "GET {repo}/actions/variables": 4,
    "POST {repo}/actions/variables": 4,
    "GET {repo}/actions/variables/{name}": 4,
    "PATCH {repo}/actions/variables/{name}": 4,
    "DELETE {repo}/actions/variables/{name}": 4,
    "POST {repo}/actions/workflows/{file}/dispatches": 6,
    "POST {repo}/actions/runs/{n}/rerun": 6,
    "POST {repo}/actions/runs/{n}/rerun-failed-jobs": 6,
    "POST {repo}/actions/runs/{n}/cancel": 5,
    "POST {repo}/actions/runs/{n}/approve": 6,
    "POST {repo}/check-runs": 4,
    "PATCH {repo}/check-runs/{n}": 4,
    "GET {repo}/check-runs/{n}": 4,
    "GET {repo}/check-runs/{n}/annotations": 4,
    "GET {repo}/commits/{ref}/check-annotations": 4,
    "GET {repo}/commits/{ref}/check-runs": 4,
    "GET {repo}/commits/{ref}/rollup": 4,
    "GET {repo}/commits/{ref}/check-suites": 4,
    "GET {repo}/commits/{ref}/status": 4,
    "GET {repo}/commits/{ref}/statuses": 4,
    "POST {repo}/statuses/{sha}": 4,
    "POST /internal/ci/runs": 1,
    "POST /internal/ci/jobs/{repo}/{n}": 1,
    "POST /internal/ci/logs/{repo}/{n}/{n}": 2,
    "PUT /internal/ci/logs/{repo}/{n}": 3,
    "PUT /internal/ci/summaries/{repo}/{n}": 2,
    // + the Repo DO's record of the multipart upload it starts (repo/uploads.ts), its owner.
    "POST /internal/ci/artifacts/{repo}/{n}": 3,
    "PUT /internal/ci/artifacts/{repo}/{n}/{n}/parts/{n}": 1,
    "POST /internal/ci/artifacts/{repo}/{n}/{n}/complete": 3,
    "POST /internal/ci/artifacts/{repo}/{n}/{n}/abort": 2,
    "GET /internal/ci/artifacts/{repo}/runs/{n}": 1,
    "GET /internal/ci/artifacts/{repo}/zip/{n}": 2,
    "POST /internal/ci/caches/{repo}/{n}/lookup": 1,
    "GET /internal/ci/caches/{repo}/{n}/{n}": 2,
    "POST /internal/ci/caches/{repo}/{n}": 4, // + the upload's owner (repo/uploads.ts)
    "PUT /internal/ci/caches/{repo}/{n}/{n}/parts/{n}": 1,
    "POST /internal/ci/caches/{repo}/{n}/{n}/complete": 3,
    "POST /internal/ci/caches/{repo}/{n}/{n}/abort": 2,
    "GET {repo}/actions/caches": 4,
    "DELETE {repo}/actions/caches": 5,
    "DELETE {repo}/actions/caches/{n}": 5,
    "GET {repo}/actions/cache/usage": 4,
    "GET {repo}/actions/cache/usage-policy": 4,
    "PATCH {repo}/actions/cache/usage-policy": 4,
    "GET /internal/ci/workflows/{repo}/{sha}": 3,
    "GET /{repo}/actions": 1,
    "GET /{repo}/actions/runs/{n}": 1,
    "GET /{repo}/actions/jobs/{n}": 1,
    "GET /{repo}/actions (web)": 6,
    "GET /{repo}/actions/runs/{n} (web)": 7,
    "GET /{repo}/actions/jobs/{n} (web)": 7,
  };
  // `conditional`: the request sent If-None-Match; answered 200, it's charged its rate limit after
  // the answer, one more call (docs/api/rate-limits.md "Rate limits"): its own entry, held to the ceiling + 1.
  const cost = (
    method: string,
    path: string,
    res: { status: number; headers: Headers },
    header = "x-githost-subrequests",
    conditional = false,
  ) => {
    const h = res.headers.get(header);
    expect(
      h !== null && /^\d+$/.test(h),
      `${method} ${path}: no ${header} header`,
    );
    const k = `${routeOf(method, path)}${header === "x-githost-subrequests" ? "" : " (web)"}${conditional && res.status === 200 ? " (conditional 200)" : ""}`;
    costs.set(k, Math.max(costs.get(k) ?? 0, Number(h)));
    return Number(h);
  };
  const api = async <T = unknown>(
    method: string,
    path: string,
    who?: Principal,
    body?: unknown,
    status?: number,
  ): Promise<Resp<T>> => {
    const r = await call<T>(method, V3 + path, {
      auth: who !== undefined ? bearer(who) : "",
      body,
    });
    seen.push(r.text);
    cost(method, V3 + path, r);
    if (status !== undefined)
      expect(
        r.status === status,
        `${method} ${path} → ${r.status} ${r.text}, want ${status}`,
      );
    return r;
  };
  const internal = async <T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    { raw, status }: { raw?: string; status?: number } = {},
  ): Promise<T> => {
    const res = await fetch(BASE + path, {
      method,
      headers: {
        "x-githost-secret": runner.secret,
        ...(raw === undefined ? { "content-type": "application/json" } : {}),
      },
      body: raw ?? (body === undefined ? null : JSON.stringify(body)),
    });
    const text = await res.text();
    if (status !== undefined)
      expect(
        res.status === status,
        `${method} ${path} → ${res.status} ${text}, want ${status}`,
      );
    expect(
      cost(method, path, res) <= 4,
      `${path}: ${res.headers.get("x-githost-subrequests")} subrequests (contract: ≤ 4)`,
    );
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  };

  await check("ci: reads need a grant; writes need write access", async () => {
    eq(
      (await call("GET", `${V3}/actions/runs`, { auth: "" })).status,
      401,
      "anonymous",
    );
    await api<Runs>("GET", "/actions/runs", olga, undefined, 404);
    const r = await api<Runs>("GET", "/actions/runs", rita, undefined, 200);
    eq(r.json, { total_count: 0, workflow_runs: [] }, "no runs yet");
    await api(
      "POST",
      "/actions/workflows/ci.yml/dispatches",
      rita,
      { ref: "main" },
      403,
    );
    await api("PUT", "/actions/secrets/TOKEN", rita, { value: "x" }, 403);
    await api<CommitStatus>(
      "POST",
      `/statuses/${c1}`,
      rita,
      { state: "success" },
      403,
    );
    await api<CheckRun>(
      "POST",
      "/check-runs",
      rita,
      { name: "x", head_sha: c1 },
      403,
    );
    await api("DELETE", "/actions/runs", alice, undefined, 405);
  });

  await check("ci: secrets are write-only", async () => {
    await api(
      "PUT",
      "/actions/secrets/deploy_token",
      alice,
      { value: SECRET_VALUE },
      201,
    );
    await api(
      "PUT",
      "/actions/secrets/DEPLOY_TOKEN",
      alice,
      { value: SECRET_VALUE },
      204,
    );
    await api("PUT", "/actions/secrets/GITHUB_X", alice, { value: "x" }, 422);
    // GitHub's way: seal to the repository's public key (what `gh secret set` does).
    await api<PublicKey>(
      "GET",
      "/actions/secrets/public-key",
      rita,
      undefined,
      403,
    );
    const pk = (
      await api<PublicKey>(
        "GET",
        "/actions/secrets/public-key",
        alice,
        undefined,
        200,
      )
    ).json;
    expect(
      typeof pk.key_id === "string" &&
        Buffer.from(pk.key, "base64").length === 32,
      `public key ${JSON.stringify(pk)}`,
    );
    eq(
      (
        await api<PublicKey>(
          "GET",
          "/actions/secrets/public-key",
          alice,
          undefined,
          200,
        )
      ).json,
      pk,
      "stable key",
    );
    await api(
      "PUT",
      "/actions/secrets/SEALED",
      alice,
      { encrypted_value: await seal(SEALED_VALUE, pk.key), key_id: pk.key_id },
      201,
    );
    await api(
      "PUT",
      "/actions/secrets/OTHER",
      alice,
      { encrypted_value: await seal("x", pk.key), key_id: "1" },
      422,
    );
    await api(
      "PUT",
      "/actions/secrets/OTHER",
      alice,
      { encrypted_value: "abc", key_id: pk.key_id },
      422,
    );
    const other = Buffer.from(nacl.box.keyPair().publicKey).toString("base64");
    await api(
      "PUT",
      "/actions/secrets/OTHER",
      alice,
      { encrypted_value: await seal("x", other), key_id: pk.key_id },
      422,
    );
    const l = await api<Secrets>(
      "GET",
      "/actions/secrets",
      alice,
      undefined,
      200,
    );
    eq(l.json.total_count, 2, "secrets");
    eq(
      Object.keys(must(l.json.secrets[0], "secrets[0]")).sort(),
      ["created_at", "name", "updated_at"],
      "secret fields",
    );
    eq(
      l.json.secrets.map((x) => x.name),
      ["DEPLOY_TOKEN", "SEALED"],
      "names",
    );
    eq(
      (
        await api<Secret>(
          "GET",
          "/actions/secrets/DEPLOY_TOKEN",
          alice,
          undefined,
          200,
        )
      ).json.name,
      "DEPLOY_TOKEN",
      "one",
    );
    await api("PUT", "/actions/secrets/GONE", alice, { value: "x" }, 201);
    await api("DELETE", "/actions/secrets/GONE", alice, undefined, 204);
    await api("DELETE", "/actions/secrets/GONE", alice, undefined, 404);
  });

  let d1: Dispatch | undefined, reg: Registration;
  await check(
    "ci: variables: writers set them, readers read them, values unmasked; a dispatch carries them as of when it's made",
    async () => {
      await api(
        "POST",
        "/actions/variables",
        rita,
        { name: "x", value: "1" },
        403,
      );
      await api<Variables>("GET", "/actions/variables", olga, undefined, 404);
      await api(
        "POST",
        "/actions/variables",
        alice,
        { name: "greeting", value: "hello" },
        201,
      );
      await api(
        "POST",
        "/actions/variables",
        alice,
        { name: "GREETING", value: "again" },
        409,
      );
      await api(
        "POST",
        "/actions/variables",
        alice,
        { name: "GITHUB_X", value: "1" },
        422,
      );
      await api(
        "POST",
        "/actions/variables",
        alice,
        { name: "1X", value: "1" },
        422,
      );
      await api(
        "POST",
        "/actions/variables",
        alice,
        { name: "BIG", value: "x".repeat(48 * 1024 + 1) },
        422,
      );
      await api(
        "POST",
        "/actions/variables",
        alice,
        { name: "TARGET", value: "linux" },
        201,
      );
      const one = (
        await api<Variable>(
          "GET",
          "/actions/variables/greeting",
          rita,
          undefined,
          200,
        )
      ).json;
      eq(
        [one.name, one.value],
        ["GREETING", "hello"],
        "a reader reads one, its name upper-cased",
      );
      expect(/Z$/.test(one.created_at) && /Z$/.test(one.updated_at), "dates");
      const all = await api<Variables>(
        "GET",
        "/actions/variables?per_page=1",
        rita,
        undefined,
        200,
      );
      eq(
        [all.json.total_count, all.json.variables.map((v) => v.name)],
        [2, ["GREETING"]],
        "listed by name",
      );
      expect(
        /rel="next"/.test(all.headers.get("link") ?? ""),
        "variables Link",
      );
      await api(
        "PATCH",
        "/actions/variables/TARGET",
        rita,
        { value: "x" },
        403,
      );
      await api(
        "PATCH",
        "/actions/variables/TARGET",
        alice,
        { value: "macos" },
        204,
      );
      await api(
        "PATCH",
        "/actions/variables/TARGET",
        alice,
        { name: "GREETING" },
        409,
      );
      await api("PATCH", "/actions/variables/NOPE", alice, { value: "x" }, 404);
      await api(
        "PATCH",
        "/actions/variables/TARGET",
        alice,
        { name: "OS" },
        204,
      );
      eq(
        (
          await api<Variable>(
            "GET",
            "/actions/variables/OS",
            rita,
            undefined,
            200,
          )
        ).json.value,
        "macos",
        "renamed, value kept",
      );
      await api<Variable>(
        "GET",
        "/actions/variables/TARGET",
        rita,
        undefined,
        404,
      );
      // A dispatch carries the variables as of when it's made (the runner's vars context). A push
      // to a side branch: it makes no run until a runner registers one, so later checks' counts hold.
      const pushed = async (branch: string) => {
        const from = dispatches.length;
        await git(
          work,
          "push",
          "-q",
          remote(R, alice),
          `HEAD:refs/heads/${branch}`,
        );
        for (
          const t0 = Date.now();
          Date.now() - t0 < 30_000;
          await new Promise((r) => setTimeout(r, 250))
        ) {
          const d = dispatches
            .slice(from)
            .find(
              (x) => x.event === "push" && x.ref === `refs/heads/${branch}`,
            );
          if (d !== undefined) return d;
        }
        expect(false, `no push dispatch for ${branch}`);
      };
      eq(
        (await pushed("vars-1")).vars,
        { GREETING: "hello", OS: "macos" },
        "the dispatch's vars",
      );
      await api("DELETE", "/actions/variables/OS", rita, undefined, 403);
      await api("DELETE", "/actions/variables/OS", alice, undefined, 204);
      await api("DELETE", "/actions/variables/OS", alice, undefined, 404);
      await api("DELETE", "/actions/variables/GREETING", alice, undefined, 204);
      eq((await pushed("vars-2")).vars, undefined, "none left: none sent");
      eq(
        (
          await api<Variables>(
            "GET",
            "/actions/variables",
            rita,
            undefined,
            200,
          )
        ).json,
        { total_count: 0, variables: [] },
        "empty",
      );
    },
  );

  await check(
    "ci: workflow_dispatch reaches the runner; the runner registers a run and gets the secrets",
    async () => {
      await api(
        "POST",
        "/actions/workflows/nope.txt/dispatches",
        alice,
        { ref: "main" },
        404,
      );
      await api(
        "POST",
        "/actions/workflows/ci.yml/dispatches",
        alice,
        { ref: "no-such-branch" },
        422,
      );
      await api(
        "POST",
        "/actions/workflows/ci.yml/dispatches",
        alice,
        { ref: "main", inputs: { level: "2" } },
        204,
      );
      d1 = dispatches.findLast(
        (x) => x.event === "workflow_dispatch" && x.rerun === undefined,
      );
      expect(
        d1 !== undefined && runner.secret !== "",
        "runner got a dispatch with the secret",
      );
      eq(
        [d1.repo, d1.event, d1.sha, d1.ref, d1.actor, d1.workflow, d1.inputs],
        [
          `acceptance/${R}`,
          "workflow_dispatch",
          c1,
          "refs/heads/main",
          alice.name,
          ".github/workflows/ci.yml",
          { level: "2" },
        ],
        "dispatch",
      );
      expect(
        typeof d1.dispatchId === "string" && d1.dispatchId.length > 8,
        "dispatchId",
      );
      const bad = await fetch(`${BASE}/internal/ci/runs`, {
        method: "POST",
        headers: { "x-githost-secret": "wrong" },
        body: "{}",
      });
      eq(bad.status, 403, "wrong secret");
      reg = await internal<Registration>(
        "POST",
        "/internal/ci/runs",
        {
          dispatchId: d1.dispatchId,
          repo: d1.repo,
          workflowPath: ".github/workflows/ci.yml",
          workflowName: "CI",
          sha: c1,
          ref: d1.ref,
          event: d1.event,
          actor: d1.actor,
          jobs: [
            { key: "build", name: "build", needs: [] },
            { key: "test", name: "test", needs: ["build"] },
          ],
        },
        { status: 201 },
      );
      eq(
        [reg.runNumber, reg.attempt, reg.cancelled, reg.secrets],
        [1, 1, false, { DEPLOY_TOKEN: SECRET_VALUE, SEALED: SEALED_VALUE }],
        "registration",
      );
      expect(jobOf(reg, "build") > 0 && jobOf(reg, "test") > 0, "job ids");
      const runs = await api<Runs>(
        "GET",
        "/actions/runs",
        rita,
        undefined,
        200,
      );
      eq(runs.json.total_count, 1, "one run");
      const run = must(runs.json.workflow_runs[0], "workflow_runs[0]");
      eq(
        [
          run.id,
          run.name,
          run.status,
          run.conclusion,
          run.event,
          run.head_sha,
          run.head_branch,
          run.run_number,
          run.actor.login,
          run.path,
        ],
        [
          reg.runId,
          "CI",
          "queued",
          null,
          "workflow_dispatch",
          c1,
          "main",
          1,
          alice.name,
          ".github/workflows/ci.yml",
        ],
        "run",
      );
      expect(
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(run.created_at),
        `ISO time ${run.created_at}`,
      );
      // The run's repository is the one GET /repos answers: same id and node_id.
      const repo = (
        await call<Repo>("GET", `/api/v3/repos/acceptance/${R}`, {
          auth: bearer(rita),
        })
      ).json;
      const same = (o?: Repo) => [o?.id, o?.node_id, o?.full_name];
      expect(
        Number.isSafeInteger(repo.id) && repo.id > 0,
        `repo id ${repo.id}`,
      );
      eq(same(run.repository), same(repo), "run's repository");
      // So do the check suite, the combined status and the run inside its event payload (one shape.repository()).
      const suite = (
        await api<CheckSuites>(
          "GET",
          `/commits/${c1}/check-suites`,
          rita,
          undefined,
          200,
        )
      ).json.check_suites[0];
      eq(same(suite?.repository), same(repo), "check suite's repository");
      eq(
        same(
          (
            await api<CombinedStatus>(
              "GET",
              "/commits/main/status",
              rita,
              undefined,
              200,
            )
          ).json.repository,
        ),
        same(repo),
        "combined status's repository",
      );
      const requested = (
        await api<CiEvent[]>("GET", "/actions/events", rita, undefined, 200)
      ).json.find((e) => e.type === "workflow_run");
      eq(
        same(requested?.payload?.workflow_run?.repository),
        same(repo),
        "workflow_run payload's repository",
      );
      const wf = await api<Workflows>(
        "GET",
        "/actions/workflows",
        rita,
        undefined,
        200,
      );
      eq(
        wf.json.workflows.map((w) => [w.name, w.path, w.state]),
        [["CI", ".github/workflows/ci.yml", "active"]],
        "workflows",
      );
      eq(
        (
          await api<Runs>(
            "GET",
            `/actions/workflows/ci.yml/runs`,
            rita,
            undefined,
            200,
          )
        ).json.total_count,
        1,
        "runs by workflow file",
      );
      eq(
        (
          await api<Workflow>(
            "GET",
            `/actions/workflows/${must(wf.json.workflows[0], "workflows[0]").id}`,
            rita,
            undefined,
            200,
          )
        ).json.name,
        "CI",
        "workflow by id",
      );
    },
  );

  const J = (id: number) => `/internal/ci/jobs/acceptance/${R}/${id}`;
  const L = (id: number, seq?: number) =>
    `/internal/ci/logs/acceptance/${R}/${id}${seq === undefined ? "" : `/${seq}`}`;
  const now = () => new Date().toISOString();
  await check(
    "ci: the runner's dispatch token reaches only its own dispatch of its own repository",
    async () => {
      // The runner never holds INTERNAL_SECRET (apps/gateway/src/ci/dispatchtoken.ts): each dispatch
      // carries a token, and with it the runner's door opens only for that dispatch's things.
      // In a repository of its own, so the runs it registers leave the later checks' counts alone.
      const S = `${R}-scope`;
      await ok("POST", "/api/repos", {
        body: { name: S, writers: [alice.name], readers: [rita.name] },
      });
      const pushedTo = async (branch: string) => {
        const from = dispatches.length;
        await git(
          work,
          "push",
          "-q",
          remote(S, alice),
          `HEAD:refs/heads/${branch}`,
        );
        for (
          const t0 = Date.now();
          Date.now() - t0 < 30_000;
          await new Promise((r) => setTimeout(r, 250))
        ) {
          const d = dispatches
            .slice(from)
            .find(
              (x) =>
                x.repo === `acceptance/${S}` &&
                x.ref === `refs/heads/${branch}`,
            );
          if (d !== undefined) return d;
        }
        expect(false, `no push dispatch for ${S} ${branch}`);
      };
      const mine = await pushedTo("main");
      const yours = await pushedTo("side");
      const tok = mine.token;
      expect(
        typeof tok === "string" && tok.startsWith("ghr_"),
        `dispatch token ${tok}`,
      );
      expect(yours.token !== tok, "each dispatch has its own token");
      const as = async (
        t: string,
        method: string,
        path: string,
        body?: unknown,
      ) => {
        const res = await fetch(BASE + path, {
          method,
          headers: {
            "x-githost-secret": t,
            "content-type": "application/json",
          },
          body: body === undefined ? null : JSON.stringify(body),
        });
        return { status: res.status, text: await res.text() };
      };
      const regBody = (
        d: Dispatch,
        dispatchId = d.dispatchId,
        repo = d.repo,
      ) => ({
        dispatchId,
        repo,
        workflowPath: ".github/workflows/ci.yml",
        workflowName: "CI",
        sha: d.sha,
        ref: d.ref,
        event: d.event,
        actor: d.actor,
        jobs: [{ key: "build", name: "build", needs: [] }],
      });
      // Its own dispatch registers, and again gets the same run back.
      const first = await as(tok, "POST", "/internal/ci/runs", regBody(mine));
      eq(first.status, 201, `its own dispatch registers: ${first.text}`);
      const own = JSON.parse(first.text) as Registration;
      const again = await as(tok, "POST", "/internal/ci/runs", regBody(mine));
      eq(
        [again.status, (JSON.parse(again.text) as Registration).runId],
        [201, own.runId],
        "again: the same run",
      );
      eq(
        (
          await as(
            tok,
            "POST",
            "/internal/ci/runs",
            regBody(mine, `forged-${stamp}`),
          )
        ).status,
        403,
        "another dispatch id",
      );
      eq(
        (await as(tok, "POST", "/internal/ci/runs", regBody(yours))).status,
        403,
        "another real dispatch of the same repository",
      );
      eq(
        (
          await as(
            tok,
            "POST",
            "/internal/ci/runs",
            regBody(mine, mine.dispatchId, `acceptance/${R}`),
          )
        ).status,
        404,
        "another repository",
      );
      eq(
        (
          await as(
            tok,
            "GET",
            `/internal/ci/git/acceptance/${R}/info/refs?service=git-upload-pack`,
          )
        ).status,
        404,
        "another repository's git",
      );
      eq(
        (
          await as(
            tok,
            "GET",
            `/internal/ci/git/acceptance/${S}/info/refs?service=git-upload-pack`,
          )
        ).status,
        200,
        "its own repository's git",
      );
      eq(
        (
          await as(
            tok,
            "GET",
            `/internal/ci/artifacts/acceptance/${R}/runs/${reg.runId}`,
          )
        ).status,
        404,
        "another repository's run",
      );
      // A run and a job of another dispatch in the same repository (registered with its own token).
      const theirsRes = await as(
        yours.token,
        "POST",
        "/internal/ci/runs",
        regBody(yours),
      );
      eq(
        theirsRes.status,
        201,
        `the other dispatch registers with its own token: ${theirsRes.text}`,
      );
      const theirs = JSON.parse(theirsRes.text) as Registration;
      eq(
        (
          await as(
            tok,
            "GET",
            `/internal/ci/artifacts/acceptance/${S}/runs/${own.runId}`,
          )
        ).status,
        200,
        "its own run's artifacts",
      );
      eq(
        (
          await as(
            tok,
            "GET",
            `/internal/ci/artifacts/acceptance/${S}/runs/${theirs.runId}`,
          )
        ).status,
        403,
        "another dispatch's run",
      );
      eq(
        (
          await as(
            tok,
            "POST",
            `/internal/ci/caches/acceptance/${S}/${theirs.jobIds.build}/lookup`,
            { keys: ["k"], version: "v" },
          )
        ).status,
        403,
        "another dispatch's job",
      );
      eq(
        (
          await as(
            tok,
            "POST",
            `/internal/ci/jobs/acceptance/${S}/${theirs.jobIds.build}`,
            { status: "in_progress", steps: [] },
          )
        ).status,
        403,
        "another dispatch's job token",
      );
      eq(
        (
          await as(
            tok,
            "POST",
            `/internal/ci/concurrency/acceptance/${S}/runs/${theirs.runId}`,
            {},
          )
        ).status,
        403,
        "another dispatch's concurrency",
      );
      // Nothing outside /internal/ci: not the engine's R2 door.
      eq(
        (await as(tok, "GET", "/internal/packs/x/y")).status,
        403,
        "the engine's R2 door",
      );
      eq(
        (await as(tok, "GET", `/internal/imports/acceptance/${S}/x`)).status,
        403,
        "imports",
      );
      // A forged or altered token: nothing.
      const flipped =
        tok.slice(0, -2) + (tok.at(-2) === "A" ? "B" : "A") + tok.at(-1);
      eq(
        (
          await as(
            flipped,
            "GET",
            `/internal/ci/artifacts/acceptance/${S}/runs/${own.runId}`,
          )
        ).status,
        403,
        "an altered token",
      );
      eq(
        (
          await as(
            runner.runnerSecret,
            "GET",
            `/internal/ci/artifacts/acceptance/${S}/runs/${own.runId}`,
          )
        ).status,
        403,
        "the runner's own door's secret opens nothing here",
      );
      // The dispatch the runner got is the only place the token is: never in the API's run or dispatch shapes.
      const runs = await call(
        "GET",
        `/api/v3/repos/acceptance/${S}/actions/runs`,
        { auth: bearer(rita) },
      );
      eq(runs.status, 200, "runs listed");
      expect(
        !runs.text.includes(tok.slice(4, 40)),
        "the token isn't in /actions/runs",
      );
    },
  );

  await check(
    "ci: job updates move the run; live log parts read back while it runs",
    async () => {
      const b = jobOf(reg, "build");
      eq(
        (
          await internal<JobUpdate>(
            "POST",
            J(b),
            {
              status: "in_progress",
              startedAt: now(),
              steps: [
                {
                  number: 1,
                  name: "echo",
                  status: "in_progress",
                  startedAt: now(),
                },
              ],
            },
            { status: 200 },
          )
        ).cancel,
        false,
        "update reply",
      );
      eq(
        (
          await api<WorkflowRun>(
            "GET",
            `/actions/runs/${reg.runId}`,
            rita,
            undefined,
            200,
          )
        ).json.status,
        "in_progress",
        "run in progress",
      );
      eq(
        await internal("POST", L(b, 0), undefined, {
          raw: "line one\n",
          status: 200,
        }),
        { cancel: false },
        "part 0",
      );
      await internal("POST", L(b, 1), undefined, {
        raw: "line two\n",
        status: 200,
      });
      await internal("POST", L(b, 2), undefined, {
        raw: "x".repeat((1 << 20) + 1),
        status: 413,
      });
      const whole = await call("GET", `${V3}/actions/jobs/${b}/logs`, {
        auth: bearer(rita),
      });
      eq(
        [whole.status, whole.text, whole.headers.get("x-githost-log-complete")],
        [200, "line one\nline two\n", "false"],
        "live log via /logs",
      );
      expect(
        /logs\/live\?after=2>; rel="next"/.test(
          whole.headers.get("link") ?? "",
        ),
        `link ${whole.headers.get("link")}`,
      );
      const live = await api<LiveLog>(
        "GET",
        `/actions/jobs/${b}/logs/live?after=1`,
        rita,
        undefined,
        200,
      );
      eq(
        [live.json.text, live.json.next, live.json.complete, live.json.parts],
        ["line two\n", 2, false, 2],
        "live page",
      );
      const job = (
        await api<Job>("GET", `/actions/jobs/${b}`, rita, undefined, 200)
      ).json;
      eq(
        [
          job.name,
          job.status,
          job.run_id,
          job.run_attempt,
          job.steps[0]?.name,
          job.steps[0]?.status,
          job.workflow_name,
        ],
        ["build", "in_progress", reg.runId, 1, "echo", "in_progress", "CI"],
        "job",
      );
      eq([job.key, job.needs], ["build", []], "job key and needs (ours)");
      eq(
        (
          await api<Job>(
            "GET",
            `/actions/jobs/${reg.jobIds.test}`,
            rita,
            undefined,
            200,
          )
        ).json.needs,
        ["build"],
        "test needs build",
      );
    },
  );

  await check(
    "ci: whole log, completion, conclusions; jobs are check runs",
    async () => {
      const b = jobOf(reg, "build");
      const log = "line one\nline two\ndone\n";
      eq(
        await internal("PUT", L(b), undefined, { raw: log, status: 201 }),
        { cancel: false, store: true },
        "whole log",
      );
      await internal(
        "POST",
        J(b),
        {
          status: "completed",
          conclusion: "success",
          completedAt: now(),
          steps: [
            {
              number: 1,
              name: "echo",
              status: "completed",
              conclusion: "success",
            },
          ],
        },
        { status: 200 },
      );
      const whole = await call("GET", `${V3}/actions/jobs/${b}/logs`, {
        auth: bearer(rita),
      });
      eq(
        [whole.status, whole.text, whole.headers.get("x-githost-log-complete")],
        [200, log, "true"],
        "stored log",
      );
      eq(
        (
          await api<WorkflowRun>(
            "GET",
            `/actions/runs/${reg.runId}`,
            rita,
            undefined,
            200,
          )
        ).json.status,
        "in_progress",
        "test still queued",
      );
      const t = jobOf(reg, "test");
      await internal(
        "POST",
        J(t),
        { status: "in_progress", steps: [] },
        { status: 200 },
      );
      await internal(
        "POST",
        J(t),
        { status: "completed", conclusion: "failure", steps: [] },
        { status: 200 },
      );
      await internal(
        "POST",
        J(t),
        { status: "completed", conclusion: "succes", steps: [] },
        { status: 400 },
      );
      const run = (
        await api<WorkflowRun>(
          "GET",
          `/actions/runs/${reg.runId}`,
          rita,
          undefined,
          200,
        )
      ).json;
      eq(
        [run.status, run.conclusion],
        ["completed", "failure"],
        "run concluded",
      );
      const checks = (
        await api<CheckRuns>(
          "GET",
          "/commits/main/check-runs",
          rita,
          undefined,
          200,
        )
      ).json;
      eq(
        checks.check_runs
          .map((c) => [c.name, c.status, c.conclusion, c.app.slug])
          .sort(defaultOrder),
        [
          ["build", "completed", "success", "github-actions"],
          ["test", "completed", "failure", "github-actions"],
        ],
        "check runs",
      );
      const suites = (
        await api<CheckSuites>(
          "GET",
          `/commits/${c1}/check-suites`,
          rita,
          undefined,
          200,
        )
      ).json;
      eq(
        suites.check_suites.map((s) => [
          s.status,
          s.conclusion,
          s.workflow_run_id,
          s.latest_check_runs_count,
        ]),
        [["completed", "failure", reg.runId, 2]],
        "suite",
      );
      eq(
        (await api<CheckRun>("GET", `/check-runs/${b}`, rita, undefined, 200))
          .json.check_suite.id,
        run.check_suite_id,
        "check run's suite",
      );
      // Ours, on job check runs: the workflow's name and the run's event (GraphQL's checkSuite.workflowRun).
      eq(
        checks.check_runs
          .map((c) => [c.name, c.workflow_name, c.event])
          .sort(defaultOrder),
        [
          ["build", "CI", "workflow_dispatch"],
          ["test", "CI", "workflow_dispatch"],
        ],
        "job check runs' workflow and event",
      );
    },
  );

  await check("ci: a run's logs as a ZIP (jobs with a whole log)", async () => {
    const res = await fetch(`${BASE}${V3}/actions/runs/${reg.runId}/logs`, {
      headers: { authorization: bearer(rita) },
    });
    expect(
      res.status === 200 &&
        res.headers.get("content-type") === "application/zip",
      `zip ${res.status}`,
    );
    expect(
      cost("GET", `${V3}/actions/runs/${reg.runId}/logs`, res) <= BUDGET_API,
      "zip subrequests",
    );
    const file = join(tmp, "run-logs.zip");
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    const list = await sh("unzip", ["-Z1", file]);
    eq(
      list.stdout.trim().split("\n"),
      ["1_build.txt"],
      "entries (test has no whole log)",
    );
    eq(
      (await sh("unzip", ["-p", file, "1_build.txt"])).stdout,
      "line one\nline two\ndone\n",
      "entry",
    );
    eq((await sh("unzip", ["-tq", file])).code, 0, "CRCs check");
  });

  await check("ci: commit statuses, latest per context, combined", async () => {
    eq(
      (
        await api<CombinedStatus>(
          "GET",
          "/commits/main/status",
          rita,
          undefined,
          200,
        )
      ).json.state,
      "pending",
      "no statuses: pending",
    );
    await api<CommitStatus>(
      "POST",
      `/statuses/${c1}`,
      alice,
      { state: "pending", context: "lint", description: "running" },
      201,
    );
    const s = (
      await api<CommitStatus>(
        "POST",
        `/statuses/${c1}`,
        alice,
        {
          state: "success",
          context: "lint",
          target_url: "https://example.com/1",
        },
        201,
      )
    ).json;
    eq(
      [s.state, s.context, s.creator.login, s.target_url],
      ["success", "lint", alice.name, "https://example.com/1"],
      "status",
    );
    // alice is an agent: her status says whom she speaks for.
    eq(
      [s.creator.type, s.creator.agent_owner?.login],
      ["Bot", "acceptance"],
      "status creator, for her owner",
    );
    await api<CommitStatus>(
      "POST",
      `/statuses/${c1}`,
      alice,
      { state: "nope" },
      422,
    );
    eq(
      (
        await api<CombinedStatus>(
          "GET",
          "/commits/main/status",
          rita,
          undefined,
          200,
        )
      ).json.state,
      "success",
      "combined success",
    );
    await api<CommitStatus>(
      "POST",
      `/statuses/${c1}`,
      alice,
      { state: "error", context: "e2e" },
      201,
    );
    const comb = (
      await api<CombinedStatus>(
        "GET",
        `/commits/${c1}/status`,
        rita,
        undefined,
        200,
      )
    ).json;
    eq(
      [
        comb.state,
        comb.total_count,
        comb.sha,
        comb.statuses.map((x) => x.context),
      ],
      ["failure", 2, c1, ["e2e", "lint"]],
      "combined",
    );
    const list = await api<CommitStatus[]>(
      "GET",
      "/commits/main/statuses?per_page=2",
      rita,
      undefined,
      200,
    );
    eq(
      list.json.map((x) => [x.context, x.state]),
      [
        ["e2e", "error"],
        ["lint", "success"],
      ],
      "statuses newest first",
    );
    expect(/rel="next"/.test(list.headers.get("link") ?? ""), "statuses Link");
    // Ours: many commits' rolled-up checks in one call (lists of commits).
    const zero = "0".repeat(40);
    const st = (
      await api<CommitStates>(
        "GET",
        `/actions/commit-states?sha=${c1},${zero}`,
        rita,
        undefined,
        200,
      )
    ).json.states;
    eq(
      [Object.keys(st), st[c1]?.state, st[c1]?.total, st[c1]?.failing],
      [[c1], "failure", 4, 2],
      "commit states",
    );
    // Ours: one commit's rollup, counted over all of its checks, and a page of its contexts.
    const ru = (
      await api<{
        check_runs_total: number;
        statuses_total: number;
        check_counts: {
          status: string;
          conclusion: string | null;
          count: number;
        }[];
        status_counts: { state: string; count: number }[];
        check_runs: unknown[];
        statuses: unknown[];
      }>(
        "GET",
        `/commits/${c1}/rollup?per_page=1&offset=1`,
        rita,
        undefined,
        200,
      )
    ).json;
    const failed =
      ru.check_counts
        .filter(
          (c) =>
            c.status === "completed" &&
            !["success", "neutral", "skipped"].includes(c.conclusion ?? ""),
        )
        .reduce((n, c) => n + c.count, 0) +
      ru.status_counts
        .filter((x) => x.state === "failure" || x.state === "error")
        .reduce((n, x) => n + x.count, 0);
    eq(
      [
        ru.check_runs_total + ru.statuses_total,
        failed,
        ru.check_runs.length + ru.statuses.length,
      ],
      [4, 2, 1],
      `commit rollup ${JSON.stringify(ru)}`,
    );
    await api("GET", `/commits/${c1}/rollup?offset=x`, rita, undefined, 422);
    await api<CommitStates>(
      "GET",
      "/actions/commit-states?sha=abc",
      rita,
      undefined,
      422,
    );
    await api<CommitStates>(
      "GET",
      `/actions/commit-states?sha=${c1}`,
      undefined,
      undefined,
      401,
    );
  });

  await check("ci: agents post their own check runs", async () => {
    const c = (
      await api<CheckRun>(
        "POST",
        "/check-runs",
        alice,
        {
          name: "review-bot",
          head_sha: c1,
          status: "in_progress",
          output: { title: "Looking", summary: "…" },
        },
        201,
      )
    ).json;
    eq(
      [
        c.name,
        c.status,
        c.conclusion,
        c.app.slug,
        c.creator.login,
        c.output.title,
      ],
      ["review-bot", "in_progress", null, alice.name, alice.name, "Looking"],
      "created",
    );
    eq(
      c.creator.agent_owner?.login,
      "acceptance",
      "an agent's check run says whom it speaks for",
    );
    const u = (
      await api<CheckRun>(
        "PATCH",
        `/check-runs/${c.id}`,
        alice,
        { conclusion: "success" },
        200,
      )
    ).json;
    eq(
      [u.status, u.conclusion, typeof u.completed_at],
      ["completed", "success", "string"],
      "completed",
    );
    await api<CheckRun>(
      "PATCH",
      `/check-runs/${reg.jobIds.build}`,
      alice,
      { conclusion: "success" },
      403,
    );
    await api<CheckRun>(
      "POST",
      "/check-runs",
      alice,
      { name: "x", head_sha: "nope" },
      422,
    );
    const all = (
      await api<CheckRuns>(
        "GET",
        `/commits/${c1}/check-runs?check_name=review-bot`,
        rita,
        undefined,
        200,
      )
    ).json;
    eq(
      all.check_runs.map((x) => x.id),
      [c.id],
      "by name",
    );
    // Ours: sort=state lists failing first, then in progress, then the rest, whatever their age.
    for (const [name, body] of [
      ["sort-bad", { status: "completed", conclusion: "failure" }],
      ["sort-ok", { status: "completed", conclusion: "success" }],
      ["sort-wait", { status: "in_progress" }],
    ] as const)
      await api<CheckRun>(
        "POST",
        "/check-runs",
        alice,
        { name, head_sha: c1, ...body },
        201,
      );
    const byState = (
      await api<CheckRuns>(
        "GET",
        `/commits/${c1}/check-runs?sort=state&per_page=100`,
        rita,
        undefined,
        200,
      )
    ).json.check_runs;
    const rank = (x: CheckRun) =>
      x.status !== "completed"
        ? 1
        : ["failure", "timed_out", "action_required", "cancelled"].includes(
              x.conclusion ?? "",
            )
          ? 0
          : x.conclusion === "success"
            ? 3
            : 2;
    eq(
      byState.map(rank),
      byState.map(rank).toSorted((a, b) => a - b),
      "by state: failing, in progress, neutral, successful",
    );
    eq(
      ["sort-bad", "sort-wait", "sort-ok"]
        .map((n) => byState.findIndex((x) => x.name === n))
        .every((i, k, a) => i >= 0 && (k === 0 || a[k - 1]! < i)),
      true,
      "the newest success after an older failure",
    );
    await api(
      "GET",
      `/commits/${c1}/check-runs?sort=newest`,
      rita,
      undefined,
      422,
    );
    // Settle them, so the commit's state is as the later checks expect.
    for (const x of byState.filter(
      (x) => x.name === "sort-bad" || x.name === "sort-wait",
    ))
      await api<CheckRun>(
        "PATCH",
        `/check-runs/${x.id}`,
        alice,
        { conclusion: "success" },
        200,
      );
    eq(
      (
        await api<CheckSuites>(
          "GET",
          `/commits/${c1}/check-suites`,
          rita,
          undefined,
          200,
        )
      ).json.total_count,
      2,
      "a suite for the agent",
    );
  });

  await check(
    "ci: check-run annotations: output.annotations (≤ 50 a request, appended), paged with an accurate count; a commit's annotations by path and line",
    async () => {
      const at = (
        path: string,
        line: number,
        level = "warning",
        extra = {},
      ) => ({
        path,
        start_line: line,
        end_line: line,
        annotation_level: level,
        message: `${path}:${line}`,
        ...extra,
      });
      const out = (annotations: unknown[]) => ({
        title: "Lint",
        summary: "findings",
        annotations,
      });
      const c = (
        await api<CheckRun>(
          "POST",
          "/check-runs",
          alice,
          {
            name: "annotator",
            head_sha: c1,
            status: "in_progress",
            output: out([
              at("b.txt", 2),
              at("a.txt", 9, "failure", {
                title: "T",
                start_column: 3,
                end_column: 7,
                raw_details: "d",
              }),
            ]),
          },
          201,
        )
      ).json;
      eq(
        [
          c.output.annotations_count,
          c.output.annotations_url.endsWith(`/check-runs/${c.id}/annotations`),
        ],
        [2, true],
        "created with 2",
      );
      // > 50 in one request is refused (GitHub's limit); more come with further updates, appended.
      await api<CheckRun>(
        "PATCH",
        `/check-runs/${c.id}`,
        alice,
        {
          output: out(Array.from({ length: 51 }, (_, i) => at("a.txt", i + 1))),
        },
        422,
      );
      await api<CheckRun>(
        "PATCH",
        `/check-runs/${c.id}`,
        alice,
        {
          output: out([
            {
              path: "a.txt",
              start_line: 1,
              annotation_level: "fatal",
              message: "x",
            },
          ]),
        },
        422,
      );
      await api<CheckRun>(
        "PATCH",
        `/check-runs/${c.id}`,
        alice,
        {
          output: out([
            {
              path: "a.txt",
              start_line: 5,
              end_line: 4,
              annotation_level: "notice",
              message: "x",
            },
          ]),
        },
        422,
      );
      for (let k = 0; k < 2; k++)
        await api<CheckRun>(
          "PATCH",
          `/check-runs/${c.id}`,
          alice,
          {
            output: out(
              Array.from({ length: 50 }, (_, i) =>
                at("c.txt", k * 50 + i + 1, "notice"),
              ),
            ),
          },
          200,
        );
      const u = (
        await api<CheckRun>(
          "PATCH",
          `/check-runs/${c.id}`,
          alice,
          { conclusion: "failure" },
          200,
        )
      ).json;
      eq(u.output.annotations_count, 102, "count across updates");
      // A reader pages them (GitHub's plain array, Link header), in the order they were made.
      const p1 = await api<Annotation[]>(
        "GET",
        `/check-runs/${c.id}/annotations?per_page=100`,
        rita,
        undefined,
        200,
      );
      eq(p1.json.length, 100, "page 1");
      expect(
        (p1.headers.get("link") ?? "").includes('rel="next"'),
        `no next link: ${p1.headers.get("link")}`,
      );
      const first = must(p1.json[0], "annotation 0");
      eq(
        [first.path, first.start_line, first.annotation_level],
        ["b.txt", 2, "warning"],
        "first made first",
      );
      const second = must(p1.json[1], "annotation 1");
      eq(
        [
          second.title,
          second.start_column,
          second.end_column,
          second.raw_details,
          second.blob_href.endsWith(`/blob/${c1}/a.txt`),
        ],
        ["T", 3, 7, "d", true],
        "fields",
      );
      eq(
        (
          await api<Annotation[]>(
            "GET",
            `/check-runs/${c.id}/annotations?per_page=100&page=2`,
            rita,
            undefined,
            200,
          )
        ).json.length,
        2,
        "page 2",
      );
      await api("GET", `/check-runs/999999/annotations`, rita, undefined, 404);
      // The commit's annotations (ours: the PR's Files tab), by path and line, one path, paged.
      const all = (
        await api<CommitAnnotations>(
          "GET",
          `/commits/${c1}/check-annotations?per_page=3`,
          rita,
          undefined,
          200,
        )
      ).json;
      eq(
        [
          all.total_count,
          all.dropped,
          all.annotations.map((a) => `${a.path}:${a.start_line}`),
        ],
        [102, 0, ["a.txt:9", "b.txt:2", "c.txt:1"]],
        "by path and line",
      );
      eq(all.annotations[0]?.check_run.name, "annotator", "with its check run");
      eq(
        (
          await api<CommitAnnotations>(
            "GET",
            `/commits/${c1}/check-annotations?path=b.txt`,
            rita,
            undefined,
            200,
          )
        ).json.total_count,
        1,
        "one path",
      );
      // Outsiders see nothing of them; readers can't write them.
      await api<Annotation[]>(
        "GET",
        `/check-runs/${c.id}/annotations`,
        olga,
        undefined,
        404,
      );
      await api<CommitAnnotations>(
        "GET",
        `/commits/${c1}/check-annotations`,
        olga,
        undefined,
        404,
      );
      await api<CheckRun>(
        "POST",
        "/check-runs",
        rita,
        { name: "x", head_sha: c1, output: out([at("a.txt", 1)]) },
        403,
      );
    },
  );

  let reg2: Registration;
  await check(
    "ci: re-run failed jobs: a new attempt, passing jobs carried over",
    async () => {
      await api(
        "POST",
        `/actions/runs/${reg.runId}/rerun-failed-jobs`,
        rita,
        undefined,
        403,
      );
      await api(
        "POST",
        `/actions/runs/${reg.runId}/rerun-failed-jobs`,
        alice,
        undefined,
        201,
      );
      const d = dispatches.findLast((x) => x.rerun !== undefined)!;
      eq(
        [d.rerun, d.workflow, d.sha, d.event, d.inputs],
        [
          { runId: reg.runId, jobs: ["test"] },
          ".github/workflows/ci.yml",
          c1,
          "workflow_dispatch",
          { level: "2" },
        ],
        "re-run dispatch",
      );
      eq(
        (
          await api<WorkflowRun>(
            "GET",
            `/actions/runs/${reg.runId}`,
            rita,
            undefined,
            200,
          )
        ).json.status,
        "queued",
        "queued for re-run",
      );
      reg2 = await internal<Registration>(
        "POST",
        "/internal/ci/runs",
        {
          dispatchId: d.dispatchId,
          repo: d.repo,
          workflowPath: ".github/workflows/ci.yml",
          workflowName: "CI",
          sha: c1,
          ref: d.ref,
          event: d.event,
          actor: d.actor,
          runId: reg.runId,
          jobs: [
            { key: "build", name: "build", needs: [] },
            { key: "test", name: "test", needs: ["build"] },
          ],
        },
        { status: 201 },
      );
      eq(
        [reg2.runId, reg2.runNumber, reg2.attempt],
        [reg.runId, 1, 2],
        "attempt 2",
      );
      const jobs = (
        await api<Jobs>(
          "GET",
          `/actions/runs/${reg.runId}/jobs`,
          rita,
          undefined,
          200,
        )
      ).json;
      eq(
        jobs.jobs.map((j) => [j.name, j.status, j.conclusion, j.run_attempt]),
        [
          ["build", "completed", "success", 2],
          ["test", "queued", null, 2],
        ],
        "latest jobs",
      );
      eq(
        (
          await api<Jobs>(
            "GET",
            `/actions/runs/${reg.runId}/jobs?filter=all`,
            rita,
            undefined,
            200,
          )
        ).json.total_count,
        4,
        "all attempts",
      );
      eq(
        (
          await api<Jobs>(
            "GET",
            `/actions/runs/${reg.runId}/attempts/1/jobs`,
            rita,
            undefined,
            200,
          )
        ).json.total_count,
        2,
        "attempt 1",
      );
      // The carried-over job's log is the first attempt's.
      eq(
        (
          await call("GET", `${V3}/actions/jobs/${reg2.jobIds.build}/logs`, {
            auth: bearer(rita),
          })
        ).text,
        "line one\nline two\ndone\n",
        "carried log",
      );
      eq(
        await internal("POST", J(jobOf(reg, "test")), {
          status: "in_progress",
          steps: [],
        }),
        { cancel: true },
        "old attempt told to stop",
      );
      const run = (
        await api<WorkflowRun>(
          "GET",
          `/actions/runs/${reg.runId}`,
          rita,
          undefined,
          200,
        )
      ).json;
      eq(
        [
          run.run_attempt,
          run.status,
          run.triggering_actor.login,
          run.previous_attempt_url?.endsWith("/attempts/1"),
        ],
        [2, "queued", alice.name, true],
        "run attempt 2",
      );
    },
  );

  await check(
    "ci: cancel reaches the runner and its next callback",
    async () => {
      await api(
        "POST",
        `/actions/runs/${reg.runId}/cancel`,
        alice,
        undefined,
        202,
      );
      eq(runner.cancels.at(-1), { runId: reg.runId }, "runner /cancel");
      const t = jobOf(reg2, "test");
      eq(
        await internal("POST", J(t), { status: "in_progress", steps: [] }),
        { cancel: true },
        "callback says cancel",
      );
      eq(
        await internal("POST", L(t, 0), undefined, { raw: "bye\n" }),
        { cancel: true },
        "log part says cancel",
      );
      await internal("POST", J(t), {
        status: "completed",
        conclusion: "cancelled",
        steps: [],
      });
      const run = (
        await api<WorkflowRun>(
          "GET",
          `/actions/runs/${reg.runId}`,
          rita,
          undefined,
          200,
        )
      ).json;
      eq([run.status, run.conclusion], ["completed", "cancelled"], "cancelled");
      await api(
        "POST",
        `/actions/runs/${reg.runId}/cancel`,
        alice,
        undefined,
        409,
      );
      await api(
        "POST",
        `/actions/runs/${reg.runId}/rerun`,
        alice,
        undefined,
        201,
      );
      eq(
        dispatches.findLast((x) => x.rerun !== undefined)!.rerun,
        { runId: reg.runId },
        "whole re-run",
      );
    },
  );

  await check("ci: runner's read-only git door", async () => {
    const h = `x-githost-secret: ${runner.secret}`;
    const r = await sh("git", [
      "-c",
      `http.extraHeader=${h}`,
      "ls-remote",
      `${BASE}/internal/ci/git/acceptance/${R}`,
    ]);
    expect(r.code === 0 && r.stdout.includes(c1), `ls-remote: ${r.stderr}`);
    const clone = join(tmp, "ci-clone");
    const c = await sh("git", [
      "-c",
      `http.extraHeader=${h}`,
      "clone",
      "-q",
      `${BASE}/internal/ci/git/acceptance/${R}`,
      clone,
    ]);
    expect(c.code === 0, `clone: ${c.stderr}`);
    const p = await sh(
      "git",
      [
        "-c",
        `http.extraHeader=${h}`,
        "push",
        `${BASE}/internal/ci/git/acceptance/${R}`,
        "main:refs/heads/x",
      ],
      clone,
    );
    expect(p.code !== 0, "push through the runner's door is refused");
    eq(
      (
        await fetch(
          `${BASE}/internal/ci/git/acceptance/${R}/info/refs?service=git-upload-pack`,
        )
      ).status,
      403,
      "no secret",
    );
  });

  let reg3: Registration;
  await check(
    "ci: lists page with Link headers; events recorded; no secret value in any response",
    async () => {
      await api(
        "POST",
        "/actions/workflows/ci.yml/dispatches",
        alice,
        { ref: "main" },
        204,
      );
      const d = dispatches.findLast(
        (x) => x.event === "workflow_dispatch" && x.rerun === undefined,
      )!;
      reg3 = await internal<Registration>(
        "POST",
        "/internal/ci/runs",
        {
          dispatchId: d.dispatchId,
          repo: d.repo,
          workflowPath: ".github/workflows/ci.yml",
          workflowName: "CI",
          sha: c1,
          ref: d.ref,
          event: d.event,
          actor: d.actor,
          jobs: [{ key: "build", name: "build" }],
        },
        { status: 201 },
      );
      const p1 = await api<Runs>(
        "GET",
        "/actions/runs?per_page=1",
        rita,
        undefined,
        200,
      );
      eq(
        [p1.json.total_count, p1.json.workflow_runs[0]?.run_number],
        [2, 2],
        "newest first",
      );
      expect(
        /page=2>; rel="next"/.test(p1.headers.get("link") ?? ""),
        `link ${p1.headers.get("link")}`,
      );
      const p2 = await api<Runs>(
        "GET",
        "/actions/runs?per_page=1&page=2",
        rita,
        undefined,
        200,
      );
      eq(p2.json.workflow_runs[0]?.run_number, 1, "page 2");
      eq(
        (
          await api<Runs>(
            "GET",
            "/actions/runs?status=cancelled",
            rita,
            undefined,
            200,
          )
        ).json.total_count,
        0,
        "filter by conclusion (re-run is queued)",
      );
      eq(
        (
          await api<Runs>(
            "GET",
            `/actions/runs?actor=${alice.name}&branch=main&event=workflow_dispatch`,
            rita,
            undefined,
            200,
          )
        ).json.total_count,
        2,
        "filters",
      );
      const ev = (
        await api<CiEvent[]>("GET", "/actions/events", rita, undefined, 200)
      ).json;
      const types = new Set(ev.map((e) => `${e.type}.${e.action}`));
      for (const k of [
        "workflow_run.requested",
        "workflow_run.completed",
        "workflow_job.queued",
        "workflow_job.completed",
        "check_run.created",
        "check_suite.completed",
        "status.null",
      ])
        expect(types.has(k), `event ${k}`);
      for (const text of seen)
        expect(
          !text.includes(SECRET_VALUE) && !text.includes(SEALED_VALUE),
          "a response carried a secret value",
        );
    },
  );

  await check(
    "ci: artifacts: multipart upload through the runner's door, list, zip, overwrite, delete; job summaries",
    async () => {
      const job = reg3.jobIds.build;
      const A = `/internal/ci/artifacts/acceptance/${R}`;
      const MiB = 1 << 20;
      const bytes = Buffer.alloc(5 * MiB + 1000);
      for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7919) & 0xff;
      const create = (body: unknown, status: number) =>
        internal<Upload>("POST", `${A}/${job}`, body, { status });
      const upload = async (
        id: number,
        uploadId: string,
        parts: Buffer<ArrayBuffer>[],
      ) => {
        const out: { partNumber: number }[] = [];
        for (const [i, p] of parts.entries()) {
          const res = await fetch(`${BASE}${A}/${job}/${id}/parts/${i + 1}`, {
            method: "PUT",
            headers: {
              "x-githost-secret": runner.secret,
              "x-githost-upload-id": uploadId,
            },
            body: p,
          });
          expect(res.status === 200, `part ${i + 1}: ${res.status}`);
          expect(
            cost("PUT", `${A}/${job}/${id}/parts/${i + 1}`, res) <= 4,
            "part subrequests",
          );
          out.push((await res.json()) as { partNumber: number });
        }
        return out;
      };
      await create({ name: "a/b", size: 10 }, 400);
      await create({ name: "bin", size: 0 }, 400);
      await internal(
        "POST",
        `/internal/ci/artifacts/acceptance/${R}/999999`,
        { name: "bin", size: 10 },
        { status: 404 },
      );
      const c = await create(
        {
          name: "bin",
          size: bytes.length,
          digest: `sha256:${"0".repeat(64)}`,
          retentionDays: 3,
        },
        201,
      );
      eq(c.partSize, 64 * MiB, "part size");
      expect(
        c.url.endsWith(
          `/acceptance/${R}/actions/runs/${reg3.runId}/artifacts/${c.artifactId}`,
        ),
        `artifact url ${c.url}`,
      );
      const parts = await upload(c.artifactId, c.uploadId, [
        bytes.subarray(0, 5 * MiB),
        bytes.subarray(5 * MiB),
      ]);
      eq(
        parts.map((p) => p.partNumber),
        [1, 2],
        "parts",
      );
      eq(
        await internal(
          "POST",
          `${A}/${job}/${c.artifactId}/complete`,
          { uploadId: c.uploadId, parts },
          { status: 200 },
        ),
        { id: c.artifactId, size: bytes.length },
        "complete",
      );
      await create({ name: "bin", size: 10 }, 409);
      // A declared size the upload doesn't match fails, and leaves nothing behind.
      const short = await create({ name: "short", size: 10 }, 201);
      const sp = await upload(short.artifactId, short.uploadId, [
        Buffer.from("12345"),
      ]);
      await internal(
        "POST",
        `${A}/${job}/${short.artifactId}/complete`,
        { uploadId: short.uploadId, parts: sp },
        { status: 400 },
      );
      // An abandoned upload.
      const gone = await create({ name: "gone", size: 10 }, 201);
      await internal(
        "POST",
        `${A}/${job}/${gone.artifactId}/abort`,
        { uploadId: gone.uploadId },
        { status: 200 },
      );
      eq(
        (
          await internal<{ artifacts: unknown[] }>(
            "GET",
            `${A}/runs/${reg3.runId}`,
            undefined,
            { status: 200 },
          )
        ).artifacts,
        [
          {
            id: c.artifactId,
            name: "bin",
            size: bytes.length,
            digest: `sha256:${"0".repeat(64)}`,
          },
        ],
        "runner's list",
      );
      const z = await fetch(`${BASE}${A}/zip/${c.artifactId}`, {
        headers: { "x-githost-secret": runner.secret },
      });
      expect(
        cost("GET", `${A}/zip/${c.artifactId}`, z) <= 4,
        "runner's download subrequests",
      );
      expect(
        z.status === 200 && Buffer.from(await z.arrayBuffer()).equals(bytes),
        "runner's download",
      );

      // The API.
      const l = (
        await api<Artifacts>(
          "GET",
          `/actions/runs/${reg3.runId}/artifacts`,
          rita,
          undefined,
          200,
        )
      ).json;
      eq(l.total_count, 1, "one artifact listed");
      const a = must(l.artifacts[0], "artifacts[0]");
      eq(
        [
          a.id,
          a.name,
          a.size_in_bytes,
          a.expired,
          a.digest,
          a.workflow_run.id,
          a.workflow_run.head_sha,
          a.workflow_run.head_branch,
        ],
        [
          c.artifactId,
          "bin",
          bytes.length,
          false,
          `sha256:${"0".repeat(64)}`,
          reg3.runId,
          c1,
          "main",
        ],
        "artifact",
      );
      expect(
        a.archive_download_url === `${a.url}/zip` &&
          Date.parse(a.expires_at) - Date.parse(a.created_at) ===
            3 * 86_400_000,
        `urls and retention ${JSON.stringify(a)}`,
      );
      eq(
        (
          await api<Artifact>(
            "GET",
            `/actions/artifacts/${c.artifactId}`,
            rita,
            undefined,
            200,
          )
        ).json,
        a,
        "one artifact",
      );
      eq(
        (
          await api<Artifacts>(
            "GET",
            `/actions/artifacts?name=bin`,
            rita,
            undefined,
            200,
          )
        ).json.total_count,
        1,
        "repo list by name",
      );
      eq(
        (
          await api<Artifacts>(
            "GET",
            `/actions/artifacts?name=nope`,
            rita,
            undefined,
            200,
          )
        ).json.total_count,
        0,
        "no such name",
      );
      await api<Artifact>(
        "GET",
        `/actions/artifacts/${short.artifactId}`,
        rita,
        undefined,
        404,
      );
      await api<Artifact>(
        "GET",
        `/actions/artifacts/${c.artifactId}`,
        olga,
        undefined,
        404,
      );
      const dl = await fetch(
        `${BASE}${V3}/actions/artifacts/${c.artifactId}/zip`,
        { headers: { authorization: bearer(rita) } },
      );
      expect(
        dl.status === 200 &&
          dl.headers.get("content-type") === "application/zip" &&
          /filename="bin.zip"/.test(
            dl.headers.get("content-disposition") ?? "",
          ),
        `zip ${dl.status}`,
      );
      expect(
        cost("GET", `${V3}/actions/artifacts/${c.artifactId}/zip`, dl) <=
          BUDGET_API,
        "zip subrequests",
      );
      expect(Buffer.from(await dl.arrayBuffer()).equals(bytes), "zip bytes");
      await api(
        "GET",
        `/actions/artifacts/${c.artifactId}/tar`,
        rita,
        undefined,
        404,
      );

      // overwrite: the new one replaces the old.
      const o = await create({ name: "bin", size: 5, overwrite: true }, 201);
      const op = await upload(o.artifactId, o.uploadId, [Buffer.from("fresh")]);
      await internal(
        "POST",
        `${A}/${job}/${o.artifactId}/complete`,
        { uploadId: o.uploadId, parts: op },
        { status: 200 },
      );
      eq(
        (
          await api<Artifacts>(
            "GET",
            `/actions/runs/${reg3.runId}/artifacts`,
            rita,
            undefined,
            200,
          )
        ).json.artifacts.map((x) => [x.id, x.size_in_bytes]),
        [[o.artifactId, 5]],
        "replaced",
      );
      await api<Artifact>(
        "GET",
        `/actions/artifacts/${c.artifactId}`,
        rita,
        undefined,
        404,
      );
      await api(
        "DELETE",
        `/actions/artifacts/${o.artifactId}`,
        rita,
        undefined,
        403,
      );
      await api(
        "DELETE",
        `/actions/artifacts/${o.artifactId}`,
        alice,
        undefined,
        204,
      );
      await api(
        "DELETE",
        `/actions/artifacts/${o.artifactId}`,
        alice,
        undefined,
        404,
      );
      eq(
        (
          await api<Artifacts>(
            "GET",
            `/actions/runs/${reg3.runId}/artifacts`,
            rita,
            undefined,
            200,
          )
        ).json.total_count,
        0,
        "deleted",
      );

      // Job summaries.
      const S = `/internal/ci/summaries/acceptance/${R}/${job}`;
      eq(
        (await api<Job>("GET", `/actions/jobs/${job}`, rita, undefined, 200))
          .json.summary_url,
        null,
        "no summary yet",
      );
      await api("GET", `/actions/jobs/${job}/summary`, rita, undefined, 404);
      await internal("PUT", S, undefined, {
        raw: "x".repeat((1 << 20) + 1),
        status: 413,
      });
      await internal("PUT", S, undefined, {
        raw: "## Done\n- ok\n",
        status: 201,
      });
      const j = (
        await api<Job>("GET", `/actions/jobs/${job}`, rita, undefined, 200)
      ).json;
      expect(
        j.summary_url === `${j.url}/summary`,
        `summary_url ${j.summary_url}`,
      );
      const s = await api(
        "GET",
        `/actions/jobs/${job}/summary`,
        rita,
        undefined,
        200,
      );
      eq(
        [s.text, s.headers.get("content-type")],
        ["## Done\n- ok\n", "text/markdown; charset=utf-8"],
        "summary",
      );
      // A previous attempt's job may not write.
      await internal(
        "PUT",
        `/internal/ci/summaries/acceptance/${R}/${reg.jobIds.build}`,
        undefined,
        { raw: "late", status: 409 },
      );
      await internal(
        "POST",
        `${A}/${reg.jobIds.build}`,
        { name: "late", size: 4 },
        { status: 409 },
      );
    },
  );

  await check(
    "ci: a pull request from a fork by someone who can't write waits for a writer's approval; nothing runs until then",
    async () => {
      // rita reads the repository; her fork and her pull request from it are an outside contribution.
      const forkName = `${R}-fork`;
      const fork = `${rita.name}/${forkName}`;
      const made = await call("POST", `${V3}/forks`, {
        auth: bearer(rita),
        body: { name: forkName },
      });
      eq(made.status, 202, `fork ${made.text}`);
      const fw = join(tmp, "ci-fork");
      await git(tmp, "clone", "-q", remote(fork, rita), fw);
      await git(fw, "switch", "-q", "-c", "outside");
      writeFileSync(join(fw, "outside.txt"), "from a fork\n");
      await git(fw, "add", ".");
      await git(fw, "commit", "-qm", "outside change");
      await git(fw, "push", "-q", remote(fork, rita), "outside");
      const head = await git(fw, "rev-parse", "HEAD");
      const n0 = dispatches.length;
      const pr = await call("POST", `${V3}/pulls`, {
        auth: bearer(rita),
        body: {
          title: "From outside",
          head: `${rita.name}:outside`,
          base: "main",
          head_repo: fork,
        },
      });
      eq(pr.status, 201, `open ${pr.text}`);
      let d;
      for (
        const t0 = Date.now();
        Date.now() - t0 < 30_000 && d === undefined;
        await new Promise((r) => setTimeout(r, 250))
      )
        d = dispatches
          .slice(n0)
          .find(
            (x) =>
              x.repo === `acceptance/${R}` &&
              x.event === "pull_request" &&
              x.sha === head,
          );
      expect(d !== undefined, "the pull request reached the runner");
      eq([d.pr!.fork, d.pr!.author], [true, rita.name], "a fork, by rita");
      // The runner registers what the workflow file asks for; the gateway holds it: no jobs, no secrets.
      const held = await internal<Registration>(
        "POST",
        "/internal/ci/runs",
        {
          dispatchId: d.dispatchId,
          repo: d.repo,
          workflowPath: ".github/workflows/ci.yml",
          workflowName: "CI",
          sha: head,
          ref: d.ref,
          event: d.event,
          actor: d.actor,
          jobs: [{ key: "build", name: "build", needs: [] }],
        },
        { status: 201 },
      );
      eq(
        [held.cancelled, held.approval, held.jobIds, held.secrets],
        [true, "required", {}, {}],
        "held at registration",
      );
      const run = (
        await api<WorkflowRun>(
          "GET",
          `/actions/runs/${held.runId}`,
          rita,
          undefined,
          200,
        )
      ).json;
      eq(
        [run.status, run.conclusion, run.event, run.approved_by],
        ["completed", "action_required", "pull_request", null],
        "the run waits",
      );
      // On the pull request's head: one check saying so.
      const checks = (
        await api<CheckRuns>(
          "GET",
          `/commits/${head}/check-runs`,
          rita,
          undefined,
          200,
        )
      ).json.check_runs;
      eq(
        checks.map((c) => [c.name, c.status, c.conclusion]),
        [["Approval required", "completed", "action_required"]],
        "the PR's check",
      );
      const approvalCheck = must(checks[0], "the PR's check");
      expect(
        /can't write to this repository/.test(approvalCheck.output.summary!),
        `why: ${approvalCheck.output.summary}`,
      );
      // Re-registering (a runner retry) starts nothing; a re-run doesn't get around approval.
      eq(
        (
          await internal<Registration>(
            "POST",
            "/internal/ci/runs",
            {
              dispatchId: d.dispatchId,
              repo: d.repo,
              workflowPath: ".github/workflows/ci.yml",
              workflowName: "CI",
              sha: head,
              ref: d.ref,
              event: d.event,
              actor: d.actor,
              jobs: [{ key: "build", name: "build", needs: [] }],
            },
            { status: 201 },
          )
        ).cancelled,
        true,
        "still held",
      );
      await api(
        "POST",
        `/actions/runs/${held.runId}/rerun`,
        alice,
        undefined,
        403,
      );
      // Delegation (docs/api/record.md "Delegation"): the approval is a run_approval decision, asked of a
      // writer; it can be delegated, and approving the run settles it, attributed with its chain.
      const decs = (
        await api<Decision[]>(
          "GET",
          `/decisions?kind=run_approval&subject=${held.runId}`,
          alice,
          undefined,
          200,
        )
      ).json;
      eq(
        decs.map((x) => [x.kind, x.state, x.asked_by.login, x.subject.id]),
        [["run_approval", "open", rita.name, held.runId]],
        "a run_approval decision",
      );
      const dec = must(decs[0], "the run_approval decision");
      eq(dec.holder.login, alice.name, "asked of the first writer");
      await api(
        "POST",
        `/decisions/${dec.id}`,
        alice,
        { action: "approve" },
        409,
      ); // the run's own endpoint approves
      await api(
        "POST",
        `/decisions/${dec.id}`,
        alice,
        { action: "delegate", to: dlg.name, note: "you watch CI" },
        200,
      );
      await api(
        "POST",
        `/decisions/${dec.id}`,
        dlg,
        { action: "delegate", to: alice.name },
        422,
      ); // a cycle
      // Only a writer approves: the author (a reader) and an outsider are refused, and nothing is sent.
      const n1 = dispatches.length;
      await api(
        "POST",
        `/actions/runs/${held.runId}/approve`,
        rita,
        undefined,
        403,
      );
      await api(
        "POST",
        `/actions/runs/${held.runId}/approve`,
        olga,
        undefined,
        404,
      );
      eq(dispatches.length, n1, "no dispatch before approval");
      const approver = dlg;
      await api(
        "POST",
        `/actions/runs/${held.runId}/approve`,
        approver,
        undefined,
        201,
      );
      await api(
        "POST",
        `/actions/runs/${held.runId}/approve`,
        approver,
        undefined,
        403,
      );
      const settled = (
        await api<Decision>(
          "GET",
          `/decisions/${dec.id}`,
          alice,
          undefined,
          200,
        )
      ).json;
      eq(
        [
          settled.state,
          settled.decided_by?.login,
          settled.delegated_by.length > 0,
        ],
        ["approved", approver.name, true],
        "the decision settled by the delegate's approval",
      );
      const again = dispatches
        .slice(n1)
        .find((x) => x.rerun?.runId === held.runId);
      expect(again !== undefined, "approval sent the run to the runner");
      const approved = (
        await api<WorkflowRun>(
          "GET",
          `/actions/runs/${held.runId}`,
          rita,
          undefined,
          200,
        )
      ).json;
      eq(
        [approved.status, approved.approved_by?.login],
        ["queued", approver.name],
        "approved, on record",
      );
      // The runner runs it in the same attempt, still without secrets (a fork).
      const reg = await internal<Registration>(
        "POST",
        "/internal/ci/runs",
        {
          dispatchId: again.dispatchId,
          repo: again.repo,
          runId: held.runId,
          workflowPath: ".github/workflows/ci.yml",
          workflowName: "CI",
          sha: head,
          ref: again.ref,
          event: again.event,
          actor: again.actor,
          jobs: [{ key: "build", name: "build", needs: [] }],
        },
        { status: 201 },
      );
      eq(
        [reg.cancelled, reg.attempt, Object.keys(reg.jobIds), reg.secrets],
        [false, 1, ["build"], {}],
        "runs after approval",
      );
      await internal(
        "POST",
        J(jobOf(reg, "build")),
        { status: "in_progress", steps: [] },
        { status: 200 },
      );
      await internal(
        "POST",
        J(jobOf(reg, "build")),
        { status: "completed", conclusion: "success", steps: [] },
        { status: 200 },
      );
      const done = (
        await api<CheckRuns>(
          "GET",
          `/commits/${head}/check-runs`,
          rita,
          undefined,
          200,
        )
      ).json.check_runs;
      eq(
        done.map((c) => [c.name, c.conclusion]),
        [["build", "success"]],
        "the PR's checks after approval",
      );
      let ev;
      for (let after = 0, n = 0; ev === undefined && n < 50; n++) {
        const got = (
          await api<CiEvent[]>(
            "GET",
            `/actions/events?after=${after}`,
            rita,
            undefined,
            200,
          )
        ).json;
        if (got.length === 0) break;
        ev = got.find(
          (e) =>
            e.type === "workflow_run" &&
            e.action === "approved" &&
            e.payload?.workflow_run?.id === held.runId,
        );
        after = got.at(-1)!.seq;
      }
      eq(
        ev?.actor?.login,
        dlg.name,
        "the approval is logged with the approver (the delegate)",
      );

      // Decided live, not as of the PR's opening: wanda writes, opens a PR from her fork, and her
      // run goes ahead; she loses write, pushes again, and the new run waits.
      const wanda = await mk("ci-wanda");
      eq(
        (
          await call("PUT", `${V3}/collaborators/${wanda.name}`, {
            body: { permission: "push" },
          })
        ).status < 300,
        true,
        "wanda writes",
      );
      const wfName = `${R}-wfork`;
      const wfork = `${wanda.name}/${wfName}`;
      eq(
        (
          await call("POST", `${V3}/forks`, {
            auth: bearer(wanda),
            body: { name: wfName },
          })
        ).status,
        202,
        "wanda's fork",
      );
      const ww = join(tmp, "ci-wfork");
      await git(tmp, "clone", "-q", remote(wfork, wanda), ww);
      await git(ww, "switch", "-q", "-c", "w");
      writeFileSync(join(ww, "w.txt"), "one\n");
      await git(ww, "add", ".");
      await git(ww, "commit", "-qm", "w one");
      await git(ww, "push", "-q", remote(wfork, wanda), "w");
      const w1 = await git(ww, "rev-parse", "HEAD");
      const dispatchFor = async (sha: string, from: number) => {
        for (
          const t0 = Date.now();
          Date.now() - t0 < 30_000;
          await new Promise((r) => setTimeout(r, 250))
        ) {
          const x = dispatches
            .slice(from)
            .find(
              (y) =>
                y.repo === `acceptance/${R}` &&
                y.event === "pull_request" &&
                y.sha === sha,
            );
          if (x !== undefined) return x;
        }
        expect(false, `no pull_request dispatch for ${sha}`);
      };
      const registerAs = (x: Dispatch, sha: string) =>
        internal<Registration>(
          "POST",
          "/internal/ci/runs",
          {
            dispatchId: x.dispatchId,
            repo: x.repo,
            workflowPath: ".github/workflows/ci.yml",
            workflowName: "CI",
            sha,
            ref: x.ref,
            event: x.event,
            actor: x.actor,
            jobs: [{ key: "build", name: "build", needs: [] }],
          },
          { status: 201 },
        );
      let from = dispatches.length;
      const wpr = await call("POST", `${V3}/pulls`, {
        auth: bearer(wanda),
        body: {
          title: "From a writer's fork",
          head: `${wanda.name}:w`,
          base: "main",
          head_repo: wfork,
        },
      });
      eq(wpr.status, 201, `wanda's PR ${wpr.text}`);
      const ran = await registerAs(await dispatchFor(w1, from), w1);
      eq(
        [ran.cancelled, Object.keys(ran.jobIds), ran.secrets],
        [false, ["build"], {}],
        "a writer's fork run goes ahead (still no secrets)",
      );
      eq(
        (
          await call("PUT", `${V3}/collaborators/${wanda.name}`, {
            body: { permission: "pull" },
          })
        ).status < 300,
        true,
        "wanda only reads now",
      );
      writeFileSync(join(ww, "w.txt"), "two\n");
      await git(ww, "commit", "-qam", "w two");
      from = dispatches.length;
      await git(ww, "push", "-q", remote(wfork, wanda), "w");
      const w2 = await git(ww, "rev-parse", "HEAD");
      const waits = await registerAs(await dispatchFor(w2, from), w2);
      eq(
        [waits.cancelled, waits.approval, waits.jobIds],
        [true, "required", {}],
        "after losing write, her next run waits",
      );
    },
  );

  await check(
    "ci: caches: actions/cache through the runner's door: a pull request writes only its own scope and reads its base's; lookup, cap and eviction; the caches API",
    async () => {
      const C = `/internal/ci/caches/acceptance/${R}`;
      const V = "ab".repeat(32);
      const main = jobOf(reg3, "build"); // a run on main
      const part = async (
        jobId: number,
        r: CacheReservation,
        n: number,
        body: string | Buffer<ArrayBuffer>,
        status = 200,
      ) => {
        const res = await fetch(
          `${BASE}${C}/${jobId}/${r.cacheId}/parts/${n}`,
          {
            method: "PUT",
            headers: {
              "x-githost-secret": runner.secret,
              "x-githost-upload-id": r.uploadId,
            },
            body,
          },
        );
        expect(
          res.status === status,
          `part ${n}: ${res.status}, want ${status}`,
        );
        expect(
          cost("PUT", `${C}/${jobId}/${r.cacheId}/parts/${n}`, res) <= 4,
          "part subrequests",
        );
        return res.json();
      };
      const save = async (
        jobId: number,
        key: string,
        bytes: Buffer<ArrayBuffer>,
        status = 201,
      ) => {
        const r = await internal<CacheReservation>(
          "POST",
          `${C}/${jobId}`,
          { key, version: V, size: bytes.length },
          { status },
        );
        if (status !== 201) return r;
        const p = await part(jobId, r, 1, bytes);
        eq(
          await internal(
            "POST",
            `${C}/${jobId}/${r.cacheId}/complete`,
            { uploadId: r.uploadId, parts: [p] },
            { status: 200 },
          ),
          { id: r.cacheId, size: bytes.length },
          "complete",
        );
        return r;
      };
      const lookup = async (jobId: number, keys: string[]) =>
        (
          await internal<{ hit: CacheHit | null }>(
            "POST",
            `${C}/${jobId}/lookup`,
            { keys, version: V },
            { status: 200 },
          )
        ).hit;
      const download = async (jobId: number, id: number, status = 200) => {
        const res = await fetch(`${BASE}${C}/${jobId}/${id}`, {
          headers: { "x-githost-secret": runner.secret },
        });
        expect(
          res.status === status,
          `download ${id}: ${res.status}, want ${status}`,
        );
        expect(
          cost("GET", `${C}/${jobId}/${id}`, res) <= 4,
          "download subrequests",
        );
        return Buffer.from(await res.arrayBuffer()).toString();
      };

      const m = await save(main, "deps-main", Buffer.from("main-bytes"));
      eq(m.scope, "refs/heads/main", "a push run's scope is its branch");
      await save(main, "deps-main", Buffer.from("again"), 409);
      await internal(
        "POST",
        `${C}/${main}/lookup`,
        { keys: ["a,b"], version: V },
        { status: 400 },
      );

      // A pull request from a branch of this repository: its run writes refs/pull/<n>/head only.
      await git(work, "checkout", "-q", "-b", "cache-pr");
      writeFileSync(join(work, "pr.txt"), "pr\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "cache pr");
      await git(work, "push", "-q", remote(R, alice), "cache-pr");
      await git(work, "checkout", "-q", "main");
      const pr = await ok<Pull>("POST", `${V3}/pulls`, {
        auth: bearer(alice),
        body: { title: "Cache scopes", head: "cache-pr", base: "main" },
      });
      let d;
      for (
        const t0 = Date.now();
        d === undefined && Date.now() - t0 < 20_000;
        await new Promise((r) => setTimeout(r, 100))
      )
        d = dispatches.find(
          (x) =>
            x.repo === `acceptance/${R}` &&
            x.event === "pull_request" &&
            x.pr?.number === pr.number,
        );
      expect(d !== undefined, "the pull request was dispatched");
      const prReg = await internal<Registration>(
        "POST",
        "/internal/ci/runs",
        {
          dispatchId: d.dispatchId,
          repo: d.repo,
          workflowPath: ".github/workflows/ci.yml",
          workflowName: "CI",
          sha: d.sha,
          ref: d.ref,
          event: d.event,
          actor: d.actor,
          jobs: [{ key: "build", name: "build" }],
        },
        { status: 201 },
      );
      const prJob = jobOf(prReg, "build");
      const p = await save(prJob, "deps-pr", Buffer.from("pr-bytes"));
      eq(
        p.scope,
        `refs/pull/${pr.number}/head`,
        "a pull request's scope is its own",
      );
      eq(
        await lookup(prJob, ["deps-main"]),
        {
          id: m.cacheId,
          key: "deps-main",
          scope: "refs/heads/main",
          size: 10,
          exact: true,
        },
        "the pull request reads its base (the default branch)",
      );
      eq(await download(prJob, m.cacheId), "main-bytes", "and downloads it");
      // The same key from the pull request lands in its own scope; main still gets main's.
      const poison = await save(prJob, "deps-main", Buffer.from("poison"));
      eq(
        poison.scope,
        `refs/pull/${pr.number}/head`,
        "no write to main's scope",
      );
      eq(
        (await lookup(main, ["deps-main"]))!.id,
        m.cacheId,
        "main reads main's entry",
      );
      eq(
        await lookup(main, ["none", "deps-pr"]),
        null,
        "main never reads a pull request's entry",
      );
      await download(main, p.cacheId, 404);

      // Uploads stay inside their reservation; an upload id is its entry's alone.
      const small = await internal<CacheReservation>(
        "POST",
        `${C}/${main}`,
        { key: "small", version: V, size: 5 },
        { status: 201 },
      );
      await part(main, small, 2, "x", 413);
      await part(main, { ...small, uploadId: m.uploadId }, 1, "x", 403);
      await internal(
        "POST",
        `${C}/${main}/${small.cacheId}/abort`,
        { uploadId: small.uploadId },
        { status: 200 },
      );
      const short = await internal<CacheReservation>(
        "POST",
        `${C}/${main}`,
        { key: "short", version: V, size: 5 },
        { status: 201 },
      );
      const sp = await part(main, short, 1, "123");
      await internal(
        "POST",
        `${C}/${main}/${short.cacheId}/complete`,
        { uploadId: short.uploadId, parts: [sp] },
        { status: 400 },
      );

      // The cap, per repository: checked at reservation, evicting the least recently used.
      await api(
        "PATCH",
        "/actions/cache/usage-policy",
        alice,
        { repo_cache_size_limit_in_bytes: 30 },
        403,
      );
      await ok("PATCH", `${V3}/actions/cache/usage-policy`, {
        body: { repo_cache_size_limit_in_bytes: 30 },
      });
      eq(
        (
          await api<{ repo_cache_size_limit_in_bytes: number }>(
            "GET",
            "/actions/cache/usage-policy",
            rita,
            undefined,
            200,
          )
        ).json.repo_cache_size_limit_in_bytes,
        30,
        "policy",
      );
      await save(main, "too-big", Buffer.alloc(31), 413);
      eq(
        (
          await api<{ active_caches_size_in_bytes: number }>(
            "GET",
            "/actions/cache/usage",
            rita,
            undefined,
            200,
          )
        ).json.active_caches_size_in_bytes,
        24,
        "usage: 10 + 8 + 6",
      );
      await lookup(prJob, ["deps-pr"]); // deps-pr is now newer than poison (and main's, read above)
      const big = await save(main, "big", Buffer.alloc(20));
      const left = (
        await api<Caches>(
          "GET",
          "/actions/caches?sort=created_at&direction=asc",
          rita,
          undefined,
          200,
        )
      ).json;
      eq(
        left.actions_caches.map((c) => c.key),
        ["deps-pr", "big"],
        "the least recently used were evicted",
      );
      const bigEntry = left.actions_caches[1];
      eq(
        bigEntry,
        {
          id: big.cacheId,
          ref: "refs/heads/main",
          key: "big",
          version: V,
          size_in_bytes: 20,
          created_at: bigEntry?.created_at,
          last_accessed_at: bigEntry?.last_accessed_at,
        },
        "GitHub's shape",
      );
      await ok("PATCH", `${V3}/actions/cache/usage-policy`, {
        body: { repo_cache_size_limit_in_gb: 10 },
      });

      // The caches API: readers list, writers delete, outsiders see nothing.
      eq(
        (
          await api<Caches>(
            "GET",
            `/actions/caches?ref=refs/pull/${pr.number}/head&key=deps`,
            rita,
            undefined,
            200,
          )
        ).json.total_count,
        1,
        "filter by ref and key prefix",
      );
      await api<Caches>("GET", "/actions/caches", olga, undefined, 404);
      await api(
        "DELETE",
        `/actions/caches/${big.cacheId}`,
        rita,
        undefined,
        403,
      );
      await api(
        "DELETE",
        `/actions/caches/${big.cacheId}`,
        alice,
        undefined,
        204,
      );
      await api(
        "DELETE",
        `/actions/caches/${big.cacheId}`,
        alice,
        undefined,
        404,
      );
      eq(
        (
          await api<{ total_count: number }>(
            "DELETE",
            `/actions/caches?key=deps-pr&ref=refs/pull/${pr.number}/head`,
            alice,
            undefined,
            200,
          )
        ).json.total_count,
        1,
        "delete by key and ref",
      );
      eq(
        (await api<Caches>("GET", "/actions/caches", rita, undefined, 200)).json
          .total_count,
        0,
        "none left",
      );
      await download(prJob, p.cacheId, 404);
    },
  );

  await check(
    "ci: conditional requests: CI's lists answer 304 to an unchanged If-None-Match, from the Repo DO's change counter; a job update or a moved branch changes the ETag",
    async () => {
      const get = async (
        path: string,
        etag: string | null = null,
        who: Principal = rita,
      ) => {
        const r = await call("GET", V3 + path, {
          auth: bearer(who),
          headers: etag !== null ? { "if-none-match": etag } : {},
        });
        seen.push(r.text);
        return {
          r,
          n: cost("GET", V3 + path, r, undefined, etag !== null),
          etag: r.headers.get("etag"),
        };
      };
      const job = reg3.jobIds.build;
      const paths = [
        `/actions/runs?per_page=1`,
        `/actions/runs/${reg3.runId}/jobs`,
        `/commits/main/check-runs`,
        `/commits/main/check-suites`,
        `/commits/main/status`,
        `/commits/main/statuses`,
      ];
      // A full answer and the 304 to its ETag, once the lists have settled: CI work from the
      // checks before this one (a dispatch, a job's late update) can still land and move the Repo
      // DO's counter between the two GETs, most of all when the machine is loaded. That's a new
      // version, not a wrong 304, so take the pair again; a list that never settles fails.
      const settled = async (path: string) => {
        const moved: string[] = [];
        for (let i = 0; i < 40; i++) {
          const a = await get(path);
          expect(
            a.r.status === 200 && /^W\/"[A-Za-z0-9_-]{22}"$/.test(a.etag ?? ""),
            `${path}: ${a.r.status} etag ${a.etag}`,
          );
          const b = await get(path, a.etag);
          if (b.r.status === 304) return { a, b };
          expect(
            b.r.status === 200 && b.etag !== a.etag,
            `${path}: an identical GET → ${b.r.status}, etag ${b.etag} (was ${a.etag})`,
          );
          moved.push(`${a.etag} → ${b.etag}`);
          await new Promise((res) => setTimeout(res, 250));
        }
        throw new Error(`${path}: never settled: ${moved.join(", ")}`);
      };
      const first: Record<string, string | null> = {};
      for (const path of paths) {
        const { a, b } = await settled(path);
        expect(
          b.etag === a.etag && b.r.text === "",
          `${path}: the 304's etag ${b.etag} (the 200's ${a.etag}), body ${b.r.text.length} bytes`,
        );
        expect(
          b.n <= a.n,
          `${path}: the 304 costs ${b.n} subrequests, the 200 ${a.n}`,
        );
        if (path.includes("per_page=1"))
          expect(
            /rel="next"/.test(b.r.headers.get("link") ?? ""),
            `the 304 keeps the Link: ${b.r.headers.get("link")}`,
          );
        // Another caller's tag is not this caller's (the tag covers the login).
        eq(
          (await get(path, a.etag, alice)).r.status,
          200,
          `${path}: another caller's ETag`,
        );
        first[path] = a.etag;
      }
      // A job update (a write through the runner's door) changes every CI list's version.
      await internal(
        "POST",
        `/internal/ci/jobs/acceptance/${R}/${job}`,
        {
          status: "in_progress",
          startedAt: new Date().toISOString(),
          steps: [],
        },
        { status: 200 },
      );
      for (const path of paths) {
        const c = await get(path, must(first[path], `${path}'s first ETag`));
        expect(
          c.r.status === 200 && c.etag !== first[path],
          `${path}: after a job update → ${c.r.status}, etag ${c.etag}`,
        );
        first[path] = c.etag;
      }
      // A branch that moves changes what "main" names, with no CI write.
      // The ETag main's check runs have now (settled: a 304 to itself), before the push.
      first["/commits/main/check-runs"] = (
        await settled("/commits/main/check-runs")
      ).a.etag;
      writeFileSync(join(work, "moved.txt"), "moved\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "move main");
      await git(work, "push", "-q", remote(R, alice), "main");
      const moved = await get(
        "/commits/main/check-runs",
        first["/commits/main/check-runs"],
      );
      expect(
        moved.r.status === 200 &&
          moved.etag !== first["/commits/main/check-runs"],
        `after main moved → ${moved.r.status}`,
      );
    },
  );

  await check(
    "ci: subrequests at the worst cases: a 256-job run, a 1 MiB live part, 50 artifacts, cancel and re-run of every job, the Actions pages",
    async () => {
      // A run with MAX_JOBS (256) jobs, as a large matrix registers it.
      await api(
        "POST",
        "/actions/workflows/ci.yml/dispatches",
        alice,
        { ref: "main" },
        204,
      );
      const d = dispatches.findLast(
        (x) => x.event === "workflow_dispatch" && x.rerun === undefined,
      )!;
      const matrix = Array.from({ length: 256 }, (_, i) => ({
        key: `m${i}`,
        name: `matrix (${i})`,
        needs: [],
      }));
      const big = await internal<Registration>(
        "POST",
        "/internal/ci/runs",
        {
          dispatchId: d.dispatchId,
          repo: d.repo,
          workflowPath: ".github/workflows/ci.yml",
          workflowName: "CI",
          sha: c1,
          ref: d.ref,
          event: d.event,
          actor: d.actor,
          jobs: matrix,
        },
        { status: 201 },
      );
      const ids = Object.values(big.jobIds);
      eq(ids.length, 256, "256 jobs");
      const J = (id: number) => `/internal/ci/jobs/acceptance/${R}/${id}`;
      const L = (id: number) => `/internal/ci/logs/acceptance/${R}/${id}`;
      const now = () => new Date().toISOString();
      for (const id of ids)
        await internal(
          "POST",
          J(id),
          { status: "in_progress", startedAt: now(), steps: [] },
          { status: 200 },
        );
      // The most annotations one job report may carry (200; the runner sends ≤ 50), and the commit's view of them.
      const ann = Array.from({ length: 200 }, (_, i) => ({
        path: "src/x.rs",
        start_line: i + 1,
        end_line: i + 1,
        annotation_level: "failure",
        message: "m".repeat(4096),
      }));
      const id2 = must(ids[2], "job 2");
      await internal(
        "POST",
        J(id2),
        { status: "in_progress", steps: [], annotations: ann },
        { status: 200 },
      );
      await internal(
        "POST",
        J(id2),
        { status: "in_progress", steps: [], annotations: [...ann, ann[0]] },
        { status: 400 },
      );
      await api<Annotation[]>(
        "GET",
        `/check-runs/${id2}/annotations?per_page=100&page=2`,
        rita,
        undefined,
        200,
      );
      await api<CommitAnnotations>(
        "GET",
        `/commits/${c1}/check-annotations?per_page=100`,
        rita,
        undefined,
        200,
      );
      // A max-size live part (1 MiB), read back whole and as the live tail.
      const id0 = must(ids[0], "job 0");
      await internal("POST", `${L(id0)}/0`, undefined, {
        raw: `${"x".repeat((1 << 20) - 1)}\n`,
        status: 200,
      });
      await api<LiveLog>(
        "GET",
        `/actions/jobs/${id0}/logs/live`,
        rita,
        undefined,
        200,
      );
      await api<LiveLog>(
        "GET",
        `/actions/jobs/${id0}/logs/live?after=0`,
        rita,
        undefined,
        200,
      );
      // 50 artifacts on one job, listed per run and per repository.
      const A = `/internal/ci/artifacts/acceptance/${R}/${ids[1]}`;
      for (let i = 0; i < 50; i++) {
        const c = await internal<Upload>(
          "POST",
          A,
          { name: `a${i}`, size: 1 },
          { status: 201 },
        );
        const res = await fetch(`${BASE}${A}/${c.artifactId}/parts/1`, {
          method: "PUT",
          headers: {
            "x-githost-secret": runner.secret,
            "x-githost-upload-id": c.uploadId,
          },
          body: "x",
        });
        expect(
          cost("PUT", `${A}/${c.artifactId}/parts/1`, res) <= 4 &&
            res.status === 200,
          `part ${res.status}`,
        );
        await internal(
          "POST",
          `${A}/${c.artifactId}/complete`,
          { uploadId: c.uploadId, parts: [await res.json()] },
          { status: 200 },
        );
      }
      eq(
        (
          await api<Artifacts>(
            "GET",
            `/actions/runs/${big.runId}/artifacts?per_page=100`,
            rita,
            undefined,
            200,
          )
        ).json.total_count,
        50,
        "50 artifacts",
      );
      await api<Artifacts>(
        "GET",
        "/actions/artifacts?per_page=100",
        rita,
        undefined,
        200,
      );
      // Reads over the big run.
      await api<WorkflowRun>(
        "GET",
        `/actions/runs/${big.runId}`,
        rita,
        undefined,
        200,
      );
      await api<Jobs>(
        "GET",
        `/actions/runs/${big.runId}/jobs?per_page=100&page=3`,
        rita,
        undefined,
        200,
      );
      await api<Runs>(
        "GET",
        "/actions/runs?per_page=100",
        rita,
        undefined,
        200,
      );
      await api<CheckRuns>(
        "GET",
        `/commits/${c1}/check-runs?per_page=100`,
        rita,
        undefined,
        200,
      );
      await api<CheckSuites>(
        "GET",
        `/commits/${c1}/check-suites`,
        rita,
        undefined,
        200,
      );
      await api<CombinedStatus>(
        "GET",
        `/commits/${c1}/status`,
        rita,
        undefined,
        200,
      );
      await api<CommitStatus[]>(
        "GET",
        `/commits/${c1}/statuses?per_page=100`,
        rita,
        undefined,
        200,
      );
      await api("GET", `/actions/runs/${big.runId}/logs`, rita, undefined, 422); // > LOG_ZIP_JOBS jobs: read per job
      // The Actions pages over it, as a signed-in human reader: the gateway's and the web Worker's counts.
      const hu = await ok<NewUser>("POST", "/api/users", {
        body: { login: `ci-hu-${stamp}` },
      });
      const inv = (
        await ok<Invitation>("PUT", `/api/repos/${R}/grants/${hu.name}`, {
          body: { role: "read" },
        })
      ).invitation;
      await ok("PATCH", `/api/v3/user/repository_invitations/${inv.id}`, {
        auth: `Bearer ${hu.token}`,
      });
      const { session } = await ok<{ session: string }>(
        "POST",
        "/api/session",
        { auth: null, body: { name: hu.name, token: hu.token } },
      );
      for (const page of [
        `/acceptance/${R}/actions`,
        `/acceptance/${R}/actions/runs/${big.runId}`,
        `/acceptance/${R}/actions/jobs/${id0}`,
      ]) {
        const r = await call("GET", page, {
          auth: null,
          headers: { cookie: `githost_session=${session}` },
        });
        expect(r.status === 200, `${page} → ${r.status}`);
        cost("GET", page, r);
        cost("GET", page, r, "x-githost-web-subrequests");
      }
      // Cancel cascades to 256 jobs in progress; the runner reports them; then re-run every job.
      await api(
        "POST",
        `/actions/runs/${big.runId}/cancel`,
        alice,
        undefined,
        202,
      );
      for (const id of ids)
        await internal(
          "POST",
          J(id),
          {
            status: "completed",
            conclusion: "cancelled",
            completedAt: now(),
            steps: [],
          },
          { status: 200 },
        );
      eq(
        (
          await api<WorkflowRun>(
            "GET",
            `/actions/runs/${big.runId}`,
            rita,
            undefined,
            200,
          )
        ).json.conclusion,
        "cancelled",
        "cancelled",
      );
      await api(
        "POST",
        `/actions/runs/${big.runId}/rerun`,
        alice,
        undefined,
        201,
      );

      // Every CI route seen so far, against its ceiling (the table in the program repo's
      // projects/ci/notebooks/gateway.md says why each is fixed). A new route fails here until it's audited.
      const table = [...costs].sort(([a], [b]) => a.localeCompare(b));
      console.log(
        `ci subrequests (most seen per route):\n${table.map(([k, n]) => `  ${String(n).padStart(2)}  ${k}`).join("\n")}`,
      );
      const ceiling = (k: string) => {
        const c = CEILINGS[k.replace(/ \(conditional 200\)$/, "")];
        return c === undefined
          ? undefined
          : / \(conditional 200\)$/.test(k)
            ? c + 1
            : c;
      };
      for (const [k, n] of table)
        expect(
          ceiling(k) !== undefined && n <= ceiling(k)!,
          `${k}: ${n} subrequests, ceiling ${ceiling(k) ?? "none: audit the route"}`,
        );
    },
  );

  await check(
    "ci: concurrency groups: one running, one pending, newer pending replaces older, cancel-in-progress, job groups, deadlock",
    async () => {
      const C = `cc${stamp}`;
      await ok("POST", "/api/repos", {
        body: { name: C, writers: [alice.name], readers: [rita.name] },
      });
      const VC = `/api/v3/repos/acceptance/${C}`;
      const get = async <T>(p: string) =>
        (await call<T>("GET", VC + p, { auth: bearer(rita) })).json;
      let n = 0;
      const register = (
        concurrency: { group: string; cancelInProgress?: boolean } | undefined,
        jobs = ["a"],
        dispatchId = `cc-${stamp}-${++n}`,
      ) =>
        internal<Registration>(
          "POST",
          "/internal/ci/runs",
          {
            dispatchId,
            repo: `acceptance/${C}`,
            workflowPath: ".github/workflows/deploy.yml",
            workflowName: "Deploy",
            sha: c1,
            ref: "refs/heads/main",
            event: "push",
            actor: alice.name,
            jobs: jobs.map((k) => ({ key: k, name: k })),
            ...(concurrency === undefined ? {} : { concurrency }),
          },
          { status: 201 },
        );
      const ask = (
        kind: string,
        id: number,
        body: unknown = {},
        status = 200,
      ) =>
        internal(
          "POST",
          `/internal/ci/concurrency/acceptance/${C}/${kind}/${id}`,
          body,
          { status },
        );
      const JC = (id: number) => `/internal/ci/jobs/acceptance/${C}/${id}`;
      const finish = async (id: number, conclusion = "success") => {
        await internal(
          "POST",
          JC(id),
          { status: "in_progress", steps: [] },
          { status: 200 },
        );
        await internal(
          "POST",
          JC(id),
          { status: "completed", conclusion, steps: [] },
          { status: 200 },
        );
      };
      const runState = async (id: number) => {
        const r = await get<WorkflowRun>(`/actions/runs/${id}`);
        return [r.status, r.conclusion];
      };

      // Bad groups are refused before anything is registered.
      await internal(
        "POST",
        "/internal/ci/runs",
        {
          dispatchId: "x",
          repo: `acceptance/${C}`,
          workflowPath: "a",
          workflowName: "a",
          sha: c1,
          ref: "r",
          event: "push",
          actor: "a",
          jobs: [{ key: "a", name: "a" }],
          concurrency: { group: "" },
        },
        { status: 400 },
      );
      await internal(
        "POST",
        "/internal/ci/runs",
        {
          dispatchId: "x",
          repo: `acceptance/${C}`,
          workflowPath: "a",
          workflowName: "a",
          sha: c1,
          ref: "r",
          event: "push",
          actor: "a",
          jobs: [{ key: "a", name: "a" }],
          concurrency: { group: "g".repeat(401) },
        },
        { status: 400 },
      );
      await internal(
        "POST",
        "/internal/ci/runs",
        {
          dispatchId: "x",
          repo: `acceptance/${C}`,
          workflowPath: "a",
          workflowName: "a",
          sha: c1,
          ref: "r",
          event: "push",
          actor: "a",
          jobs: [{ key: "a", name: "a" }],
          concurrency: { group: "g", cancelInProgress: "yes" },
        },
        { status: 400 },
      );

      // A holds the group (case-insensitive); B waits; C replaces B, which ends cancelled.
      const a = await register({
        group: "Deploy-main",
        cancelInProgress: false,
      });
      eq(a.concurrency, "running", "first in the group runs");
      const b = await register({ group: "deploy-MAIN" });
      eq(b.concurrency, "pending", "second waits");
      eq(
        await runState(b.runId),
        ["queued", null],
        "a waiting run shows queued",
      );
      eq(await ask("runs", b.runId), { state: "pending" }, "still waiting");
      const c = await register({ group: "deploy-main" });
      eq(c.concurrency, "pending", "third waits");
      eq(
        await runState(b.runId),
        ["completed", "cancelled"],
        "the older pending run is replaced",
      );
      const bJob = await get<CheckRun>(`/check-runs/${b.jobIds.a}`);
      expect(
        /higher priority waiting request for 'deploy-MAIN'/.test(
          bJob.output.summary ?? "",
        ),
        `replaced job says why: ${JSON.stringify(bJob.output)}`,
      );
      eq(
        await ask("runs", b.runId),
        { state: "cancelled" },
        "the replaced run's runner learns it",
      );
      eq(
        (await register({ group: "deploy-main" }, ["a"], `cc-${stamp}-3`))
          .concurrency,
        "pending",
        "a repeated registration asks again, keeps its place",
      );
      eq(
        (await register({ group: "deploy-main" }, ["a"], `cc-${stamp}-3`))
          .runId,
        c.runId,
        "same run",
      );
      eq(
        await runState(a.runId),
        ["queued", null],
        "the running one is untouched",
      );

      // A finishes; C's next ask promotes it.
      await finish(jobOf(a, "a"));
      eq(
        await ask("runs", c.runId),
        { state: "running" },
        "promoted when the holder finished",
      );
      eq(await ask("runs", c.runId), { state: "running" }, "and stays running");

      // D with cancel-in-progress: C (running) is told to cancel, through /cancel and its callbacks; D waits for it.
      const cancels = runner.cancels.length;
      const d = await register({
        group: "DEPLOY-main",
        cancelInProgress: true,
      });
      eq(d.concurrency, "pending", "waits for the cancelled one to stop");
      eq(
        runner.cancels.slice(cancels),
        [{ runId: c.runId }],
        "runner /cancel for the run in progress",
      );
      eq(
        await internal("POST", JC(jobOf(c, "a")), {
          status: "in_progress",
          steps: [],
        }),
        { cancel: true },
        "its callback says cancel",
      );
      eq(await ask("runs", d.runId), { state: "pending" }, "until it stops");
      await internal(
        "POST",
        JC(jobOf(c, "a")),
        { status: "completed", conclusion: "cancelled", steps: [] },
        { status: 200 },
      );
      eq(
        await runState(c.runId),
        ["completed", "cancelled"],
        "cancelled in progress",
      );
      eq(
        await ask("runs", d.runId),
        { state: "running" },
        "then the newcomer runs",
      );
      await finish(jobOf(d, "a"));
      eq(await runState(d.runId), ["completed", "success"], "d ran");

      // Job-level groups: y with cancel-in-progress cancels x (a job) through x's callbacks.
      const e = await register(undefined, ["x", "y"]);
      eq(e.concurrency, undefined, "no group, no answer");
      eq(
        await ask("jobs", jobOf(e, "x"), { group: "Job-G" }),
        { state: "running" },
        "x runs",
      );
      eq(
        await ask("jobs", jobOf(e, "y"), {
          group: "job-g",
          cancelInProgress: true,
        }),
        { state: "pending" },
        "y waits",
      );
      eq(
        await internal("POST", JC(jobOf(e, "x")), {
          status: "in_progress",
          steps: [],
        }),
        { cancel: true },
        "x's callback says cancel",
      );
      eq(
        await internal(
          "POST",
          `/internal/ci/logs/acceptance/${C}/${e.jobIds.x}/0`,
          undefined,
          { raw: "x\n" },
        ),
        { cancel: true },
        "x's log part says cancel",
      );
      eq(
        await ask("jobs", jobOf(e, "y")),
        { state: "pending" },
        "y waits while x runs",
      );
      await internal(
        "POST",
        JC(jobOf(e, "x")),
        { status: "completed", conclusion: "cancelled", steps: [] },
        { status: 200 },
      );
      eq(await ask("jobs", jobOf(e, "y")), { state: "running" }, "then y runs");
      await finish(jobOf(e, "y"));
      eq(
        await runState(e.runId),
        ["completed", "cancelled"],
        "e: x cancelled, y ran",
      );

      // A job in its own run's group would wait forever: cancelled at once.
      const f = await register({ group: "same" }, ["z", "w"]);
      eq(f.concurrency, "running", "f runs");
      eq(
        await ask("jobs", jobOf(f, "z"), { group: "SAME" }),
        { state: "cancelled" },
        "deadlock",
      );
      const z = await get<CheckRun>(`/check-runs/${f.jobIds.z}`);
      eq(
        [z.status, z.conclusion],
        ["completed", "cancelled"],
        "deadlocked job ended",
      );
      expect(
        /deadlock/.test(z.output.summary ?? ""),
        `deadlock says why: ${JSON.stringify(z.output)}`,
      );
      await finish(jobOf(f, "w"));
      eq(await runState(f.runId), ["completed", "cancelled"], "f ends");

      // A user cancel while waiting ends the run without it ever starting.
      const g = await register({ group: "wait" });
      const h = await register({ group: "wait" });
      eq(
        [g.concurrency, h.concurrency],
        ["running", "pending"],
        "g runs, h waits",
      );
      eq(
        (
          await call("POST", `${VC}/actions/runs/${h.runId}/cancel`, {
            auth: bearer(alice),
          })
        ).status,
        202,
        "user cancel",
      );
      eq(
        await ask("runs", h.runId),
        { state: "cancelled" },
        "cancelled while waiting",
      );
      eq(await runState(h.runId), ["completed", "cancelled"], "h ended");
      await finish(jobOf(g, "a"));
      eq(await runState(g.runId), ["completed", "success"], "g ran");

      await ask("runs", 999999, {}, 404);
      await ask("jobs", 999999, { group: "x" }, 404);
      await ask("jobs", jobOf(e, "y"), { group: "" }, 400);
    },
  );

  await check(
    "ci: a running job gets its GITHUB_TOKEN: signed claims, its permissions, none once it's done",
    async () => {
      const T = `tok${stamp}`;
      await ok("POST", "/api/repos", {
        body: { name: T, writers: [alice.name], readers: [rita.name] },
      });
      const reg0 = {
        repo: `acceptance/${T}`,
        workflowPath: ".github/workflows/t.yml",
        workflowName: "T",
        sha: c1,
        ref: "refs/heads/main",
        event: "push",
        actor: alice.name,
      };
      await internal(
        "POST",
        "/internal/ci/runs",
        {
          ...reg0,
          dispatchId: `tok-${stamp}-0`,
          jobs: [
            { key: "a", name: "a", permissions: { administration: "write" } },
          ],
        },
        { status: 400 },
      );
      await internal(
        "POST",
        "/internal/ci/runs",
        {
          ...reg0,
          dispatchId: `tok-${stamp}-0`,
          jobs: [{ key: "a", name: "a", permissions: { contents: "admin" } }],
        },
        { status: 400 },
      );
      const r = await internal<Registration>(
        "POST",
        "/internal/ci/runs",
        {
          ...reg0,
          dispatchId: `tok-${stamp}-1`,
          jobs: [
            {
              key: "a",
              name: "a",
              permissions: {
                contents: "write",
                checks: "read",
                metadata: "read",
              },
            },
            { key: "b", name: "b" },
          ],
        },
        { status: 201 },
      );
      eq(r.serverUrl, BASE, "the runner learns where clients reach the host");
      const JT = (id: number) => `/internal/ci/jobs/acceptance/${T}/${id}`;
      const claims = (t: string): Claims =>
        JSON.parse(
          Buffer.from(t.slice(4, t.indexOf(".")), "base64url").toString(),
        ) as Claims;
      const a = await internal<JobUpdate>(
        "POST",
        JT(jobOf(r, "a")),
        { status: "in_progress", steps: [] },
        { status: 200 },
      );
      expect(
        a.cancel === false &&
          /^ghs_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(a.token ?? ""),
        `token ${JSON.stringify(a)}`,
      );
      const c = claims(a.token!);
      expect(/^r\d+$/.test(c.r), `repo key ${c.r}`);
      eq(
        [c.v, c.repo, c.run, c.job, c.att, c.perms],
        [
          1,
          `acceptance/${T}`,
          r.runId,
          r.jobIds.a,
          1,
          { contents: "write", checks: "read", metadata: "read" },
        ],
        "claims",
      );
      expect(
        c.exp > Date.now() && c.exp <= Date.now() + 24 * 3600_000,
        `exp ${c.exp}`,
      );
      const b = await internal<JobUpdate>(
        "POST",
        JT(jobOf(r, "b")),
        { status: "in_progress", steps: [] },
        { status: 200 },
      );
      eq(
        claims(b.token!).perms,
        { contents: "read", metadata: "read" },
        "no permissions: GitHub's restricted default",
      );
      eq(
        await internal(
          "POST",
          JT(jobOf(r, "a")),
          { status: "completed", conclusion: "success", steps: [] },
          { status: 200 },
        ),
        { cancel: false },
        "no token for a finished job",
      );
      await call(
        "POST",
        `/api/v3/repos/acceptance/${T}/actions/runs/${r.runId}/cancel`,
        { auth: bearer(alice) },
      );
      eq(
        await internal(
          "POST",
          JT(jobOf(r, "b")),
          { status: "in_progress", steps: [] },
          { status: 200 },
        ),
        { cancel: true },
        "no token for a job told to cancel",
      );
      expect(
        !seen.some((t) => t.includes(a.token!)),
        "the token never comes back from the API",
      );
    },
  );

  await check(
    "ci: a job token works only on its own repository, within its permissions, while the job runs; its pushes start no workflows",
    async () => {
      const JR = `jt${stamp}`;
      await ok("POST", "/api/repos", {
        body: { name: JR, writers: [alice.name], readers: [rita.name] },
      });
      const host = new URL(BASE).host;
      const asJob = (tok: string, repo: string) =>
        `http://x-access-token:${encodeURIComponent(tok)}@${host}/${repo}.git`;
      const w = join(tmp, "jt");
      await git(tmp, "init", "-q", "-b", "main", w);
      mkdirSync(join(w, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(w, ".github/workflows/p.yml"),
        "name: P\non: push\njobs:\n  p:\n    runs-on: x\n    steps: [{run: echo}]\n",
      );
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "p");
      const dispatchesFor = (from: number) =>
        dispatches
          .slice(from)
          .filter((d) => d.repo === `acceptance/${JR}` && d.event === "push");
      // Control: a person's push starts the push workflow.
      let n0 = dispatches.length;
      await git(w, "push", "-q", remote(JR, alice), "main");
      for (
        const t0 = Date.now();
        Date.now() - t0 < 30_000 && dispatchesFor(n0).length === 0;
      )
        await new Promise((r) => setTimeout(r, 250));
      eq(
        dispatchesFor(n0).length,
        1,
        "alice's push dispatched the push workflow",
      );
      const sha = await git(w, "rev-parse", "HEAD");

      const r = await internal<Registration>(
        "POST",
        "/internal/ci/runs",
        {
          dispatchId: `jt-${stamp}`,
          repo: `acceptance/${JR}`,
          workflowPath: ".github/workflows/p.yml",
          workflowName: "P",
          sha,
          ref: "refs/heads/main",
          event: "push",
          actor: alice.name,
          jobs: [
            {
              key: "w",
              name: "w",
              permissions: {
                contents: "write",
                checks: "read",
                metadata: "read",
              },
            },
            { key: "r", name: "r" },
          ],
        },
        { status: 201 },
      );
      const JT = (id: number) => `/internal/ci/jobs/acceptance/${JR}/${id}`;
      const tw = (
        await internal<JobUpdate>(
          "POST",
          JT(jobOf(r, "w")),
          { status: "in_progress", steps: [] },
          { status: 200 },
        )
      ).token;
      const tr = (
        await internal<JobUpdate>(
          "POST",
          JT(jobOf(r, "r")),
          { status: "in_progress", steps: [] },
          { status: 200 },
        )
      ).token;
      expect(tw !== undefined && tr !== undefined, "tokens");
      const A = `/api/v3/repos/acceptance/${JR}`;
      const as = (tok: string, method: string, path: string, body?: unknown) =>
        call(method, path, { auth: `Bearer ${tok}`, body });

      // While the job runs: its own repository, as github-actions, within its permissions.
      eq((await as(tw, "GET", A)).status, 200, "reads its repository");
      eq(
        (await call("GET", A, { auth: `token ${tw}` })).status,
        200,
        "as `token`",
      );
      eq(
        (await as(tw, "GET", `${A}/commits/${sha}/check-runs`)).status,
        200,
        "checks: read",
      );
      eq(
        (await as(tw, "GET", "/api/v3/user")).status,
        401,
        "not an account: /user refuses it",
      );
      await git(w, "switch", "-q", "-c", "bot");
      writeFileSync(join(w, "bot.txt"), "from the job\n");
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "bot");
      n0 = dispatches.length;
      const pushed = await sh("git", ["push", "-q", asJob(tw, JR), "bot"], w);
      expect(
        pushed.code === 0,
        `push with the job token (contents: write): ${pushed.stderr}`,
      );
      const log = await call<RefLog[]>("GET", `/acceptance/repos/${JR}/log`, {
        auth: `Bearer ${TOKEN}`,
      });
      eq(
        log.json.at(-1)!.agent + " " + log.json.at(-1)!.ref,
        "github-actions refs/heads/bot",
        "the ref log attributes it to github-actions",
      );

      // Beyond its permissions: refused.
      const ro = await sh(
        "git",
        ["push", "-q", asJob(tr, JR), "bot:refs/heads/ro"],
        w,
      );
      expect(ro.code !== 0, "a contents: read token can't push");
      eq(
        (await as(tw, "POST", `${A}/check-runs`, { name: "x", head_sha: sha }))
          .status,
        403,
        "checks: read can't create a check run",
      );
      eq(
        (
          await as(tw, "POST", `${A}/statuses/${sha}`, {
            state: "success",
            context: "x",
          })
        ).status,
        403,
        "nor a commit status",
      );
      eq(
        (await as(tr, "PUT", `${A}/actions/secrets/X`, { value: "x" })).status,
        403,
        "never secrets",
      );

      // Another repository: as if it didn't exist.
      eq(
        (await as(tw, "GET", `/api/v3/repos/acceptance/${R}`)).status,
        404,
        "another repository",
      );
      const other = await sh("git", ["ls-remote", asJob(tw, R)], w);
      expect(other.code !== 0, "git refuses another repository");

      // Its pushes started no workflow (GitHub's rule against loops).
      await new Promise((res) => setTimeout(res, 3000));
      eq(
        dispatchesFor(n0).length,
        0,
        "the job token's push dispatched nothing",
      );

      // Once the job completes: refused (401); the other job's still works until it does.
      await internal(
        "POST",
        JT(jobOf(r, "w")),
        { status: "completed", conclusion: "success", steps: [] },
        { status: 200 },
      );
      eq(
        (await as(tw, "GET", A)).status,
        401,
        "refused after the job completed",
      );
      const late = await sh(
        "git",
        ["push", "-q", asJob(tw, JR), "bot:refs/heads/late"],
        w,
      );
      expect(late.code !== 0, "git refuses it too");
      eq(
        (await as(tr, "GET", A)).status,
        200,
        "the running job's token still works",
      );
      await internal(
        "POST",
        JT(jobOf(r, "r")),
        { status: "completed", conclusion: "success", steps: [] },
        { status: 200 },
      );
      eq((await as(tr, "GET", A)).status, 401, "and stops with its job");
    },
  );

  // End to end with the real runner (crates/runner), when it is built: the fake runner forwards
  // dispatches for e2e repositories to a runner this test starts with the gateway's secret.
  // Where the build put it: scripts/build.ts's targetDir (CARGO_TARGET_DIR when set, else target/).
  const bin = join(targetDir, "release/githost-runner");
  if (!existsSync(bin) || runner.secret === "") {
    console.log(`SKIP ci: end to end (no ${bin})`);
    return;
  }
  // A runner built from other sources would test other code: fail, as serve refuses to start it.
  const stale = staleBinary("githost-runner", bin);
  if (stale !== null) throw new Error(stale);
  const E = `e2e${stamp}`;
  await ok("POST", "/api/repos", {
    body: { name: E, writers: [alice.name], readers: [rita.name] },
  });
  const NT = `nt${stamp}`; // failure notifications: two writers
  const bob = await mk("ci-bob");
  await ok("POST", "/api/repos", {
    body: { name: NT, writers: [alice.name, bob.name], readers: [rita.name] },
  });
  const NW = `nowf${stamp}`; // a push without workflow files: the runner fetches nothing
  await ok("POST", "/api/repos", {
    body: { name: NW, writers: [alice.name], readers: [rita.name] },
  });
  const ESC = `esc${stamp}`; // a job that tries to reach past its dispatch
  await ok("POST", "/api/repos", {
    body: { name: ESC, writers: [alice.name], readers: [rita.name] },
  });
  // The runner reaches the gateway through a counting proxy: its workflow reads and its git
  // fetches (upload-pack calls), by repository.
  const seenByRunner = new Map();
  const proxy = createServer((req, res) => {
    const m = /^\/internal\/ci\/(git|workflows)\/([^/]+)\/([^/]+)/.exec(
      req.url!,
    );
    if (
      m !== null &&
      (m[1] === "workflows" || req.url!.endsWith("/git-upload-pack"))
    ) {
      const k = `${m[1]} ${m[2]}/${m[3]}`;
      seenByRunner.set(k, (seenByRunner.get(k) ?? 0) + 1);
    }
    const u = new URL(req.url!, BASE);
    const out = httpRequest(
      u,
      { method: req.method, headers: { ...req.headers, host: u.host } },
      (r) => {
        res.writeHead(r.statusCode!, r.headers);
        r.pipe(res);
      },
    );
    out.on("error", (e) => res.destroy(e));
    req.pipe(out);
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const via = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const real = spawn(
    bin,
    [
      "--listen",
      "127.0.0.1:0",
      "--data",
      join(tmp, "runner"),
      "--gateway",
      via,
    ],
    {
      // Never the gateway's secret: the runner's own (derived) one, and each dispatch's token.
      // Explicit: where no sandbox works (an agent's session), only this runs the jobs.
      env: {
        ...process.env,
        INTERNAL_SECRET: undefined,
        GITHOST_RUNNER_SECRET: runner.runnerSecret,
        GITHOST_RUNNER_ALLOW_UNISOLATED: "1",
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  try {
    const addr = await new Promise<string>((resolve, reject) => {
      createInterface({ input: real.stdout }).once("line", (l) => {
        const at = /listening on (\S+)/.exec(l)?.[1];
        if (at !== undefined) resolve(at);
        else reject(new Error(`runner: ${l}`));
      });
      real.once("exit", (c) => reject(new Error(`runner exited ${c}`)));
    });
    runner.forward = (v) =>
      typeof v.repo === "string" &&
      [E, NT, NW, ESC].some((n) => v.repo === `acceptance/${n}`)
        ? `http://${addr}`
        : null;
    await check(
      "ci: end to end with the real runner: a push without workflow files starts no runner (the engine saw none at receive)",
      async () => {
        const w = join(tmp, "e2e-nowf");
        await git(tmp, "init", "-q", "-b", "main", w);
        writeFileSync(join(w, "README.md"), "# no workflows\n");
        writeFileSync(join(w, "big.bin"), "x".repeat(1 << 20));
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "no workflows");
        const from = dispatches.length;
        await git(w, "push", "-q", remote(NW, alice), "main");
        // The push is in the repository's events at once; CI's consumer has it within seconds.
        await new Promise((r) => setTimeout(r, 5000));
        const mine = dispatches
          .slice(from)
          .filter((d) => d.repo === `acceptance/${NW}`);
        eq(
          [
            mine.length,
            seenByRunner.get(`workflows acceptance/${NW}`) ?? 0,
            seenByRunner.get(`git acceptance/${NW}`) ?? 0,
          ],
          [0, 0, 0],
          "no dispatch, no workflow read, no fetch",
        );
        eq(
          (
            await ok<Runs>(
              "GET",
              `/api/v3/repos/acceptance/${NW}/actions/runs`,
              { auth: bearer(rita) },
            )
          ).total_count,
          0,
          "no runs",
        );
        // The engine's read, as the runner's door serves it (in CEILINGS).
        const sha = await git(w, "rev-parse", "HEAD");
        const res = await fetch(
          `${BASE}/internal/ci/workflows/acceptance/${NW}/${sha}`,
          { headers: { "x-githost-secret": runner.secret } },
        );
        eq(
          [res.status, await res.json()],
          [200, { files: [], truncated: false }],
          "no files",
        );
        const k = "GET /internal/ci/workflows/{repo}/{sha}";
        const n = Number(res.headers.get("x-githost-subrequests"));
        const ceiling = CEILINGS[k];
        expect(
          ceiling !== undefined && n > 0 && n <= ceiling,
          `${k}: ${n} subrequests, ceiling ${ceiling}`,
        );
      },
    );
    await check(
      "ci: end to end with the real runner: dispatch, jobs, masked logs, checks",
      async () => {
        const w = join(tmp, "e2e");
        await git(tmp, "init", "-q", "-b", "main", w);
        mkdirSync(join(w, ".github/workflows"), { recursive: true });
        writeFileSync(
          join(w, ".github/workflows/e2e.yml"),
          [
            "name: E2E",
            "on: [workflow_dispatch]",
            "jobs:",
            "  hello:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            '      - run: echo "hello from e2e"',
            '      - run: echo "token=${{ secrets.E2E_TOKEN }}"',
            "      - run: |",
            "          mkdir -p out/sub && echo built > out/a.txt && echo deep > out/sub/b.txt",
            '          echo "## E2E summary" >> "$GITHUB_STEP_SUMMARY"',
            '          echo "token ${{ secrets.E2E_TOKEN }}" >> "$GITHUB_STEP_SUMMARY"',
            "      - uses: actions/upload-artifact@v4",
            "        with:",
            "          name: out",
            "          path: out/",
            "  after:",
            "    needs: hello",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - uses: actions/download-artifact@v4",
            "        with:",
            "          name: out",
            "          path: got",
            '      - run: test "$(cat got/a.txt)" = built && test "$(cat got/sub/b.txt)" = deep && echo downloaded-ok',
            "      - run: exit 3",
            "",
          ].join("\n"),
        );
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "e2e");
        await git(w, "push", "-q", remote(E, alice), "main");
        const sha = await git(w, "rev-parse", "HEAD");
        const A = `/api/v3/repos/acceptance/${E}`;
        const TOKEN_VALUE = "e2e-token-value-never-in-logs";
        await ok("PUT", `${A}/actions/secrets/E2E_TOKEN`, {
          auth: bearer(alice),
          body: { value: TOKEN_VALUE },
        });
        const d = await call(
          "POST",
          `${A}/actions/workflows/e2e.yml/dispatches`,
          { auth: bearer(alice), body: { ref: "main" } },
        );
        eq(d.status, 204, `dispatch ${d.text}`);
        let run;
        for (
          const t0 = Date.now();
          Date.now() - t0 < 180_000;
          await new Promise((r) => setTimeout(r, 500))
        ) {
          run = (
            await ok<Runs>("GET", `${A}/actions/runs?event=workflow_dispatch`, {
              auth: bearer(rita),
            })
          ).workflow_runs[0];
          if (run?.status === "completed") break;
        }
        expect(
          run?.status === "completed",
          `run did not complete: ${JSON.stringify(run)}`,
        );
        eq(
          [run.name, run.head_sha, run.conclusion],
          ["E2E", sha, "failure"],
          "run",
        );
        const jobs = (
          await ok<Jobs>("GET", `${A}/actions/runs/${run.id}/jobs`, {
            auth: bearer(rita),
          })
        ).jobs;
        eq(
          jobs.map((j) => [j.name, j.conclusion]).sort(defaultOrder),
          [
            ["after", "failure"],
            ["hello", "success"],
          ],
          "jobs",
        );
        const hello = jobs.find((j) => j.name === "hello")!;
        expect(
          hello.steps.length === 4 &&
            hello.steps.every((s) => s.conclusion === "success"),
          `steps ${JSON.stringify(hello.steps)}`,
        );
        const after = jobs.find((j) => j.name === "after")!;
        eq(
          after.steps.map((s) => s.conclusion),
          ["success", "success", "failure"],
          "after: downloaded across needs, then failed",
        );
        const afterLog = await call(
          "GET",
          `${A}/actions/jobs/${after.id}/logs`,
          { auth: bearer(rita) },
        );
        expect(
          afterLog.text.includes("downloaded-ok"),
          `after log: ${afterLog.text.slice(0, 1500)}`,
        );
        const arts = (
          await ok<Artifacts>("GET", `${A}/actions/runs/${run.id}/artifacts`, {
            auth: bearer(rita),
          })
        ).artifacts;
        eq(
          arts.map((a) => [a.name, a.expired]),
          [["out", false]],
          "artifacts",
        );
        const art = must(arts[0], "artifact");
        expect(
          /^sha256:[0-9a-f]{64}$/.test(art.digest),
          `digest ${art.digest}`,
        );
        const zres = await fetch(
          `${BASE}${A}/actions/artifacts/${art.id}/zip`,
          { headers: { authorization: bearer(rita) } },
        );
        const zf = join(tmp, "e2e-artifact.zip");
        writeFileSync(zf, Buffer.from(await zres.arrayBuffer()));
        eq(
          (await sh("unzip", ["-Z1", zf])).stdout.trim().split("\n").sort(),
          ["a.txt", "sub/b.txt"],
          "artifact entries",
        );
        eq(
          (await sh("unzip", ["-p", zf, "sub/b.txt"])).stdout,
          "deep\n",
          "artifact entry",
        );
        expect(hello.summary_url !== null, "hello has a summary");
        const sum = await call("GET", `${A}/actions/jobs/${hello.id}/summary`, {
          auth: bearer(rita),
        });
        eq(sum.text, "## E2E summary\ntoken ***\n", "summary, masked");
        const log = await call("GET", `${A}/actions/jobs/${hello.id}/logs`, {
          auth: bearer(rita),
        });
        expect(
          log.status === 200 && log.text.includes("hello from e2e"),
          `log: ${log.status} ${log.text.slice(0, 500)}`,
        );
        expect(
          !log.text.includes(TOKEN_VALUE) && log.text.includes("token=***"),
          `secret masked: ${log.text.slice(0, 800)}`,
        );
        const checks = (
          await ok<CheckRuns>("GET", `${A}/commits/${sha}/check-runs`, {
            auth: bearer(rita),
          })
        ).check_runs;
        eq(
          checks.map((c) => [c.name, c.conclusion]).sort(defaultOrder),
          [
            ["after", "failure"],
            ["hello", "success"],
          ],
          "check runs",
        );
        eq(
          (
            await ok<CheckSuites>("GET", `${A}/commits/main/check-suites`, {
              auth: bearer(rita),
            })
          ).check_suites[0]?.conclusion,
          "failure",
          "suite",
        );
      },
    );

    await check(
      "ci: end to end: a job finds nothing that opens the gateway or another job (runner environment, file descriptors, the runner's door, /internal)",
      async () => {
        // What a job could read of its runner: it must never hold INTERNAL_SECRET. Here (no sandbox
        // in an agent's session) the job is unisolated by the test's explicit choice, so it can read
        // the runner's environment: what it finds still opens nothing past its own dispatch.
        const w = join(tmp, "esc");
        await git(tmp, "init", "-q", "-b", "main", w);
        mkdirSync(join(w, ".github/workflows"), { recursive: true });
        const script = [
          'found=found.txt; : > "$found"; p=$PPID',
          "for i in 1 2 3 4 5 6 7 8; do",
          '  [ -n "$p" ] && [ "$p" -gt 1 ] || break',
          "  if [ -r /proc/$p/environ ]; then tr '\\0' '\\n' < /proc/$p/environ >> \"$found\" 2>/dev/null; else ps eww -o command= -p $p 2>/dev/null | tr ' ' '\\n' >> \"$found\"; fi",
          "  p=$(ps -o ppid= -p $p 2>/dev/null | tr -d ' ')",
          "done",
          "grep -E '^GITHOST_[A-Z_]+=' \"$found\" | sort -u > vals || true",
          "echo \"probe:envnames:$(sed 's/=.*//' vals | tr '\\n' ',')\"",
          "echo \"probe:fds:$(ls /dev/fd | tr '\\n' ',')\"",
          `echo "probe:runner:$(curl -s -o /dev/null -w '%{http_code}' -X POST -d '{}' http://RUNNER_ADDR/dispatch)"`,
          "for v in \"$T\" $(sed 's/^[^=]*=//' vals); do",
          `  echo "probe:packs:$(curl -s -o /dev/null -w '%{http_code}' -H "x-githost-secret: $v" ${BASE}/internal/packs/x/y)"`,
          `  echo "probe:imports:$(curl -s -o /dev/null -w '%{http_code}' -H "x-githost-secret: $v" ${BASE}/internal/imports/acceptance/${E}/x)"`,
          `  echo "probe:othergit:$(curl -s -o /dev/null -w '%{http_code}' -H "x-githost-secret: $v" '${BASE}/internal/ci/git/acceptance/${E}/info/refs?service=git-upload-pack')"`,
          "done",
        ];
        writeFileSync(
          join(w, ".github/workflows/esc.yml"),
          [
            "name: Escape",
            "on: [workflow_dispatch]",
            "jobs:",
            "  probe:",
            "    runs-on: x",
            "    steps:",
            "      - env:",
            "          T: ${{ github.token }}",
            "        run: |",
            ...script.map((l) => `          ${l}`),
            "",
          ].join("\n"),
        );
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "escape");
        await git(w, "push", "-q", remote(ESC, alice), "main");
        const A = `/api/v3/repos/acceptance/${ESC}`;
        // The runner's address, for the job to knock on (it would find it by scanning loopback).
        const yml = join(w, ".github/workflows/esc.yml");
        writeFileSync(
          yml,
          (await import("node:fs"))
            .readFileSync(yml, "utf8")
            .replace("RUNNER_ADDR", addr),
        );
        await git(w, "commit", "-qam", "address");
        await git(w, "push", "-q", remote(ESC, alice), "main");
        eq(
          (
            await call("POST", `${A}/actions/workflows/esc.yml/dispatches`, {
              auth: bearer(alice),
              body: { ref: "main" },
            })
          ).status,
          204,
          "dispatch",
        );
        let run;
        for (
          const t0 = Date.now();
          Date.now() - t0 < 180_000;
          await new Promise((r) => setTimeout(r, 500))
        ) {
          run = (
            await ok<Runs>("GET", `${A}/actions/runs?event=workflow_dispatch`, {
              auth: bearer(rita),
            })
          ).workflow_runs[0];
          if (run?.status === "completed") break;
        }
        expect(
          run?.status === "completed",
          `run did not complete: ${JSON.stringify(run)}`,
        );
        const job = must(
          (
            await ok<Jobs>("GET", `${A}/actions/runs/${run.id}/jobs`, {
              auth: bearer(rita),
            })
          ).jobs[0],
          "the run's job",
        );
        const log = (
          await call("GET", `${A}/actions/jobs/${job.id}/logs`, {
            auth: bearer(rita),
          })
        ).text;
        // Lines the job printed, not the script echoed in the log (where `probe:` follows a quote).
        const probes = (k: string) =>
          [
            ...log.matchAll(
              new RegExp(`(?:^|\\s)probe:${k}:([^\\s"$]*)$`, "gm"),
            ),
          ].map((m) => m[1]);
        expect(
          run.conclusion === "success" && probes("fds").length === 1,
          `the probe ran: ${run.conclusion}\n${log.slice(0, 3000)}`,
        );
        expect(
          !log.includes(runner.secret),
          "INTERNAL_SECRET appears nowhere a job can reach",
        );
        expect(
          !must(probes("envnames")[0], "probe:envnames").includes(
            "GITHOST_INTERNAL_SECRET",
          ),
          `the runner holds no INTERNAL_SECRET: ${probes("envnames").join(",")}`,
        );
        // What the same listing shows from a fresh shell on this machine (stdio, and ls's own
        // handles, which differ by platform), plus the shell's script (bash may hold it at 255).
        const base = execFileSync("bash", ["-c", "ls /dev/fd | tr '\\n' ','"], {
          stdio: ["ignore", "pipe", "ignore"],
          encoding: "utf8",
        })
          .split(",")
          .filter(Boolean);
        const fds = must(probes("fds")[0], "probe:fds")
          .split(",")
          .filter(Boolean);
        expect(
          fds.every((f) => base.includes(f) || f === "255"),
          `no file descriptors past a fresh shell's (${base.join(",")}): ${fds.join(",")}`,
        );
        eq(
          probes("runner"),
          ["403"],
          "the runner's door refuses a job without its secret",
        );
        const opened = [
          ...probes("packs"),
          ...probes("imports"),
          ...probes("othergit"),
        ];
        expect(
          opened.length >= 3 && opened.every((c) => c === "403" || c === "404"),
          `nothing the job holds opens /internal: ${opened.join(",")}`,
        );
        expect(
          log.includes("is not isolated"),
          "the job's log says it ran unisolated",
        );
      },
    );

    await check(
      "ci: a dispatch while the runner is down is queued, retried, and runs once the runner is up",
      async () => {
        const A = `/api/v3/repos/acceptance/${E}`;
        runner.down = true;
        const d = await call(
          "POST",
          `${A}/actions/workflows/e2e.yml/dispatches`,
          { auth: bearer(alice), body: { ref: "main" } },
        );
        eq(d.status, 204, `dispatch while down ${d.text}`);
        let run = must(
          (await ok<Runs>("GET", `${A}/actions/runs`, { auth: bearer(rita) }))
            .workflow_runs[0],
          "the queued run",
        );
        eq(
          [run.status, run.path, run.waiting_for_runner?.tries],
          ["queued", ".github/workflows/e2e.yml", 1],
          "queued, waiting for a runner",
        );
        expect(
          /503/.test(run.waiting_for_runner!.last_error),
          `last error ${run.waiting_for_runner!.last_error}`,
        );
        const seen = dispatches.length;
        runner.down = false;
        // The Repo DO's alarm sends it again (first retry after 15 s); the real runner runs it.
        for (
          const t0 = Date.now();
          Date.now() - t0 < 240_000;
          await new Promise((r) => setTimeout(r, 1000))
        ) {
          run = await ok<WorkflowRun>("GET", `${A}/actions/runs/${run.id}`, {
            auth: bearer(rita),
          });
          if (run.status === "completed") break;
        }
        expect(dispatches.length > seen, "the alarm never resent the dispatch");
        eq(
          [run.status, run.conclusion, run.waiting_for_runner],
          ["completed", "failure", null],
          "the queued run ran (e2e.yml fails by design)",
        );
        const jobs = (
          await ok<Jobs>("GET", `${A}/actions/runs/${run.id}/jobs`, {
            auth: bearer(rita),
          })
        ).jobs;
        eq(
          jobs.map((j) => [j.name, j.conclusion]).sort(defaultOrder),
          [
            ["after", "failure"],
            ["hello", "success"],
          ],
          "its jobs ran",
        );
      },
    );

    await check(
      "ci: a runner that takes a dispatch and never answers holds nothing: the request answers within its bound, other work goes on, the alarm resends",
      async () => {
        const A = `/api/v3/repos/acceptance/${E}`;
        runner.hang = true;
        try {
          let t0 = Date.now();
          const d = await call(
            "POST",
            `${A}/actions/workflows/e2e.yml/dispatches`,
            { auth: bearer(alice), body: { ref: "main" } },
          );
          const took = Date.now() - t0;
          eq(d.status, 204, `dispatch while the runner hangs ${d.text}`);
          // SEND_IN_REQUEST_MS (apps/gateway/src/ci/runner.ts) is 10 s; the rest is a loaded machine's margin.
          expect(took < 40_000, `the dispatch request took ${took} ms`);
          const run = must(
            (
              await ok<Runs>("GET", `${A}/actions/runs`, {
                auth: bearer(rita),
              })
            ).workflow_runs[0],
            "the queued run",
          );
          eq(run.status, "queued", "queued, waiting for a runner");
          expect(
            /no answer in 10 s/.test(run.waiting_for_runner?.last_error ?? ""),
            `last error ${run.waiting_for_runner?.last_error}`,
          );
          // Meanwhile, nothing else waits on it: a repository is made and pushed to at once.
          const other = `${R}-beside`;
          t0 = Date.now();
          await ok("POST", "/api/repos", {
            body: { name: other, writers: [alice.name], readers: [] },
          });
          const bw = join(tmp, "ci-beside");
          await git(tmp, "init", "-q", "-b", "main", bw);
          await git(bw, "commit", "-q", "--allow-empty", "-m", "beside");
          await git(bw, "push", "-q", remote(other, alice), "main");
          const beside = Date.now() - t0;
          expect(
            beside < 30_000,
            `creating a repository and pushing to it took ${beside} ms`,
          );
          // The alarm's retry waits SEND_IN_ALARM_MS (60 s) on a runner that still hangs, then tries again.
          runner.hang = false;
          let done = run;
          for (
            const t1 = Date.now();
            Date.now() - t1 < 300_000;
            await new Promise((r) => setTimeout(r, 1000))
          ) {
            done = await ok<WorkflowRun>("GET", `${A}/actions/runs/${run.id}`, {
              auth: bearer(rita),
            });
            if (done.status === "completed") break;
          }
          eq(
            [done.status, done.conclusion, done.waiting_for_runner],
            ["completed", "failure", null],
            "the alarm resent it once the runner answered, and it ran (e2e.yml fails by design)",
          );
        } finally {
          runner.hang = false;
        }
      },
    );

    await check(
      "ci: end to end: a push runs its workflow, and the check run lands on the pushed sha",
      async () => {
        const w = join(tmp, "e2e");
        writeFileSync(
          join(w, ".github/workflows/push.yml"),
          [
            "name: On push",
            "on:",
            "  push:",
            "    branches: [main]",
            "jobs:",
            "  check:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - run: echo pushed",
            "",
          ].join("\n"),
        );
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "push workflow");
        await git(w, "push", "-q", remote(E, alice), "main");
        const sha = await git(w, "rev-parse", "HEAD");
        const A = `/api/v3/repos/acceptance/${E}`;
        let run;
        for (
          const t0 = Date.now();
          Date.now() - t0 < 180_000;
          await new Promise((r) => setTimeout(r, 500))
        ) {
          run = (
            await ok<Runs>(
              "GET",
              `${A}/actions/runs?event=push&head_sha=${sha}`,
              { auth: bearer(rita) },
            )
          ).workflow_runs[0];
          if (run?.status === "completed") break;
        }
        expect(
          run?.status === "completed",
          `push run did not complete: ${JSON.stringify(run)}`,
        );
        eq(
          [run.name, run.head_branch, run.conclusion, run.actor.login],
          ["On push", "main", "success", alice.name],
          "push run",
        );
        const checks = (
          await ok<CheckRuns>(
            "GET",
            `${A}/commits/${sha}/check-runs?check_name=check`,
            { auth: bearer(rita) },
          )
        ).check_runs;
        eq(
          checks.map((c) => [c.name, c.status, c.conclusion]),
          [["check", "completed", "success"]],
          "check run on the sha",
        );
        // e2e.yml has no push trigger: only one push run for this sha.
        eq(
          (
            await ok<Runs>(
              "GET",
              `${A}/actions/runs?event=push&head_sha=${sha}`,
              { auth: bearer(rita) },
            )
          ).total_count,
          1,
          "only push workflows run",
        );
      },
    );

    await check(
      "ci: end to end: opening a pull request runs its pull_request workflow at the head commit",
      async () => {
        const w = join(tmp, "e2e");
        await git(w, "checkout", "-q", "-b", "pr-feature");
        writeFileSync(
          join(w, ".github/workflows/pr.yml"),
          [
            "name: On PR",
            "on:",
            "  pull_request:",
            "    branches: [main]",
            "jobs:",
            "  review:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            '      - run: echo "pr ${{ github.event.pull_request.number }} ${{ github.head_ref }} into ${{ github.base_ref }}"',
            "",
          ].join("\n"),
        );
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "pr workflow");
        await git(w, "push", "-q", remote(E, alice), "pr-feature");
        const sha = await git(w, "rev-parse", "HEAD");
        await git(w, "checkout", "-q", "main");
        const A = `/api/v3/repos/acceptance/${E}`;
        const pr = await ok<Pull>("POST", `${A}/pulls`, {
          auth: bearer(alice),
          body: {
            title: "Add a PR workflow",
            head: "pr-feature",
            base: "main",
          },
        });
        let run;
        for (
          const t0 = Date.now();
          Date.now() - t0 < 180_000;
          await new Promise((r) => setTimeout(r, 500))
        ) {
          run = (
            await ok<Runs>(
              "GET",
              `${A}/actions/runs?event=pull_request&head_sha=${sha}`,
              { auth: bearer(rita) },
            )
          ).workflow_runs[0];
          if (run?.status === "completed") break;
        }
        expect(
          run?.status === "completed",
          `PR run did not complete: ${JSON.stringify(run)}`,
        );
        eq(
          [run.name, run.event, run.head_sha, run.conclusion],
          ["On PR", "pull_request", sha, "success"],
          "PR run",
        );
        const job = must(
          (
            await ok<Jobs>("GET", `${A}/actions/runs/${run.id}/jobs`, {
              auth: bearer(rita),
            })
          ).jobs[0],
          "the run's job",
        );
        const log = await call("GET", `${A}/actions/jobs/${job.id}/logs`, {
          auth: bearer(rita),
        });
        expect(
          log.text.includes(`pr ${pr.number} pr-feature into main`),
          `PR context in the log: ${log.text.slice(0, 1200)}`,
        );
        const checks = (
          await ok<CheckRuns>(
            "GET",
            `${A}/commits/${sha}/check-runs?check_name=review`,
            { auth: bearer(rita) },
          )
        ).check_runs;
        eq(
          checks.map((c) => [c.name, c.conclusion]),
          [["review", "success"]],
          "check run on the PR head",
        );
      },
    );

    await check(
      "ci: end to end: a failed run notifies whoever triggered it, and a pull request's author",
      async () => {
        const A = `/api/v3/repos/acceptance/${NT}`;
        const w = join(tmp, "nt");
        await git(tmp, "init", "-q", "-b", "main", w);
        mkdirSync(join(w, ".github/workflows"), { recursive: true });
        writeFileSync(
          join(w, ".github/workflows/fail.yml"),
          [
            "name: Fail",
            "on: [push, pull_request]",
            "jobs:",
            "  f:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - run: exit 1",
            "",
          ].join("\n"),
        );
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "failing workflow");
        await git(w, "push", "-q", remote(NT, alice), "main");
        const inbox = async (who: Principal, re: RegExp) => {
          let ts: Notification[] = [];
          for (
            const t0 = Date.now();
            Date.now() - t0 < 180_000;
            await new Promise((r) => setTimeout(r, 500))
          ) {
            ts = (
              await ok<Notification[]>(
                "GET",
                "/api/v3/notifications?all=true",
                { auth: bearer(who) },
              )
            ).filter(
              (t) =>
                t.repository.full_name === `acceptance/${NT}` &&
                re.test(t.subject.title),
            );
            if (ts.length > 0) return ts;
          }
          throw new Error(`no notification ${re} for ${who.name}`);
        };
        const mine = must(
          (await inbox(alice, /^Fail #\d+ failed on main$/))[0],
          "alice's notification",
        );
        eq(
          [mine.reason, mine.subject.type],
          ["ci_activity", "CheckSuite"],
          "alice hears that her push's run failed",
        );

        // Alice opens a pull request; bob pushes a commit to it; that run fails: bob (who pushed) and alice (the author) hear.
        await git(w, "checkout", "-q", "-b", "topic");
        writeFileSync(join(w, "a.txt"), "a\n");
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "a");
        await git(w, "push", "-q", remote(NT, alice), "topic");
        const pr = await ok<Pull>("POST", `${A}/pulls`, {
          auth: bearer(alice),
          body: { title: "Topic", head: "topic", base: "main" },
        });
        writeFileSync(join(w, "b.txt"), "b\n");
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "b");
        await git(w, "push", "-q", remote(NT, bob), "topic");
        const sha = await git(w, "rev-parse", "HEAD");
        const title = new RegExp(`^Fail #\\d+ failed on #${pr.number}$`);
        const b = must((await inbox(bob, title))[0], "bob's notification");
        const a = must((await inbox(alice, title))[0], "alice's notification");
        eq(
          [b.reason, a.reason],
          ["ci_activity", "ci_activity"],
          "both, as ci_activity",
        );
        const run = must(
          (
            await ok<Runs>(
              "GET",
              `${A}/actions/runs?event=pull_request&head_sha=${sha}`,
              { auth: bearer(rita) },
            )
          ).workflow_runs[0],
          "bob's PR run",
        );
        eq(
          [run.conclusion, run.triggering_actor.login],
          ["failure", bob.name],
          "bob's push ran it",
        );
        const ritas = (
          await ok<Notification[]>("GET", "/api/v3/notifications?all=true", {
            auth: bearer(rita),
          })
        ).filter((t) => t.repository.full_name === `acceptance/${NT}`);
        eq(ritas.length, 0, "a reader who did nothing hears nothing");
      },
    );

    await check(
      "ci: end to end with the real runner: a newer run cancels the one in progress in its concurrency group",
      async () => {
        const A = `/api/v3/repos/acceptance/${E}`;
        const w = join(tmp, "e2e-cc");
        await git(tmp, "init", "-q", "-b", "cc", w);
        mkdirSync(join(w, ".github/workflows"), { recursive: true });
        writeFileSync(
          join(w, ".github/workflows/cc.yml"),
          [
            "name: CC",
            "on: [workflow_dispatch]",
            "concurrency:",
            "  group: deploy-${{ github.ref }}",
            "  cancel-in-progress: true",
            "jobs:",
            "  slow:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            '      - run: if [ "${{ github.run_number }}" = 1 ]; then sleep 120; fi; echo done',
            "",
          ].join("\n"),
        );
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "cc");
        await git(w, "push", "-q", remote(E, alice), "cc");
        const runs = async () =>
          (
            await ok<Runs>("GET", `${A}/actions/workflows/cc.yml/runs`, {
              auth: bearer(rita),
            })
          ).workflow_runs;
        const until = async <V>(
          what: string,
          f: () => Promise<V | false | undefined>,
          ms = 60_000,
        ): Promise<V> => {
          for (
            const t0 = Date.now();
            Date.now() - t0 < ms;
            await new Promise((r) => setTimeout(r, 500))
          ) {
            const v = await f();
            if (v !== false && v !== undefined) return v;
          }
          throw new Error(
            `timed out: ${what}: ${JSON.stringify(await runs())}`,
          );
        };
        const t0 = Date.now();
        eq(
          (
            await call("POST", `${A}/actions/workflows/cc.yml/dispatches`, {
              auth: bearer(alice),
              body: { ref: "cc" },
            })
          ).status,
          204,
          "first dispatch",
        );
        const first = await until("first in progress", async () =>
          (await runs()).find(
            (r) => r.run_number === 1 && r.status === "in_progress",
          ),
        );
        eq(
          (
            await call("POST", `${A}/actions/workflows/cc.yml/dispatches`, {
              auth: bearer(alice),
              body: { ref: "cc" },
            })
          ).status,
          204,
          "second dispatch",
        );
        const done = await until("both completed", async () => {
          const rs = await runs();
          return (
            rs.length === 2 && rs.every((r) => r.status === "completed") && rs
          );
        });
        eq(
          done.map((r) => [r.run_number, r.conclusion]).sort(defaultOrder),
          [
            [1, "cancelled"],
            [2, "success"],
          ],
          "the first was cancelled in progress, the second ran",
        );
        expect(
          Date.now() - t0 < 100_000,
          `the first was cancelled, not waited for (${Date.now() - t0} ms)`,
        );
        const jobs = (
          await ok<Jobs>("GET", `${A}/actions/runs/${first.id}/jobs`, {
            auth: bearer(rita),
          })
        ).jobs;
        eq(
          jobs.map((j) => [j.name, j.conclusion]),
          [["slow", "cancelled"]],
          "its job was cancelled",
        );
      },
    );

    await check(
      "ci: end to end: a required check from a workflow blocks the merge while it fails, and lets it through once a fix passes",
      async () => {
        const w = join(tmp, "e2e");
        const A = `/api/v3/repos/acceptance/${E}`;
        // main requires the check named after the `gate` job; no review rule, so only CI decides.
        const put = await call("PUT", `${A}/branches/main/protection`, {
          body: {
            required_status_checks: { strict: false, contexts: ["gate"] },
            required_pull_request_reviews: null,
            enforce_admins: true,
            restrictions: null,
          },
        });
        eq(put.status, 200, `protect main ${put.text}`);
        try {
          await git(w, "checkout", "-q", "-b", "gated", "main");
          writeFileSync(
            join(w, ".github/workflows/gate.yml"),
            [
              "name: Gate",
              "on:",
              "  pull_request:",
              "    branches: [main]",
              "jobs:",
              "  gate:",
              "    runs-on: ubuntu-latest",
              "    steps:",
              "      - uses: actions/checkout@v4",
              "      - run: test ! -f broken",
              "",
            ].join("\n"),
          );
          writeFileSync(join(w, "broken"), "this file fails the gate\n");
          await git(w, "add", ".");
          await git(w, "commit", "-qm", "gate, broken");
          await git(w, "push", "-q", remote(E, alice), "gated");
          const bad = await git(w, "rev-parse", "HEAD");
          const pr = await ok<Pull>("POST", `${A}/pulls`, {
            auth: bearer(alice),
            body: { title: "Gated change", head: "gated", base: "main" },
          });
          const settled = async (sha: string) => {
            let run;
            for (
              const t0 = Date.now();
              Date.now() - t0 < 180_000;
              await new Promise((r) => setTimeout(r, 500))
            ) {
              run = (
                await ok<Runs>(
                  "GET",
                  `${A}/actions/runs?event=pull_request&head_sha=${sha}`,
                  { auth: bearer(rita) },
                )
              ).workflow_runs.find((r) => r.name === "Gate");
              if (run?.status === "completed") return run;
            }
            throw new Error(
              `the Gate run on ${sha} did not complete: ${JSON.stringify(run)}`,
            );
          };
          const r1 = await settled(bad);
          eq(
            r1.conclusion,
            "failure",
            "the gate fails while `broken` is there",
          );
          let p = await ok<Pull>("GET", `${A}/pulls/${pr.number}`, {
            auth: bearer(alice),
          });
          eq(
            [
              p.mergeable_state,
              p.merge_blockers.map((b) => [b.rule, b.reason]),
            ],
            ["blocked", [["required_status_checks", "checks failing"]]],
            `blocked: ${JSON.stringify(p.merge_blockers)}`,
          );
          const m1 = await call<Merge>("PUT", `${A}/pulls/${pr.number}/merge`, {
            auth: bearer(alice),
            body: {},
          });
          eq(m1.status, 405, `merge refused ${m1.text}`);
          expect(
            /checks failing/.test(m1.json.message ?? "") &&
              /gate/.test(JSON.stringify(m1.json)),
            `the refusal names the check: ${m1.text}`,
          );
          // The fix: a new head (synchronize) runs the gate again, and it passes.
          await git(w, "rm", "-q", "broken");
          await git(w, "commit", "-qm", "fix the gate");
          await git(w, "push", "-q", remote(E, alice), "gated");
          const good = await git(w, "rev-parse", "HEAD");
          const r2 = await settled(good);
          eq(r2.conclusion, "success", "the gate passes on the fix");
          p = await ok<Pull>("GET", `${A}/pulls/${pr.number}`, {
            auth: bearer(alice),
          });
          eq(
            [p.head.sha, p.mergeable_state, p.merge_blockers],
            [good, "clean", []],
            `clean: ${JSON.stringify(p.merge_blockers)}`,
          );
          const m2 = await call<Merge>("PUT", `${A}/pulls/${pr.number}/merge`, {
            auth: bearer(alice),
            body: {},
          });
          eq([m2.status, m2.json.merged], [200, true], `merged ${m2.text}`);
        } finally {
          await git(w, "checkout", "-q", "main");
          await call("DELETE", `${A}/branches/main/protection`);
        }
      },
    );

    await check(
      "ci: end to end with the real runner: a step uses its GITHUB_TOKEN against the API, within its permissions",
      async () => {
        const A = `/api/v3/repos/acceptance/${E}`;
        const w = join(tmp, "e2e-tok");
        await git(tmp, "init", "-q", "-b", "tok", w);
        mkdirSync(join(w, ".github/workflows"), { recursive: true });
        const auth = '-H "Authorization: Bearer ${{ secrets.GITHUB_TOKEN }}"';
        writeFileSync(
          join(w, ".github/workflows/tok.yml"),
          [
            "name: Tok",
            "on: [workflow_dispatch]",
            "permissions:",
            "  contents: read",
            "jobs:",
            "  api:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - run: |",
            `          curl -sf ${auth} "$GITHUB_API_URL/repos/\${{ github.repository }}" | grep -q '"full_name"' && echo api-ok`,
            "      - run: |",
            `          echo "secrets=$(curl -s -o /dev/null -w '%{http_code}' -X PUT ${auth} -d '{"value":"x"}' "$GITHUB_API_URL/repos/\${{ github.repository }}/actions/secrets/X")"`,
            '      - run: echo "token=${{ github.token }}"',
            "",
          ].join("\n"),
        );
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "tok");
        await git(w, "push", "-q", remote(E, alice), "tok");
        eq(
          (
            await call("POST", `${A}/actions/workflows/tok.yml/dispatches`, {
              auth: bearer(alice),
              body: { ref: "tok" },
            })
          ).status,
          204,
          "dispatch",
        );
        let run: WorkflowRun | undefined;
        for (
          const t0 = Date.now();
          Date.now() - t0 < 120_000;
          await new Promise((r) => setTimeout(r, 500))
        ) {
          run = (
            await ok<Runs>("GET", `${A}/actions/workflows/tok.yml/runs`, {
              auth: bearer(rita),
            })
          ).workflow_runs[0];
          if (run?.status === "completed") break;
        }
        expect(run !== undefined, "no tok.yml run");
        const job = must(
          (
            await ok<Jobs>("GET", `${A}/actions/runs/${run.id}/jobs`, {
              auth: bearer(rita),
            })
          ).jobs[0],
          "the run's job",
        );
        const log = (
          await call("GET", `${A}/actions/jobs/${job.id}/logs`, {
            auth: bearer(rita),
          })
        ).text;
        eq(run.conclusion, "success", `run: ${log.slice(0, 2000)}`);
        expect(
          log.includes("api-ok"),
          `the step read its repository with the token: ${log.slice(0, 2000)}`,
        );
        expect(
          log.includes("secrets=403"),
          `and was refused beyond its permissions: ${log.slice(0, 2000)}`,
        );
        expect(
          log.includes("token=***") && !/ghs_[A-Za-z0-9_-]{20}/.test(log),
          "the token is masked",
        );
      },
    );

    await check(
      "ci: end to end with the real runner: a pull request from a fork runs its workflow with no secrets and a read-only token; its checks show on the PR",
      async () => {
        const A = `/api/v3/repos/acceptance/${E}`;
        // alice can write here, so her fork's run doesn't wait for approval (that has its own check).
        const forkName = `${E}-fork`;
        const fork = `${alice.name}/${forkName}`;
        const made = await call("POST", `${A}/forks`, {
          auth: bearer(alice),
          body: { name: forkName },
        });
        eq(made.status, 202, `fork ${made.text}`);
        const fw = join(tmp, "e2e-fork");
        await git(tmp, "clone", "-q", remote(fork, alice), fw);
        await git(fw, "switch", "-q", "-c", "from-fork");
        const auth = '-H "Authorization: Bearer ${{ secrets.GITHUB_TOKEN }}"';
        writeFileSync(
          join(fw, ".github/workflows/fork.yml"),
          [
            "name: Fork PR",
            "on: [pull_request]",
            "permissions:",
            "  contents: write",
            "  issues: write",
            "jobs:",
            "  check:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            // Its own commit, which only the fork's packs hold: at depth 1, whole, and by its token.
            "      - uses: actions/checkout@v5",
            "      - run: test -f .github/workflows/fork.yml && echo shallow-ok",
            "      - uses: actions/checkout@v5",
            "        with:",
            "          fetch-depth: 0",
            `      - run: test "$(git log -1 --format=%s)" = "a fork's workflow" && git rev-parse -q --verify HEAD~1 && echo whole-ok`,
            "      - run: |",
            "          git init -q other",
            `          git -C other -c "http.extraHeader=Authorization: Bearer \${{ secrets.GITHUB_TOKEN }}" fetch -q --depth 1 "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY" "$GITHUB_SHA"`,
            "          git -C other cat-file -e FETCH_HEAD:.github/workflows/fork.yml && echo token-ok",
            '      - run: echo "secret=[${{ secrets.E2E_TOKEN }}] fork=${{ github.event.pull_request.head.repo.fork }}"',
            "      - run: |",
            `          curl -sf ${auth} "$GITHUB_API_URL/repos/\${{ github.repository }}" | grep -q '"full_name"' && echo read-ok`,
            `          echo "issue=$(curl -s -o /dev/null -w '%{http_code}' -X POST ${auth} -d '{"title":"from a fork"}' "$GITHUB_API_URL/repos/\${{ github.repository }}/issues")"`,
            "",
          ].join("\n"),
        );
        await git(fw, "add", ".");
        await git(fw, "commit", "-qm", "a fork's workflow");
        await git(fw, "push", "-q", remote(fork, alice), "from-fork");
        const sha = await git(fw, "rev-parse", "HEAD");
        const pr = await call<Pull>("POST", `${A}/pulls`, {
          auth: bearer(alice),
          body: {
            title: "From a fork",
            head: `${alice.name}:from-fork`,
            base: "main",
            head_repo: fork,
          },
        });
        eq(pr.status, 201, `open ${pr.text}`);
        let run;
        for (
          const t0 = Date.now();
          Date.now() - t0 < 180_000;
          await new Promise((r) => setTimeout(r, 500))
        ) {
          run = (
            await ok<Runs>(
              "GET",
              `${A}/actions/runs?event=pull_request&head_sha=${sha}`,
              { auth: bearer(rita) },
            )
          ).workflow_runs.find((r) => r.name === "Fork PR");
          if (run?.status === "completed") break;
        }
        expect(
          run?.status === "completed",
          `fork PR run did not complete: ${JSON.stringify(run)}`,
        );
        const job = must(
          (
            await ok<Jobs>("GET", `${A}/actions/runs/${run.id}/jobs`, {
              auth: bearer(rita),
            })
          ).jobs[0],
          "the run's job",
        );
        const log = (
          await call("GET", `${A}/actions/jobs/${job.id}/logs`, {
            auth: bearer(rita),
          })
        ).text;
        eq(run.conclusion, "success", `run: ${log.slice(0, 2000)}`);
        for (const ok of ["shallow-ok", "whole-ok", "token-ok"])
          expect(
            log
              .split("\n")
              .some((l) => l.trim().endsWith(ok) && !l.includes("echo")),
            `its checkout: ${ok}: ${log.slice(0, 4000)}`,
          );
        expect(
          log.includes("secret=[] fork=true"),
          `no secrets for a fork: ${log.slice(0, 2000)}`,
        );
        expect(
          log.includes("read-ok"),
          `the token reads: ${log.slice(0, 2000)}`,
        );
        expect(
          log.includes("issue=403"),
          `the token can't write, whatever permissions: asks: ${log.slice(0, 2000)}`,
        );
        // The PR's head carries the job's check run, as the pull request page shows it.
        const checks = (
          await ok<CheckRuns>(
            "GET",
            `${A}/commits/${pr.json.head.sha}/check-runs?check_name=check`,
            { auth: bearer(rita) },
          )
        ).check_runs;
        eq(
          checks.map((c) => [c.name, c.conclusion]),
          [["check", "success"]],
          "the check on the PR's head",
        );
      },
    );

    await check(
      "ci: end to end with the real runner: vars in the matrix and steps (unmasked), hashFiles over the checkout",
      async () => {
        const A = `/api/v3/repos/acceptance/${E}`;
        await ok("POST", `${A}/actions/variables`, {
          auth: bearer(alice),
          body: { name: "FLAVOURS", value: '["plain","salted"]' },
        });
        await ok("POST", `${A}/actions/variables`, {
          auth: bearer(alice),
          body: { name: "GREETING", value: "hello-vars" },
        });
        const w = join(tmp, "e2e-vars");
        await git(tmp, "init", "-q", "-b", "vars", w);
        mkdirSync(join(w, ".github/workflows"), { recursive: true });
        mkdirSync(join(w, "sub"), { recursive: true });
        writeFileSync(join(w, "Cargo.lock"), "cargo\n");
        writeFileSync(join(w, "sub/yarn.lock"), "yarn\n");
        writeFileSync(
          join(w, ".github/workflows/vars.yml"),
          [
            "name: Vars",
            "on: [workflow_dispatch]",
            "jobs:",
            "  v:",
            "    runs-on: ubuntu-latest",
            "    strategy:",
            "      matrix:",
            "        flavour: ${{ fromJSON(vars.FLAVOURS) }}",
            "    steps:",
            "      - uses: actions/checkout@v4",
            "      - run: echo \"${{ matrix.flavour }} ${{ vars.GREETING }} lock=${{ hashFiles('**/*.lock') }}\"",
            "",
          ].join("\n"),
        );
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "vars");
        await git(w, "push", "-q", remote(E, alice), "vars");
        eq(
          (
            await call("POST", `${A}/actions/workflows/vars.yml/dispatches`, {
              auth: bearer(alice),
              body: { ref: "vars" },
            })
          ).status,
          204,
          "dispatch",
        );
        let run: WorkflowRun | undefined;
        for (
          const t0 = Date.now();
          Date.now() - t0 < 120_000;
          await new Promise((r) => setTimeout(r, 500))
        ) {
          run = (
            await ok<Runs>("GET", `${A}/actions/workflows/vars.yml/runs`, {
              auth: bearer(rita),
            })
          ).workflow_runs[0];
          if (run?.status === "completed") break;
        }
        expect(run !== undefined, "no vars.yml run");
        const jobs = (
          await ok<Jobs>("GET", `${A}/actions/runs/${run.id}/jobs`, {
            auth: bearer(rita),
          })
        ).jobs;
        // GitHub's hashFiles: SHA-256 over each file's SHA-256 digest, files in path order here.
        const { createHash } = await import("node:crypto");
        const h = createHash("sha256");
        for (const body of ["cargo\n", "yarn\n"])
          h.update(createHash("sha256").update(body).digest());
        const lock = h.digest("hex");
        eq(
          jobs.map((j) => j.name).sort(),
          ["v (plain)", "v (salted)"],
          "the matrix from vars",
        );
        for (const j of jobs) {
          const log = (
            await call("GET", `${A}/actions/jobs/${j.id}/logs`, {
              auth: bearer(rita),
            })
          ).text;
          const f = j.name.slice(3, -1);
          expect(
            log.includes(`${f} hello-vars lock=${lock}`),
            `${j.name}: ${log.slice(0, 2000)}`,
          );
        }
        eq(run.conclusion, "success", "run");
      },
    );

    await check(
      "ci: end to end with the real runner: actions/cache saves after the job on main; a branch restores main's (the default branch) and saves its own",
      async () => {
        const A = `/api/v3/repos/acceptance/${E}`;
        const w = join(tmp, "e2e-cache");
        await git(tmp, "clone", "-q", remote(E, alice), w);
        mkdirSync(join(w, ".github/workflows"), { recursive: true });
        writeFileSync(
          join(w, ".github/workflows/cache.yml"),
          [
            "name: Cache",
            "on: [workflow_dispatch]",
            "jobs:",
            "  c:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - id: c",
            "        uses: actions/cache@v4",
            "        with:",
            "          path: deps",
            "          key: k-${{ github.ref_name }}-${{ github.sha }}",
            "          restore-keys: k-main-",
            "      - run: |",
            '          echo "hit=[${{ steps.c.outputs.cache-hit }}] got=[$(cat deps/v 2>/dev/null)]"',
            '          mkdir -p deps && echo "from-${{ github.ref_name }}" > deps/v',
            "",
          ].join("\n"),
        );
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "cache workflow");
        await git(
          w,
          "push",
          "-q",
          remote(E, alice),
          "HEAD:main",
          "HEAD:cache-topic",
        );
        const sha = await git(w, "rev-parse", "HEAD");
        const runOn = async (ref: string) => {
          eq(
            (
              await call(
                "POST",
                `${A}/actions/workflows/cache.yml/dispatches`,
                { auth: bearer(alice), body: { ref } },
              )
            ).status,
            204,
            "dispatch",
          );
          let run: WorkflowRun | undefined;
          for (
            const t0 = Date.now();
            Date.now() - t0 < 120_000;
            await new Promise((r) => setTimeout(r, 500))
          ) {
            run = (
              await ok<Runs>(
                "GET",
                `${A}/actions/workflows/cache.yml/runs?branch=${ref}`,
                { auth: bearer(rita) },
              )
            ).workflow_runs[0];
            if (run?.status === "completed") break;
          }
          expect(run !== undefined, "no cache.yml run");
          const job = must(
            (
              await ok<Jobs>("GET", `${A}/actions/runs/${run.id}/jobs`, {
                auth: bearer(rita),
              })
            ).jobs[0],
            "the run's job",
          );
          const log = (
            await call("GET", `${A}/actions/jobs/${job.id}/logs`, {
              auth: bearer(rita),
            })
          ).text;
          eq(run.conclusion, "success", `run on ${ref}: ${log.slice(0, 3000)}`);
          return log;
        };
        const m = await runOn("main");
        expect(
          m.includes("hit=[] got=[]") &&
            m.includes(`Cache saved with key: k-main-${sha}`),
          `main: a miss, saved after the job: ${m.slice(0, 3000)}`,
        );
        const t = await runOn("cache-topic");
        expect(
          t.includes(`Cache restored from key: k-main-${sha}`) &&
            t.includes("hit=[false] got=[from-main]"),
          `the branch restores main's: ${t.slice(0, 3000)}`,
        );
        expect(
          t.includes(`Cache saved with key: k-cache-topic-${sha}`),
          `and saves its own: ${t.slice(0, 3000)}`,
        );
        const caches = (
          await ok<Caches>(
            "GET",
            `${A}/actions/caches?sort=created_at&direction=asc`,
            { auth: bearer(rita) },
          )
        ).actions_caches;
        eq(
          caches.map((c) => [c.ref, c.key]),
          [
            ["refs/heads/main", `k-main-${sha}`],
            ["refs/heads/cache-topic", `k-cache-topic-${sha}`],
          ],
          "one entry per scope",
        );
      },
    );

    await check(
      "ci: end to end with the real runner: a failing step's ::error is an annotation on its check run, masked, through the API and on the PR's Files tab at its line",
      async () => {
        const A = `/api/v3/repos/acceptance/${E}`;
        const w = join(tmp, "e2e-ann");
        await git(tmp, "clone", "-q", remote(E, alice), w);
        await git(w, "switch", "-q", "-c", "annotate");
        mkdirSync(join(w, ".github/workflows"), { recursive: true });
        mkdirSync(join(w, "src"), { recursive: true });
        writeFileSync(join(w, "src/calc.txt"), "one\ntwo\nthree\nfour\nfive\n");
        writeFileSync(
          join(w, ".github/workflows/annotate.yml"),
          [
            "name: Annotate",
            "on: [pull_request]",
            "jobs:",
            "  lint:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - uses: actions/checkout@v4",
            "      - run: |",
            '          echo "::warning title=heads up::no file"',
            '          echo "::error file=$GITHUB_WORKSPACE/src/calc.txt,line=3,col=1,endColumn=5,title=lint::line three <b>is wrong</b> ${{ secrets.E2E_TOKEN }}"',
            "          exit 1",
            "",
          ].join("\n"),
        );
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "annotate");
        await git(w, "push", "-q", remote(E, alice), "annotate");
        const sha = await git(w, "rev-parse", "HEAD");
        const pr = await ok<Pull>("POST", `${A}/pulls`, {
          auth: bearer(alice),
          body: { title: "Annotated", head: "annotate", base: "main" },
        });
        let run;
        for (
          const t0 = Date.now();
          Date.now() - t0 < 180_000;
          await new Promise((r) => setTimeout(r, 500))
        ) {
          run = (
            await ok<Runs>(
              "GET",
              `${A}/actions/runs?event=pull_request&head_sha=${sha}`,
              { auth: bearer(rita) },
            )
          ).workflow_runs.find((r) => r.name === "Annotate");
          if (run?.status === "completed") break;
        }
        expect(
          run?.status === "completed" && run.conclusion === "failure",
          `run: ${JSON.stringify(run)}`,
        );
        const check = must(
          (
            await ok<CheckRuns>(
              "GET",
              `${A}/commits/${sha}/check-runs?check_name=lint`,
              { auth: bearer(rita) },
            )
          ).check_runs[0],
          "the lint check run",
        );
        eq(
          check.output.annotations_count,
          2,
          "two annotations on the job's check run",
        );
        const anns = await ok<FileAnnotation[]>(
          "GET",
          `${A}/check-runs/${check.id}/annotations`,
          { auth: bearer(rita) },
        );
        const err = anns.find((a) => a.annotation_level === "failure");
        eq(
          [
            err?.path,
            err?.start_line,
            err?.end_line,
            err?.start_column,
            err?.end_column,
            err?.title,
          ],
          ["src/calc.txt", 3, 3, 1, 5, "lint"],
          `the ::error: ${JSON.stringify(anns)}`,
        );
        eq(
          err!.message,
          "line three <b>is wrong</b> ***",
          "masked like the log",
        );
        expect(
          !JSON.stringify(anns).includes("e2e-token-value-never-in-logs"),
          "no secret in annotations",
        );
        eq(
          anns.find((a) => a.annotation_level === "warning")?.path,
          ".github",
          "no file: .github",
        );
        // The Files tab, as a signed-in reader: under new line 3 of src/calc.txt, escaped.
        const hu = await ok<NewUser>("POST", "/api/users", {
          body: { login: `ci-ann-${stamp}` },
        });
        const inv = (
          await ok<Invitation>("PUT", `/api/repos/${E}/grants/${hu.name}`, {
            body: { role: "read" },
          })
        ).invitation;
        await ok("PATCH", `/api/v3/user/repository_invitations/${inv.id}`, {
          auth: `Bearer ${hu.token}`,
        });
        const { session } = await ok<{ session: string }>(
          "POST",
          "/api/session",
          { auth: null, body: { name: hu.name, token: hu.token } },
        );
        const page = `/acceptance/${E}/pull/${pr.number}/files`;
        const r = await call("GET", page, {
          auth: null,
          headers: { cookie: `githost_session=${session}` },
        });
        eq(r.status, 200, page);
        // The heading's text, not its markup: the header sets the directory and the name apart.
        const f = [
          ...r.text.matchAll(/id="f(\d+)-h"[^>]*>([\s\S]*?)<\/h3>/g),
        ].find((m) => m[2]?.replace(/<[^>]+>/g, "") === "src/calc.txt");
        expect(f !== undefined, `no src/calc.txt on the Files tab`);
        const row = r.text.indexOf(`id="f${f[1]}-RIGHT3"`);
        const next = r.text.indexOf(`id="f${f[1]}-RIGHT4"`);
        const msg = r.text.indexOf(
          "line three &lt;b&gt;is wrong&lt;/b&gt; ***",
        );
        expect(
          row > 0 && msg > row && msg < next,
          `the annotation under line 3 (row ${row}, message ${msg}, next ${next})`,
        );
        expect(
          !r.text.includes("e2e-token-value-never-in-logs"),
          "no secret on the page",
        );
      },
    );
  } finally {
    runner.forward = null;
    runner.down = false;
    real.kill("SIGTERM");
    proxy.close();
  }
}
