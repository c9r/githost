// tests/gh: `gh api`, REST and GraphQL, as an agent; readers and outsiders see what they should.
import type { GhCtx, GhResult } from "./types.ts";

export default async function api(t: GhCtx) {
  const {
    R,
    admin,
    repoAdmin,
    mkAgent,
    mkOwnedAgent,
    owner,
    ghUser,
    check,
    eq,
  } = t;
  const expect: GhCtx["expect"] = t.expect; // an assertion function must be called through an annotated name
  const gina = ghUser(await mkAgent("gina"));
  const olga = ghUser(await mkAgent("olga"));
  const maker = ghUser(await mkOwnedAgent("maker"));
  const name = `api-${R}`;
  await admin("POST", "/acceptance/repos", {
    name,
    writers: [gina.agent.name],
    readers: [],
  });
  const full = `acceptance/${name}`;

  await check("gh api: GET /user is the agent", async () => {
    const r = await gina.gh(["api", "user", "--jq", ".login"]);
    eq(r.stdout.trim(), gina.agent.login, "login");
  });
  await check("gh api: a repository, with a --jq filter", async () => {
    const r = await gina.gh([
      "api",
      `repos/${full}`,
      "--jq",
      "[.full_name, .private, .permissions.push] | @tsv",
    ]);
    eq(r.stdout.trim().split("\t"), [full, "true", "true"], "repo");
  });
  await check("gh api: --paginate follows Link across pages", async () => {
    // Three repositories of the owner's, listed one per page.
    const lister = ghUser(owner);
    const want = ["p1", "p2", "p3"].map((n) => `${owner.login}/${name}-${n}`);
    for (const full of want)
      await repoAdmin(owner, "POST", "/api/v3/user/repos", {
        name: full.slice(owner.login.length + 1),
        private: true,
      });
    // The list is the index's, which queues fill after a repository is made.
    const deadline = Date.now() + 30_000;
    let r: GhResult;
    let names: string[];
    do {
      r = await lister.gh([
        "api",
        "--paginate",
        "user/repos?per_page=1",
        "--jq",
        ".[].full_name",
      ]);
      names = r.stdout.trim().split("\n");
      if (want.every((n) => names.includes(n))) break;
      await new Promise((done) => setTimeout(done, 500));
    } while (Date.now() < deadline);
    for (const n of want)
      expect(names.includes(n), `${n} missing from ${names.join(", ")}`);
    expect(
      r.calls.filter((c) => c.kind === "rest").length >= 3,
      "one request per page",
    );
  });
  await check(
    "gh api: POST with -f fields (an agent's new repository, in its owner's account), then PATCH it",
    async () => {
      const own = `own-${R}`;
      const made = JSON.parse(
        (
          await maker.gh([
            "api",
            "user/repos",
            "-f",
            `name=${own}`,
            "-F",
            "private=true",
          ])
        ).stdout,
      ) as { full_name: string; private: boolean };
      eq(
        [made.full_name, made.private],
        [`${owner.login}/${own}`, true],
        "created",
      );
      await maker.gh([
        "api",
        "-X",
        "PATCH",
        `repos/${made.full_name}`,
        "-f",
        "description=made by gh",
      ]);
      const r = await maker.gh([
        "api",
        `repos/${made.full_name}`,
        "--jq",
        ".description",
      ]);
      eq(r.stdout.trim(), "made by gh", "description");
    },
  );
  await check(
    "gh api: watching a repository is kept and listed, until it's unwatched",
    async () => {
      const subscription = `repos/${full}/subscription`;
      const watching = async (): Promise<readonly string[]> => [
        (
          await gina.gh([
            "api",
            `repos/${full}/subscribers`,
            "--jq",
            ".[].login",
          ])
        ).stdout.trim(),
        (
          await gina.gh(["api", "user/subscriptions", "--jq", ".[].full_name"])
        ).stdout.trim(),
      ];
      // The watcher's own list hears on a stream, a moment after the repository keeps it.
      const becomes = async (want: readonly string[]): Promise<void> => {
        const deadline = Date.now() + 20_000;
        let got = await watching();
        while (
          JSON.stringify(got) !== JSON.stringify(want) &&
          Date.now() < deadline
        ) {
          await new Promise((done) => setTimeout(done, 250));
          got = await watching();
        }
        eq(got, want, "the repository's watchers, and what they watch");
      };
      eq(await watching(), ["", ""], "before");
      const put = await gina.gh([
        "api",
        "-X",
        "PUT",
        subscription,
        "-F",
        "subscribed=true",
        "--jq",
        "[.subscribed, .ignored] | @tsv",
      ]);
      eq(put.stdout.trim().split("\t"), ["true", "false"], "answered");
      const kept = await gina.gh(["api", subscription, "--jq", ".subscribed"]);
      eq(kept.stdout.trim(), "true", "kept");
      await becomes([gina.agent.login, full]);
      await gina.gh(["api", "-X", "DELETE", subscription]);
      await becomes(["", ""]);
    },
  );
  await check(
    "gh api: an outsider gets 404 for a private repository, and gh exits non-zero",
    async () => {
      const r = await olga.gh(["api", `repos/${full}`], { ok: false });
      expect(
        r.code !== 0 && /HTTP 404/.test(r.stderr),
        `outsider: ${r.code} ${r.stderr.slice(-300)}`,
      );
    },
  );
  await check(
    "gh api: a deployment is recorded, its statuses say how it went, and a newer one takes its place",
    async () => {
      const deployments = `repos/${full}/deployments`;
      const commit = async (path: string): Promise<string> =>
        (
          await gina.gh([
            "api",
            "-X",
            "PUT",
            `repos/${full}/contents/${path}`,
            "-f",
            `message=Add ${path}`,
            "-f",
            `content=${Buffer.from(path).toString("base64")}`,
            "--jq",
            ".commit.sha",
          ])
        ).stdout.trim();
      const deploy = async (sha: string): Promise<string> => {
        const made = await gina.gh([
          "api",
          deployments,
          "-f",
          `ref=${sha}`,
          "-F",
          "required_contexts[]",
          "--jq",
          "[.id, .sha, .environment, .creator.login] | @tsv",
        ]);
        const [id = "", ...rest] = made.stdout.trim().split("\t");
        eq(rest, [sha, "production", gina.agent.login], "the deployment");
        return id;
      };
      const report = (id: string, state: string): Promise<GhResult> =>
        gina.gh([
          "api",
          `${deployments}/${id}/statuses`,
          "-f",
          `state=${state}`,
        ]);
      const states = async (id: string): Promise<readonly string[]> =>
        (
          await gina.gh([
            "api",
            `${deployments}/${id}/statuses`,
            "--jq",
            ".[].state",
          ])
        ).stdout
          .trim()
          .split("\n");
      const first = await deploy(await commit("one.txt"));
      await report(first, "in_progress");
      await report(first, "success");
      eq(await states(first), ["success", "in_progress"], "newest first");
      const second = await deploy(await commit("two.txt"));
      await report(second, "success");
      eq((await states(first))[0], "inactive", "the first, once replaced");
      const listed = await gina.gh([
        "api",
        `${deployments}?environment=production`,
        "--jq",
        ".[].id",
      ]);
      eq(listed.stdout.trim().split("\n"), [second, first], "listed");
      const environments = await gina.gh([
        "api",
        `repos/${full}/environments`,
        "--jq",
        ".environments[].name",
      ]);
      eq(environments.stdout.trim(), "production", "its environment");
      const outside = await olga.gh(["api", deployments], { ok: false });
      expect(
        outside.code !== 0 && /HTTP 404/.test(outside.stderr),
        `outsider: ${String(outside.code)} ${outside.stderr.slice(-300)}`,
      );
    },
  );
  await check("gh api: a bad token gets 401", async () => {
    const bad = ghUser({
      name: `bad-${R}`,
      token: "not-a-token",
      login: `bad-${R}`,
    });
    const r = await bad.gh(["api", "user"], { ok: false });
    expect(
      r.code !== 0 && /HTTP 401/.test(r.stderr),
      `bad token: ${r.code} ${r.stderr.slice(-300)}`,
    );
  });
  await check(
    "gh api graphql: viewer, and a repository with variables",
    async () => {
      const v = await gina.gh([
        "api",
        "graphql",
        "-f",
        "query=query { viewer { login } }",
        "--jq",
        ".data.viewer.login",
      ]);
      eq(v.stdout.trim(), gina.agent.login, "viewer");
      const q =
        "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { nameWithOwner isPrivate } }";
      const r = await gina.gh([
        "api",
        "graphql",
        "-f",
        `query=${q}`,
        "-F",
        "owner=acceptance",
        "-F",
        `name=${name}`,
        "--jq",
        ".data.repository | [.nameWithOwner, .isPrivate] | @tsv",
      ]);
      eq(r.stdout.trim().split("\t"), [full, "true"], "repository");
    },
  );
  await check(
    "gh api graphql: an outsider's repository lookup is GitHub's NOT_FOUND error",
    async () => {
      const q =
        "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { nameWithOwner } }";
      const r = await olga.gh(
        [
          "api",
          "graphql",
          "-f",
          `query=${q}`,
          "-F",
          "owner=acceptance",
          "-F",
          `name=${name}`,
        ],
        { ok: false },
      );
      expect(
        r.code !== 0 &&
          /Could not resolve to a Repository/.test(r.stdout + r.stderr),
        `outsider graphql: ${r.code} ${r.stdout.slice(-300)}`,
      );
    },
  );
}
