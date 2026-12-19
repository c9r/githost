#!/usr/bin/env node
// The gate's proof of `pnpm selfhost` (scripts/selfhost-system.ts), as far as it goes without a
// Cloudflare account: everything the command decides before its first `cf` call, and the modules
// it is built from.
//
// 1. Its refusals before the account: a missing or malformed flag, a secrets folder inside the
//    checkout, no sign-in provider, one key of a provider's pair, OIDC without its issuer, one of
//    Stripe's two secrets without the other, a --ref below the rollback floor. Each exits 1, names what
//    to fix, prints no secret's value, and never reaches `cf`.
// 2. A setup it accepts gets as far as the account and no further: `cf` here points at a port
//    nothing answers on, so it fails there, having written nothing to the secrets folder.
// 3. The unit tests of its modules (scripts/selfhost/*.test.ts): deploy order, DNS, the checkout
//    lock, image builds, key rotation, the version check, zones, the secrets folder; and `pnpm
//    backup`'s (tests/backup/*.test.ts): where an export keeps its objects, and its client's limits.
// 4. Image tags, and the images workflow against every image a Worker's resources name.
//
// What it doesn't prove: `--plan` and the deploy themselves. They read a real account from their
// first step, and the API stand-in (scripts/selfhost/dry-api.ts) has none of KV, API tokens, DNS
// records or image listings, which they read; a plan also builds all eight Workers, minutes each.
// The suite used to drive the old one-Worker deploy script (removed with the gateway) against that
// stand-in. `pnpm selfhost` no longer runs it, and it can't deploy this tree (the web UI's config
// needs the split system's instance), so testing it proved nothing about what operators run.
//
//   node tests/selfhost/run.ts   (--no-build, which the gate passes, is accepted: nothing builds)
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { RESOURCES } from "../../config/all-resources.ts";
import { ROLLBACK_FLOOR } from "../../config/rollback-floor.ts";
import { WORKERS } from "../../config/workers.ts";
import {
  dockerfileInputs,
  ignoredInputs,
  imageTag,
  root,
} from "../../scripts/selfhost/images.ts";

const dir = mkdtempSync(join(tmpdir(), "githost-selfhost-test-"));
let failures = 0;
const t0 = Date.now();

async function check(name: string, fn: () => void | Promise<void>) {
  const t = Date.now();
  try {
    await fn();
    console.log(`ok   ${name} (${((Date.now() - t) / 1000).toFixed(0)} s)`);
  } catch (e) {
    failures++;
    console.log(
      `FAIL ${name}\n     ${(e as Error).message.split("\n").join("\n     ")}`,
    );
  }
}
function assert(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const eqSet = (a: string[], b: string[], what: string) => {
  const x = [...a].sort().join(", ");
  const y = [...b].sort().join(", ");
  assert(x === y, `${what}: got [${x}], want [${y}]`);
};

/** What one run of `pnpm selfhost` printed, and how it ended. */
interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** What git says in this checkout, or "" when it fails. */
function git(...args: string[]): string {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
}

/**
 * A folder whose `git` makes no worktree and is git otherwise. `--ref` hands over to a worktree's own
 * `pnpm selfhost`, so a run that should have been refused, and wasn't, stops here instead.
 */
const noWorktree = join(dir, "bin");
mkdirSync(noWorktree);
writeFileSync(
  join(noWorktree, "git"),
  `#!/bin/sh
if [ "$1" = worktree ]; then echo "tests/selfhost makes no worktree" >&2; exit 1; fi
PATH="\${PATH#*:}" exec git "$@"
`,
  { mode: 0o755 },
);

/** The step that makes the first `cf` call: a run that prints it has reached the account. */
const ACCOUNT_STEP = "▸ Cloudflare account";

/**
 * One run of `pnpm selfhost` with `args`. Its `cf` is pointed at a loopback port nothing listens
 * on, under a profile no one signed in to, so a run that gets past its own checks fails at the
 * account instead of reading a real one. The default secrets folder is this run's own.
 */
function selfhost(args: string[]): Run {
  const r = spawnSync(
    process.execPath,
    [join(root, "scripts/selfhost-system.ts"), ...args],
    {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${noWorktree}:${process.env.PATH ?? ""}`,
        XDG_CONFIG_HOME: join(dir, "xdg"),
        CLOUDFLARE_AUTH_PROFILE: "githost-selfhost-test",
        CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:9/client/v4",
        CLOUDFLARE_API_TOKEN: "",
        CLOUDFLARE_ACCOUNT_ID: "",
      },
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** A secrets folder holding `files` (name to contents), outside the checkout. */
function secretsFolder(name: string, files: Record<string, string>): string {
  const d = join(dir, name);
  mkdirSync(d, { recursive: true, mode: 0o700 });
  for (const [f, body] of Object.entries(files))
    writeFileSync(join(d, f), body, { mode: 0o600 });
  return d;
}

/** A config file with `body`, so the checkout's own githost.config.jsonc is never read. */
function configFile(name: string, body: object = {}): string {
  const f = join(dir, `${name}.jsonc`);
  writeFileSync(f, JSON.stringify(body));
  return f;
}

/** The flags of a run that would pass every check of its own. */
const base = (secrets: string, config = configFile("plain")) => [
  "--plan",
  "--host",
  "git.example.com",
  "--prefix",
  "gh",
  "--config",
  config,
  "--secrets-dir",
  secrets,
];

/** `r` stopped with exit 1 before the account, saying `said`, and printing none of `values`. */
function refused(r: Run, said: RegExp, values: string[] = []): void {
  const out = `${r.stdout}\n${r.stderr}`;
  assert(r.code === 1, `exited ${String(r.code)}, not 1:\n${out}`);
  assert(said.test(r.stderr), `didn't say ${String(said)}:\n${out}`);
  assert(!out.includes(ACCOUNT_STEP), `reached the account first:\n${out}`);
  for (const v of values)
    assert(!out.includes(v), `printed a secret's value:\n${out}`);
}

const GITHUB =
  "GITHUB_CLIENT_ID=Iv1.selfhosttest\nGITHUB_CLIENT_SECRET=ghsecret-selfhost-test\n";

// 1. Refusals before the account.

await check(
  "flags: no host, a bad prefix, an unknown environment or a bad namespace is refused before cf runs",
  () => {
    const s = secretsFolder("flags", { "githost-auth.prod.env": GITHUB });
    const cfg = configFile("flags");
    refused(selfhost(["--plan", "--prefix", "gh"]), /--host <hostname>/);
    refused(
      selfhost([
        "--plan",
        "--host",
        "https://git.example.com/",
        "--prefix",
        "gh",
      ]),
      /--host <hostname>/,
    );
    refused(
      selfhost(["--plan", "--host", "git.example.com"]),
      /--prefix <name>/,
    );
    refused(
      selfhost(["--plan", "--host", "git.example.com", "--prefix", "Gh_1"]),
      /--prefix <name>/,
    );
    refused(
      selfhost([...base(s, cfg), "--env", "dev"]),
      /--env is prod or staging/,
    );
    refused(selfhost([...base(s, cfg), "--namespace", "0"]), /--namespace/);
  },
);

await check("the secrets folder: refused inside the checkout", () => {
  refused(
    selfhost(base(join(root, ".cloudflare", "selfhost-test-secrets"))),
    /is inside the checkout/,
  );
  assert(
    !existsSync(join(root, ".cloudflare", "selfhost-test-secrets")),
    "the folder was made inside the checkout",
  );
});

await check(
  "sign-in: no provider stops the run, naming the file; one key of a pair names the other; no value printed",
  () => {
    const none = secretsFolder("signin-none", {});
    refused(
      selfhost(base(none)),
      new RegExp(
        `no sign-in provider: .*${join(none, "githost-auth.prod.env")}`,
      ),
    );
    // --env staging reads the staging file, not prod's.
    const prodOnly = secretsFolder("signin-prod-only", {
      "githost-auth.prod.env": GITHUB,
    });
    refused(
      selfhost([...base(prodOnly), "--env", "staging"]),
      /githost-auth\.staging\.env/,
    );
    const half = secretsFolder("signin-half", {
      "githost-auth.prod.env": "GOOGLE_CLIENT_ID=only-the-id-selfhost-test\n",
    });
    refused(
      selfhost(base(half)),
      /has GOOGLE_CLIENT_ID but not GOOGLE_CLIENT_SECRET/,
      ["only-the-id-selfhost-test"],
    );
  },
);

await check("OIDC sign-in without its issuer in the config is refused", () => {
  const s = secretsFolder("oidc", {
    "githost-auth.prod.env":
      "OIDC_CLIENT_ID=oidc-id-selfhost-test\nOIDC_CLIENT_SECRET=oidc-secret-selfhost-test\n",
  });
  refused(
    selfhost(
      base(s, configFile("oidc", { signin: { oidc: { name: "Okta" } } })),
    ),
    /OIDC sign-in needs its issuer/,
    ["oidc-id-selfhost-test", "oidc-secret-selfhost-test"],
  );
});

await check(
  "billing: one of Stripe's two secrets without the other is refused, naming both; no value printed",
  () => {
    const s = secretsFolder("stripe-half", {
      "githost-auth.prod.env": `${GITHUB}STRIPE_SECRET_KEY=sk_live_selfhost_test\n`,
    });
    refused(
      selfhost(base(s)),
      /has STRIPE_SECRET_KEY but not STRIPE_WEBHOOK_SECRET/,
      ["sk_live_selfhost_test", "ghsecret-selfhost-test"],
    );
  },
);

await check(
  "--only: an unknown Worker, one without --keep-live, or --new-images of another Worker's are refused before cf runs",
  () => {
    const s = secretsFolder("only", { "githost-auth.prod.env": GITHUB });
    const deploy = base(s).filter((a) => a !== "--plan");
    refused(
      selfhost([...deploy, "--only", "gh-nope"]),
      /--only gh-nope: one Worker/,
    );
    refused(selfhost([...deploy, "--only", "repo"]), /goes with --keep-live/);
    refused(
      selfhost([
        ...deploy,
        "--keep-live",
        "--keep-images",
        "--only",
        "gh-repo",
        "--new-images",
        "runner",
      ]),
      /--new-images runner: not gh-repo's images \(it runs none\)/,
    );
  },
);

await check(
  "--ref: a commit below the rollback floor is refused before cf runs, and so is --ref with --remove",
  () => {
    const s = secretsFolder("ref", { "githost-auth.prod.env": GITHUB });
    // The floor's first parent is below it, wherever the floor stands.
    const below = `${ROLLBACK_FLOOR.commit}^1`;
    if (git("rev-parse", "--verify", "--quiet", `${below}^{commit}`) === "") {
      // A shallow clone, as GitHub's checkout makes, has neither: fetch the two.
      const shallow = git("rev-parse", "--is-shallow-repository") === "true";
      git(
        "fetch",
        "--quiet",
        ...(shallow ? ["--depth=2"] : []),
        "origin",
        ROLLBACK_FLOOR.commit,
      );
    }
    const sha = git("rev-parse", "--verify", "--quiet", `${below}^{commit}`);
    assert(
      sha !== "",
      `the floor's parent ${below} isn't in this clone, and origin didn't give it`,
    );
    refused(
      selfhost([...base(s), "--ref", sha]),
      /is below the rollback floor/,
    );
    refused(selfhost([...base(s), "--ref", sha, "--remove"]), /no --ref/);
  },
);

// 2. A setup it accepts.

await check(
  "a setup it accepts reaches the account and stops there, having written nothing to the secrets folder",
  () => {
    const s = secretsFolder("accepted", {
      "githost-auth.prod.env": `${GITHUB}STRIPE_SECRET_KEY=sk_live_selfhost_test\nSTRIPE_WEBHOOK_SECRET=whsec_selfhost_test\n`,
    });
    const r = selfhost(base(s));
    const out = `${r.stdout}\n${r.stderr}`;
    assert(r.code === 1, `exited ${String(r.code)}:\n${out}`);
    assert(out.includes(ACCOUNT_STEP), `never reached the account:\n${out}`);
    assert(
      /cf zones list/.test(r.stderr),
      `didn't fail at the account:\n${out}`,
    );
    for (const v of [
      "ghsecret-selfhost-test",
      "sk_live_selfhost_test",
      "whsec_selfhost_test",
    ])
      assert(!out.includes(v), `printed a secret's value:\n${out}`);
    eqSet(readdirSync(s), ["githost-auth.prod.env"], "the secrets folder");
  },
);

// 3. Its modules' own tests.

await check(
  "the unit tests of pnpm selfhost's modules and pnpm backup's",
  () => {
    // node passes a pattern that matches no file, so a folder that moved would go untested.
    const files = ["scripts/selfhost/*.test.ts", "tests/backup/*.test.ts"].map(
      (pattern) => {
        const found = globSync(pattern, { cwd: root });
        assert(found.length > 0, `no test file matches ${pattern}`);
        return found;
      },
    );
    try {
      execFileSync(
        process.execPath,
        ["--test", "--test-reporter=dot", ...files.flat()],
        { cwd: root, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
      );
    } catch (x) {
      const e = x as Error & { stdout: string; stderr: string };
      throw new Error(
        `${e.stdout}\n${e.stderr}`.trim().split("\n").slice(-30).join("\n"),
      );
    }
  },
);

// 4. Images.

/** Every image a Worker's production resources name, its Dockerfile relative to the checkout. */
const images = WORKERS.flatMap((w) =>
  RESOURCES[w.role]("production").containers.map((c) => ({
    key: c.key,
    dockerfile: relative(root, resolve(root, w.dir, c.dockerfile)),
    target: c.target,
  })),
);

await check(
  "image tags: every Dockerfile input is hashed; a change to one changes the tag",
  () => {
    assert(images.length > 0, "no Worker names an image");
    // The workspace as cargo sees it: each member's directory, and the members it depends on by path.
    type Member = {
      name: string;
      manifest_path: string;
      dependencies: { path?: string }[];
    };
    const metadata = JSON.parse(
      execFileSync(
        "cargo",
        ["metadata", "--format-version", "1", "--no-deps", "--offline"],
        {
          cwd: root,
          encoding: "utf8",
        },
      ),
    ) as { packages: Member[] };
    const dirOf = (manifest: string): string =>
      relative(root, resolve(manifest, ".."));
    const members = metadata.packages.map((m) => ({
      dir: dirOf(m.manifest_path),
      deps: m.dependencies.flatMap((d) =>
        d.path === undefined ? [] : [relative(root, d.path)],
      ),
    }));
    for (const { dockerfile: df } of images) {
      const inputs = dockerfileInputs(df);
      // The hash reads the Dockerfile; the build reads the context .dockerignore leaves it.
      const ignored = ignoredInputs(df);
      assert(
        ignored.length === 0,
        `${df}: .dockerignore leaves out ${ignored.join(", ")}, which it copies`,
      );
      assert(inputs.includes(df), `${df}: not among its own inputs`);
      assert(/^src-[0-9a-f]{24}$/.test(imageTag(df)), `tag ${imageTag(df)}`);
      const own = members.find((m) => m.dir === dirOf(join(root, df)));
      if (own === undefined) {
        // An image no crate builds (the backup's: Node running scripts as they are). Hashing the
        // workspace's manifests would move its tag on every Rust change for nothing; what it needs is
        // that every module a copied script imports is copied, and hashed, too.
        for (const p of inputs.filter((i) => i.endsWith(".ts")))
          for (const [, spec = ""] of readFileSync(
            join(root, p),
            "utf8",
          ).matchAll(/\bfrom\s+"(\.{1,2}\/[^"]+)"/g)) {
            const dep = relative(
              root,
              resolve(root, dirOf(join(root, p)), spec),
            );
            assert(
              inputs.includes(dep),
              `${df}: ${p} imports ${dep}, which isn't among its inputs`,
            );
          }
        continue;
      }
      for (const p of ["Cargo.toml", "Cargo.lock"])
        assert(
          inputs.includes(p),
          `${df}: ${p} not among inputs [${inputs.join(",")}]`,
        );
      // Its binary's crate and every crate it reaches by path are hashed whole, so a change to any of
      // them moves the tag; every other member at least by its manifest, which the build needs.
      const whole = new Set<string>();
      const reach = (dir: string): void => {
        if (whole.has(dir)) return;
        whole.add(dir);
        for (const d of members.find((m) => m.dir === dir)?.deps ?? [])
          reach(d);
      };
      reach(own.dir);
      for (const dir of whole)
        assert(
          inputs.includes(dir),
          `${df}: ${dir}, which it's built from, isn't hashed whole`,
        );
      for (const { dir } of members)
        assert(
          inputs.includes(dir) || inputs.includes(`${dir}/Cargo.toml`),
          `${df}: workspace member ${dir} isn't among its inputs`,
        );
    }
    // A scratch context: .dockerignore's last matching rule decides, for a path or a parent of it.
    const ctx = join(dir, "ignore");
    mkdirSync(join(ctx, "d"), { recursive: true });
    writeFileSync(
      join(ctx, "Dockerfile"),
      "FROM x\nCOPY a.txt b.txt d/c.txt d/e.txt /src/\n",
    );
    writeFileSync(join(ctx, ".dockerignore"), "*\n!a.txt\n!d/\nd/e.*\n");
    eqSet(ignoredInputs("Dockerfile", ctx), ["b.txt", "d/e.txt"], "ignored");
    // A scratch repository: COPY sources are inputs, --from copies aren't, COPY . is refused.
    const g = join(dir, "repo");
    execFileSync("git", ["init", "-q", g]);
    const w = (p: string, s: string) => writeFileSync(join(g, p), s);
    w(
      "Dockerfile",
      "FROM x AS b\nCOPY a.txt \\\n  b.txt /src/\nCOPY --from=b /out /out\nRUN true\n",
    );
    w("a.txt", "1");
    w("b.txt", "1");
    const commit = () =>
      execFileSync("git", [
        "-C",
        g,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-qam",
        "c",
      ]);
    execFileSync("git", ["-C", g, "add", "."]);
    commit();
    eqSet(
      dockerfileInputs("Dockerfile", g),
      ["Dockerfile", "a.txt", "b.txt"],
      "inputs",
    );
    const before = imageTag("Dockerfile", g);
    w("b.txt", "2");
    commit();
    assert(
      imageTag("Dockerfile", g) !== before,
      "changing a COPYed file kept the tag",
    );
    const t = imageTag("Dockerfile", g);
    w("c.txt", "unrelated");
    execFileSync("git", ["-C", g, "add", "."]);
    commit();
    assert(
      imageTag("Dockerfile", g) === t,
      "an unrelated file changed the tag",
    );
    assert(
      imageTag("Dockerfile", g, "web") !== t &&
        imageTag("Dockerfile", g, "web") !== imageTag("Dockerfile", g, "other"),
      "a stage's tag isn't its own",
    );
    assert(
      imageTag("Dockerfile", g, undefined) === t,
      "no stage changed the Dockerfile's own tag",
    );
    w("Dockerfile", "FROM x\nCOPY . /src\n");
    let threw = false;
    try {
      dockerfileInputs("Dockerfile", g);
    } catch {
      threw = true;
    }
    assert(threw, "COPY . wasn't refused");
  },
);

await check(
  "the images workflow builds every image a Worker's resources name, for linux/amd64, into the account's registry under images.ts's tag",
  () => {
    const wf = readFileSync(join(root, ".github/workflows/images.yml"), "utf8");
    for (const img of images)
      assert(
        wf.includes(`key: ${img.key}`) &&
          wf.includes(`dockerfile: ${img.dockerfile}`),
        `images.yml doesn't build ${img.key} (${img.dockerfile})`,
      );
    for (const img of images.filter((i) => i.target !== undefined))
      assert(
        wf.includes(`key: ${img.key}`) && wf.includes(`target: ${img.target}`),
        `images.yml doesn't build ${img.key}'s stage ${img.target ?? ""}`,
      );
    assert(
      wf.includes(
        "images.ts tag ${{ matrix.dockerfile }} ${{ matrix.target }}",
      ) && wf.includes("target: ${{ matrix.target }}"),
      "images.yml doesn't tag and build a stage as images.ts does",
    );
    assert(
      wf.includes("node scripts/selfhost/images.ts tag") &&
        wf.includes(
          "registry.cloudflare.com/${CLOUDFLARE_ACCOUNT_ID}/githost-${{ matrix.key }}:${src}",
        ),
      "images.yml doesn't push to the account's registry under images.ts's tag",
    );
    assert(
      /platforms:\s*linux\/amd64/.test(wf) &&
        /provenance:\s*false/.test(wf) &&
        !/ghcr/i.test(wf),
      "images.yml doesn't build one plain linux/amd64 manifest, or names GHCR",
    );
  },
);

if (failures === 0) rmSync(dir, { recursive: true, force: true });
console.log(
  `\nselfhost: ${failures > 0 ? `${failures} failed (logs in ${dir})` : "all passed"} in ${((Date.now() - t0) / 1000).toFixed(0)} s`,
);
process.exit(failures > 0 ? 1 : 0);
