// A Project for the backup's suites (githost/githost#190), with what one holds: fields of its own,
// views, issues of two repositories, a draft, values on each, one archived. Private, as a restored
// one is, so nothing about it should differ.
import type { Client } from "../../scripts/backup.ts";

const OWNER = "uporg";

/**
 * What to leave out of the comparison: an instance's own ids, and when its copy was last told. An
 * issue's id carries its repository's, which a repository restored elsewhere gets anew.
 */
const ITS_OWN = new Set([
  "node_id",
  "updated_at",
  "avatar_url",
  "gravatar_id",
  "issue_id",
]);
/** An account's, a repository's and the Project's id are the instance's; a field's or an item's isn't. */
const hasOwnId = (v: object): boolean =>
  "login" in v || "full_name" in v || "is_template" in v;

function shape(v: unknown, base: string): unknown {
  if (Array.isArray(v)) return v.map((x) => shape(x, base));
  if (typeof v === "string") return v.replaceAll(base, "");
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k]) => !ITS_OWN.has(k) && !(k === "id" && hasOwnId(v)))
      .map(([k, x]) => [k, shape(x, base)]),
  );
}

interface Numbered {
  readonly id: number;
}

async function graphql<T>(
  c: Client,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const r = await c.json<{ data?: T | null; errors?: unknown }>(
    "POST",
    "/api/graphql",
    { body: { query, variables } },
  );
  if (r.errors !== undefined || r.data === undefined || r.data === null)
    throw new Error(`graphql: ${JSON.stringify(r.errors)}`);
  return r.data;
}

/** Make it as `c`, an owner of uporg who reads both repositories. Returns `owner/number`. */
export async function makeProject(
  c: Client,
  issues: readonly { owner: string; repo: string; number: number }[],
): Promise<string> {
  const org = await c.json<{ node_id: string }>("GET", `/api/v3/orgs/${OWNER}`);
  const { createProjectV2 } = await graphql<{
    createProjectV2: { projectV2: { id: string; number: number } };
  }>(
    c,
    "mutation($i: CreateProjectV2Input!) { createProjectV2(input: $i) { projectV2 { id number } } }",
    { i: { ownerId: org.node_id, title: "Launch plan" } },
  );
  const { id, number } = createProjectV2.projectV2;
  await graphql(
    c,
    "mutation($i: UpdateProjectV2Input!) { updateProjectV2(input: $i) { projectV2 { id } } }",
    {
      i: {
        projectId: id,
        shortDescription: "What's left before launch",
        readme: "# Launch\n\nEverything that has to be true.",
      },
    },
  );
  const at = `/api/v3/orgs/${OWNER}/projectsV2/${String(number)}`;
  const field = async (body: unknown) =>
    await c.json<
      Numbered & {
        options?: { id: string }[];
        configuration?: { iterations: { id: string }[] };
      }
    >("POST", `${at}/fields`, { body });
  const stage = await field({
    name: "Stage",
    data_type: "single_select",
    single_select_options: [
      { name: "Next", color: "BLUE", description: "Soon" },
      { name: "Shipped", color: "GREEN", description: "" },
    ],
  });
  const points = await field({ name: "Points", data_type: "number" });
  const due = await field({ name: "Due", data_type: "date" });
  const note = await field({ name: "Note", data_type: "text" });
  const sprint = await field({
    name: "Sprint",
    data_type: "iteration",
    iteration_configuration: {
      start_date: "2026-01-05",
      duration: 14,
      iterations: [
        { title: "One", start_date: "2026-01-05", duration: 14 },
        { title: "Two", start_date: "2026-01-19", duration: 14 },
      ],
    },
  });
  const items: number[] = [];
  for (const issue of issues)
    items.push(
      (
        await c.json<Numbered>("POST", `${at}/items`, {
          body: { type: "Issue", ...issue },
        })
      ).id,
    );
  items.push(
    (
      await c.json<Numbered>(
        "POST",
        `/api/v3/orgs/${OWNER}/projectsV2/${String(number)}/drafts`,
        {
          body: { title: "Write the notes", body: "In **plain** words." },
        },
      )
    ).id,
  );
  for (const [n, item] of items.entries())
    await c.json("PATCH", `${at}/items/${String(item)}`, {
      body: {
        fields: [
          { id: stage.id, value: stage.options?.[n % 2]?.id },
          { id: points.id, value: n + 0.5 },
          { id: due.id, value: `2026-02-0${String(n + 1)}` },
          { id: note.id, value: `note ${String(n)}` },
          { id: sprint.id, value: sprint.configuration?.iterations[n % 2]?.id },
        ],
      },
    });
  await c.json("POST", `${at}/views`, {
    body: {
      name: "By stage",
      layout: "board",
      filter: "is:open",
      visible_fields: [points.id, due.id],
      sort_by: [[points.id, "desc"]],
      vertical_group_by: [stage.id],
    },
  });
  await c.json("POST", `${at}/views`, {
    body: {
      name: "Timeline",
      layout: "roadmap",
      roadmap: {
        start_field: sprint.id,
        target_field: due.id,
        zoom: "quarter",
        markers: [{ kind: "iteration", field: sprint.id }],
      },
    },
  });
  return `${OWNER}/${String(number)}`;
}

/** Everything the API says of Project `name`, as `c` sees it, less what's each instance's own. */
export async function projectFacts(
  c: Client,
  name: string,
): Promise<Record<string, unknown>> {
  const [owner = "", number = ""] = name.split("/");
  const at = `/api/v3/orgs/${owner}/projectsV2/${number}`;
  const fields = await c.json<Numbered[]>("GET", `${at}/fields?per_page=100`);
  const ids = fields.map((f) => f.id).join(",");
  const views = await c.json<{ number: number }[]>("GET", `${at}/views`);
  const { node_id } = await c.json<{ node_id: string }>("GET", at);
  const facts: Record<string, unknown> = {
    project: await c.json("GET", at),
    readme: await graphql(
      c,
      "query($id: ID!) { node(id: $id) { ... on ProjectV2 { readme } } }",
      { id: node_id },
    ),
    fields,
    items: await c.json("GET", `${at}/items?per_page=100&fields=${ids}`),
    views,
  };
  for (const v of views)
    facts[`view ${String(v.number)}`] = await c.json(
      "GET",
      `${at}/views/${String(v.number)}/items?per_page=100&fields=${ids}`,
    );
  return Object.fromEntries(
    Object.entries(facts).map(([k, v]) => [k, shape(v, c.base)]),
  );
}
