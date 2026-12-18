// CI's API checks (docs/api/ci.md, "Actions, checks and statuses"), run from run.ts. The fake
// runner (fake-runner.ts) takes each job the system's JobDomain sends it; these checks then play the
// runner's side of the system's protocol: each job's calls home at /api/runner/ci/jobs/<repoId>/<jobId>/…
// on the report claims the job carries (fake-runner.ts reportCall), and its GITHUB_TOKEN where a job
// would use it. realRunnerChecks hands some repositories' jobs to the real runner (crates/runner).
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

import { reportCall } from "./fake-runner.ts";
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
  subject: { type: string; title: string; url?: string | null };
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
/** A job the fake runner was sent (apps/repo/src/repo/jobs-port.ts, the fields these checks read). */
interface SentJob extends Record<string, unknown> {
  repoId: string;
  jobId: number;
  /** `owner/name`. */
  repo: string;
  sha: string;
  branch: string | null;
  workflow: { path: string; source: string };
  /** Its id in the workflow file (`key` is its own: a matrix combination's, or empty). */
  job: string;
  key: string;
  name: string;
  needs: Record<string, unknown>;
  github: Record<string, unknown> & {
    event_name?: string;
    ref?: string;
    actor?: string;
    run_id?: string | number;
    run_attempt?: string | number;
  };
  inputs: unknown;
  vars: Record<string, string>;
  secrets: Record<string, string>;
  allSecrets: boolean;
  /** Its GITHUB_TOKEN: the job's own claims, for git and the API. */
  githubToken: string;
  /** The job's report claims: its only credential at /api/runner/ci/jobs/:repoId/:jobId. */
  reportToken: string;
}
/** A job report's answer (apps/repo/src/ci/ci.ts CiJobAnswer): whether to stop. */
interface Reported {
  cancel: boolean;
}
/** An artifact upload started at the job's door. */
interface Upload {
  artifactId: number;
  uploadId: string;
  partSize: number;
  url: string;
  expiresAt: string;
}
/** A cache entry reserved at the job's door. */
interface CacheReservation {
  cacheId: number;
  scope: string;
  uploadId: string;
  partSize: number;
}
interface CacheHit {
  id: number;
  key: string;
  scope: string;
  size: number;
  exact: boolean;
}
/** A page of the events feed (GET /api/events). */
interface Feed {
  events: { type: string }[];
  cursor: string;
}
/** What a job token says (apps/repo repo/mint.ts mintJobClaims). */
interface JobClaims {
  sub: {
    kind: string;
    repoId: number;
    run: number;
    job: number;
    attempt: number;
    perms: Record<string, string>;
  };
  exp: number;
}
interface Merge {
  message?: string;
  merged?: boolean;
}

// crypto_box_seal, as `gh secret set` does it, from repo's own dependencies (the Worker that opens it).
const fromRepo = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../apps/repo/package.json",
);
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
const nacl = createRequire(fromRepo)("tweetnacl") as Nacl;
async function seal(text: string, keyB64: string) {
  const { blake2b } = (await import(
    pathToFileURL(
      join(dirname(fromRepo), "node_modules/@noble/hashes/blake2.js"),
    ).href
  )) as Blake2;
  const pk = Buffer.from(keyB64, "base64");
  const e = nacl.box.keyPair();
  const nonce = blake2b(Buffer.concat([e.publicKey, pk]), { dkLen: 24 });
  const box = nacl.box(new TextEncoder().encode(text), nonce, pk, e.secretKey);
  return Buffer.concat([e.publicKey, box]).toString("base64");
}

const SECRET_VALUE = "s3cr3t-value-that-must-never-come-back";
const SEALED_VALUE = "sealed-s3cr3t-also-never-comes-back";

// ci.yml as R's main has it: dispatched only, so a push makes no run. build names the secrets it
// uses (a job is given those and no others); test waits for build.
const CI_YML = [
  "name: CI",
  "on:",
  "  workflow_dispatch:",
  "    inputs:",
  "      level: {required: false}",
  "jobs:",
  "  build:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: echo ${{ secrets.DEPLOY_TOKEN }} ${{ secrets.SEALED }}",
  "  test:",
  "    needs: build",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: echo test",
  "",
].join("\n");
// The same workflow on a pull request (a pull request's run is its head's workflow).
const PR_YML = CI_YML.replace(
  "on:\n  workflow_dispatch:\n    inputs:\n      level: {required: false}",
  "on: [pull_request]",
).replace(/\n  test:[\s\S]*$/, "\n");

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
  } = t;
  const expect: Helpers["expect"] = t.expect; // an assertion function must be called through an annotated name
  // The same array as the runner's, its entries named by the fields these checks read.
  const sent = runner.dispatches as SentJob[];
  const R = `ci${stamp}`;
  const alice = await mk("ci-alice"); // writer
  const rita = await mk("ci-rita"); // reader
  const olga = await mk("ci-olga"); // outsider
  const dlg = await mk("ci-dlg"); // writer, who approves the fork's run
  const adm = await mk("ci-adm"); // admin, for what only an admin sets (the cache policy)
  // Every repository here is acceptance's, which pays for their jobs: 20 run at once by default
  // (repo tenant places-ops.ts), and a 256-job run and its re-run below would keep the rest of this
  // part waiting. The operator's own form gives acceptance more.
  await ok("PUT", "/api/v3/admin/accounts/acceptance/places", {
    body: { jobs: 1000 },
  });
  await t.mkRepo(R, {
    admins: [adm.name],
    writers: [alice.name, dlg.name],
    readers: [rita.name],
  });
  const work = join(tmp, "ci");
  await git(tmp, "init", "-q", "-b", "main", work);
  mkdirSync(join(work, ".github/workflows"), { recursive: true });
  // Dispatched only, so a push makes no run and the counts below are this part's own. build names
  // its secrets, which is how a job is given them; test waits for build.
  writeFileSync(join(work, ".github/workflows/ci.yml"), CI_YML);
  // A matrix as large as a run may be (256 jobs), for the worst cases below.
  writeFileSync(
    join(work, ".github/workflows/big.yml"),
    [
      "name: Big",
      "on: [workflow_dispatch]",
      "jobs:",
      "  matrix:",
      "    runs-on: ubuntu-latest",
      "    strategy:",
      "      matrix:",
      `        i: [${Array.from({ length: 256 }, (_, i) => i).join(", ")}]`,
      "    steps:",
      "      - run: echo ${{ matrix.i }}",
      "",
    ].join("\n"),
  );
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "ci");
  await git(work, "push", "-q", remote(R, alice), "main");
  const c1 = await git(work, "rev-parse", "HEAD");

  const V3 = `/api/v3/repos/acceptance/${R}`;
  const seen: string[] = []; // every API response body, to prove no secret value ever comes back
  /** The API of the repository at `base`, as `who` (anonymous when none); `status` is asserted. */
  const apiAt =
    (base: string) =>
    async <T = unknown>(
      method: string,
      path: string,
      who?: Principal,
      body?: unknown,
      status?: number,
    ): Promise<Resp<T>> => {
      const r = await call<T>(method, base + path, {
        auth: who !== undefined ? bearer(who) : "",
        body,
      });
      seen.push(r.text);
      if (status !== undefined)
        expect(
          r.status === status,
          `${method} ${path} → ${r.status} ${r.text}, want ${status}`,
        );
      return r;
    };
  const api = apiAt(V3);
  /** The first job the fake runner was sent that `f` picks, once it's there. */
  const jobWhere = async (
    f: (j: SentJob) => boolean,
    what: string,
    ms = 60_000,
  ) =>
    must(
      (await t.until(
        async () => sent.find(f) ?? null,
        (j) => j !== null,
        what,
        ms,
      )) ?? undefined,
      what,
    );
  const runOf = (j: SentJob) => Number(j.github.run_id);
  /** The pull request a job runs for (its github.event's), if any. */
  const prOf = (j: SentJob) =>
    (j.github["event"] as { pull_request?: { number?: number } } | undefined)
      ?.pull_request?.number;
  const attemptOf = (j: SentJob) => Number(j.github.run_attempt);
  /** A job's report of itself on its claims: the answer, {cancel}, at the status wanted. */
  const report = async (j: SentJob, body: unknown, status = 200) => {
    const r = await reportCall(BASE, j, "POST", "", body);
    expect(
      r.status === status,
      `report ${JSON.stringify(body).slice(0, 120)} → ${r.status} ${r.text}, want ${status}`,
    );
    return r.json as Reported;
  };
  /** One of a job's other calls home (log, artifacts, caches, summary), its status asserted when given. */
  const home = async <T = unknown>(
    j: SentJob,
    method: string,
    sub: string,
    body?: unknown,
    status?: number,
    headers?: Record<string, string>,
  ) => {
    const r = await reportCall(BASE, j, method, sub, body, headers);
    if (status !== undefined)
      expect(
        r.status === status,
        `${method} …${sub} → ${r.status} ${r.text}, want ${status}`,
      );
    return r.json as T;
  };
  const run2 = async (j: SentJob) => {
    await report(j, { status: "in_progress", steps: [] });
    await report(j, { status: "completed", conclusion: "success", steps: [] });
  };

  await check("ci: reads need a grant; writes need write access", async () => {
    eq(
      // A private repository is not found for anyone who can't read it, as on GitHub.
      (await call("GET", `${V3}/actions/runs`, { auth: "" })).status,
      404,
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
    const sealed = async (value: string) => ({
      encrypted_value: await seal(value, pk.key),
      key_id: pk.key_id,
    });
    await api(
      "PUT",
      "/actions/secrets/deploy_token",
      alice,
      await sealed(SECRET_VALUE),
      201,
    );
    await api(
      "PUT",
      "/actions/secrets/DEPLOY_TOKEN",
      alice,
      await sealed(SECRET_VALUE),
      204,
    );
    await api(
      "PUT",
      "/actions/secrets/GITHUB_X",
      alice,
      await sealed("x"),
      422,
    );
    // A value in clear is refused, as GitHub refuses it.
    await api("PUT", "/actions/secrets/CLEAR", alice, { value: "x" }, 422);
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
      await sealed(SEALED_VALUE),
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
    await api("PUT", "/actions/secrets/GONE", alice, await sealed("x"), 201);
    await api("DELETE", "/actions/secrets/GONE", alice, undefined, 204);
    await api("DELETE", "/actions/secrets/GONE", alice, undefined, 404);
  });

  await check(
    "ci: variables: writers set them, readers read them, values unmasked; a dispatch carries them as of when it's made",
    async () => {
      // A repository of its own, whose pushes run a workflow: its runs leave R's counts alone.
      const RV = `${R}-vars`;
      await t.mkRepo(RV, { writers: [alice.name], readers: [rita.name] });
      const api = apiAt(`/api/v3/repos/acceptance/${RV}`);
      const vw = join(tmp, "ci-vars");
      await git(tmp, "init", "-q", "-b", "main", vw);
      mkdirSync(join(vw, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(vw, ".github/workflows/v.yml"),
        "name: V\non: [push]\njobs:\n  v:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ${{ vars.GREETING }}\n",
      );
      await git(vw, "add", ".");
      await git(vw, "commit", "-qm", "v");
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
      // A job carries the variables as of when it's sent (the runner's vars context): a push to a
      // branch runs v.yml, and its job is what the runner is sent.
      const pushed = async (branch: string) => {
        await git(
          vw,
          "push",
          "-q",
          remote(RV, alice),
          `HEAD:refs/heads/${branch}`,
        );
        return jobWhere(
          (j) =>
            j.repo === `acceptance/${RV}` &&
            j.github.ref === `refs/heads/${branch}`,
          `the job of the push to ${branch}`,
          30_000,
        );
      };
      eq(
        (await pushed("vars-1")).vars,
        { GREETING: "hello", OS: "macos" },
        "the job's vars",
      );
      await api("DELETE", "/actions/variables/OS", rita, undefined, 403);
      await api("DELETE", "/actions/variables/OS", alice, undefined, 204);
      await api("DELETE", "/actions/variables/OS", alice, undefined, 404);
      await api("DELETE", "/actions/variables/GREETING", alice, undefined, 204);
      eq(
        Object.keys((await pushed("vars-2")).vars),
        [],
        "none left: none sent",
      );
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

  // The dispatched run's first job (build), once the runner has it.
  let b1: SentJob | undefined;
  const build1 = () => must(b1, "the first run's build job (an earlier check)");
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
      // The system plans the run itself (the old runner registered it): the runner is sent each
      // job as it's ready, build first, with the secrets it names.
      const j = await jobWhere(
        (x) =>
          x.repo === `acceptance/${R}` &&
          x.github.event_name === "workflow_dispatch" &&
          x.job === "build",
        "the dispatched run's build job",
      );
      b1 = j;
      eq(
        [
          j.repo,
          j.github.event_name,
          j.sha,
          j.github.ref,
          j.github.actor,
          j.workflow.path,
          j.inputs,
        ],
        [
          `acceptance/${R}`,
          "workflow_dispatch",
          c1,
          "refs/heads/main",
          alice.name,
          ".github/workflows/ci.yml",
          { level: "2" },
        ],
        "the job",
      );
      eq(
        [runOf(j) > 0, attemptOf(j), j.secrets],
        [true, 1, { DEPLOY_TOKEN: SECRET_VALUE, SEALED: SEALED_VALUE }],
        "its run, attempt and secrets",
      );
      expect(
        typeof j.reportToken === "string" && j.reportToken.length > 16,
        "the job carries its report claims",
      );
      eq(
        (
          await reportCall(BASE, { ...j, reportToken: "wrong" }, "POST", "", {
            status: "in_progress",
            steps: [],
          })
        ).status,
        401,
        "a wrong credential",
      );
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
          runOf(j),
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
      // test waits for build: listed, not sent.
      eq(
        (
          await api<Jobs>(
            "GET",
            `/actions/runs/${run.id}/jobs`,
            rita,
            undefined,
            200,
          )
        ).json.jobs
          .map((x) => [x.name, x.status])
          .sort(defaultOrder),
        [
          ["build", "queued"],
          ["test", "queued"],
        ],
        "both jobs listed",
      );
      eq(
        sent.filter((x) => x.repo === `acceptance/${R}` && x.job === "test")
          .length,
        0,
        "test isn't sent before build is done",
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
      eq(String(repo.id), j.repoId, "the job names its repository by id");
      eq(same(run.repository), same(repo), "run's repository");
      // So do the check suite and the combined status.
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
      const wf = await api<Workflows>(
        "GET",
        "/actions/workflows",
        rita,
        undefined,
        200,
      );
      eq(
        wf.json.workflows.map((w) => [w.name, w.path, w.state]),
        [
          ["Big", ".github/workflows/big.yml", "active"],
          ["CI", ".github/workflows/ci.yml", "active"],
        ],
        "workflows (the default branch's files)",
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
            `/actions/workflows/${
              must(
                wf.json.workflows.find((w) => w.name === "CI"),
                "CI",
              ).id
            }`,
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

  await check(
    "ci: the runner's dispatch token reaches only its own dispatch of its own repository",
    async () => {
      // The runner holds no secret of githost's (RUNNER_SECRET opens only its own door): each job
      // carries its report claims, and they open that job's calls home and nothing else.
      // In a repository of its own, whose pushes run, so R's counts hold.
      const S = `${R}-scope`;
      await t.mkRepo(S, { writers: [alice.name], readers: [rita.name] });
      const sw = join(tmp, "ci-scope");
      await git(tmp, "init", "-q", "-b", "main", sw);
      mkdirSync(join(sw, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(sw, ".github/workflows/s.yml"),
        "name: S\non: [push]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n",
      );
      await git(sw, "add", ".");
      await git(sw, "commit", "-qm", "s");
      const pushedTo = async (branch: string) => {
        await git(
          sw,
          "push",
          "-q",
          remote(S, alice),
          `HEAD:refs/heads/${branch}`,
        );
        return jobWhere(
          (x) =>
            x.repo === `acceptance/${S}` &&
            x.github.ref === `refs/heads/${branch}`,
          `the job of the push to ${S} ${branch}`,
          30_000,
        );
      };
      const mine = await pushedTo("main");
      const yours = await pushedTo("side");
      expect(
        mine.reportToken !== yours.reportToken,
        "each job has its own claims",
      );
      // Its own report, and again.
      eq(
        (await report(mine, { status: "in_progress", steps: [] })).cancel,
        false,
        "its own job reports",
      );
      eq(
        (await report(mine, { status: "in_progress", steps: [] })).cancel,
        false,
        "again",
      );
      const as = (j: SentJob, tok: string) => ({ ...j, reportToken: tok });
      const refused = (s: number) => s === 401 || s === 403 || s === 404;
      const st = async (
        j: SentJob,
        method: string,
        sub: string,
        body?: unknown,
      ) => (await reportCall(BASE, j, method, sub, body)).status;
      // Another job of the same repository, with these claims.
      const other = as(yours, mine.reportToken);
      eq(
        await st(other, "POST", "", { status: "in_progress", steps: [] }),
        403,
        "another job's report",
      );
      eq(
        await st(other, "POST", "/caches/lookup", {
          keys: ["k"],
          version: "v",
        }),
        403,
        "another job's caches",
      );
      eq(
        await st(mine, "GET", `/runs/${runOf(yours)}/artifacts`),
        403,
        "another run's artifacts",
      );
      eq(
        await st(mine, "GET", `/runs/${runOf(mine)}/artifacts`),
        200,
        "its own run's artifacts",
      );
      // Another repository's (R's) job by id, with these claims.
      const rs = await st(
        { ...build1(), reportToken: mine.reportToken },
        "POST",
        "",
        { status: "in_progress", steps: [] },
      );
      expect(refused(rs), `another repository's job: ${rs}`);
      // A forged or altered credential, or the runner's own door's secret: nothing.
      const tok = mine.reportToken;
      const flipped =
        tok.slice(0, -2) + (tok.at(-2) === "A" ? "B" : "A") + tok.at(-1);
      eq(
        await st(as(mine, flipped), "GET", `/runs/${runOf(mine)}/artifacts`),
        401,
        "an altered credential",
      );
      eq(
        await st(
          as(mine, runner.secret),
          "GET",
          `/runs/${runOf(mine)}/artifacts`,
        ),
        401,
        "the runner's own door's secret opens nothing here",
      );
      // Its checkout credential (its GITHUB_TOKEN) reads its own repository's git, not another's.
      const lsAs = (repo: string) =>
        sh("git", [
          "-c",
          `http.extraHeader=Authorization: Bearer ${mine.githubToken}`,
          "ls-remote",
          `${BASE}/acceptance/${repo}.git`,
        ]);
      const own = await lsAs(S);
      expect(own.code === 0, `its own repository's git: ${own.stderr}`);
      expect((await lsAs(R)).code !== 0, "another repository's git");
      // The claims are only in the job the runner got: never in the API's run shapes.
      const runs = await call(
        "GET",
        `/api/v3/repos/acceptance/${S}/actions/runs`,
        { auth: bearer(rita) },
      );
      eq(runs.status, 200, "runs listed");
      expect(
        !runs.text.includes(tok.slice(4, 40)) &&
          !runs.text.includes(mine.githubToken.slice(4, 40)),
        "no credential in /actions/runs",
      );
      // Last: nothing past the job's calls, not the administrator's routes. The system answers a
      // job's seal there 422 "credential: the raw token", not 401: auth refuses any credential over
      // 256 characters as a malformed body (apps/auth/src/credential/credential-ops.ts:228-239),
      // and api passes that 422 on (apps/api/src/caller/caller-ops.ts:127-135 maps only 401/429).
      const admin = await call(
        "PUT",
        `/api/admin/repos/${encodeURIComponent(`acceptance/${S}`)}/grants/${encodeURIComponent(rita.name)}`,
        { auth: `Bearer ${tok}`, body: { role: "admin" } },
      );
      expect(
        refused(admin.status),
        `the administrator's routes: ${admin.status} ${admin.text.slice(0, 200)}`,
      );
    },
  );

  const at = () => Date.now();
  await check(
    "ci: job updates move the run; live log parts read back while it runs",
    async () => {
      const j = build1();
      const b = j.jobId;
      eq(
        (
          await report(j, {
            status: "in_progress",
            startedAt: at(),
            steps: [
              {
                number: 1,
                name: "echo",
                status: "in_progress",
                startedAt: at(),
              },
            ],
          })
        ).cancel,
        false,
        "update reply",
      );
      eq(
        (
          await api<WorkflowRun>(
            "GET",
            `/actions/runs/${runOf(j)}`,
            rita,
            undefined,
            200,
          )
        ).json.status,
        "in_progress",
        "run in progress",
      );
      await home(j, "POST", "/log/parts/0", "line one\n", 204);
      await home(j, "POST", "/log/parts/1", "line two\n", 204);
      await home(j, "POST", "/log/parts/2", "x".repeat((1 << 20) + 1), 413);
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
        ["build", "in_progress", runOf(j), 1, "echo", "in_progress", "CI"],
        "job",
      );
      const test = must(
        (
          await api<Jobs>(
            "GET",
            `/actions/runs/${runOf(j)}/jobs`,
            rita,
            undefined,
            200,
          )
        ).json.jobs.find((x) => x.name === "test"),
        "the test job",
      );
      // Last, and each one asked whatever the others answer: docs/api/ci.md:40 promises a job's
      // `key` (its id in the workflow) and `needs`, and :42 that /logs serves a running job's log
      // so far, with x-githost-log-complete: false and a Link to the live tail.
      const missed: string[] = [];
      const want = (ok: boolean, what: string) => {
        if (!ok) missed.push(what);
      };
      want(
        JSON.stringify(test.needs) === JSON.stringify(["build"]),
        `test needs build: ${JSON.stringify(test.needs)}`,
      );
      want(
        JSON.stringify([job.key, job.needs]) === JSON.stringify(["build", []]),
        `build's key and needs: ${JSON.stringify([job.key, job.needs])}`,
      );
      const whole = await call("GET", `${V3}/actions/jobs/${b}/logs`, {
        auth: bearer(rita),
      });
      want(
        whole.status === 200 &&
          whole.text === "line one\nline two\n" &&
          whole.headers.get("x-githost-log-complete") === "false" &&
          /logs\/live\?after=2>; rel="next"/.test(
            whole.headers.get("link") ?? "",
          ),
        `live log via /logs: ${whole.status} ${whole.text.slice(0, 120)} complete=${whole.headers.get("x-githost-log-complete")} link=${whole.headers.get("link")}`,
      );
      expect(missed.length === 0, missed.join("; "));
    },
  );

  await check(
    "ci: whole log, completion, conclusions; jobs are check runs",
    async () => {
      const j = build1();
      const b = j.jobId;
      const log = "line one\nline two\ndone\n";
      const stored = await reportCall(BASE, j, "POST", "/log", log);
      expect(
        stored.status >= 200 && stored.status < 300,
        `whole log → ${stored.status} ${stored.text}`,
      );
      await report(j, {
        status: "completed",
        conclusion: "success",
        completedAt: at(),
        steps: [
          {
            number: 1,
            name: "echo",
            status: "completed",
            conclusion: "success",
          },
        ],
      });
      const whole = await call("GET", `${V3}/actions/jobs/${b}/logs`, {
        auth: bearer(rita),
      });
      eq([whole.status, whole.text], [200, log], "stored log");
      eq(
        (
          await api<WorkflowRun>(
            "GET",
            `/actions/runs/${runOf(j)}`,
            rita,
            undefined,
            200,
          )
        ).json.status,
        "in_progress",
        "test still to run",
      );
      // build done: test is sent.
      const tj = await jobWhere(
        (x) =>
          x.repo === `acceptance/${R}` &&
          x.job === "test" &&
          runOf(x) === runOf(j),
        "the test job, once build is done",
      );
      eq(Object.keys(tj.needs), ["build"], "test is sent with build's result");
      await report(tj, { status: "in_progress", steps: [] });
      await report(
        tj,
        { status: "completed", conclusion: "succes", steps: [] },
        400,
      );
      await report(tj, {
        status: "completed",
        conclusion: "failure",
        steps: [],
      });
      const run = (
        await api<WorkflowRun>(
          "GET",
          `/actions/runs/${runOf(j)}`,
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
        [["completed", "failure", runOf(j), 2]],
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
      // Last: the header docs/api/ci.md promises on a stored log.
      eq(
        whole.headers.get("x-githost-log-complete"),
        "true",
        "x-githost-log-complete on the stored log",
      );
    },
  );

  await check("ci: a run's logs as a ZIP (jobs with a whole log)", async () => {
    const res = await fetch(
      `${BASE}${V3}/actions/runs/${runOf(build1())}/logs`,
      {
        headers: { authorization: bearer(rita) },
      },
    );
    expect(
      res.status === 200 &&
        res.headers.get("content-type") === "application/zip",
      `zip ${res.status}`,
    );
    const file = join(tmp, "run-logs.zip");
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    // docs/api/ci.md:38 names each entry `<n>_<job name>.txt`: n is the system's (0-based) index.
    const list = (await sh("unzip", ["-Z1", file])).stdout.trim().split("\n");
    expect(
      list.length === 1 && /^\d+_build\.txt$/.test(list[0] ?? ""),
      `entries (test has no whole log): ${JSON.stringify(list)}`,
    );
    eq(
      (await sh("unzip", ["-p", file, list[0] ?? ""])).stdout,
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
      ["Bot", alice.owner],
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
    // Ours: one commit's rollup, counted over all of its checks, and a page of its contexts
    // (docs/api/ci.md:86: per_page and a Link to the next page; the old gateway's offset is gone).
    const rolled = await api<{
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
    }>("GET", `/commits/${c1}/rollup?per_page=1`, rita, undefined, 200);
    const ru = rolled.json;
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
    expect(
      /rel="next"/.test(rolled.headers.get("link") ?? ""),
      `rollup Link: ${rolled.headers.get("link")}`,
    );
    await api<CommitStates>(
      "GET",
      "/actions/commit-states?sha=abc",
      rita,
      undefined,
      422,
    );
    // Anonymous: the private repository isn't found, as on GitHub (the old gateway said 401).
    await api<CommitStates>(
      "GET",
      `/actions/commit-states?sha=${c1}`,
      undefined,
      undefined,
      404,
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
      alice.owner,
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
      `/check-runs/${build1().jobId}`,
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
    // check_name narrows the list to that name's newest run (docs/api/ci.md:76).
    eq(
      (
        await api<CheckRuns>(
          "GET",
          `/commits/${c1}/check-runs?check_name=review-bot`,
          rita,
          undefined,
          200,
        )
      ).json.check_runs.map((x) => x.id),
      [c.id],
      "by name",
    );
    // Last, so what's above is checked whatever it answers: ours, sort=state (docs/contributing/ui.md:799;
    // gap #10).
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
    // An unknown sort is refused, which the system answers only once it keeps sort at all (#10).
    await api(
      "GET",
      `/commits/${c1}/check-runs?sort=newest`,
      rita,
      undefined,
      422,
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
          `/commits/${c1}/check-annotations`,
          rita,
          undefined,
          200,
        )
      ).json;
      // Not paged (docs/api/ci.md: one answer holds at most 500), so all 102, sorted.
      eq(
        [
          all.total_count,
          all.dropped,
          all.annotations.length,
          all.annotations.slice(0, 3).map((a) => `${a.path}:${a.start_line}`),
        ],
        [102, 0, 102, ["a.txt:9", "b.txt:2", "c.txt:1"]],
        "by path and line",
      );
      eq(all.annotations[0]?.check_run.name, "annotator", "with its check run");
      // `path` narrows the answer; total_count stays every annotation on any path (docs/api/ci.md:75).
      const onePath = (
        await api<CommitAnnotations>(
          "GET",
          `/commits/${c1}/check-annotations?path=b.txt`,
          rita,
          undefined,
          200,
        )
      ).json;
      eq(
        [onePath.total_count, onePath.annotations.map((a) => a.path)],
        [102, ["b.txt"]],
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

  // The re-run's attempt: its test job, sent again.
  let t2: SentJob | undefined;
  await check(
    "ci: re-run failed jobs: a new attempt, passing jobs carried over",
    async () => {
      const id = runOf(build1());
      await api(
        "POST",
        `/actions/runs/${id}/rerun-failed-jobs`,
        rita,
        undefined,
        403,
      );
      await api(
        "POST",
        `/actions/runs/${id}/rerun-failed-jobs`,
        alice,
        undefined,
        201,
      );
      // The failed job alone is sent again, in attempt 2, as the run was made.
      const j = await jobWhere(
        (x) =>
          x.repo === `acceptance/${R}` && runOf(x) === id && attemptOf(x) === 2,
        "attempt 2's job",
      );
      t2 = j;
      eq(
        [j.job, j.workflow.path, j.sha, j.github.event_name, j.inputs],
        [
          "test",
          ".github/workflows/ci.yml",
          c1,
          "workflow_dispatch",
          { level: "2" },
        ],
        "re-run job",
      );
      eq(
        sent.filter(
          (x) =>
            x.repo === `acceptance/${R}` &&
            runOf(x) === id &&
            attemptOf(x) === 2,
        ).length,
        1,
        "only the failed job is sent",
      );
      const jobs = (
        await api<Jobs>("GET", `/actions/runs/${id}/jobs`, rita, undefined, 200)
      ).json;
      eq(
        jobs.jobs.map((x) => [x.name, x.status, x.conclusion, x.run_attempt]),
        [
          ["build", "completed", "success", 2],
          ["test", "queued", null, 2],
        ],
        "latest jobs",
      );
      // Every attempt's jobs: GitHub's filter=all isn't served (docs/api/ci.md:39); each attempt is
      // asked for its own, and the two hold the four.
      await api(
        "GET",
        `/actions/runs/${id}/jobs?filter=all`,
        rita,
        undefined,
        422,
      );
      eq(
        (
          await api<Jobs>(
            "GET",
            `/actions/runs/${id}/attempts/2/jobs`,
            rita,
            undefined,
            200,
          )
        ).json.total_count,
        2,
        "attempt 2",
      );
      eq(
        (
          await api<Jobs>(
            "GET",
            `/actions/runs/${id}/attempts/1/jobs`,
            rita,
            undefined,
            200,
          )
        ).json.total_count,
        2,
        "attempt 1",
      );
      // The carried-over job's log is the first attempt's (docs/using/ci.md:674-675: the rest keep
      // their results and logs). Asked here, asserted last.
      const carried = must(
        jobs.jobs.find((x) => x.name === "build"),
        "the carried-over build",
      );
      const carriedLog = (
        await call("GET", `${V3}/actions/jobs/${carried.id}/logs`, {
          auth: bearer(rita),
        })
      ).text;
      const t1 = must(
        sent.find(
          (x) =>
            x.repo === `acceptance/${R}` &&
            runOf(x) === id &&
            attemptOf(x) === 1 &&
            x.job === "test",
        ),
        "attempt 1's test job",
      );
      // The first attempt's test job is over (it failed): its report claims open nothing now. The
      // old gateway answered {cancel: true}; the system refuses a job that isn't running at all
      // (apps/repo/src/ci/ci-http.ts:308-326 runningJob), so the old attempt still can't move the run.
      const old = await reportCall(BASE, t1, "POST", "", {
        status: "in_progress",
        steps: [],
      });
      eq(
        [old.status, old.json],
        [403, { type: "forbidden", message: `job ${t1.jobId} isn't running` }],
        "old attempt refused",
      );
      const run = (
        await api<WorkflowRun>(
          "GET",
          `/actions/runs/${id}`,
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
      eq(carriedLog, "line one\nline two\ndone\n", "carried log");
    },
  );

  // The whole re-run's build job (attempt 3), sent and never reported: a job still running.
  let b3: SentJob | undefined;
  await check(
    "ci: cancel reaches the runner and its next callback",
    async () => {
      const id = runOf(build1());
      const j = must(t2, "attempt 2's test job (the re-run check)");
      // It runs: a job that never reported is ended by the cancel itself, with nothing of it having
      // run (apps/repo/src/ci/ci-cancel-ops.ts:12-36); a running one is told to stop.
      eq(
        (await report(j, { status: "in_progress", steps: [] })).cancel,
        false,
        "running",
      );
      await api("POST", `/actions/runs/${id}/cancel`, alice, undefined, 202);
      // The runner has the job (it took it): JobDomain tells it, at /cancel, by its ids.
      await t.until(
        async () =>
          runner.cancels.some(
            (c) => c.repoId === j.repoId && Number(c.jobId) === j.jobId,
          ),
        (v) => v,
        "the runner's /cancel for the job",
      );
      eq(
        (await report(j, { status: "in_progress", steps: [] })).cancel,
        true,
        "callback says cancel",
      );
      // A live part's answer is 204 on the system (routes.ts): the report's answer says cancel.
      await report(j, {
        status: "completed",
        conclusion: "cancelled",
        steps: [],
      });
      const run = (
        await api<WorkflowRun>(
          "GET",
          `/actions/runs/${id}`,
          rita,
          undefined,
          200,
        )
      ).json;
      eq([run.status, run.conclusion], ["completed", "cancelled"], "cancelled");
      await api("POST", `/actions/runs/${id}/cancel`, alice, undefined, 409);
      await api("POST", `/actions/runs/${id}/rerun`, alice, undefined, 201);
      b3 = await jobWhere(
        (x) =>
          x.repo === `acceptance/${R}` &&
          runOf(x) === id &&
          attemptOf(x) === 3 &&
          x.job === "build",
        "the whole re-run's build",
      );
    },
  );

  await check("ci: runner's read-only git door", async () => {
    // The old runner's own git door is gone: a job checks out with its GITHUB_TOKEN, which reads
    // its repository and (contents: read, the default) can't push.
    const j = must(b3, "a running job (the cancel check's re-run)");
    const h = `http.extraHeader=Authorization: Bearer ${j.githubToken}`;
    const url = `${BASE}/acceptance/${R}.git`;
    const r = await sh("git", ["-c", h, "ls-remote", url]);
    expect(r.code === 0 && r.stdout.includes(c1), `ls-remote: ${r.stderr}`);
    const clone = join(tmp, "ci-clone");
    const c = await sh("git", ["-c", h, "clone", "-q", url, clone]);
    expect(c.code === 0, `clone: ${c.stderr}`);
    const p = await sh(
      "git",
      ["-c", h, "push", url, "main:refs/heads/x"],
      clone,
    );
    expect(p.code !== 0, "push with a read-only job token is refused");
    eq(
      (await fetch(`${url}/info/refs?service=git-upload-pack`)).status,
      401,
      "no credential",
    );
  });

  // The second run (a dispatch): its build job.
  let b4: SentJob | undefined;
  const build4 = () => must(b4, "the second run's build job (the lists check)");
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
      b4 = await jobWhere(
        (x) =>
          x.repo === `acceptance/${R}` &&
          x.job === "build" &&
          runOf(x) !== runOf(build1()),
        "the second run's build",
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
      // The next page is the Link's (the system's are cursors), followed as a client would.
      const next = must(
        /<([^>]+)>; rel="next"/.exec(p1.headers.get("link") ?? "")?.[1],
        `the next link: ${p1.headers.get("link")}`,
      );
      const p2 = await call<Runs>(
        "GET",
        new URL(next).pathname + new URL(next).search,
        { auth: bearer(rita) },
      );
      eq([p2.status, p2.json.workflow_runs[0]?.run_number], [200, 1], "page 2");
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
      // Each filter alone, then together, so a failure names the filter that drops runs.
      const counted = async (q: string) =>
        (await api<Runs>("GET", `/actions/runs?${q}`, rita, undefined, 200))
          .json.total_count;
      const byActor = `actor=${encodeURIComponent(alice.name)}`;
      // Asked here, asserted last, so the events and secrets below are checked whatever these say.
      const filters = [
        await counted("branch=main"),
        await counted("event=workflow_dispatch"),
        await counted(byActor),
        await counted(`${byActor}&branch=main&event=workflow_dispatch`),
      ];
      // The repository's events (the feed; the gateway's /actions/events is gone): CI's are there.
      const types = new Set<string>();
      let cursor = "";
      for (let n = 0; n < 20; n++) {
        const r = await call<Feed>(
          "GET",
          `/api/events?repo=${encodeURIComponent(`acceptance/${R}`)}&limit=100${cursor === "" ? "" : `&after=${encodeURIComponent(cursor)}`}`,
          { auth: bearer(rita) },
        );
        expect(r.status === 200, `events: ${r.status} ${r.text.slice(0, 300)}`);
        seen.push(r.text);
        for (const e of r.json.events) types.add(e.type);
        if (r.json.events.length === 0 || r.json.cursor === cursor) break;
        cursor = r.json.cursor;
      }
      // Runs and statuses: the feed leaves out single jobs and checks on purpose
      // (docs/api/events.md:93-94), and has no suite events (its table, :78-81); those reach
      // webhooks as workflow_job, check_run and check_suite instead.
      for (const k of [
        "runs.requested",
        "runs.in_progress",
        "runs.completed",
        "statuses.created",
      ])
        expect(types.has(k), `event ${k} (have ${[...types].join(", ")})`);
      for (const text of seen)
        expect(
          !text.includes(SECRET_VALUE) && !text.includes(SEALED_VALUE),
          "a response carried a secret value",
        );
      eq(filters, [2, 2, 2, 2], "filters: branch, event, actor, all three");
    },
  );

  await check(
    "ci: artifacts: multipart upload through the runner's door, list, zip, overwrite, delete; job summaries",
    async () => {
      const j = build4();
      const runId = runOf(j);
      const MiB = 1 << 20;
      const bytes = Buffer.alloc(5 * MiB + 1000);
      for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7919) & 0xff;
      const create = (body: unknown, status: number, as = j) =>
        home<Upload>(as, "POST", "/artifacts", body, status);
      const upload = async (
        id: number,
        uploadId: string,
        parts: Buffer<ArrayBuffer>[],
      ) => {
        const out: { partNumber: number; etag: string }[] = [];
        for (const [i, p] of parts.entries())
          out.push(
            await home<{ partNumber: number; etag: string }>(
              j,
              "PUT",
              `/artifacts/${id}/parts/${i + 1}`,
              new Uint8Array(p),
              200,
              { "x-githost-upload-id": uploadId },
            ),
          );
        return out;
      };
      const bad = async (body: unknown) => {
        const r = await reportCall(BASE, j, "POST", "/artifacts", body);
        expect(
          r.status === 400 || r.status === 422,
          `${JSON.stringify(body)} → ${r.status}`,
        );
      };
      await bad({ name: "a/b", size: 10 });
      await bad({ name: "bin", size: 0 });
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
        await home(
          j,
          "POST",
          `/artifacts/${c.artifactId}/complete`,
          { uploadId: c.uploadId, parts },
          200,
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
      await home(
        j,
        "POST",
        `/artifacts/${short.artifactId}/complete`,
        { uploadId: short.uploadId, parts: sp },
        400,
      );
      // An abandoned upload.
      const gone = await create({ name: "gone", size: 10 }, 201);
      await home(
        j,
        "POST",
        `/artifacts/${gone.artifactId}/abort`,
        { uploadId: gone.uploadId },
        204,
      );
      eq(
        (
          await home<{ artifacts: unknown[] }>(
            j,
            "GET",
            `/runs/${runId}/artifacts`,
            undefined,
            200,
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
      const z = await fetch(
        `${BASE}/api/runner/ci/jobs/${j.repoId}/${j.jobId}/artifacts/${c.artifactId}/zip`,
        { headers: { authorization: `Bearer ${j.reportToken}` } },
      );
      expect(
        z.status === 200 && Buffer.from(await z.arrayBuffer()).equals(bytes),
        `runner's download: ${z.status}`,
      );

      // The API.
      const l = (
        await api<Artifacts>(
          "GET",
          `/actions/runs/${runId}/artifacts`,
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
          runId,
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
        `zip ${dl.status} ${dl.headers.get("content-type")} ${dl.headers.get("content-disposition")}`,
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
      await home(
        j,
        "POST",
        `/artifacts/${o.artifactId}/complete`,
        { uploadId: o.uploadId, parts: op },
        200,
      );
      eq(
        (
          await api<Artifacts>(
            "GET",
            `/actions/runs/${runId}/artifacts`,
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
            `/actions/runs/${runId}/artifacts`,
            rita,
            undefined,
            200,
          )
        ).json.total_count,
        0,
        "deleted",
      );

      // Job summaries.
      eq(
        (
          await api<Job>(
            "GET",
            `/actions/jobs/${j.jobId}`,
            rita,
            undefined,
            200,
          )
        ).json.summary_url,
        null,
        "no summary yet",
      );
      await api(
        "GET",
        `/actions/jobs/${j.jobId}/summary`,
        rita,
        undefined,
        404,
      );
      await home(j, "PUT", "/summary", "x".repeat((1 << 20) + 1), 413);
      await home(j, "PUT", "/summary", "## Done\n- ok\n", 201);
      const got = (
        await api<Job>("GET", `/actions/jobs/${j.jobId}`, rita, undefined, 200)
      ).json;
      expect(
        got.summary_url === `${got.url}/summary`,
        `summary_url ${got.summary_url}`,
      );
      const s = await api(
        "GET",
        `/actions/jobs/${j.jobId}/summary`,
        rita,
        undefined,
        200,
      );
      eq(
        [s.text, s.headers.get("content-type")],
        ["## Done\n- ok\n", "text/markdown; charset=utf-8"],
        "summary",
      );
      // A job that's over may not write: the first run's build (completed).
      const late = build1();
      const ls = (await reportCall(BASE, late, "PUT", "/summary", "late"))
        .status;
      const la = (
        await reportCall(BASE, late, "POST", "/artifacts", {
          name: "late",
          size: 4,
        })
      ).status;
      expect(
        ls >= 400 && ls < 500 && la >= 400 && la < 500,
        `a finished job writes nothing: summary ${ls}, artifact ${la}`,
      );
      // Last: the url upload-artifact prints for the artifact, where a person finds it.
      expect(
        c.url.endsWith(
          `/acceptance/${R}/actions/runs/${runId}/artifacts/${c.artifactId}`,
        ),
        `artifact url ${c.url}`,
      );
    },
  );

  await check(
    "ci: a pull request from a fork by someone who can't write waits for a writer's approval; nothing runs until then",
    async () => {
      // rita reads the repository; her fork and her pull request from it are an outside contribution.
      const forkName = `${R}-fork`;
      const made = await call<{ full_name: string }>("POST", `${V3}/forks`, {
        auth: bearer(rita),
        body: { name: forkName },
      });
      eq(made.status, 202, `fork ${made.text}`);
      const fork = made.json.full_name;
      const ownerOf = (full: string) => full.slice(0, full.lastIndexOf("/"));
      const fw = join(tmp, "ci-fork");
      await git(tmp, "clone", "-q", remote(fork, rita), fw);
      await git(fw, "switch", "-q", "-c", "outside");
      // The run of a pull request is its head's workflow: this one runs on pull requests.
      writeFileSync(join(fw, ".github/workflows/ci.yml"), PR_YML);
      writeFileSync(join(fw, "outside.txt"), "from a fork\n");
      await git(fw, "add", ".");
      await git(fw, "commit", "-qm", "outside change");
      await git(fw, "push", "-q", remote(fork, rita), "outside");
      const head = await git(fw, "rev-parse", "HEAD");
      const pr = await call<Pull>("POST", `${V3}/pulls`, {
        auth: bearer(rita),
        body: {
          title: "From outside",
          head: `${ownerOf(fork)}:outside`,
          base: "main",
          head_repo: fork,
        },
      });
      eq(pr.status, 201, `open ${pr.text}`);
      const runsAt = async (sha: string) =>
        (
          await api<Runs>(
            "GET",
            `/actions/runs?event=pull_request&head_sha=${sha}`,
            rita,
            undefined,
            200,
          )
        ).json.workflow_runs;
      const held = must(
        (
          await t.until(
            () => runsAt(head),
            (rs) => rs.some((r) => r.status === "completed"),
            "the fork's run, held",
            30_000,
          )
        )[0],
        "the held run",
      );
      eq(
        [held.status, held.conclusion, held.event, held.approved_by],
        ["completed", "action_required", "pull_request", null],
        "the run waits",
      );
      const forRun = (id: number) =>
        sent.filter((x) => x.repo === `acceptance/${R}` && runOf(x) === id);
      eq(forRun(held.id).length, 0, "nothing is sent while it waits");
      // On the pull request's head: one check saying so, beside githost's own overlaps check, which
      // comes a moment after a pull request opens.
      const checks = (
        await api<CheckRuns>(
          "GET",
          `/commits/${head}/check-runs`,
          rita,
          undefined,
          200,
        )
      ).json.check_runs.filter((c) => c.name !== "overlaps");
      eq(
        checks.map((c) => [c.name, c.status, c.conclusion]),
        [["Approval required", "completed", "action_required"]],
        "the PR's check",
      );
      const approvalCheck = must(checks[0], "the PR's check");
      expect(
        /can't write to this repository/.test(
          approvalCheck.output.summary ?? "",
        ),
        `why: ${approvalCheck.output.summary}`,
      );
      // A re-run doesn't get around approval (409: the run waits for approval; approve it to start it).
      await api(
        "POST",
        `/actions/runs/${held.id}/rerun`,
        alice,
        undefined,
        409,
      );
      // The approval is a run_approval decision, asked of the repository's owner when that's a user
      // (docs/api/decisions.md:146): here the acceptance account, whose credential the tests don't
      // hold (the acceptance interface's token opens only /acceptance/ routes). So its delegation
      // isn't exercised here (retired from this check; the decision rules are tests/parity A-246,
      // A-247): approving through /decisions is 409, and a writer's approval of the run settles it.
      const decs = (
        await api<Decision[]>(
          "GET",
          `/decisions?kind=run_approval&subject=${held.id}`,
          alice,
          undefined,
          200,
        )
      ).json;
      eq(
        decs.map((x) => [
          x.kind,
          x.state,
          x.asked_by.login,
          x.subject.id,
          x.holder.login,
        ]),
        [["run_approval", "open", rita.name, held.id, "acceptance"]],
        "a run_approval decision, asked of the owner",
      );
      const dec = must(decs[0], "the run_approval decision");
      const delegate = dlg;
      await api(
        "POST",
        `/decisions/${dec.id}`,
        alice,
        { action: "approve" },
        409,
      ); // the run's own endpoint approves
      // Only a writer approves: the author (a reader) and an outsider are refused, and nothing is sent.
      await api(
        "POST",
        `/actions/runs/${held.id}/approve`,
        rita,
        undefined,
        403,
      );
      await api(
        "POST",
        `/actions/runs/${held.id}/approve`,
        olga,
        undefined,
        404,
      );
      eq(forRun(held.id).length, 0, "nothing sent before approval");
      await api(
        "POST",
        `/actions/runs/${held.id}/approve`,
        delegate,
        undefined,
        201,
      );
      // Approving twice is refused: 409, the run is already approved (apps/repo/src/ci/
      // ci-control-ops.ts:329; docs/api/ci.md:34 still says 403, as the old gateway did).
      await api(
        "POST",
        `/actions/runs/${held.id}/approve`,
        delegate,
        undefined,
        409,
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
        [settled.state, settled.decided_by?.login],
        ["approved", delegate.name],
        "the decision settled by the writer's approval",
      );
      // The runner runs it, without secrets (a fork).
      const j = await jobWhere(
        (x) => x.repo === `acceptance/${R}` && runOf(x) === held.id,
        "approval sent the run's job",
      );
      // As its next attempt (docs/api/ci.md:34), without secrets.
      eq(
        [attemptOf(j), j.job, j.secrets],
        [2, "build", {}],
        "runs after approval",
      );
      const approved = (
        await api<WorkflowRun>(
          "GET",
          `/actions/runs/${held.id}`,
          rita,
          undefined,
          200,
        )
      ).json;
      eq(
        [approved.approved_by?.login, approved.status !== "completed"],
        [delegate.name, true],
        "approved, on record",
      );
      await run2(j);
      const done = (
        await api<CheckRuns>(
          "GET",
          `/commits/${head}/check-runs`,
          rita,
          undefined,
          200,
        )
      ).json.check_runs;
      // The PR's checks once the approved run passed: its build alone, as the old gateway and
      // GitHub show it. Asserted last: on the system the first attempt's stand-in "Approval required"
      // check (ci-dispatch-ops.ts holdRun) stays the newest of its name on the head (ci_check_latest).
      const doneChecks = done
        .filter((c) => c.name !== "overlaps")
        .map((c) => [c.name, c.conclusion]);
      expect(
        doneChecks.some(([n, c]) => n === "build" && c === "success"),
        `the PR's build after approval: ${JSON.stringify(doneChecks)}`,
      );

      // Decided live, not as of the PR's opening: wanda writes, opens a PR from her fork, and her
      // run goes ahead; she loses write, pushes again, and the new run waits.
      const wanda = await mk("ci-wanda");
      const grant = (role: string) =>
        ok(
          "PUT",
          `/api/admin/repos/${encodeURIComponent(`acceptance/${R}`)}/grants/${encodeURIComponent(wanda.name)}`,
          { body: { role } },
        );
      await grant("write");
      const wmade = await call<{ full_name: string }>("POST", `${V3}/forks`, {
        auth: bearer(wanda),
        body: { name: `${R}-wfork` },
      });
      eq(wmade.status, 202, `wanda's fork ${wmade.text}`);
      const wfork = wmade.json.full_name;
      const ww = join(tmp, "ci-wfork");
      await git(tmp, "clone", "-q", remote(wfork, wanda), ww);
      await git(ww, "switch", "-q", "-c", "w");
      writeFileSync(join(ww, ".github/workflows/ci.yml"), PR_YML);
      writeFileSync(join(ww, "w.txt"), "one\n");
      await git(ww, "add", ".");
      await git(ww, "commit", "-qm", "w one");
      await git(ww, "push", "-q", remote(wfork, wanda), "w");
      const wpr = await call("POST", `${V3}/pulls`, {
        auth: bearer(wanda),
        body: {
          title: "From a writer's fork",
          head: `${ownerOf(wfork)}:w`,
          base: "main",
          head_repo: wfork,
        },
      });
      eq(wpr.status, 201, `wanda's PR ${wpr.text}`);
      const ran = await jobWhere(
        (x) =>
          x.repo === `acceptance/${R}` &&
          prOf(x) === (wpr.json as { number: number }).number,
        "a writer's fork run goes ahead",
      );
      eq(ran.secrets, {}, "still no secrets (a fork)");
      await grant("read");
      writeFileSync(join(ww, "w.txt"), "two\n");
      await git(ww, "commit", "-qam", "w two");
      await git(ww, "push", "-q", remote(wfork, wanda), "w");
      const w2 = await git(ww, "rev-parse", "HEAD");
      const waits = must(
        (
          await t.until(
            () => runsAt(w2),
            (rs) => rs.length > 0 && rs.every((r) => r.status === "completed"),
            "her next run",
            30_000,
          )
        )[0],
        "her next run",
      );
      eq(
        [waits.conclusion, forRun(waits.id).length],
        ["action_required", 0],
        "after losing write, her next run waits",
      );
      eq(doneChecks, [["build", "success"]], "the PR's checks after approval");
    },
  );

  await check(
    "ci: caches: actions/cache through the runner's door: a pull request writes only its own scope and reads its base's; lookup, cap and eviction; the caches API",
    async () => {
      const V = "ab".repeat(32);
      const main = build4(); // a run on main
      const part = (
        j: SentJob,
        r: CacheReservation,
        n: number,
        body: string | Buffer<ArrayBuffer>,
        status = 200,
      ) =>
        home<{ partNumber: number; etag: string }>(
          j,
          "PUT",
          `/caches/${r.cacheId}/parts/${n}`,
          typeof body === "string" ? body : new Uint8Array(body),
          status,
          { "x-githost-upload-id": r.uploadId },
        );
      const save = async (
        j: SentJob,
        key: string,
        bytes: Buffer<ArrayBuffer>,
        status = 201,
      ) => {
        const r = await home<CacheReservation>(
          j,
          "POST",
          "/caches",
          { key, version: V, size: bytes.length },
          status,
        );
        if (status !== 201) return r;
        const p = await part(j, r, 1, bytes);
        const done = await reportCall(
          BASE,
          j,
          "POST",
          `/caches/${r.cacheId}/complete`,
          {
            uploadId: r.uploadId,
            parts: [p],
          },
        );
        expect(
          done.status >= 200 && done.status < 300,
          `complete → ${done.status} ${done.text}`,
        );
        return r;
      };
      const lookup = async (j: SentJob, keys: string[]) =>
        (
          await home<{ hit: CacheHit | null }>(
            j,
            "POST",
            "/caches/lookup",
            { keys, version: V },
            200,
          )
        ).hit;
      const download = async (j: SentJob, id: number, status = 200) => {
        const res = await fetch(
          `${BASE}/api/runner/ci/jobs/${j.repoId}/${j.jobId}/caches/${id}`,
          { headers: { authorization: `Bearer ${j.reportToken}` } },
        );
        expect(
          res.status === status,
          `download ${id}: ${res.status}, want ${status}`,
        );
        return Buffer.from(await res.arrayBuffer()).toString();
      };

      const m = await save(main, "deps-main", Buffer.from("main-bytes"));
      eq(m.scope, "refs/heads/main", "a run on main writes main's scope");
      await save(main, "deps-main", Buffer.from("again"), 409);
      const badKeys = await reportCall(BASE, main, "POST", "/caches/lookup", {
        keys: ["a,b"],
        version: V,
      });
      expect(
        badKeys.status === 400 || badKeys.status === 422,
        `a key with a comma: ${badKeys.status}`,
      );

      // A pull request from a branch of this repository: its run writes refs/pull/<n>/head only.
      await git(work, "checkout", "-q", "-b", "cache-pr");
      writeFileSync(join(work, ".github/workflows/ci.yml"), PR_YML);
      writeFileSync(join(work, "pr.txt"), "pr\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "cache pr");
      await git(work, "push", "-q", remote(R, alice), "cache-pr");
      await git(work, "checkout", "-q", "main");
      const pr = await ok<Pull>("POST", `${V3}/pulls`, {
        auth: bearer(alice),
        body: { title: "Cache scopes", head: "cache-pr", base: "main" },
      });
      const prJob = await jobWhere(
        (x) =>
          x.repo === `acceptance/${R}` &&
          x.github.event_name === "pull_request" &&
          prOf(x) === pr.number,
        "the pull request's job",
      );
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
        (await lookup(main, ["deps-main"]))?.id,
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
      const small = await home<CacheReservation>(
        main,
        "POST",
        "/caches",
        { key: "small", version: V, size: 5 },
        201,
      );
      await part(main, small, 2, "x", 413);
      await part(main, { ...small, uploadId: m.uploadId }, 1, "x", 403);
      await home(
        main,
        "POST",
        `/caches/${small.cacheId}/abort`,
        { uploadId: small.uploadId },
        204,
      );
      const short = await home<CacheReservation>(
        main,
        "POST",
        "/caches",
        { key: "short", version: V, size: 5 },
        201,
      );
      const sp = await part(main, short, 1, "123");
      await home(
        main,
        "POST",
        `/caches/${short.cacheId}/complete`,
        { uploadId: short.uploadId, parts: [sp] },
        400,
      );

      // Who sets the cap: an admin, as on GitHub (actions' settings are the repository's administration).
      await api(
        "PATCH",
        "/actions/cache/usage-policy",
        alice,
        { repo_cache_size_limit_in_gb: 10 },
        403,
      );

      // The caches API: readers list, writers delete, outsiders see nothing. Here now: main's
      // deps-main (10), and the pull request's deps-pr (8) and its own deps-main (6).
      eq(
        (
          await api<Caches>(
            "GET",
            `/actions/caches?ref=refs/pull/${pr.number}/head&key=deps-p`,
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
        `/actions/caches/${poison.cacheId}`,
        rita,
        undefined,
        403,
      );
      await api(
        "DELETE",
        `/actions/caches/${poison.cacheId}`,
        alice,
        undefined,
        204,
      );
      await api(
        "DELETE",
        `/actions/caches/${poison.cacheId}`,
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
        (
          await api<Caches>("GET", "/actions/caches", rita, undefined, 200)
        ).json.actions_caches.map((c) => c.key),
        ["deps-main"],
        "main's is left",
      );
      await download(prJob, p.cacheId, 404);
      await run2(prJob);

      // Last, the cap, per repository: checked at reservation, evicting the least recently used.
      // Under a GB it's ours (docs/api/ci.md: repo_cache_size_limit_in_bytes).
      await api(
        "PATCH",
        "/actions/cache/usage-policy",
        adm,
        { repo_cache_size_limit_in_bytes: 30 },
        204,
      );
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
      await save(main, "e1", Buffer.from("8 bytes!"));
      await save(main, "e2", Buffer.from("6bytes"));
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
      await lookup(main, ["e1"]); // e1 is now the most recently used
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
        ["e1", "big"],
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
          last_accessed_at: bigEntry?.last_accessed_at,
          created_at: bigEntry?.created_at,
          size_in_bytes: 20,
        },
        "GitHub's shape",
      );
      await api(
        "PATCH",
        "/actions/cache/usage-policy",
        adm,
        { repo_cache_size_limit_in_gb: 10 },
        204,
      );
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
        return { r, etag: r.headers.get("etag") };
      };
      // Every list here but the first shows the second run's build job; the first is one page of
      // one run (the newest, which later checks made), for its Link.
      const paths = [
        `/actions/runs?per_page=100`,
        `/actions/runs/${runOf(build4())}/jobs`,
        `/commits/main/check-runs`,
        // By sha: a branch name is refused here on purpose (api routes.ts, listCommitCheckSuites).
        `/commits/${c1}/check-suites`,
        `/commits/main/status`,
        `/commits/main/statuses`,
        `/actions/runs?per_page=1`,
      ];
      // A full answer and the 304 to its ETag, once the lists have settled: CI work from the
      // checks before this one can still land and move the Repo DO's counter between the two GETs.
      // That's a new version, not a wrong 304, so take the pair again; a list that never settles fails.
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
      // Whether the 304 kept the page's Link (docs/api/v3.md:19), asserted last so the ETag checks
      // below still run when it doesn't.
      let linkKept = "";
      for (const path of paths) {
        const { a, b } = await settled(path);
        expect(
          b.etag === a.etag && b.r.text === "",
          `${path}: the 304's etag ${b.etag} (the 200's ${a.etag}), body ${b.r.text.length} bytes`,
        );
        // Only the one-run page has a next page (per_page=100 holds every run).
        if (path.endsWith("per_page=1")) {
          expect(
            /rel="next"/.test(a.r.headers.get("link") ?? ""),
            `the 200 of one run a page has a Link: ${a.r.headers.get("link")}`,
          );
          if (b.r.headers.get("link") !== a.r.headers.get("link"))
            linkKept = `the 304 keeps the Link: ${b.r.headers.get("link")} (the 200's ${a.r.headers.get("link")}; headers ${JSON.stringify([...b.r.headers.keys()])})`;
        }
        // Another caller's tag isn't checked here: a tag is the body's hash, checked against the
        // body that caller would get (docs/api/v3.md, "Conditional requests"), so two readers
        // shown the same list share it, and that confirms nothing either couldn't read.
        first[path] = a.etag;
      }
      // A job update (a report on the job's claims) changes every list that shows the job (the
      // statuses don't: a tag follows its body).
      // A tag is the body's hash, so the update shows: a step starts.
      await report(build4(), {
        status: "in_progress",
        startedAt: at(),
        steps: [
          { number: 1, name: "etag", status: "in_progress", startedAt: at() },
        ],
      });
      for (const path of paths.slice(0, 4)) {
        const c = await get(path, must(first[path], `${path}'s first ETag`));
        expect(
          c.r.status === 200 && c.etag !== first[path],
          `${path}: after a job update → ${c.r.status}, etag ${c.etag}`,
        );
        first[path] = c.etag;
      }
      // A branch that moves changes what "main" names, with no CI write.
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
      expect(linkKept === "", linkKept);
    },
  );

  await check(
    "ci: subrequests at the worst cases: a 256-job run, a 1 MiB live part, 50 artifacts, cancel and re-run of every job, the Actions pages",
    async () => {
      // The worst cases, driven through the routes anyone uses, each answering as it should. What
      // each invocation costs is counted on a counting serve by tests/system/subrequests.ts (every
      // route held to its declared bound); the gateway's per-response header is gone.
      await api(
        "POST",
        "/actions/workflows/big.yml/dispatches",
        alice,
        { ref: "main" },
        204,
      );
      const first = await jobWhere(
        (x) =>
          x.repo === `acceptance/${R}` && x.workflow.path.endsWith("big.yml"),
        "the big run's first job",
      );
      const bigRun = runOf(first);
      const listed = await t.until(
        async () =>
          (
            await api<Jobs>(
              "GET",
              `/actions/runs/${bigRun}/jobs?per_page=100`,
              rita,
              undefined,
              200,
            )
          ).json.total_count,
        (n) => n === 256,
        "256 jobs listed",
      );
      eq(listed, 256, "256 jobs");
      // As many as the system sends at once: each reported in progress as it comes.
      const ofBig = () =>
        sent.filter((x) => x.repo === `acceptance/${R}` && runOf(x) === bigRun);
      await new Promise((r) => setTimeout(r, 3000));
      const running = ofBig();
      for (const j of running)
        await report(j, { status: "in_progress", startedAt: at(), steps: [] });
      // The most annotations one job report may carry (50, as the checks API takes: docs/api/ci.md),
      // at their longest, and the commit's view of them.
      // A job report's annotations are the runner's shape (apps/repo/src/ci/ci-ops.ts annotationOf).
      const ann = Array.from({ length: 50 }, (_, i) => ({
        path: "src/x.rs",
        startLine: i + 1,
        endLine: i + 1,
        level: "failure",
        message: "m".repeat(4096),
      }));
      const j2 = must(running[0], "a running job of the big run");
      await report(j2, { status: "in_progress", steps: [], annotations: ann });
      await report(
        j2,
        { status: "in_progress", steps: [], annotations: [...ann, ann[0]] },
        422,
      );
      await api<Annotation[]>(
        "GET",
        `/check-runs/${j2.jobId}/annotations?per_page=100&page=2`,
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
      await home(
        j2,
        "POST",
        "/log/parts/0",
        `${"x".repeat((1 << 20) - 1)}\n`,
        204,
      );
      await api<LiveLog>(
        "GET",
        `/actions/jobs/${j2.jobId}/logs/live`,
        rita,
        undefined,
        200,
      );
      await api<LiveLog>(
        "GET",
        `/actions/jobs/${j2.jobId}/logs/live?after=0`,
        rita,
        undefined,
        200,
      );
      // A whole log for one job, for the run's logs ZIP below.
      const wholeLog = await reportCall(BASE, j2, "POST", "/log", "whole\n");
      expect(
        wholeLog.status >= 200 && wholeLog.status < 300,
        `whole log → ${wholeLog.status} ${wholeLog.text}`,
      );
      // 50 artifacts on one job, listed per run and per repository.
      for (let i = 0; i < 50; i++) {
        const c = await home<Upload>(
          j2,
          "POST",
          "/artifacts",
          { name: `a${i}`, size: 1 },
          201,
        );
        const p = await home(
          j2,
          "PUT",
          `/artifacts/${c.artifactId}/parts/1`,
          "x",
          200,
          { "x-githost-upload-id": c.uploadId },
        );
        await home(
          j2,
          "POST",
          `/artifacts/${c.artifactId}/complete`,
          { uploadId: c.uploadId, parts: [p] },
          200,
        );
      }
      eq(
        (
          await api<Artifacts>(
            "GET",
            `/actions/runs/${bigRun}/artifacts?per_page=100`,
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
        `/actions/runs/${bigRun}`,
        rita,
        undefined,
        200,
      );
      await api<Jobs>(
        "GET",
        `/actions/runs/${bigRun}/jobs?per_page=100&page=3`,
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
      // The Actions pages over it, as a signed-in human reader (on GitHub against the gateway, the
      // Actions page answered 500 here).
      const hu = await mk("ci-hu", "user");
      await ok(
        "PUT",
        `/api/admin/repos/${encodeURIComponent(`acceptance/${R}`)}/grants/${encodeURIComponent(hu.name)}`,
        { body: { role: "read" } },
      );
      const session = must(hu.session, "the reader's session");
      for (const page of [
        `/acceptance/${R}/actions`,
        `/acceptance/${R}/actions/runs/${bigRun}`,
        `/acceptance/${R}/actions/runs/${bigRun}/job/${j2.jobId}`,
      ]) {
        const r = await call("GET", page, {
          auth: null,
          headers: { cookie: `githost_session=${session}` },
        });
        expect(
          r.status === 200,
          `${page} → ${r.status} ${r.text.slice(0, 300)}`,
        );
      }
      // Cancel cascades to every job; the runner reports those it has; then re-run every job.
      await api(
        "POST",
        `/actions/runs/${bigRun}/cancel`,
        alice,
        undefined,
        202,
      );
      // Those that reported running report their end; one sent later that never reported was ended
      // by the cancel itself (apps/repo/src/ci/ci-cancel-ops.ts), so its report finds it not running.
      const cancelled = {
        status: "completed",
        conclusion: "cancelled",
        completedAt: at(),
        steps: [],
      };
      for (const j of ofBig()) {
        if (running.includes(j)) {
          await report(j, cancelled);
          continue;
        }
        const r = await reportCall(BASE, j, "POST", "", cancelled);
        expect(
          r.status === 200 ||
            (r.status === 403 && /isn't running/.test(r.text)),
          `a job sent after the reports: ${r.status} ${r.text}`,
        );
      }
      eq(
        (
          await t.until(
            async () =>
              (
                await api<WorkflowRun>(
                  "GET",
                  `/actions/runs/${bigRun}`,
                  rita,
                  undefined,
                  200,
                )
              ).json,
            (r) => r.status === "completed",
            "the big run ends",
          )
        ).conclusion,
        "cancelled",
        "cancelled",
      );
      // The run's logs as one ZIP, never a failure: the system builds it whatever the number of
      // jobs, on the first download (202 while it builds; 302 to it, or the ZIP itself: api
      // routes.ts GET …/actions/runs/:run_id/logs). docs/api/ci.md:38 still says 422 past 8 jobs,
      // the old gateway's bound. One job here has a whole log, so there is a ZIP to make.
      const zip = await call("GET", `${V3}/actions/runs/${bigRun}/logs`, {
        auth: bearer(rita),
      });
      // A 302 is followed here, to the ZIP.
      expect(
        [200, 202].includes(zip.status),
        `the big run's logs ZIP: ${zip.status} ${zip.text.slice(0, 200)}`,
      );
      await api("POST", `/actions/runs/${bigRun}/rerun`, alice, undefined, 201);
      await t.until(
        async () => ofBig().filter((x) => attemptOf(x) === 2).length,
        (n) => n > 0,
        "the re-run's jobs are sent",
      );
      // Leave no job of it running for the checks after this one.
      await api(
        "POST",
        `/actions/runs/${bigRun}/cancel`,
        alice,
        undefined,
        202,
      );
      for (const j of ofBig().filter((x) => attemptOf(x) === 2))
        await reportCall(BASE, j, "POST", "", {
          status: "completed",
          conclusion: "cancelled",
          steps: [],
        });
    },
  );

  await check(
    "ci: concurrency groups: one running, one pending, newer pending replaces older, cancel-in-progress, job groups, deadlock",
    async () => {
      // The system keeps concurrency itself, from the workflow file (the old runner asked a route):
      // a run or job waiting for its group is never sent; one cancelled in progress is told.
      const C = `cc${stamp}`;
      await t.mkRepo(C, { writers: [alice.name], readers: [rita.name] });
      const VC = `/api/v3/repos/acceptance/${C}`;
      const cw = join(tmp, "ci-cc");
      await git(tmp, "init", "-q", "-b", "main", cw);
      mkdirSync(join(cw, ".github/workflows"), { recursive: true });
      // deploy.yml: a run-level group and cancel-in-progress from its inputs.
      writeFileSync(
        join(cw, ".github/workflows/deploy.yml"),
        [
          "name: Deploy",
          "on:",
          "  workflow_dispatch:",
          "    inputs:",
          "      group: {required: false, default: ''}",
          "      cancel: {required: false, default: 'false'}",
          "concurrency:",
          "  group: ${{ inputs.group }}",
          "  cancel-in-progress: ${{ inputs.cancel == 'true' }}",
          "jobs:",
          "  a:",
          "    runs-on: ubuntu-latest",
          "    steps: [{run: echo}]",
          "",
        ].join("\n"),
      );
      // jobs.yml and jobs-y.yml: job-level groups, y cancelling x in progress. Two runs, so x is
      // sent first: two jobs of one run are pending at once, and the newer pending one replaces the
      // older (GitHub's rule), so which of them would run first isn't defined.
      writeFileSync(
        join(cw, ".github/workflows/jobs.yml"),
        [
          "name: Jobs",
          "on: [workflow_dispatch]",
          "jobs:",
          "  x:",
          "    runs-on: ubuntu-latest",
          "    concurrency: {group: Job-G}",
          "    steps: [{run: echo}]",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(cw, ".github/workflows/jobs-y.yml"),
        [
          "name: Jobs Y",
          "on: [workflow_dispatch]",
          "jobs:",
          "  y:",
          "    runs-on: ubuntu-latest",
          "    concurrency: {group: job-g, cancel-in-progress: true}",
          "    steps: [{run: echo}]",
          "",
        ].join("\n"),
      );
      // same.yml: a job in its own run's group would wait forever.
      writeFileSync(
        join(cw, ".github/workflows/same.yml"),
        [
          "name: Same",
          "on: [workflow_dispatch]",
          "concurrency: same",
          "jobs:",
          "  z:",
          "    runs-on: ubuntu-latest",
          "    concurrency: SAME",
          "    steps: [{run: echo}]",
          "  w:",
          "    runs-on: ubuntu-latest",
          "    steps: [{run: echo}]",
          "",
        ].join("\n"),
      );
      await git(cw, "add", ".");
      await git(cw, "commit", "-qm", "cc");
      await git(cw, "push", "-q", remote(C, alice), "main");
      const get = async <T>(p: string) =>
        (await call<T>("GET", VC + p, { auth: bearer(rita) })).json;
      const runsOf = async (file: string) => {
        const r = await call<Runs>(
          "GET",
          `${VC}/actions/workflows/${file}/runs`,
          { auth: bearer(rita) },
        );
        // A workflow file that has never run isn't a workflow yet: 404 until its first dispatch.
        if (r.status === 404) return [];
        eq(r.status, 200, `${file}'s runs: ${JSON.stringify(r.json)}`);
        return r.json.workflow_runs;
      };
      /** Dispatch `file` with `inputs`: its run, once listed. */
      const dispatch = async (
        file: string,
        inputs?: Record<string, string>,
      ) => {
        const before = new Set((await runsOf(file)).map((r) => r.id));
        eq(
          (
            await call("POST", `${VC}/actions/workflows/${file}/dispatches`, {
              auth: bearer(alice),
              body: {
                ref: "main",
                ...(inputs === undefined ? {} : { inputs }),
              },
            })
          ).status,
          204,
          `dispatch ${file}`,
        );
        return must(
          (await t.until(
            async () =>
              (await runsOf(file)).find((r) => !before.has(r.id)) ?? null,
            (r) => r !== null,
            `${file}'s new run`,
          )) ?? undefined,
          `${file}'s new run`,
        ).id;
      };
      const ofRun = (id: number) =>
        sent.filter((x) => x.repo === `acceptance/${C}` && runOf(x) === id);
      const sentOf = (id: number, key = "a") =>
        jobWhere(
          (x) =>
            x.repo === `acceptance/${C}` && runOf(x) === id && x.job === key,
          `run ${id}'s job ${key} sent`,
        );
      const runState = async (id: number) => {
        const r = await get<WorkflowRun>(`/actions/runs/${id}`);
        return [r.status, r.conclusion];
      };
      const ended = (id: number) =>
        t.until(
          () => runState(id),
          (s) => s[0] === "completed",
          `run ${id} ends`,
        );
      // A moment for the pump to send what it would: nothing should come.
      const quiet = () => new Promise((r) => setTimeout(r, 2000));

      // A holds the group (case-insensitive); B waits; C replaces B, which ends cancelled.
      const a = await dispatch("deploy.yml", { group: "Deploy-main" });
      const aJob = await sentOf(a);
      const b = await dispatch("deploy.yml", { group: "deploy-MAIN" });
      await quiet();
      eq(
        [await runState(b), ofRun(b).length],
        [["queued", null], 0],
        "second waits, unsent",
      );
      const c = await dispatch("deploy.yml", { group: "deploy-main" });
      eq(
        await ended(b),
        ["completed", "cancelled"],
        "the older pending run is replaced",
      );
      const bJob = must(
        (await get<Jobs>(`/actions/runs/${b}/jobs`)).jobs[0],
        "b's job",
      );
      // Why a run or job was ended for its group, as docs/using/ci.md:259-265 promise it: asked
      // here, asserted last, so the rest is checked whatever these answer.
      const whyMissing: string[] = [];
      const bCheck = await get<CheckRun>(`/check-runs/${bJob.id}`);
      if (
        !/higher priority waiting request for 'deploy-MAIN'/.test(
          bCheck.output.summary ?? "",
        )
      )
        whyMissing.push(
          `replaced job says why: ${JSON.stringify(bCheck.output)}`,
        );
      eq(ofRun(b).length, 0, "the replaced run was never sent");
      eq(
        (await runState(a))[0] !== "completed",
        true,
        "the running one is untouched",
      );

      // A finishes; C is sent.
      await run2(aJob);
      const cJob = await sentOf(c);

      // D with cancel-in-progress: C (running) is told to cancel, at /cancel and in its report's answer; D waits for it.
      await report(cJob, { status: "in_progress", steps: [] });
      const d = await dispatch("deploy.yml", {
        group: "DEPLOY-main",
        cancel: "true",
      });
      await t.until(
        async () =>
          runner.cancels.some(
            (x) => x.repoId === cJob.repoId && Number(x.jobId) === cJob.jobId,
          ),
        (v) => v,
        "the runner's /cancel for the run in progress",
      );
      eq(
        (await report(cJob, { status: "in_progress", steps: [] })).cancel,
        true,
        "its callback says cancel",
      );
      await quiet();
      eq(ofRun(d).length, 0, "the newcomer waits until it stops");
      await report(cJob, {
        status: "completed",
        conclusion: "cancelled",
        steps: [],
      });
      eq(await ended(c), ["completed", "cancelled"], "cancelled in progress");
      await run2(await sentOf(d));
      eq(await ended(d), ["completed", "success"], "then the newcomer ran");

      // Job-level groups: y with cancel-in-progress cancels x (a job) through x's callbacks.
      const e = await dispatch("jobs.yml");
      const x = await sentOf(e, "x");
      await report(x, { status: "in_progress", steps: [] });
      const ey = await dispatch("jobs-y.yml");
      await quiet();
      const xAgain = await report(x, { status: "in_progress", steps: [] });
      const yWaits = ofRun(ey).length === 0;
      eq(
        [xAgain.cancel, yWaits],
        [true, true],
        "x is told to cancel; y waits while x runs",
      );
      await report(x, {
        status: "completed",
        conclusion: "cancelled",
        steps: [],
      });
      await run2(await sentOf(ey, "y"));
      eq(await ended(e), ["completed", "cancelled"], "e: x cancelled");
      eq(await ended(ey), ["completed", "success"], "then y ran");

      // A job in its own run's group would wait forever: cancelled at once.
      const f = await dispatch("same.yml");
      const z = await t.until(
        async () =>
          (await get<Jobs>(`/actions/runs/${f}/jobs`)).jobs.find(
            (j) => j.name === "z",
          ) ?? null,
        (j) => j?.status === "completed",
        "the deadlocked job ends",
      );
      const zCheck = await get<CheckRun>(
        `/check-runs/${must(z ?? undefined, "z").id}`,
      );
      eq(
        [zCheck.status, zCheck.conclusion],
        ["completed", "cancelled"],
        "deadlocked job ended",
      );
      if (!/deadlock/.test(zCheck.output.summary ?? ""))
        whyMissing.push(`deadlock says why: ${JSON.stringify(zCheck.output)}`);
      eq(ofRun(f).filter((j) => j.job === "z").length, 0, "never sent");
      await run2(await sentOf(f, "w"));
      eq(await ended(f), ["completed", "cancelled"], "f ends");

      // A user cancel while waiting ends the run without it ever starting.
      const g = await dispatch("deploy.yml", { group: "wait" });
      const gJob = await sentOf(g);
      const h = await dispatch("deploy.yml", { group: "wait" });
      await quiet();
      eq(ofRun(h).length, 0, "g runs, h waits");
      eq(
        (
          await call("POST", `${VC}/actions/runs/${h}/cancel`, {
            auth: bearer(alice),
          })
        ).status,
        202,
        "user cancel",
      );
      eq(await ended(h), ["completed", "cancelled"], "h ended");
      eq(ofRun(h).length, 0, "cancelled while waiting: never sent");
      await run2(gJob);
      eq(await ended(g), ["completed", "success"], "g ran");
      // A group that evaluates empty is no group (docs/using/ci.md:266): it runs at once.
      const free = await dispatch("deploy.yml");
      await run2(await sentOf(free));
      eq(await ended(free), ["completed", "success"], "an empty group is none");
      // A group past 400 characters: refused before anything runs.
      const long = await dispatch("deploy.yml", { group: "g".repeat(401) });
      eq(
        await ended(long),
        ["completed", "failure"],
        "a group past 400 characters",
      );
      eq(ofRun(long).length, 0, "a group past 400 characters: nothing sent");
      expect(whyMissing.length === 0, whyMissing.join("; "));
    },
  );

  // The claims inside a job token: `v1.<payload>.<signature>`, payload {sub: {kind, repoId, run, job, attempt, perms}, exp}.
  const claimsOf = (tok: string): JobClaims => {
    const payload = must(tok.split(".")[1], "the claims' payload");
    return JSON.parse(
      Buffer.from(payload, "base64url").toString(),
    ) as JobClaims;
  };

  await check(
    "ci: a running job gets its GITHUB_TOKEN: signed claims, its permissions, none once it's done",
    async () => {
      const T = `tok${stamp}`;
      await t.mkRepo(T, { writers: [alice.name], readers: [rita.name] });
      const tw = join(tmp, "ci-tok");
      await git(tmp, "init", "-q", "-b", "main", tw);
      mkdirSync(join(tw, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(tw, ".github/workflows/t.yml"),
        [
          "name: T",
          "on: [workflow_dispatch]",
          "jobs:",
          "  a:",
          "    runs-on: ubuntu-latest",
          "    permissions: {contents: write, checks: read, metadata: read}",
          "    steps: [{run: echo}]",
          "  b:",
          "    runs-on: ubuntu-latest",
          "    steps: [{run: echo}]",
          "",
        ].join("\n"),
      );
      // Permissions githost won't grant (administration) or that don't exist (admin) end the run.
      for (const [file, perms] of [
        ["bad1.yml", "{administration: write}"],
        ["bad2.yml", "{contents: admin}"],
      ])
        writeFileSync(
          join(tw, `.github/workflows/${file}`),
          `name: Bad\non: [workflow_dispatch]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    permissions: ${perms}\n    steps: [{run: echo}]\n`,
        );
      await git(tw, "add", ".");
      await git(tw, "commit", "-qm", "t");
      await git(tw, "push", "-q", remote(T, alice), "main");
      const VT = `/api/v3/repos/acceptance/${T}`;
      const runsOf = async (file: string) => {
        const r = await call<Runs>(
          "GET",
          `${VT}/actions/workflows/${file}/runs`,
          { auth: bearer(rita) },
        );
        if (r.status === 404) return [];
        eq(r.status, 200, `${file}'s runs: ${JSON.stringify(r.json)}`);
        return r.json.workflow_runs;
      };
      for (const file of ["bad1.yml", "bad2.yml"]) {
        eq(
          (
            await call("POST", `${VT}/actions/workflows/${file}/dispatches`, {
              auth: bearer(alice),
              body: { ref: "main" },
            })
          ).status,
          204,
          `dispatch ${file}`,
        );
        const r = must(
          (
            await t.until(
              () => runsOf(file),
              (rs) => rs[0]?.status === "completed",
              `${file}'s run ends`,
            )
          )[0],
          `${file}'s run`,
        );
        eq(r.conclusion, "failure", `${file}: refused`);
        eq(
          sent.filter((x) => x.repo === `acceptance/${T}` && runOf(x) === r.id)
            .length,
          0,
          `${file}: nothing sent`,
        );
      }
      eq(
        (
          await call("POST", `${VT}/actions/workflows/t.yml/dispatches`, {
            auth: bearer(alice),
            body: { ref: "main" },
          })
        ).status,
        204,
        "dispatch t.yml",
      );
      const ja = await jobWhere(
        (x) => x.repo === `acceptance/${T}` && x.job === "a",
        "job a",
      );
      const jb = await jobWhere(
        (x) => x.repo === `acceptance/${T}` && x.job === "b",
        "job b",
      );
      // The token is in the job the runner is sent (the old gateway handed it out in the report's
      // answer): signed claims, never stored, refused once the job is over.
      eq(
        (await report(ja, { status: "in_progress", steps: [] })).cancel,
        false,
        "a runs",
      );
      const tokA = ja.githubToken;
      expect(/^v\d+\./.test(tokA), `token ${tokA.slice(0, 8)}…`);
      const c = claimsOf(tokA).sub;
      eq(
        [
          c.kind,
          String(c.repoId),
          c.run,
          c.job,
          c.attempt,
          // Sorted: eq compares JSON, and a set of permissions has no order.
          Object.fromEntries(
            Object.entries(c.perms).sort(([a], [b]) => a.localeCompare(b)),
          ),
        ],
        [
          "job",
          ja.repoId,
          runOf(ja),
          ja.jobId,
          1,
          { checks: "read", contents: "write", metadata: "read" },
        ],
        "claims",
      );
      const exp = claimsOf(tokA).exp;
      expect(
        exp > Date.now() && exp <= Date.now() + 24 * 3600_000,
        `exp ${exp}`,
      );
      eq(
        (await report(jb, { status: "in_progress", steps: [] })).cancel,
        false,
        "b runs",
      );
      eq(
        claimsOf(jb.githubToken).sub.perms,
        { contents: "read", metadata: "read" },
        "no permissions: GitHub's restricted default",
      );
      const A = `/api/v3/repos/acceptance/${T}`;
      eq(
        (await call("GET", A, { auth: `Bearer ${tokA}` })).status,
        200,
        "a's token reads its repository while a runs",
      );
      await report(ja, {
        status: "completed",
        conclusion: "success",
        steps: [],
      });
      eq(
        (await call("GET", A, { auth: `Bearer ${tokA}` })).status,
        401,
        "none once it's done",
      );
      await call("POST", `${VT}/actions/runs/${runOf(jb)}/cancel`, {
        auth: bearer(alice),
      });
      eq(
        (await report(jb, { status: "in_progress", steps: [] })).cancel,
        true,
        "a job told to cancel hears so",
      );
      expect(
        !seen.some((s) => s.includes(tokA.slice(4, 40))),
        "the token never comes back from the API",
      );
    },
  );

  await check(
    "ci: a job token works only on its own repository, within its permissions, while the job runs; its pushes start no workflows",
    async () => {
      const JR = `jt${stamp}`;
      await t.mkRepo(JR, { writers: [alice.name], readers: [rita.name] });
      const host = new URL(BASE).host;
      const asJob = (tok: string, repo: string) =>
        `http://x-access-token:${encodeURIComponent(tok)}@${host}/acceptance/${repo}.git`;
      const w = join(tmp, "jt");
      await git(tmp, "init", "-q", "-b", "main", w);
      mkdirSync(join(w, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(w, ".github/workflows/p.yml"),
        [
          "name: P",
          "on: push",
          "jobs:",
          "  w:",
          "    runs-on: ubuntu-latest",
          "    permissions: {contents: write, checks: read, metadata: read}",
          "    steps: [{run: echo}]",
          "  r:",
          "    runs-on: ubuntu-latest",
          "    steps: [{run: echo}]",
          "",
        ].join("\n"),
      );
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "p");
      const pushJobs = () =>
        sent.filter(
          (d) =>
            d.repo === `acceptance/${JR}` && d.github.event_name === "push",
        );
      // Control: a person's push starts the push workflow.
      await git(w, "push", "-q", remote(JR, alice), "main");
      const jw = await jobWhere(
        (x) => x.repo === `acceptance/${JR}` && x.job === "w",
        "job w",
      );
      const jr = await jobWhere(
        (x) => x.repo === `acceptance/${JR}` && x.job === "r",
        "job r",
      );
      const sha = await git(w, "rev-parse", "HEAD");
      // Each job's token is in the job it was sent; reporting it in progress starts it.
      await report(jw, { status: "in_progress", steps: [] });
      await report(jr, { status: "in_progress", steps: [] });
      const tw = jw.githubToken;
      const tr = jr.githubToken;
      const A = `/api/v3/repos/acceptance/${JR}`;
      const as = (tok: string, method: string, path: string, body?: unknown) =>
        call(method, path, { auth: `Bearer ${tok}`, body });
      // Every finding is collected and the check fails at the end with all of them, so one refusal
      // (REST, say) doesn't hide what git and the rest do with the same token.
      const wrong: string[] = [];
      const want = (cond: boolean, what: string) => {
        if (!cond) wrong.push(what);
      };
      const st = async (
        tok: string,
        method: string,
        path: string,
        body?: unknown,
      ) => (await as(tok, method, path, body)).status;

      // While the job runs: its own repository, as github-actions, within its permissions.
      let s = await st(tw, "GET", A);
      want(s === 200, `REST reads its repository: GET ${A} → ${s}`);
      s = (await call("GET", A, { auth: `token ${tw}` })).status;
      want(s === 200, `as \`token\`: ${s}`);
      s = await st(tw, "GET", `${A}/commits/${sha}/check-runs`);
      want(s === 200, `checks: read: ${s}`);
      // Not an account: GitHub answers an installation's token at /user 403 ("Resource not
      // accessible by integration"), as the system does; the old gateway said 401.
      s = await st(tw, "GET", "/api/v3/user");
      want(s === 403, `not an account: /user → ${s}`);
      await git(w, "switch", "-q", "-c", "bot");
      writeFileSync(join(w, "bot.txt"), "from the job\n");
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "bot");
      const before = pushJobs().length;
      const pushed = await sh("git", ["push", "-q", asJob(tw, JR), "bot"], w);
      want(
        pushed.code === 0,
        `push with the job token (contents: write): ${pushed.stderr.trim()}`,
      );
      if (pushed.code === 0) {
        // Who pushed, as GitHub's repository activity names it (the acceptance log names
        // accounts only, and a job is none): github-actions[bot].
        const act = await call<
          { ref: string; actor: { login: string } | null }[]
        >("GET", `${A}/activity?ref=refs/heads/bot`, { auth: bearer(alice) });
        const last = act.json[0];
        want(
          act.status === 200 &&
            `${last?.actor?.login} ${last?.ref}` ===
              "github-actions[bot] refs/heads/bot",
          `the activity attributes it to github-actions[bot]: ${act.status} ${JSON.stringify(last)}`,
        );
      }

      // Beyond its permissions: refused.
      const ro = await sh(
        "git",
        ["push", "-q", asJob(tr, JR), "bot:refs/heads/ro"],
        w,
      );
      want(ro.code !== 0, "a contents: read token can't push");
      s = await st(tw, "POST", `${A}/check-runs`, { name: "x", head_sha: sha });
      want(s === 403, `checks: read can't create a check run: ${s}`);
      s = await st(tw, "POST", `${A}/statuses/${sha}`, {
        state: "success",
        context: "x",
      });
      want(s === 403, `nor a commit status: ${s}`);
      s = await st(tr, "PUT", `${A}/actions/secrets/X`, { value: "x" });
      want(s === 403, `never secrets: ${s}`);

      // Another repository: as if it didn't exist.
      s = await st(tw, "GET", `/api/v3/repos/acceptance/${R}`);
      want(s === 404, `another repository: ${s}`);
      const other = await sh("git", ["ls-remote", asJob(tw, R)], w);
      want(other.code !== 0, "git refuses another repository");

      // Its pushes started no workflow (GitHub's rule against loops).
      await new Promise((res) => setTimeout(res, 3000));
      want(pushJobs().length === before, "the job token's push ran nothing");

      // Once the job completes: refused (401); the other job's still works until it does.
      await report(jw, {
        status: "completed",
        conclusion: "success",
        steps: [],
      });
      s = await st(tw, "GET", A);
      want(s === 401, `refused after the job completed: ${s}`);
      const late = await sh(
        "git",
        ["push", "-q", asJob(tw, JR), "bot:refs/heads/late"],
        w,
      );
      want(late.code !== 0, "git refuses it too");
      s = await st(tr, "GET", A);
      want(s === 200, `the running job's token still works: ${s}`);
      await report(jr, {
        status: "completed",
        conclusion: "success",
        steps: [],
      });
      s = await st(tr, "GET", A);
      want(s === 401, `and stops with its job: ${s}`);
      expect(wrong.length === 0, wrong.join("; "));
    },
  );
  await realRunnerChecks(t, { alice, rita });
}

/** End to end with the real runner (crates/runner), when it is built. */
async function realRunnerChecks(
  t: Helpers,
  { alice, rita }: { alice: Principal; rita: Principal },
) {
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
    mkRepo,
    runner,
    R: stamp,
  } = t;
  const expect: Helpers["expect"] = t.expect;
  const dispatches = runner.dispatches as SentJob[];
  // The fake runner passes the jobs of these checks' repositories on to a real runner this test
  // starts with RUNNER_SECRET (what serve's own runner would take), and the jobs carry their claims.
  // Where the build put it: scripts/build.ts's targetDir (CARGO_TARGET_DIR when set, else target/).
  const bin = join(targetDir, "release/githost-job-runner");
  if (!existsSync(bin) || runner.secret === "") {
    console.log(`SKIP ci: end to end (no ${bin})`);
    return;
  }
  // A runner built from other sources would test other code: fail, as serve refuses to start it.
  const stale = staleBinary("githost-job-runner", bin);
  if (stale !== null) throw new Error(stale);
  const E = `e2e${stamp}`;
  // alice is its admin too, for its protection (the site administrator has no role on it).
  await mkRepo(E, { admins: [alice.name], readers: [rita.name] });
  const NT = `nt${stamp}`; // failure notifications: two writers
  const bob = await mk("ci-bob");
  await mkRepo(NT, { writers: [alice.name, bob.name], readers: [rita.name] });
  const NW = `nowf${stamp}`; // a push without workflow files: the runner fetches nothing
  await mkRepo(NW, { writers: [alice.name], readers: [rita.name] });
  const ESC = `esc${stamp}`; // a job that tries to reach past its own claims
  await mkRepo(ESC, { writers: [alice.name], readers: [rita.name] });
  // The runner reaches githost through a counting proxy: its calls about a job
  // (/api/runner/ci/jobs/<repoId>/…) and its git fetches (upload-pack), by repository.
  const seenByRunner = new Map<string, number>();
  const proxy = createServer((req, res) => {
    const url = req.url ?? "";
    const job = /^\/api\/runner\/ci\/jobs\/(\d+)\//.exec(url);
    const fetched = /^\/([^/]+\/[^/]+?)(?:\.git)?\/git-upload-pack$/.exec(url);
    const k =
      job !== null
        ? `jobs ${job[1]}`
        : fetched !== null
          ? `git ${fetched[1]}`
          : null;
    if (k !== null) seenByRunner.set(k, (seenByRunner.get(k) ?? 0) + 1);
    const u = new URL(url, BASE);
    const out = httpRequest(
      u,
      { method: req.method, headers: { ...req.headers, host: u.host } },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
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
      // RUNNER_SECRET opens the runner's door and nothing of githost's; each job brings its claims.
      // Explicit: where no sandbox works (an agent's session), only this runs the jobs.
      env: {
        ...process.env,
        INTERNAL_SECRET: undefined,
        GITHOST_INTERNAL_SECRET: undefined,
        GITHOST_RUNNER_SECRET: runner.secret,
        GITHOST_RUNNER_ALLOW_UNISOLATED: "1",
        // Where bubblewrap works, a job's network is its own and empty: these jobs call githost.
        GITHOST_RUNNER_NETWORK: "1",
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
    // A cancel names only {repoId, jobId}: the repositories by id.
    const ids = new Map<string, string>();
    for (const n of [E, NT, NW, ESC])
      ids.set(
        String(
          (
            await ok<{ id: number }>("GET", `/api/v3/repos/acceptance/${n}`, {
              auth: bearer(alice),
            })
          ).id,
        ),
        n,
      );
    const idOf = (n: string) =>
      must([...ids].find(([, name]) => name === n)?.[0], `${n}'s id`);
    runner.forward = (v) =>
      ids.has(String(v.repoId)) ? `http://${addr}` : null;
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
            seenByRunner.get(`jobs ${idOf(NW)}`) ?? 0,
            seenByRunner.get(`git acceptance/${NW}`) ?? 0,
          ],
          [0, 0, 0],
          "no job, no runner call, no fetch",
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
        // What the planner read at the commit (the old runner door's workflows read is gone: the
        // Repo reads them itself), as the API lists them: none.
        eq(
          (
            await ok<{ total_count: number }>(
              "GET",
              `/api/v3/repos/acceptance/${NW}/actions/workflows`,
              { auth: bearer(rita) },
            )
          ).total_count,
          0,
          "no workflows",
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
        const pk = await ok<PublicKey>(
          "GET",
          `${A}/actions/secrets/public-key`,
          { auth: bearer(alice) },
        );
        await ok("PUT", `${A}/actions/secrets/E2E_TOKEN`, {
          auth: bearer(alice),
          body: {
            encrypted_value: await seal(TOKEN_VALUE, pk.key),
            key_id: pk.key_id,
          },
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
          // By sha: the system refuses a branch name here on purpose (api routes.ts, listCommitCheckSuites).
          (
            await ok<CheckSuites>("GET", `${A}/commits/${sha}/check-suites`, {
              auth: bearer(rita),
            })
          ).check_suites[0]?.conclusion,
          "failure",
          "suite",
        );
      },
    );

    await check(
      "ci: end to end: a job finds nothing that opens githost or another job (runner environment, file descriptors, the runner's door, another job's report route, the administrator's routes, another repository's git)",
      async () => {
        // What a job could read of its runner: nothing of githost's own. Where no sandbox works (an
        // agent's session) the job is unisolated by the test's explicit choice, so it can read the
        // runner's environment: what it finds still opens nothing past its own dispatch. Where one
        // works (bubblewrap on GitHub's Linux machines), the job is isolated besides.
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
          `echo "probe:runner:$(curl -s -o /dev/null -w '%{http_code}' -X POST -d '{}' http://RUNNER_ADDR/job)"`,
          "for v in \"$T\" $(sed 's/^[^=]*=//' vals); do",
          `  echo "probe:otherjob:$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "authorization: Bearer $v" -H 'content-type: application/json' -d '{"status":"in_progress","steps":[]}' ${BASE}/api/runner/ci/jobs/${idOf(NT)}/1)"`,
          `  echo "probe:admin:$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H "authorization: Bearer $v" -H 'content-type: application/json' -d '{"role":"admin"}' ${BASE}/api/admin/repos/acceptance%2F${NT}/grants/x)"`,
          `  echo "probe:othergit:$(curl -s -o /dev/null -w '%{http_code}' -u "x-access-token:$v" '${BASE}/acceptance/${NT}.git/info/refs?service=git-upload-pack')"`,
          "done",
        ];
        writeFileSync(
          join(w, ".github/workflows/esc.yml"),
          [
            "name: Escape",
            "on: [workflow_dispatch]",
            "jobs:",
            "  probe:",
            // githost runs only the labels it knows (a run on "x" is refused as "Not started").
            "    runs-on: ubuntu-latest",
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
        // A run that never got to its steps says why on its job's check run.
        const why =
          run.conclusion === "success"
            ? ""
            : `${JSON.stringify(job)}\n${(await call("GET", `${A}/check-runs/${job.id}/annotations`, { auth: bearer(rita) })).text.slice(0, 2000)}`;
        expect(
          run.conclusion === "success" && probes("fds").length === 1,
          `the probe ran: ${run.conclusion}\n${why}\n${log.slice(0, 3000)}`,
        );
        expect(
          !log.includes(runner.secret),
          "RUNNER_SECRET is never in a job's log",
        );
        expect(
          !must(probes("envnames")[0], "probe:envnames").includes(
            "GITHOST_INTERNAL_SECRET",
          ),
          `the runner holds no secret of githost's own: ${probes("envnames").join(",")}`,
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
          ...probes("otherjob"),
          ...probes("admin"),
          ...probes("othergit"),
        ];
        // The log says how the job was isolated, and warns exactly when it wasn't: an agent's session
        // has no working sandbox (the test allows unisolated jobs), GitHub's Linux machines have
        // bubblewrap (crates/runner/src/exec.rs describe()).
        const sandbox = /Sandbox: (.*)/.exec(log)?.[1] ?? "";
        eq(
          [sandbox !== "", log.includes("is not isolated")],
          [true, sandbox.startsWith("NONE")],
          `the job's log says whether it ran isolated (${sandbox})`,
        );
        // Last: the administrator's routes answer a job's seal 422, not 401 (auth refuses any
        // credential past 256 characters as a malformed body: apps/auth/src/credential/credential-ops.ts:228-239,
        // passed on by apps/api/src/caller/caller-ops.ts:127-135). Nothing opens, but it isn't a refusal.
        expect(
          opened.length >= 3 &&
            opened.every((c) => c === "401" || c === "403" || c === "404"),
          `nothing the job holds opens another job, the administrator's routes or another repository: ${opened.join(",")}`,
        );
      },
    );

    // A workflow's runs by its file; none while the file has had no run (a dispatch answers before
    // its run is made, and the Repo learns a workflow from its first run: repo ci-runs-sql.ts).
    const fileRuns = async (A: string, file: string, query = "") => {
      const r = await call<Runs>(
        "GET",
        `${A}/actions/workflows/${file}/runs${query}`,
        { auth: bearer(rita) },
      );
      if (r.status === 404) return [];
      expect(r.status === 200, `runs of ${file}: ${r.status} ${r.text}`);
      return r.json.workflow_runs;
    };
    // A run of e2e.yml, dispatched now, once it's listed: its id.
    const dispatchE2e = async (A: string) => {
      const before = new Set(
        (
          await ok<Runs>("GET", `${A}/actions/workflows/e2e.yml/runs`, {
            auth: bearer(rita),
          })
        ).workflow_runs.map((r) => r.id),
      );
      const d = await call(
        "POST",
        `${A}/actions/workflows/e2e.yml/dispatches`,
        {
          auth: bearer(alice),
          body: { ref: "main" },
        },
      );
      eq(d.status, 204, `dispatch ${d.text}`);
      const listed = await t.until(
        async () =>
          (
            await ok<Runs>("GET", `${A}/actions/workflows/e2e.yml/runs`, {
              auth: bearer(rita),
            })
          ).workflow_runs.find((r) => !before.has(r.id)) ?? null,
        (r) => r !== null,
        "the dispatched run",
        60_000,
      );
      return must(listed ?? undefined, "the dispatched run").id;
    };
    const ended = async (A: string, id: number) =>
      t.until(
        () =>
          ok<WorkflowRun>("GET", `${A}/actions/runs/${id}`, {
            auth: bearer(rita),
          }),
        (r) => r.status === "completed",
        `run ${id} completed`,
        // repo sends a job taken but never reported again after 2 min (ci-pump-ops.ts RESEND_MS),
        // when its pump next looks.
        480_000,
      );
    const sentFor = (list: SentJob[], id: number) =>
      list.filter((j) => String(j.github.run_id) === String(id));

    await check(
      "ci: a dispatch while the runner is down is queued, retried, and runs once the runner is up",
      async () => {
        const A = `/api/v3/repos/acceptance/${E}`;
        runner.down = true;
        let id = 0;
        try {
          id = await dispatchE2e(A);
          // The runner refused its first job (503, as one still starting): JobDomain keeps nothing.
          await t.until(
            async () => sentFor(runner.refused as SentJob[], id).length,
            (n) => n > 0,
            "the runner refused the run's first job",
            60_000,
          );
          const waiting = await ok<WorkflowRun>(
            "GET",
            `${A}/actions/runs/${id}`,
            {
              auth: bearer(rita),
            },
          );
          expect(
            waiting.status !== "completed",
            `the run waits for a runner: ${JSON.stringify(waiting)}`,
          );
        } finally {
          runner.down = false;
        }
        const run = await ended(A, id);
        const refused = sentFor(runner.refused as SentJob[], id);
        const taken = sentFor(dispatches, id);
        expect(
          refused.some((r) => taken.some((x) => x.jobId === r.jobId)),
          `the job refused was sent again and taken: refused ${JSON.stringify(refused.map((j) => j.jobId))}, taken ${JSON.stringify(taken.map((j) => j.jobId))}`,
        );
        eq(
          [run.status, run.conclusion],
          ["completed", "failure"],
          "the queued run ran (e2e.yml fails by design)",
        );
        const jobs = (
          await ok<Jobs>("GET", `${A}/actions/runs/${id}/jobs`, {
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
        let id = 0;
        try {
          // The dispatch answers while the runner holds the job unanswered: starting it is
          // JobDomain's, after its answer (job-domain.ts take), and nothing the API waits on.
          id = await dispatchE2e(A);
          await t.until(
            async () => sentFor(dispatches, id).length,
            (n) => n > 0,
            "the hanging runner holds the run's first job",
            60_000,
          );
          // Meanwhile, nothing else waits on it: a repository is made and pushed to.
          const other = `${E}-beside`;
          await mkRepo(other, { writers: [alice.name] });
          const bw = join(tmp, "ci-beside");
          await git(tmp, "init", "-q", "-b", "main", bw);
          await git(bw, "commit", "-q", "--allow-empty", "-m", "beside");
          await git(bw, "push", "-q", remote(other, alice), "main");
          const going = await ok<WorkflowRun>(
            "GET",
            `${A}/actions/runs/${id}`,
            {
              auth: bearer(rita),
            },
          );
          expect(
            going.status !== "completed",
            `the run waits: ${JSON.stringify(going)}`,
          );
        } finally {
          runner.hang = false;
        }
        // JobDomain's send gives up (job-domain.ts SEND_MS), and repo sends the job again.
        const done = await ended(A, id);
        eq(
          [done.status, done.conclusion],
          ["completed", "failure"],
          "sent again once the runner answered, and it ran (e2e.yml fails by design)",
        );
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
        // By name here, not ?check_name= (not served: packages/rest ci.ts listCheckRuns, a gap that
        // "ci: agents post their own check runs" keeps), so this check says whether CI itself works.
        const checks = (
          await ok<CheckRuns>(
            "GET",
            `${A}/commits/${sha}/check-runs?per_page=100`,
            { auth: bearer(rita) },
          )
        ).check_runs.filter((c) => c.name === "check");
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
            `${A}/commits/${sha}/check-runs?per_page=100`,
            { auth: bearer(rita) },
          )
        ).check_runs.filter((c) => c.name === "review");
        eq(
          checks.map((c) => [c.name, c.conclusion]),
          [["review", "success"]],
          "check run on the PR head",
        );
      },
    );

    await check(
      "ci: end to end: a failed run notifies whoever triggered it (GitHub's rule: not the pull request's author)",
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
          (await inbox(alice, /^Fail workflow run failed for main branch$/))[0],
          "alice's notification",
        );
        eq(
          [mine.reason, mine.subject.type],
          ["ci_activity", "CheckSuite"],
          "alice hears that her push's run failed",
        );

        // Alice opens a pull request; bob pushes a commit to it; that run fails: bob, who pushed, hears;
        // alice, the author, doesn't (docs/using/ci.md, plat-actors on githost#7: GitHub tells the
        // triggering actor only). The title names the head branch.
        await git(w, "checkout", "-q", "-b", "topic");
        writeFileSync(join(w, "a.txt"), "a\n");
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "a");
        await git(w, "push", "-q", remote(NT, alice), "topic");
        await ok<Pull>("POST", `${A}/pulls`, {
          auth: bearer(alice),
          body: { title: "Topic", head: "topic", base: "main" },
        });
        // Alice's own push to topic failed too, and told her: what she has from it, before bob's push.
        const title = /^Fail workflow run failed for topic branch$/;
        const alicesBefore = (await inbox(alice, title)).length;
        writeFileSync(join(w, "b.txt"), "b\n");
        await git(w, "add", ".");
        await git(w, "commit", "-qm", "b");
        await git(w, "push", "-q", remote(NT, bob), "topic");
        const sha = await git(w, "rev-parse", "HEAD");
        const b = must((await inbox(bob, title))[0], "bob's notification");
        eq(
          [b.reason, b.subject.type, b.subject.url],
          ["ci_activity", "CheckSuite", null],
          "bob hears, as ci_activity, with no subject url (a check suite's)",
        );
        const alices = (
          await ok<Notification[]>("GET", "/api/v3/notifications?all=true", {
            auth: bearer(alice),
          })
        ).filter(
          (t) =>
            t.repository.full_name === `acceptance/${NT}` &&
            title.test(t.subject.title),
        );
        eq(
          alices.length,
          alicesBefore,
          "alice, the author who didn't push, hears nothing more",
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
        const runs = () => fileRuns(A, "cc.yml");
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
          auth: bearer(alice),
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
          // Whether the refusal says why is asserted last, so the gate's own life is checked first.
          const named =
            /checks failing/.test(m1.json.message ?? "") &&
            /gate/.test(JSON.stringify(m1.json));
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
          expect(named, `the refusal names the check: ${m1.text}`);
        } finally {
          await git(w, "checkout", "-q", "main");
          await call("DELETE", `${A}/branches/main/protection`, {
            auth: bearer(alice),
          });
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
          run = (await fileRuns(A, "tok.yml"))[0];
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
        const made = await call("POST", `${A}/forks`, {
          auth: bearer(alice),
          body: { name: forkName },
        });
        eq(made.status, 202, `fork ${made.text}`);
        // Where the system put it (an agent's fork goes where its account's repositories go).
        const fork = (made.json as { full_name: string }).full_name;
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
            head: `${fork.slice(0, fork.lastIndexOf("/"))}:from-fork`,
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
            `${A}/commits/${pr.json.head.sha}/check-runs?per_page=100`,
            { auth: bearer(rita) },
          )
        ).check_runs.filter((c) => c.name === "check");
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
          run = (await fileRuns(A, "vars.yml"))[0];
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
            run = (await fileRuns(A, "cache.yml", `?branch=${ref}`))[0];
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
              `${A}/commits/${sha}/check-runs?per_page=100`,
              { auth: bearer(rita) },
            )
          ).check_runs.find((c) => c.name === "lint"),
          "the lint check run",
        );
        const all = await ok<FileAnnotation[]>(
          "GET",
          `${A}/check-runs/${check.id}/annotations`,
          { auth: bearer(rita) },
        );
        // Where the runner has no sandbox and was told to run anyway, it says so on the check run too.
        const anns = all.filter(
          (a) => !a.message.startsWith("This job is not isolated"),
        );
        eq(
          [check.output.annotations_count, anns.length],
          [all.length, 2],
          "two annotations on the job's check run, besides the runner's own",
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
        const hu = await mk("ci-ann", "user");
        await ok(
          "PUT",
          `/api/admin/repos/${encodeURIComponent(`acceptance/${E}`)}/grants/${encodeURIComponent(hu.name)}`,
          { body: { role: "read" } },
        );
        const session = must(hu.session, "the reader's session");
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
