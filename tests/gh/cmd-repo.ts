// tests/gh: gh repo view / clone / create / edit / list, as a writer, a reader and an outsider; gh label
// list, release list and view, and search --owner, on the same repositories.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GhCtx } from "./types.ts";

export default async function repo(t: GhCtx) {
  const {
    R,
    BASE,
    tmp,
    admin,
    mkAgent,
    mkOwnedAgent,
    owner,
    ghUser,
    check,
    eq,
  } = t;
  const expect: GhCtx["expect"] = t.expect; // an assertion function must be called through an annotated name
  const gina = ghUser(await mkAgent("rgina"));
  const maker = ghUser(await mkOwnedAgent("rmaker"));
  const rita = ghUser(await mkAgent("rrita"));
  const olga = ghUser(await mkAgent("rolga"));
  const name = `repo-${R}`;
  const full = `acceptance/${name}`;
  await admin("POST", "/acceptance/repos", {
    name,
    writers: [gina.agent.name],
    readers: [rita.agent.name],
  });
  // A first commit, pushed with plain git over the same transport gh uses.
  const seed = join(tmp, `seed-${name}`);
  mkdirSync(seed);
  gina.git(["init", "-q", "-b", "main"], seed);
  writeFileSync(
    join(seed, "README.md"),
    `# ${name}\n\nHello from gh's tests.\n`,
  );
  gina.git(["add", "."], seed);
  gina.git(["commit", "-qm", "first"], seed);
  gina.git(["push", "-q", `http://github.localhost/${full}.git`, "main"], seed);

  await check("gh repo view: name and README", async () => {
    const r = await gina.gh(["repo", "view", full]);
    expect(
      r.stdout.includes(full) && r.stdout.includes("Hello from gh's tests."),
      `view:\n${r.stdout}`,
    );
  });
  await check("gh repo view --json: fields from GraphQL", async () => {
    const r = await gina.gh([
      "repo",
      "view",
      full,
      "--json",
      "name,owner,isPrivate,defaultBranchRef,viewerPermission",
    ]);
    const j = JSON.parse(r.stdout) as {
      name: string;
      owner: { login: string };
      isPrivate: boolean;
      defaultBranchRef: { name: string };
      viewerPermission: string;
    };
    eq(
      [
        j.name,
        j.owner.login,
        j.isPrivate,
        j.defaultBranchRef.name,
        j.viewerPermission,
      ],
      [name, "acceptance", true, "main", "WRITE"],
      "json",
    );
  });
  await check("gh repo clone: a writer clones and pushes back", async () => {
    const dir = join(tmp, `clone-${name}`);
    await gina.gh(["repo", "clone", full, dir]);
    eq(
      readFileSync(join(dir, "README.md"), "utf8").split("\n")[0],
      `# ${name}`,
      "README",
    );
    eq(
      gina.git(["remote", "get-url", "origin"], dir),
      `http://github.localhost/${full}.git`,
      "origin",
    );
    writeFileSync(join(dir, "b.txt"), "b\n");
    gina.git(["add", "."], dir);
    gina.git(["commit", "-qm", "second"], dir);
    gina.git(["push", "-q", "origin", "main"], dir);
    const log = await admin<{ agent: string }[]>(
      "GET",
      `/acceptance/repos/${name}/log`,
    );
    eq(log.at(-1)!.agent, gina.agent.name, "push attributed");
  });
  await check(
    "gh repo clone: a reader clones; its push is refused",
    async () => {
      const dir = join(tmp, `clone-reader-${name}`);
      await rita.gh(["repo", "clone", full, dir]);
      expect(
        existsSync(join(dir, "b.txt")),
        "reader's clone has the writer's push",
      );
      writeFileSync(join(dir, "c.txt"), "c\n");
      rita.git(["add", "."], dir);
      rita.git(["commit", "-qm", "reader"], dir);
      let refused = false;
      try {
        rita.git(["push", "-q", "origin", "main"], dir);
      } catch {
        refused = true;
      }
      expect(refused, "reader's push went through");
    },
  );
  await check("gh repo view and clone: an outsider is refused", async () => {
    const v = await olga.gh(["repo", "view", full], { ok: false });
    expect(
      v.code !== 0 && /Could not resolve to a Repository/.test(v.stderr),
      `outsider view: ${v.code} ${v.stderr.slice(-300)}`,
    );
    const c = await olga.gh(
      ["repo", "clone", full, join(tmp, `clone-outsider-${name}`)],
      { ok: false },
    );
    expect(c.code !== 0, "outsider clone succeeded");
  });
  await check(
    "gh repo create --private: an agent's new repository in its owner's account, which it can push to",
    async () => {
      const made = `made-${R}`;
      const r = await maker.gh([
        "repo",
        "create",
        made,
        "--private",
        "--description",
        "from gh",
      ]);
      expect(
        r.stdout.includes(`${owner.login}/${made}`),
        `create: ${r.stdout}`,
      );
      const j = JSON.parse(
        (await maker.gh(["api", `repos/${owner.login}/${made}`])).stdout,
      ) as { full_name: string; private: boolean; description: string };
      eq(
        [j.full_name, j.private, j.description],
        [`${owner.login}/${made}`, true, "from gh"],
        "created",
      );
      const dir = join(tmp, `made-${made}`);
      mkdirSync(dir);
      maker.git(["init", "-q", "-b", "main"], dir);
      writeFileSync(join(dir, "x"), "x\n");
      maker.git(["add", "."], dir);
      maker.git(["commit", "-qm", "x"], dir);
      maker.git(
        [
          "push",
          "-q",
          `http://github.localhost/${owner.login}/${made}.git`,
          "main",
        ],
        dir,
      );
    },
  );
  await check(
    "gh repo create --clone: creates and clones into ./<name>",
    async () => {
      const made = `madec-${R}`;
      const cwd = join(tmp, `create-clone-${R}`);
      mkdirSync(cwd);
      await maker.gh(["repo", "create", made, "--private", "--clone"], { cwd });
      eq(
        maker.git(["remote", "get-url", "origin"], join(cwd, made)),
        `http://github.localhost/${owner.login}/${made}.git`,
        "origin",
      );
    },
  );

  // The person who claimed the host, with gh, and an organization they make.
  const me = ghUser(owner);
  const org = `org-${R}`.toLowerCase();
  const inOrg = `${org}/inorg-${R}`;
  const named = `${owner.login}/named-${R}`;
  const json = async <T>(u: typeof me, args: string[]): Promise<T> =>
    JSON.parse((await u.gh(args)).stdout) as T;
  await check(
    "gh repo create <org>/<name>: in an organization its owner made",
    async () => {
      const made = await fetch(BASE + "/api/orgs", {
        method: "POST",
        headers: {
          authorization: `Bearer ${owner.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ login: org, baseRole: "read" }),
      });
      expect(made.ok, `POST /api/orgs: ${made.status} ${await made.text()}`);
      await me.gh(["repo", "create", inOrg, "--private", "-d", "in the org"]);
      const j = await json<{ full_name: string; private: boolean }>(me, [
        "api",
        `repos/${inOrg}`,
      ]);
      eq([j.full_name, j.private], [inOrg, true], "created");
    },
  );
  await check(
    "gh repo create <owner>/<name>: an agent naming its owner's account",
    async () => {
      await maker.gh(["repo", "create", named, "--private"]);
      const j = await json<{ full_name: string }>(maker, [
        "api",
        `repos/${named}`,
      ]);
      eq(j.full_name, named, "created");
    },
  );
  await check(
    "gh repo edit: an organization's repository, and an agent's owner's",
    async () => {
      await me.gh(["repo", "edit", inOrg, "--description", "edited"]);
      await maker.gh(["repo", "edit", named, "--description", "by the agent"]);
      const a = await json<{ description: string }>(me, [
        "api",
        `repos/${inOrg}`,
      ]);
      const b = await json<{ description: string }>(maker, [
        "api",
        `repos/${named}`,
      ]);
      eq([a.description, b.description], ["edited", "by the agent"], "edited");
    },
  );
  await check(
    "gh repo list: the viewer's own, an organization's, an owner's private ones",
    async () => {
      type Listed = { nameWithOwner: string; isPrivate: boolean }[];
      const mine = await json<Listed>(me, [
        "repo",
        "list",
        "--json",
        "nameWithOwner,isPrivate",
        "--limit",
        "200",
      ]);
      const names = mine.map((r) => r.nameWithOwner);
      expect(
        names.includes(named) && names.includes(`${owner.login}/made-${R}`),
        `gh repo list: ${names.join(" ")}`,
      );
      eq(
        (
          await json<Listed>(me, [
            "repo",
            "list",
            org,
            "--json",
            "nameWithOwner,isPrivate",
          ])
        ).map((r) => [r.nameWithOwner, r.isPrivate]),
        [[inOrg, true]],
        "org's",
      );
      const priv = await json<Listed>(maker, [
        "repo",
        "list",
        owner.login,
        "--private",
        "--json",
        "nameWithOwner",
      ]);
      expect(
        priv.some((r) => r.nameWithOwner === named),
        `--private: ${JSON.stringify(priv)}`,
      );
      expect(
        (await me.gh(["repo", "list", org])).stdout.includes(`inorg-${R}`),
        "gh repo list's table",
      );
    },
  );
  await check(
    "gh label list: in the order made, by name, and --search",
    async () => {
      for (const l of ["zeta", "alpha"])
        await gina.gh(["label", "create", `${l}-${R}`, "-R", full]);
      type Labels = { name: string }[];
      const mine = (l: Labels) =>
        l.map((x) => x.name).filter((x) => x.endsWith(`-${R}`));
      const args = ["label", "list", "-R", full, "--json", "name", "-L", "200"];
      eq(
        mine(await json<Labels>(gina, args)),
        [`zeta-${R}`, `alpha-${R}`],
        "made",
      );
      eq(
        mine(await json<Labels>(gina, [...args, "--sort", "name"])),
        [`alpha-${R}`, `zeta-${R}`],
        "by name",
      );
      eq(
        mine(await json<Labels>(gina, [...args, "--search", `zeta-${R}`])),
        [`zeta-${R}`],
        "search",
      );
      expect(
        (await gina.gh(["label", "list", "-R", full])).stdout.includes(
          `zeta-${R}`,
        ),
        "gh label list's table",
      );
    },
  );
  await check("gh release list and view: the latest, by its tag", async () => {
    await gina.gh([
      "release",
      "create",
      "v1",
      "-R",
      full,
      "--title",
      "One",
      "--notes",
      "the first",
    ]);
    const list = (await gina.gh(["release", "list", "-R", full])).stdout;
    expect(
      list.includes("One") && list.includes("v1") && list.includes("Latest"),
      `gh release list:\n${list}`,
    );
    const view = (await gina.gh(["release", "view", "v1", "-R", full])).stdout;
    expect(
      view.includes("One") && view.includes("the first"),
      `gh release view:\n${view}`,
    );
  });
  await check(
    "gh search issues --owner: an owner's issues, and no other owner's",
    async () => {
      const word = `zebra${R}`.toLowerCase();
      await gina.gh([
        "issue",
        "create",
        "-R",
        full,
        "-t",
        `Find ${word}`,
        "-b",
        "x",
      ]);
      type Found = { title: string }[];
      const t0 = Date.now();
      let found: Found = [];
      // The search reads each Tenant's index, which takes the new issue in shortly after.
      while (Date.now() - t0 < 60_000) {
        found = await json<Found>(gina, [
          "search",
          "issues",
          word,
          "--owner",
          "acceptance",
          "--json",
          "title",
        ]);
        if (found.length > 0) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      eq(
        found.map((f) => f.title),
        [`Find ${word}`],
        "--owner acceptance",
      );
      eq(
        await json<Found>(gina, [
          "search",
          "issues",
          word,
          "--owner",
          owner.login,
          "--json",
          "title",
        ]),
        [],
        "another owner",
      );
    },
  );
}
