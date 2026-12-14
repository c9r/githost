// The cost of a GraphQL request, computed from the parsed and validated query and its variables
// before anything runs (docs/api/graphql.md, "GraphQL"):
// - every connection needs `first` or `last`, 1..100 (GitHub's MISSING_PAGINATION_BOUNDARIES,
//   EXCESSIVE_PAGINATION);
// - nodes, as GitHub counts them: each connection's `first`/`last` times its parents' (summed),
//   at most MAX_NODES (GitHub allows 500,000; ours is lower, since every node is built in one Worker);
//   depth at most MAX_DEPTH (introspection exempt);
// - the repositories it touches: `repository(owner, name)` arguments, our node ids anywhere in
//   the arguments, `repo:` in a search query. At most MAX_REPOS; nothing else can reach one;
// - the route calls it can make: each field that needs data its parent doesn't carry names a
//   source (sources.ts), whose cost is its route's worst case (the audits' ceilings). A source
//   under a list is refused unless it is batched (one call for every parent). The sum, plus
//   authorize()'s calls, must fit the request's subrequest budget.
// Over-budget queries are answered with GitHub's error shape and no Durable Object call.
import {
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  GraphQLError,
  type GraphQLNamedType,
  type GraphQLSchema,
  getNamedType,
  isAbstractType,
  isObjectType,
  isInterfaceType,
  Kind,
  type OperationDefinitionNode,
  type SelectionSetNode,
  valueFromASTUntyped,
} from "graphql";
import { parseRepo, type RepoName } from "../../accounts/names";
import { parseNodeId } from "./ids";
import {
  CALLS,
  CALLS_AFTER,
  FREE_WITH,
  LEVEL_IMPLIES,
  levelSource,
  NEEDS,
  PROVIDES,
  SOURCE,
  type Source,
  STICKY,
} from "./sources";

export const MAX_NODES = 100_000;
export const MAX_DEPTH = 12;
export const MAX_PAGE = 100;
/**
 * The most subrequests a request may plan: the program holds every route to 10 of the
 * 16-subrequest budget (budget.ts), and a GraphQL request is one route.
 */
export const MAX_PLAN = 10;
/** Repositories one request may touch (authorize: 1 + repos + owners Durable Object calls). */
export const MAX_REPOS = 3;

/** A source CALLS and CALLS_AFTER name: sources.ts defines every one, so a missing one is a table bug. */
const sourceOf = (name: string): Source => {
  const src = SOURCE[name];
  if (src === undefined) throw new Error(`sources.ts has no source ${name}`);
  return src;
};

/**
 * createPullRequest's input names another repository's branch (a fork's): by headRepositoryId,
 * or by an "owner:branch" headRefName (planned as a fork whatever the owner: the dearer path).
 */
export const isForkPull = (input: unknown): boolean => {
  const i = (input ?? {}) as {
    headRepositoryId?: unknown;
    repositoryId?: unknown;
    headRefName?: unknown;
  };
  return (
    (i.headRepositoryId != null && i.headRepositoryId !== i.repositoryId) ||
    (typeof i.headRefName === "string" && i.headRefName.includes(":"))
  );
};

export interface Plan {
  nodes: number;
  depth: number;
  repos: RepoName[];
  /** Worst-case subrequests: authorize()'s plus every planned source's. */
  subrequests: number;
  /**
   * The rate-limit cost in points, GitHub's way: the requests each connection needs (one per
   * parent object, at its parents' first/last), summed, divided by 100 and rounded, at least 1.
   */
  cost: number;
  /** Distinct sources planned (for the runtime check and tests). */
  sources: string[];
  /**
   * The cursor a StatusCheckRollup's `contexts(after:)` asks from, if any: the call that loads the
   * rollup (the pull request's view, or …/commits/:sha/rollup) reads its page there, at no extra
   * cost. One per request, as `gh pr checks` pages: null for `contexts` without one, absent with
   * no `contexts` at all.
   */
  contextsAfter?: string | null | undefined;
  errors: GraphQLError[];
}

/** authorize()'s worst case for `n` repositories: the credential, each Repo DO, each owner. */
export const authorizeCost = (n: number) => (n === 0 ? 1 : 1 + 2 * n);

function err(
  type: string,
  message: string,
  node: FieldNode,
  path: (string | number)[],
): GraphQLError {
  return new GraphQLError(message, {
    nodes: [node],
    path: path.length > 0 ? path : undefined,
    extensions: { type },
  });
}

export function planOf(
  schema: GraphQLSchema,
  doc: DocumentNode,
  op: OperationDefinitionNode,
  variables: Record<string, unknown>,
): Plan {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const d of doc.definitions)
    if (d.kind === Kind.FRAGMENT_DEFINITION) fragments.set(d.name.value, d);
  const plan: Plan = {
    nodes: 0,
    depth: 0,
    repos: [],
    subrequests: 0,
    cost: 1,
    sources: [],
    errors: [],
  };
  let requests = 0;
  const repoKeys = new Map<string, RepoName>();
  const sourceKeys = new Set<string>();
  let routeCost = 0;

  const addRepo = (rn: RepoName | undefined) => {
    if (rn !== undefined) repoKeys.set(rn.full.toLowerCase(), rn);
  };
  const value = (
    v: FieldNode["arguments"] extends readonly (infer A)[] | undefined
      ? A
      : never,
  ) => valueFromASTUntyped(v.value, variables);
  const args = (f: FieldNode): Record<string, unknown> =>
    Object.fromEntries(
      (f.arguments ?? []).map((a) => [a.name.value, value(a)]),
    );

  /**
   * Repositories named anywhere in an argument value: our node ids, every one of them, however
   * long the list or deep the input. It's work in memory over the request's own body, and what it
   * finds is held to MAX_REPOS below: an id the scan skipped would reach a repository the plan
   * never counted.
   */
  const scanIds = (v: unknown): void => {
    if (typeof v === "string") {
      const n = parseNodeId(v);
      if (n !== null) addRepo(parseRepo(`${n.owner}/${n.name}`));
    } else if (Array.isArray(v)) v.forEach(scanIds);
    else if (typeof v === "object" && v !== null)
      Object.values(v).forEach(scanIds);
  };

  const walk = (
    set: SelectionSetNode,
    type: GraphQLNamedType,
    mult: number,
    depth: number,
    path: (string | number)[],
    scope: string,
    onList: boolean,
    have: Set<string>,
  ) => {
    plan.depth = Math.max(plan.depth, depth);
    for (const sel of set.selections) {
      if (sel.kind === Kind.INLINE_FRAGMENT) {
        const t =
          sel.typeCondition !== undefined
            ? (schema.getType(sel.typeCondition.name.value) ?? type)
            : type;
        walk(sel.selectionSet, t, mult, depth, path, scope, onList, have);
        continue;
      }
      if (sel.kind === Kind.FRAGMENT_SPREAD) {
        const fr = fragments.get(sel.name.value);
        if (fr !== undefined)
          walk(
            fr.selectionSet,
            schema.getType(fr.typeCondition.name.value) ?? type,
            mult,
            depth,
            path,
            scope,
            onList,
            have,
          );
        continue;
      }
      const f = sel;
      const name = f.name.value;
      if (name.startsWith("__")) continue; // introspection and __typename: static, no calls
      const fieldPath = [...path, f.alias?.value ?? name];
      const owners: GraphQLNamedType[] = isAbstractType(type)
        ? [...schema.getPossibleTypes(type)]
        : [type];
      const owner = owners.find(
        (t) =>
          (isObjectType(t) || isInterfaceType(t)) &&
          t.getFields()[name] !== undefined,
      );
      if (
        owner === undefined ||
        !(isObjectType(owner) || isInterfaceType(owner))
      )
        continue; // validation reports it
      const def = owner.getFields()[name];
      if (def === undefined) continue; // found by this field above
      const a = args(f);
      // A fork's head (createPullRequest's headRepositoryId) is the REST route's to authorize, not ours.
      const fork =
        owner.name === "Mutation" &&
        name === "createPullRequest" &&
        isForkPull(a.input);
      for (const v of Object.values(
        fork
          ? { ...a, input: { ...(a.input as object), headRepositoryId: null } }
          : a,
      ))
        scanIds(v);
      if (
        type.name === "Query" &&
        name === "repository" &&
        typeof a.owner === "string" &&
        typeof a.name === "string"
      )
        addRepo(parseRepo(`${a.owner}/${a.name}`));
      if (
        type.name === "Query" &&
        name === "search" &&
        typeof a.query === "string"
      )
        for (const [, repo] of a.query.matchAll(/(?:^|\s)repo:(\S+)/g))
          if (repo !== undefined) addRepo(parseRepo(repo));

      // The calls this field makes: its own (CALLS), and loading a level its object lacks (NEEDS).
      const key = `${owner.name}.${name}`;
      const charge = (src: Source, k: string) => {
        if (onList && !src.batch) {
          plan.errors.push(
            err(
              "RESOURCE_LIMITS_EXCEEDED",
              `\`${key}\` can't be selected on more than one ${owner.name} per request; query one ${owner.name} at a time.`,
              f,
              fieldPath,
            ),
          );
          return;
        }
        // A batched source is one call for all its parents; elsewhere, one per object (and args).
        const id = src.batch
          ? `${src.name}@${scope.replace(/\[\]/g, "")}`
          : `${src.name}@${scope}${k}`;
        if (sourceKeys.has(id)) return;
        sourceKeys.add(id);
        routeCost += src.cost;
        plan.sources.push(src.name);
      };
      const call = CALLS[key];
      const freeWith = FREE_WITH[key];
      const free = freeWith !== undefined && have.has(freeWith);
      if (call !== undefined && !free)
        charge(
          sourceOf(fork ? "createForkPullRequest" : call),
          `/${f.alias?.value ?? name}${JSON.stringify(a)}`,
        );
      // A cursor is a String: an empty one is no cursor, as the resolvers read it.
      const cursor = (v: unknown) => typeof v === "string" && v !== "";
      const after = CALLS_AFTER[key];
      if (
        after !== undefined &&
        (call === undefined || free) &&
        (cursor(a.after) || cursor(a.before))
      )
        charge(
          sourceOf(after),
          `/${f.alias?.value ?? name}${JSON.stringify(a)}`,
        );
      if (key === "StatusCheckRollup.contexts") {
        if (cursor(a.before))
          plan.errors.push(
            err(
              "UNPROCESSABLE",
              "`contexts` pages forward here: use `after`, not `before`.",
              f,
              fieldPath,
            ),
          );
        const after = cursor(a.after) ? String(a.after) : null;
        if (plan.contextsAfter === undefined) plan.contextsAfter = after;
        else if (after !== plan.contextsAfter)
          plan.errors.push(
            err(
              "RESOURCE_LIMITS_EXCEEDED",
              "Every `contexts` in a request must ask from the same cursor; split the query.",
              f,
              fieldPath,
            ),
          );
      }
      const need = NEEDS[key];
      if (need !== undefined && !have.has(need)) {
        const src = levelSource(owner.name, need);
        if (src !== undefined) {
          charge(src, "");
          for (const l of LEVEL_IMPLIES[need] ?? [need]) have.add(l);
        }
      }
      let childScope = `${scope}/${f.alias?.value ?? name}${JSON.stringify(a)}`;
      // A connection's nodes/edges (and an edge's node) are the connection's objects: same levels.
      const through =
        (type.name.endsWith("Connection") &&
          (name === "nodes" || name === "edges")) ||
        (type.name.endsWith("Edge") && name === "node");
      const provides = PROVIDES[key];
      const childHave =
        provides !== undefined
          ? new Set(provides)
          : through
            ? have
            : new Set<string>();
      for (const l of STICKY) if (have.has(l)) childHave.add(l);

      const named = getNamedType(def.type);
      if (f.selectionSet === undefined) continue;
      let childMult = mult;
      let childList = onList;
      const paged = f.selectionSet.selections.some(
        (s) =>
          s.kind !== Kind.FIELD ||
          s.name.value === "nodes" ||
          s.name.value === "edges",
      );
      if (named.name.endsWith("Connection") && paged) {
        const first = a.first ?? null;
        const last = a.last ?? null;
        const n = (first ?? last) as number | null;
        if (n === null) {
          plan.errors.push(
            err(
              "MISSING_PAGINATION_BOUNDARIES",
              `You must provide a \`first\` or \`last\` value to properly paginate the \`${name}\` connection.`,
              f,
              fieldPath,
            ),
          );
          continue;
        }
        for (const [k, v] of [
          ["first", first],
          ["last", last],
        ] as const)
          if (v !== null && (typeof v !== "number" || v < 0 || v > MAX_PAGE))
            plan.errors.push(
              err(
                "EXCESSIVE_PAGINATION",
                `Requesting ${typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v)} records on the \`${name}\` connection exceeds the \`${k}\` limit of ${MAX_PAGE} records.`,
                f,
                fieldPath,
              ),
            );
        requests += mult;
        const count = Number(n); // NaN or ≤ 0 (already refused above) plans as 1
        childMult =
          mult * Math.max(1, Math.min(MAX_PAGE, count > 0 ? count : 1));
        plan.nodes += childMult;
        childList = childList || count > 1;
        childScope += "[]";
      } else if (
        def.type.toString().includes("[") &&
        !(
          type.name.endsWith("Connection") &&
          (name === "nodes" || name === "edges")
        )
      ) {
        // A plain list (not a connection): treat as up to a page of items.
        childList = true;
        childScope += "[]";
      }
      walk(
        f.selectionSet,
        named,
        childMult,
        depth + 1,
        fieldPath,
        childScope,
        childList,
        childHave,
      );
    }
  };

  // graphql-js answers null for a schema without the root type.
  const root =
    (op.operation === "mutation"
      ? schema.getMutationType()
      : op.operation === "query"
        ? schema.getQueryType()
        : undefined) ?? undefined;
  if (root === undefined) {
    plan.errors.push(
      new GraphQLError(`${op.operation} operations are not supported`, {
        extensions: { type: "UNSUPPORTED" },
      }),
    );
    return plan;
  }
  walk(op.selectionSet, root, 1, 1, [], op.operation, false, new Set());

  plan.repos = [...repoKeys.values()];
  if (plan.depth > MAX_DEPTH)
    plan.errors.push(
      new GraphQLError(
        `Query has depth of ${plan.depth}, which exceeds max depth of ${MAX_DEPTH}`,
        { extensions: { type: "MAX_DEPTH_EXCEEDED" } },
      ),
    );
  if (plan.nodes > MAX_NODES)
    plan.errors.push(
      new GraphQLError(
        `This query requests up to ${plan.nodes} possible nodes which exceeds the maximum limit of ${MAX_NODES}.`,
        { extensions: { type: "MAX_NODE_LIMIT_EXCEEDED" } },
      ),
    );
  if (plan.repos.length > MAX_REPOS)
    plan.errors.push(
      new GraphQLError(
        `This query touches ${plan.repos.length} repositories; at most ${MAX_REPOS} are allowed per request.`,
        { extensions: { type: "RESOURCE_LIMITS_EXCEEDED" } },
      ),
    );
  plan.subrequests = authorizeCost(plan.repos.length) + routeCost;
  plan.cost = Math.max(1, Math.round(requests / 100));
  if (plan.subrequests > MAX_PLAN)
    plan.errors.push(
      new GraphQLError(
        `This query could make up to ${plan.subrequests} subrequests, more than the ${MAX_PLAN} a request may make; split it into smaller queries.`,
        { extensions: { type: "RESOURCE_LIMITS_EXCEEDED" } },
      ),
    );
  return plan;
}
