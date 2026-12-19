// tests/gh: gh project create / list / view / field-list / field-create / item-add / item-create /
// item-edit / item-list / delete, and an item following its issue (gh issue edit, close), against the person who claimed the host (their own Projects).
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
/** item-add's and item-create's answer (gh's JSONProjectItem). */
interface Added {
  id: string;
  title: string;
  type: string;
}
/** item-list's items. */
interface Item {
  id: string;
  title: string;
  content: { type: string; title: string; id?: string };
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
  const graphql = async <T>(query: string, args: string[]): Promise<T> =>
    (
      JSON.parse(
        (await me.gh(["api", "graphql", "-f", `query=${query}`, ...args]))
          .stdout,
      ) as { data: T }
    ).data;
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

  let issueItem: Added | undefined;
  let draftItem: Added | undefined;
  let issueUrl = "";
  await check(
    "gh project item-add and item-create: an issue by URL, and a draft",
    async () => {
      const p = mustMade();
      const repo = `proj-${R}`;
      await me.gh(["repo", "create", repo, "--private"]);
      issueUrl = (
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
      issueItem = await json<Added>([
        "project",
        "item-add",
        String(p.number),
        "--owner",
        login,
        "--url",
        issueUrl,
      ]);
      eq(
        [issueItem.type, issueItem.title],
        ["Issue", "Plan the board"],
        `issue item ${JSON.stringify(issueItem)}`,
      );
      draftItem = await json<Added>([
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
      eq(
        [draftItem.type, draftItem.title],
        ["DraftIssue", "A draft"],
        `draft item ${JSON.stringify(draftItem)}`,
      );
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
      const listed = async () =>
        (
          await json<{ items: Item[] }>([
            "project",
            "item-list",
            String(p.number),
            "--owner",
            login,
          ])
        ).items;
      // The draft's own id (DI_), which item-edit takes for its title and body.
      const draftId =
        (await listed()).find((i) => i.content.type === "DraftIssue")?.content
          .id ?? draftItem.id;
      expect(draftId.startsWith("DI_"), `draft id: ${draftId}`);
      await me.gh([
        "project",
        "item-edit",
        "--id",
        draftId,
        "--title",
        "A draft, renamed",
      ]);
      const items = await listed();
      const got = items.find((i) => i.id === issueItem?.id);
      eq(
        [got?.status, got?.note],
        ["Done", "first"],
        `issue's values ${JSON.stringify(items)}`,
      );
      eq(
        items.find((i) => i.content.type === "DraftIssue")?.content.title,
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

  await check(
    "gh issue edit and close: the item follows its issue, and closing sets Status to Done",
    async () => {
      const p = mustMade();
      const todo = status?.options?.find((o) => o.name === "Todo");
      expect(
        issueItem !== undefined && status !== undefined && todo !== undefined,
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
        todo.id,
      ]);
      // By number and -R: a URL argument sends gh to the URL's host without its port.
      const [repoPath, number] = issueUrl.split("/issues/");
      const nwo = repoPath?.split("/").slice(-2).join("/") ?? "";
      const n = number ?? "";
      await me.gh([
        "issue",
        "edit",
        n,
        "-R",
        nwo,
        "-t",
        "Plan the board, renamed",
      ]);
      await me.gh(["issue", "close", n, "-R", nwo]);
      // One queue hop: the issue's Repo tells the Project from its alarm.
      let got: Item | undefined;
      for (let i = 0; i < 50; i++) {
        const { items } = await json<{ items: Item[] }>([
          "project",
          "item-list",
          String(p.number),
          "--owner",
          login,
        ]);
        got = items.find((x) => x.id === issueItem?.id);
        if (got?.status === "Done") break;
        await new Promise((r) => setTimeout(r, 200));
      }
      eq(
        [got?.title, got?.status],
        ["Plan the board, renamed", "Done"],
        `item ${JSON.stringify(got)}`,
      );
      // gh issue view's Projects: the issue's Repo keeps which Projects it's in and the Status.
      const viewed = JSON.parse(
        (await me.gh(["issue", "view", n, "-R", nwo, "--json", "projectItems"]))
          .stdout,
      ) as { projectItems: { title: string; status: { name: string } }[] };
      eq(
        viewed.projectItems.map((i) => [i.title, i.status.name]),
        [[title, "Done"]],
        `gh issue view's projectItems ${JSON.stringify(viewed)}`,
      );
    },
  );

  await check(
    "gh api: a Project's views, GitHub's REST to make one and GraphQL to read them",
    async () => {
      const p = mustMade();
      const made = JSON.parse(
        (
          await me.gh([
            "api",
            "--method",
            "POST",
            `users/${login}/projectsV2/${String(p.number)}/views`,
            "-f",
            "name=Sprint Board",
            "-f",
            "layout=board",
            "-f",
            "filter=is:open",
          ])
        ).stdout,
      ) as { number: number; layout: string; vertical_group_by: number[] };
      eq(
        [made.layout, made.vertical_group_by.length],
        ["board", 1],
        `the made view ${JSON.stringify(made)}`,
      );
      const read = JSON.parse(
        (
          await me.gh([
            "api",
            "graphql",
            "-f",
            `query=query{user(login:"${login}"){projectV2(number:${String(p.number)}){views(first:10){nodes{number name layout filter verticalGroupByFields(first:1){nodes{... on ProjectV2SingleSelectField{name}}}}}}}}`,
          ])
        ).stdout,
      ) as {
        data: {
          user: {
            projectV2: {
              views: {
                nodes: {
                  name: string;
                  layout: string;
                  filter: string | null;
                  verticalGroupByFields: { nodes: { name: string }[] };
                }[];
              };
            };
          };
        };
      };
      eq(
        read.data.user.projectV2.views.nodes.map((v) => [
          v.name,
          v.layout,
          v.filter,
          v.verticalGroupByFields.nodes.map((f) => f.name),
        ]),
        [
          ["View 1", "TABLE_LAYOUT", null, []],
          ["Sprint Board", "BOARD_LAYOUT", "is:open", ["Status"]],
        ],
        `views ${JSON.stringify(read)}`,
      );
      // GitHub's view items: the view's filter applied (the open items).
      const listed = JSON.parse(
        (
          await me.gh([
            "api",
            `users/${login}/projectsV2/${String(p.number)}/views/${String(made.number)}/items`,
          ])
        ).stdout,
      ) as { id: number }[];
      expect(Array.isArray(listed), "view items are a list");
    },
  );

  await check(
    "gh project copy and mark-template: a copy with its drafts, and an organization's template",
    async () => {
      const p = mustMade();
      const copied = await json<Made>([
        "project",
        "copy",
        String(p.number),
        "--source-owner",
        login,
        "--target-owner",
        login,
        "--title",
        `Copy ${R}`,
        "--drafts",
      ]);
      expect(copied.id !== p.id, `the copy's id: ${copied.id}`);
      eq(copied.title, `Copy ${R}`, "the copy's title");
      const { items } = await json<{ items: Item[] }>([
        "project",
        "item-list",
        String(copied.number),
        "--owner",
        login,
      ]);
      eq(
        items.map((i) => [i.content.type, i.content.title]),
        [["DraftIssue", "A draft, renamed"]],
        "a copy takes the drafts, and no issue",
      );
      const org = `tmpl-${R}`.toLowerCase();
      const at = await fetch(t.BASE + "/api/orgs", {
        method: "POST",
        headers: {
          authorization: `Bearer ${owner.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ login: org, baseRole: "read" }),
      });
      expect(at.ok, `POST /api/orgs: ${at.status} ${await at.text()}`);
      const theirs = await json<Made>([
        "project",
        "copy",
        String(p.number),
        "--source-owner",
        login,
        "--target-owner",
        org,
        "--title",
        "Template",
      ]);
      const number = String(theirs.number);
      const isTemplate = async (): Promise<[boolean, boolean]> => {
        const read = await graphql<{
          organization: {
            projectV2: { template: boolean };
            projectsV2: { nodes: { template: boolean }[] };
          };
        }>(
          "query($login:String!,$number:Int!){organization(login:$login){projectV2(number:$number){template} projectsV2(first:5){nodes{template}}}}",
          ["-F", `login=${org}`, "-F", `number=${number}`],
        );
        return [
          read.organization.projectV2.template,
          read.organization.projectsV2.nodes[0]?.template === true,
        ];
      };
      await me.gh(["project", "mark-template", number, "--owner", org]);
      // The list is the directory's row, which the Project tells just after.
      let marked = await isTemplate();
      for (let i = 0; i < 50 && !marked[1]; i++) {
        await new Promise((r) => setTimeout(r, 200));
        marked = await isTemplate();
      }
      eq(marked, [true, true], "marked, itself and in the list");
      await me.gh([
        "project",
        "mark-template",
        number,
        "--owner",
        org,
        "--undo",
      ]);
      eq((await isTemplate())[0], false, "unmarked");
      const refused = await me.gh(
        ["project", "mark-template", String(p.number), "--owner", login],
        { ok: false },
      );
      expect(refused.code !== 0, "a person's Project marked as a template");
    },
  );

  await check(
    "gh api graphql: a draft becomes an issue in its place, and a Project's workflows",
    async () => {
      const p = mustMade();
      expect(draftItem !== undefined, "earlier checks failed");
      const { repository } = await graphql<{ repository: { id: string } }>(
        "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id}}",
        ["-F", `owner=${login}`, "-F", `name=proj-${R}`],
      );
      const got = await graphql<{
        convertProjectV2DraftIssueItemToIssue: {
          item: { id: string; type: string; content: { title: string } };
        };
      }>(
        "mutation($i:ID!,$r:ID!){convertProjectV2DraftIssueItemToIssue(input:{itemId:$i,repositoryId:$r}){item{id type content{... on Issue{number title}}}}}",
        ["-F", `i=${draftItem.id}`, "-F", `r=${repository.id}`],
      );
      const { item } = got.convertProjectV2DraftIssueItemToIssue;
      eq(
        [item.id, item.type, item.content.title],
        [draftItem.id, "ISSUE", "A draft, renamed"],
        "the same item, now an issue",
      );
      const { node } = await graphql<{
        node: {
          workflow: { enabled: boolean };
          workflows: { nodes: { name: string }[] };
        };
      }>(
        "query($p:ID!){node(id:$p){... on ProjectV2{workflow(number:3){enabled} workflows(first:10){nodes{name}}}}}",
        ["-F", `p=${p.id}`],
      );
      eq(
        [node.workflow.enabled, node.workflows.nodes.map((w) => w.name)],
        [
          true,
          [
            "Item added to project",
            "Item closed",
            "Item reopened",
            "Pull request merged",
          ],
        ],
        "workflows by name",
      );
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
