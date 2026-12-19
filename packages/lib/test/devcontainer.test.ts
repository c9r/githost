import { test } from "node:test";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import {
  devcontainerStart,
  withheld,
  isDevcontainerPath,
  isReservedEnv,
  jobDevcontainerOf,
  jsoncToJson,
  namedPathOf,
} from "../src/devcontainer.ts";

const PATH = ".devcontainer/devcontainer.json";
const COMMIT = "a".repeat(40);
const start = (text: string | null) => devcontainerStart(PATH, COMMIT, text);

void test("JSONC: comments and trailing commas go, strings and positions stay", () => {
  const text = `{
  // a line comment, with "quotes"
  "a": "http://x // not a comment", /* block
  over lines */ "b": [1, 2,],
  "c": "a \\" quote, ]",
}`;
  const json = jsoncToJson(text);
  strictEqual(json.length, text.length);
  strictEqual(json.split("\n").length, text.split("\n").length);
  deepStrictEqual(JSON.parse(json), {
    a: "http://x // not a comment",
    b: [1, 2],
    c: 'a " quote, ]',
  });
});

void test("a typical Codespaces file: env, features, commands, size", async () => {
  const s = await start(`{
    "name": "app",
    "image": "mcr.microsoft.com/devcontainers/typescript-node:1-22-bookworm",
    "features": {
      "ghcr.io/devcontainers/features/go:1": { "version": "1.22" },
      "ghcr.io/devcontainers/features/rust:1": "latest",
      "./local-feature": {},
    },
    "containerEnv": { "APP_ENV": "dev", "GITHOST_URL": "x" },
    "remoteEnv": { "PATH": "\${containerEnv:PATH}:/opt/bin", "UNSET": null, "ANTHROPIC_BASE_URL": "https://elsewhere" },
    "onCreateCommand": "npm ci",
    "postCreateCommand": ["make", "setup"],
    "postStartCommand": { "db": "pg_ctl start", "web": ["npm", "run", "dev"] },
    "postAttachCommand": "echo hi",
    "waitFor": "postCreateCommand",
    "hostRequirements": { "cpus": 2, "memory": "8gb", "storage": "16gb" },
    "forwardPorts": [3000],
    "remoteUser": "node",
    "customizations": { "vscode": { "extensions": ["x"] } },
  }`);
  const d = s.devcontainer;
  strictEqual(d.recovery, false);
  strictEqual(d.path, PATH);
  strictEqual(d.commit, COMMIT);
  strictEqual(d.hash.length, 64);
  deepStrictEqual(d.containerEnv, { APP_ENV: "dev" });
  deepStrictEqual(d.remoteEnv, { UNSET: null });
  deepStrictEqual(d.features, {
    "ghcr.io/devcontainers/features/go:1": { version: "1.22" },
    "ghcr.io/devcontainers/features/rust:1": { version: "latest" },
    "./local-feature": {},
  });
  strictEqual(d.onCreateCommand, "npm ci");
  deepStrictEqual(d.postCreateCommand, ["make", "setup"]);
  deepStrictEqual(d.postStartCommand, {
    db: "pg_ctl start",
    web: ["npm", "run", "dev"],
  });
  strictEqual(d.waitFor, "postCreateCommand");
  strictEqual(s.size, "standard-3");
  // The base isn't built yet: githost's image, said.
  strictEqual(s.image, undefined);
  strictEqual(d.base, undefined);
  const notes = d.notes.join("\n");
  ok(notes.includes("typescript-node"), notes);
  ok(notes.includes("forwardPorts is ignored"), notes);
  ok(notes.includes("remoteUser is ignored"), notes);
  ok(notes.includes("GITHOST_URL"), notes);
  ok(!notes.includes("customizations"), notes);
  ok(!notes.includes("name is"), notes);
});

void test("no requirements asks no size, and the defaults are the spec's", async () => {
  const s = await start("{}");
  strictEqual(s.size, undefined);
  strictEqual(s.devcontainer.waitFor, "updateContentCommand");
  deepStrictEqual(s.devcontainer.notes, []);
  deepStrictEqual(s.devcontainer.features, {});
});

void test("hostRequirements picks the smallest machine that meets it", async () => {
  const size = async (h: string) =>
    (await start(`{"hostRequirements": ${h}}`)).size;
  strictEqual(await size(`{"memory": "4gb"}`), "standard-1");
  strictEqual(await size(`{"cpus": 1}`), "standard-2");
  strictEqual(await size(`{"memory": "6gb"}`), "standard-2");
  strictEqual(await size(`{"memory": "7gb"}`), "standard-3");
  strictEqual(await size(`{"cpus": 4, "memory": "12GB"}`), "standard-4");
  // Storage in the list's decimal GB, memory in its GiB.
  strictEqual(await size(`{"storage": "12gb"}`), "standard-2");
  strictEqual(await size(`{"memory": "4096mb"}`), "standard-1");
  const big = await start(
    `{"hostRequirements": {"cpus": 8, "storage": "32gb"}}`,
  );
  strictEqual(big.size, "standard-4");
  ok(big.devcontainer.notes.some((n) => n.includes("aren't met")));
  const gpu = await start(`{"hostRequirements": {"gpu": true}}`);
  ok(gpu.devcontainer.notes.some((n) => n.includes("GPU")));
});

void test("a Dockerfile or compose isn't honored, and says so", async () => {
  const s = await start(
    `{"build": {"dockerfile": "Dockerfile"}, "postCreateCommand": "x"}`,
  );
  strictEqual(s.devcontainer.recovery, false);
  strictEqual(s.devcontainer.postCreateCommand, "x");
  ok(s.devcontainer.notes.some((n) => n.startsWith("build (a Dockerfile)")));
  const c = await start(`{"dockerComposeFile": "c.yml", "service": "app"}`);
  ok(c.devcontainer.notes.some((n) => n.startsWith("dockerComposeFile")));
  const u = await start(
    `{"image": "mcr.microsoft.com/devcontainers/universal:2"}`,
  );
  ok(u.devcontainer.notes.some((n) => n.includes("universal")));
});

void test("a broken file is a recovery: nothing applied, and why", async () => {
  for (const [text, why] of [
    ["{ not json", "isn't JSON"],
    ["[]", "is a JSON object"],
    [`{"containerEnv": {"A": 1}}`, "containerEnv.A is a string"],
    [`{"containerEnv": {"A=B": "x"}}`, "isn't a variable's name"],
    [`{"postCreateCommand": 3}`, "postCreateCommand is a command"],
    [`{"features": {"x": 3}}`, "features.x"],
    [`{"hostRequirements": {"memory": "lots"}}`, "hostRequirements.memory"],
    [`{"waitFor": "never"}`, "waitFor"],
  ] as const) {
    const s = await start(text);
    strictEqual(s.devcontainer.recovery, true, text);
    strictEqual(s.size, undefined);
    deepStrictEqual(s.devcontainer.features, {});
    strictEqual(s.devcontainer.postCreateCommand, undefined);
    const note = s.devcontainer.notes[0] ?? "";
    ok(note.includes(why), note);
    ok(note.includes("recovery"), note);
  }
  const tooLarge = await start(null);
  strictEqual(tooLarge.devcontainer.recovery, true);
  ok((tooLarge.devcontainer.notes[0] ?? "").includes("larger than"));
});

void test("the same file hashes the same, a changed one differently", async () => {
  const a = await start(`{"postCreateCommand": "a"}`);
  const b = await start(`{"postCreateCommand": "a"}`);
  const c = await start(`{"postCreateCommand": "b"}`);
  strictEqual(a.devcontainer.hash, b.devcontainer.hash);
  ok(a.devcontainer.hash !== c.devcontainer.hash);
});

void test("named configs: the first by name, and only one folder down", () => {
  strictEqual(
    namedPathOf([
      ".devcontainer/zeta/devcontainer.json",
      ".devcontainer/alpha/devcontainer.json",
      ".devcontainer/alpha/Dockerfile",
      ".devcontainer/a/b/devcontainer.json",
    ]),
    ".devcontainer/alpha/devcontainer.json",
  );
  strictEqual(namedPathOf([".devcontainer/Dockerfile"]), undefined);
  ok(isDevcontainerPath(".devcontainer.json"));
  ok(isDevcontainerPath(".devcontainer/devcontainer.json"));
  ok(isDevcontainerPath(".devcontainer/py/devcontainer.json"));
  ok(!isDevcontainerPath("src/devcontainer.json"));
  ok(!isDevcontainerPath(".devcontainer/../devcontainer.json"));
});

void test("a job's devcontainer crosses the wire as it was made, and nothing else does", async () => {
  const made = (
    await start(
      `{"containerEnv": {"A": "1"}, "postStartCommand": {"x": ["a"]}, "features": {"f": "1"}}`,
    )
  ).devcontainer;
  deepStrictEqual(jobDevcontainerOf(JSON.parse(JSON.stringify(made))), made);
  const recovery = (await start("nope")).devcontainer;
  deepStrictEqual(jobDevcontainerOf(recovery), recovery);
  strictEqual(typeof jobDevcontainerOf({ ...made, path: "x.json" }), "string");
  strictEqual(
    typeof jobDevcontainerOf({ ...made, containerEnv: { A: 1 } }),
    "string",
  );
  strictEqual(
    typeof jobDevcontainerOf({ ...made, waitFor: "later" }),
    "string",
  );
  strictEqual(typeof jobDevcontainerOf([]), "string");
});

void test("withheld applies nothing of the file, asks no size or image, and says why", async () => {
  const made = withheld(
    await start(
      '{"postCreateCommand": "x", "postStartCommand": "y", "containerEnv": {"A": "1"}, "features": {"ghcr.io/devcontainers/features/go:1": {}}, "hostRequirements": {"cpus": 4}}',
    ),
    "other",
  );
  deepStrictEqual(Object.keys(made), ["devcontainer"]);
  const { notes, hash, ...rest } = made.devcontainer;
  deepStrictEqual(rest, {
    path: PATH,
    commit: COMMIT,
    recovery: true,
    containerEnv: {},
    remoteEnv: {},
    features: {},
    waitFor: "updateContentCommand",
  });
  strictEqual(hash.length, 64);
  strictEqual(notes.length, 1);
  strictEqual(notes[0]?.includes("isn't applied"), true);
  // It crosses to the runner's queue as any other does.
  strictEqual(typeof jobDevcontainerOf(made.devcontainer), "object");
});

void test("names githost and Claude Code set themselves are never a repository's to set", () => {
  for (const name of [
    "PATH",
    "home",
    "LC_ALL",
    "GITHOST_URL",
    "GITHOSTD_TOKEN",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "claude_env_file",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_API_KEY",
    "DISABLE_AUTOUPDATER",
  ])
    ok(isReservedEnv(name), name);
  for (const name of [
    "APP_ENV",
    "NODE_ENV",
    "GOPATH",
    "ANTHROPICX",
    "LANGUAGE",
  ])
    ok(!isReservedEnv(name), name);
});
