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

/** The person's Project, as the round uses it. */
export interface Projects {
  /** What the round does to it, each action held whole. */
  readonly actions: readonly Action[];
  /**
   * Add `items` drafts, each with a Priority, Points and a Due date: the open items a view reads grow
   * as a real Project's do, so what grows with them shows on the grown repository.
   */
  readonly grow: (items: number) => Promise<void>;
}

/**
 * How many mutations one GraphQL document carries. A request may make at most 11 subrequests; 12
 * drafts added made 15, about one a mutation and three besides, and a value set may make more.
 */
const MUTATIONS = 6;

/** `items` in runs of at most `size`. */
function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

/** Make the Project; its actions, and how it grows. */
export async function projectActions({
  me,
  repo,
  rest,
  tool,
}: Access): Promise<Projects> {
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
  // Issues to add three at a time, fresh each time: a batch prices adding, not finding them there.
  // As many as rows-actions.ts's runs take (a warm-up and REPEAT), or the rows suite's (a warm-up
  // and three rounds, twice, then a warm-up and three held whole: 12), whichever is more. The
  // person's write limit is lifted for the round (rows-world.ts).
  const pool: number[] = [];
  const uses = Math.max(Number(process.env.REPEAT ?? "3") + 1, 12);
  for (let i = 0; i < 3 * uses; i++)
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

  // What each action may cost whole (rows-world.ts Action's `rows`): MECHANISMS.md §4's figure (a
  // list's page, setting an item, a field or a draft added, a view saved) where the action costs
  // less; where it costs more today, what it cost and a fifth, with §4's figure as its `design`,
  // which every run lists. An action §4 doesn't price (a batch add) is held the same way. What it
  // cost is the rows suite's own measurement (GitHub, 2026-12-19, after the Project's wake reads
  // its fields, options, iterations and views once each), on the grown repository after every
  // round: by then the round has added a date field each pass, three issues each batch and 288
  // drafts with values, so an item has more values to read than in rows-actions.ts's fresh Project,
  // and a use that grows with open items shows. A Project has at most
  // MAX_FIELDS (50) fields, so that stops. An MCP call's whole cost also includes the person's standing at the Tenant and the
  // rate charge at the Account, about 7 rows read.
  const LIST = { read: 100, written: 0 };
  // §4 prices setting an item per value: 20 and 1 for each of its values, 70 at MAX_FIELDS (50).
  const SET_ITEM = { read: 70, written: 6 };
  const ADD_FIELD = { read: 40, written: 6 };
  const ADD_DRAFT = { read: 30, written: 15 };
  const SAVE_VIEW = { read: 20, written: 8 };
  // §4 prices a batch add as a fixed part (standing, rate charge, the ids taken once, which are
  // already items) and each item's own.
  const BATCH = { read: 40, written: 8, perItem: { read: 20, written: 8 } };
  // §4 prices a draft added, and a view saved, through MCP whole: the act and the 7 rows every Project
  // act pays besides (the person's standing at the Tenant, the rate charge), at most 40 read.
  const MCP_WHOLE = 40;
  // Grown through GraphQL, several mutations a document: MCP's own rate limit stops a person adding
  // hundreds of items one call at a time, and a document's subrequests are bounded, so MUTATIONS a
  // document.
  let grown = 0;
  let options: { id: string; name: string }[] | undefined;
  const grow = async (n: number): Promise<void> => {
    options ??= (await gql(
      `{node(id:"${priority}"){... on ProjectV2SingleSelectField{options{id name}}}}`,
      "node",
      "options",
    )) as { id: string; name: string }[];
    const first = grown + 1;
    grown += n;
    const steps = Array.from({ length: n }, (_, k) => first + k);
    const added = new Map<number, string>();
    for (const part of chunks(steps, MUTATIONS)) {
      const data = await gql(
        `mutation{${part.map((g) => `a${String(g)}:addProjectV2DraftIssue(input:{projectId:"${projectId}",title:"Grown ${String(g)}"}){projectItem{id}}`).join(" ")}}`,
      );
      for (const g of part)
        added.set(g, String(field(data, `a${String(g)}`, "projectItem", "id")));
    }
    const set = (g: number, f: "p" | "n" | "d", value: string): string =>
      `${f}${String(g)}:updateProjectV2ItemFieldValue(input:{projectId:"${projectId}",itemId:"${String(added.get(g))}",fieldId:"${f === "p" ? priority : f === "n" ? points : due}",value:{${value}}}){projectV2Item{id}}`;
    const sets = steps.flatMap((g) => [
      set(g, "p", `singleSelectOptionId:"${String(options?.[g % 2]?.id)}"`),
      set(g, "n", `number:${String(g % 13)}`),
      set(g, "d", `date:"2027-0${String(1 + (g % 9))}-1${String(g % 10)}"`),
    ]);
    for (const part of chunks(sets, MUTATIONS))
      await gql(`mutation{${part.join(" ")}}`);
  };
  const actions: readonly Action[] = [
    {
      name: "projects: MCP projects, a person's",
      rows: LIST,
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
      rows: LIST,
      act: () => tool(me, "project_view", { ...at, view: 2 }),
    },
    {
      name: "projects: MCP project_set_item, Priority and Points by name",
      rows: SET_ITEM,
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
      rows: { read: 2 * SET_ITEM.read, written: 2 * SET_ITEM.written },
      act: async () => {
        await tool(me, "project_set_item", { ...at, item, archived: true });
        return tool(me, "project_set_item", { ...at, item, archived: false });
      },
    },
    {
      name: "projects: MCP project_archived, a page",
      rows: LIST,
      act: () => tool(me, "project_archived", { ...at }),
    },
    {
      name: "projects: REST items, q=is:archived",
      rows: LIST,
      act: () => rest("GET", items + "?q=is:archived", me.token),
    },
    {
      name: "projects: MCP project_add_item, three of a repository's issues at once",
      rows: { read: 119, written: 32 },
      design: {
        read: BATCH.read + 3 * BATCH.perItem.read,
        written: BATCH.written + 3 * BATCH.perItem.written,
      },
      act: () =>
        tool(me, "project_add_item", {
          ...at,
          repo: `${me.name}/${repo}`,
          issues: pool.splice(0, 3),
        }),
    },
    {
      name: "projects: MCP project_add_field, a date",
      rows: ADD_FIELD,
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
      rows: { read: MCP_WHOLE, written: SAVE_VIEW.written },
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
      rows: { read: MCP_WHOLE, written: ADD_DRAFT.written },
      act: () => tool(me, "project_add_item", { ...at, title: "Another" }),
    },
    {
      name: "projects: updateProjectV2View, a view saved whole",
      rows: SAVE_VIEW,
      act: () => {
        flip = !flip;
        return gql(
          `mutation{updateProjectV2View(input:{viewId:"${board}",filter:"${flip ? "is:open" : "is:issue"}",configuration:{groupByFieldIds:["${priority}"],sortByFields:[{fieldId:"${points}",direction:DESC}],sliceByFieldId:"${priority}",fieldSums:{fieldIds:["${points}"],count:true},roadmap:{zoom:QUARTER,targetFieldId:"${due}"}}}){projectV2View{${VIEW_READ}}}}`,
        );
      },
    },
    {
      name: "projects: updateProjectV2ViewPosition, then the views' order",
      rows: {
        read: SAVE_VIEW.read + LIST.read,
        written: SAVE_VIEW.written,
      },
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
      rows: LIST,
      act: () => rest("GET", views, me.token),
    },
    {
      name: "projects: REST PATCH a view (slice cleared, moved after view 1)",
      rows: { read: 27, written: 8 },
      design: SAVE_VIEW,
      act: () =>
        rest("PATCH", views + "/2", me.token, { slice_by: null, after: 1 }),
    },
    {
      name: "projects: repository.projectsV2",
      rows: LIST,
      act: () =>
        gql(
          `{repository(owner:"${me.name}",name:"${repo}"){projectsV2(first:10){totalCount nodes{number title}}}}`,
        ),
    },
  ];
  return { actions, grow };
}
