// A database Project, as an agent and a person organize one (docs/api/projects-v2.md): the Projects
// actions of the rows world (rows-world.ts). The Project is made with three fields, a board view and
// a draft before the actions run, so each action prices the use, not the setup. ACTIONS=projects
// node tests/system/rows-actions.ts prices these alone and prints what each answered.
import { field } from "./rows.ts";
import type { Action, Agent } from "./rows-world.ts";

interface Access {
  /** The person whose Project it is, and one of their repositories' names. */
  readonly me: Agent;
  readonly repo: string;
  readonly rest: (
    method: string,
    path: string,
    bearer: string,
    body?: unknown,
  ) => Promise<unknown>;
  readonly tool: (who: Agent, name: string, args: unknown) => Promise<unknown>;
}

const VIEW_READ =
  "name layout filter groupByFields(first:1){nodes{... on ProjectV2SingleSelectField{name}}} sortByFields(first:5){nodes{direction field{... on ProjectV2Field{name}}}} sliceByField{... on ProjectV2SingleSelectField{name}} fieldSums{count fields{... on ProjectV2Field{name}}} roadmap{zoom targetField{... on ProjectV2Field{name}}}";

/** Make the Project; its actions. */
export async function projectActions({
  me,
  repo,
  rest,
  tool,
}: Access): Promise<readonly Action[]> {
  /** One GraphQL call as the person: what it answered at `path`, or a throw naming its errors. */
  const gql = async (query: string, ...path: string[]): Promise<unknown> => {
    const answer = await rest("POST", "/api/graphql", me.token, { query });
    const errors = field(answer, "errors");
    if (errors !== undefined)
      throw new Error(`graphql: ${JSON.stringify(errors).slice(0, 400)}`);
    return field(answer, "data", ...path);
  };
  const ownerId = String(await gql("{viewer{id}}", "viewer", "id"));
  const repositoryId = String(
    await gql(
      `{repository(owner:"${me.name}",name:"${repo}"){id}}`,
      "repository",
      "id",
    ),
  );
  const made = await gql(
    `mutation{createProjectV2(input:{ownerId:"${ownerId}",title:"Launch",repositoryId:"${repositoryId}"}){projectV2{id number}}}`,
    "createProjectV2",
    "projectV2",
  );
  const projectId = String(field(made, "id"));
  const number = Number(field(made, "number"));
  const newField = async (input: string, on: string): Promise<string> =>
    String(
      await gql(
        `mutation{createProjectV2Field(input:{projectId:"${projectId}",${input}}){projectV2Field{... on ${on}{id}}}}`,
        "createProjectV2Field",
        "projectV2Field",
        "id",
      ),
    );
  const priority = await newField(
    'dataType:SINGLE_SELECT,name:"Priority",singleSelectOptions:[{name:"P0",color:RED,description:""},{name:"P1",color:YELLOW,description:""}]',
    "ProjectV2SingleSelectField",
  );
  const points = await newField(
    'dataType:NUMBER,name:"Points"',
    "ProjectV2Field",
  );
  const due = await newField('dataType:DATE,name:"Due"', "ProjectV2Field");
  const board = String(
    await gql(
      `mutation{createProjectV2View(input:{projectId:"${projectId}",name:"Board",layout:BOARD_LAYOUT}){projectV2View{id}}}`,
      "createProjectV2View",
      "projectV2View",
      "id",
    ),
  );
  const at = { owner: me.name, number };
  const item = Number(
    field(
      await tool(me, "project_add_item", { ...at, title: "Plan it" }),
      "item",
      "item",
    ),
  );
  // FIELDS=<n> fills the Project to n fields, every one with a value on `item`, to price setting a
  // field where the answer carries all of an item's values (GitHub caps a Project at 50 fields).
  const fill = Number(process.env.FIELDS ?? "0");
  if (fill > 0) {
    const has = field(await tool(me, "project_view", at), "fields");
    const count = Array.isArray(has) ? has.length : 0;
    const values: Record<string, string> = {};
    for (let i = 1; count + i <= fill; i++) {
      await tool(me, "project_add_field", {
        ...at,
        name: `Note ${String(i)}`,
        type: "text",
      });
      values[`Note ${String(i)}`] = `note ${String(i)}`;
    }
    await tool(me, "project_set_item", { ...at, item, values });
  }
  const views = `/api/v3/users/${me.name}/projectsV2/${String(number)}/views`;
  let estimate = 0;
  let flip = false;
  let dateFields = 0;
  // One item stays archived throughout, so project_archived lists it.
  const shelved = Number(
    field(
      await tool(me, "project_add_item", { ...at, title: "Shelved" }),
      "item",
      "item",
    ),
  );
  await tool(me, "project_set_item", { ...at, item: shelved, archived: true });
  const items = `/api/v3/users/${me.name}/projectsV2/${String(number)}/items`;
  // Issues to add BATCH at a time (3 unless BATCH says; at most MAX_BATCH_ADD), fresh each time: a
  // batch prices adding, not finding them there. Only as many as the warm-up and REPEAT runs take,
  // and paced: a person's writes are capped at 80 a minute.
  const batch = Number(process.env.BATCH ?? "3");
  const pool: number[] = [];
  for (let i = 0; i < batch * (Number(process.env.REPEAT ?? "3") + 1); i++) {
    if (i > 0 && i % 60 === 0)
      await new Promise((r) => setTimeout(r, 61_000));
    pool.push(
      Number(
        field(
          await rest(
            "POST",
            `/api/v3/repos/${me.name}/${repo}/issues`,
            me.token,
            {
              title: `To plan ${String(i + 1)}`,
            },
          ),
          "number",
        ),
      ),
    );
  }

  return [
    {
      name: "projects: MCP projects, a person's",
      act: async () => {
        const listed = await tool(me, "projects", { owner: me.name });
        // The person's own private Project shows to them (their Tenant says they're its owner).
        const shown = field(listed, "projects");
        if (!Array.isArray(shown) || shown.length === 0)
          throw new Error("projects: " + JSON.stringify(listed));
        return listed;
      },
    },
    {
      name: "projects: MCP project_view, a view's first page",
      act: () => tool(me, "project_view", { ...at, view: 2 }),
    },
    {
      name: "projects: MCP project_set_item, Priority and Points by name",
      act: () => {
        estimate++;
        return tool(me, "project_set_item", {
          ...at,
          item,
          values: { Priority: "P0", Points: estimate },
        });
      },
    },
    {
      name: "projects: MCP project_set_item, archived, then brought back",
      act: async () => {
        await tool(me, "project_set_item", { ...at, item, archived: true });
        return tool(me, "project_set_item", { ...at, item, archived: false });
      },
    },
    {
      name: "projects: MCP project_archived, a page",
      act: () => tool(me, "project_archived", { ...at }),
    },
    {
      name: "projects: REST items, q=is:archived",
      act: () => rest("GET", items + "?q=is:archived", me.token),
    },
    {
      name: `projects: MCP project_add_item, ${batch === 3 ? "three" : String(batch)} of a repository's issues at once`,
      act: () =>
        tool(me, "project_add_item", {
          ...at,
          repo: `${me.name}/${repo}`,
          issues: pool.splice(0, batch),
        }),
    },
    {
      name: "projects: MCP project_add_field, a date",
      act: () => {
        dateFields++;
        return tool(me, "project_add_field", {
          ...at,
          name: `Date ${String(dateFields)}`,
          type: "date",
        });
      },
    },
    {
      name: "projects: MCP project_save_view (group, sort, sums, moved first)",
      act: () =>
        tool(me, "project_save_view", {
          ...at,
          view: 1,
          group_by: "Priority",
          sort: [{ field: "Points", direction: "desc" }],
          sums: { fields: ["Points"], count: true },
          after: 0,
        }),
    },
    {
      name: "projects: MCP project_add_item, a draft",
      act: () => tool(me, "project_add_item", { ...at, title: "Another" }),
    },
    {
      name: "projects: updateProjectV2View, a view saved whole",
      act: () => {
        flip = !flip;
        return gql(
          `mutation{updateProjectV2View(input:{viewId:"${board}",filter:"${flip ? "is:open" : "is:issue"}",configuration:{groupByFieldIds:["${priority}"],sortByFields:[{fieldId:"${points}",direction:DESC}],sliceByFieldId:"${priority}",fieldSums:{fieldIds:["${points}"],count:true},roadmap:{zoom:QUARTER,targetFieldId:"${due}"}}}){projectV2View{${VIEW_READ}}}}`,
        );
      },
    },
    {
      name: "projects: updateProjectV2ViewPosition, then the views' order",
      act: async () => {
        await gql(
          `mutation{updateProjectV2ViewPosition(input:{projectId:"${projectId}",viewId:"${board}"}){projectV2View{name}}}`,
        );
        return gql(
          `{node(id:"${projectId}"){... on ProjectV2{views(first:10){nodes{name}}}}}`,
        );
      },
    },
    {
      name: "projects: REST GET views",
      act: () => rest("GET", views, me.token),
    },
    {
      name: "projects: REST PATCH a view (slice cleared, moved after view 1)",
      act: () =>
        rest("PATCH", views + "/2", me.token, { slice_by: null, after: 1 }),
    },
    {
      name: "projects: repository.projectsV2",
      act: () =>
        gql(
          `{repository(owner:"${me.name}",name:"${repo}"){projectsV2(first:10){totalCount nodes{number title}}}}`,
        ),
    },
  ];
}
