// tests/gh: `gh api`, REST and GraphQL, as an agent; readers and outsiders see what they should.
import type { GhCtx } from "./types.ts";

export default async function api(t: GhCtx) {
  const { R, admin, mkAgent, ghUser, check, checkUnlessPending, eq } = t;
  const expect: GhCtx["expect"] = t.expect; // an assertion function must be called through an annotated name
  const gina = ghUser(await mkAgent("gina"));
  const olga = ghUser(await mkAgent("olga"));
  const name = `api-${R}`;
  await admin("POST", "/acceptance/repos", {
    name,
    writers: [gina.agent.name],
    readers: [],
  });
  const full = `acceptance/${name}`;

  await check("gh api: GET /user is the agent", async () => {
    const r = await gina.gh(["api", "user", "--jq", ".login"]);
    eq(r.stdout.trim(), gina.agent.name, "login");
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
    // Two more repositories the agent can see, listed one per page.
    for (const n of ["p1", "p2"])
      await admin("POST", "/acceptance/repos", {
        name: `${name}-${n}`,
        writers: [gina.agent.name],
        readers: [],
      });
    const r = await gina.gh([
      "api",
      "--paginate",
      "user/repos?per_page=1",
      "--jq",
      ".[].full_name",
    ]);
    const names = r.stdout.trim().split("\n").sort();
    for (const n of [full, `${full}-p1`, `${full}-p2`])
      expect(names.includes(n), `${n} missing from ${names.join(", ")}`);
    expect(
      r.calls.filter((c) => c.kind === "rest").length >= 3,
      "one request per page",
    );
  });
  await check(
    "gh api: POST with -f fields (a repository of the agent's own), then PATCH it",
    async () => {
      const own = `own-${R}`;
      const made = JSON.parse(
        (
          await gina.gh([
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
        [`${gina.agent.name}/${own}`, true],
        "created",
      );
      await gina.gh([
        "api",
        "-X",
        "PATCH",
        `repos/${made.full_name}`,
        "-f",
        "description=made by gh",
      ]);
      const r = await gina.gh([
        "api",
        `repos/${made.full_name}`,
        "--jq",
        ".description",
      ]);
      eq(r.stdout.trim(), "made by gh", "description");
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
  await checkUnlessPending(
    "api:graphql",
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
      eq(v.stdout.trim(), gina.agent.name, "viewer");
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
  await checkUnlessPending(
    "api:graphql",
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
