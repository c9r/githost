// tests/gh: gh project create / list / view / field-list / field-create / item-add / item-create /
// item-edit / item-list / delete, against the person who claimed the host (their own Projects).
import type { GhCtx } from "./types.ts";

interface Made {
  number: number;
  id: string;
  title: string;
}
interface Listed {
  projects: { number: number; title: string }[];
  totalCount: number;
}
interface Field {
  id: string;
  name: string;
  type: string;
  options?: { id: string; name: string }[];
}
interface Item {
  id: string;
  title: string;
  content: { type: string; title: string; id?: string; url?: string };
  status?: string;
  note?: string;
}

export default async function project(t: GhCtx) {
  const { R, owner, ghUser, check, eq } = t;
  const expect: GhCtx["expect"] = t.expect; // an assertion function must be called through an annotated name
  const me = ghUser(owner);
  const login = owner.login;
  const json = async <T>(args: string[]): Promise<T> =>
    JSON.parse((await me.gh([...args, "--format", "json"])).stdout) as T;
  const title = `Board ${R}`;
  let made: Made | undefined;
  const mustMade = (): Made => {
    expect(made !== undefined, "no Project made");
    return made;
  };

  await check("gh project create: the owner's next Project", async () => {
    made = await json<Made>([
      "project",
      "create",
      "--owner",
      login,
      "--title",
      title,
    ]);
    eq(made.title, title, "title");
    expect(made.id.startsWith("PVT_"), `id: ${made.id}`);
  });

  await check("gh project list: it, with the owner's others", async () => {
    const l = await json<Listed>(["project", "list", "--owner", login]);
    const p = mustMade();
    expect(
      l.projects.some((x) => x.number === p.number && x.title === title),
      `list: ${JSON.stringify(l)}`,
    );
  });

  await check("gh project view: its title and number", async () => {
    const p = mustMade();
    const v = await json<Made>([
      "project",
      "view",
      String(p.number),
      "--owner",
      login,
    ]);
    eq([v.number, v.title, v.id], [p.number, title, p.id], "view");
  });

  let status: Field | undefined;
  let note: Field | undefined;
  await check(
    "gh project field-list and field-create: GitHub's built-ins, then a text field",
    async () => {
      const p = mustMade();
      note = await json<Field>([
        "project",
        "field-create",
        String(p.number),
        "--owner",
        login,
        "--name",
        "Note",
        "--data-type",
        "TEXT",
      ]);
      const l = await json<{ fields: Field[] }>([
        "project",
        "field-list",
        String(p.number),
        "--owner",
        login,
      ]);
      const names = l.fields.map((f) => f.name);
      for (const n of ["Title", "Status", "Note"])
        expect(names.includes(n), `fields: ${names.join(", ")}`);
      status = l.fields.find((f) => f.name === "Status");
      eq(
        status?.options?.map((o) => o.name),
        ["Todo", "In Progress", "Done"],
        "Status options",
      );
    },
  );

  let issueItem: Item | undefined;
  let draftItem: Item | undefined;
  await check(
    "gh project item-add and item-create: an issue by URL, and a draft",
    async () => {
      const p = mustMade();
      const repo = `proj-${R}`;
      await me.gh(["repo", "create", repo, "--private"]);
      const url = (
        await me.gh([
          "issue",
          "create",
          "-R",
          `${login}/${repo}`,
          "-t",
          "Plan the board",
          "-b",
          "From gh",
        ])
      ).stdout.trim();
      issueItem = await json<Item>([
        "project",
        "item-add",
        String(p.number),
        "--owner",
        login,
        "--url",
        url,
      ]);
      eq(
        [issueItem.content.type, issueItem.content.title],
        ["Issue", "Plan the board"],
        "issue item",
      );
      draftItem = await json<Item>([
        "project",
        "item-create",
        String(p.number),
        "--owner",
        login,
        "--title",
        "A draft",
        "--body",
        "Its body",
      ]);
      eq(draftItem.content.type, "DraftIssue", "draft item");
    },
  );

  await check(
    "gh project item-edit: Status and a text value by ids, a draft's title, then item-list shows them",
    async () => {
      const p = mustMade();
      const done = status?.options?.find((o) => o.name === "Done");
      expect(
        issueItem !== undefined &&
          draftItem !== undefined &&
          status !== undefined &&
          note !== undefined &&
          done !== undefined,
        "earlier checks failed",
      );
      await me.gh([
        "project",
        "item-edit",
        "--id",
        issueItem.id,
        "--project-id",
        p.id,
        "--field-id",
        status.id,
        "--single-select-option-id",
        done.id,
      ]);
      await me.gh([
        "project",
        "item-edit",
        "--id",
        issueItem.id,
        "--project-id",
        p.id,
        "--field-id",
        note.id,
        "--text",
        "first",
      ]);
      const draftId = draftItem.content.id ?? "";
      expect(draftId.startsWith("DI_"), `draft id: ${draftId}`);
      await me.gh([
        "project",
        "item-edit",
        "--id",
        draftId,
        "--title",
        "A draft, renamed",
      ]);
      const l = await json<{ items: Item[] }>([
        "project",
        "item-list",
        String(p.number),
        "--owner",
        login,
      ]);
      const got = l.items.find((i) => i.id === issueItem?.id);
      eq([got?.status, got?.note], ["Done", "first"], "issue's values");
      eq(
        l.items.find((i) => i.id === draftItem?.id)?.content.title,
        "A draft, renamed",
        "draft's title",
      );
      await me.gh([
        "project",
        "item-edit",
        "--id",
        issueItem.id,
        "--project-id",
        p.id,
        "--field-id",
        note.id,
        "--clear",
      ]);
    },
  );

  await check("gh project delete: it's gone", async () => {
    const p = mustMade();
    await me.gh(["project", "delete", String(p.number), "--owner", login]);
    const r = await me.gh(
      ["project", "view", String(p.number), "--owner", login],
      { ok: false },
    );
    expect(r.code !== 0, "viewed after delete");
  });
}
