// tests/gh: gh repo view / clone / create, as a writer, a reader and an outsider.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GhCtx } from "./types.ts";

export default async function repo(t: GhCtx) {
  const { R, tmp, admin, mkAgent, mkOwnedAgent, owner, ghUser, check, eq } = t;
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
}
