// The listing aspect's table (migrations/listing): agent_listing, one row per agent this Tenant is
// home to. Every write is by primary key and changes only what its fact says; `changed_at` and
// `ready` move only when the run, stop, spent budget or readiness change, and `said_at` with its status
// alone, so a spend tick writes the row and no index. A page is one range of one index.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";
import * as CreatorPath from "@githost/lib/creator-path";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/listing/0001-listing.sql";
import migration0002 from "../../../migrations/listing/0002-names.sql";
import incident0001 from "../../../migrations/listing-incident/0001-incidents.sql";
import spend0001 from "../../../migrations/listing-spend/0001-spend.sql";
import spendRow0001 from "../../../migrations/listing-spend-row/0001-row.sql";
import said0001 from "../../../migrations/listing-said/0001-said.sql";
import retired0001 from "../../../migrations/listing-retired/0001-retired.sql";
import machine0001 from "../../../migrations/listing-machine/0001-machine.sql";
import { isAgentSize } from "@githost/lib/agent-size";
import { isMachineState } from "@githost/lib/machine-state";
import * as RetiredSql from "./retired-sql.ts";
import * as SpendSql from "./spend-sql.ts";
import type * as Ingest from "../ingest/ingest.ts";
import * as IncidentSql from "./incident-sql.ts";
import goal0001 from "../../../migrations/listing-goal/0001-goal.sql";
import { isObject } from "../tenant-parse.ts";
import type * as Listing from "./listing.ts";
import * as ListingGoal from "./listing-goal.ts";

const listingMigrations: readonly Migration[] = [
  { aspect: "listing", version: 1, name: "listing", sql: migration0001 },
  { aspect: "listing", version: 2, name: "names", sql: migration0002 },
  // Columns of agent_listing, and the tables added up from them: aspects of their own, after it.
  {
    aspect: "listing-incident",
    version: 1,
    name: "incidents",
    sql: incident0001,
  },
  { aspect: "listing-spend", version: 1, name: "spend", sql: spend0001 },
  // Spend as one row an agent: its listing row's columns, then the rows a day carried into them.
  {
    aspect: "listing-spend-row",
    version: 1,
    name: "row",
    sql: spendRow0001,
  },
  {
    aspect: "listing-spend-row",
    version: 2,
    name: "carry",
    run: SpendSql.carry,
  },
  { aspect: "listing-said", version: 1, name: "said", sql: said0001 },
  { aspect: "listing-retired", version: 1, name: "retired", sql: retired0001 },
  { aspect: "listing-goal", version: 1, name: "goal", sql: goal0001 },
  { aspect: "listing-machine", version: 1, name: "machine", sql: machine0001 },
];

/** An agent's name in its login (`owner/name`): what the listing keeps, and `below=` names. */
function nameOf(login: string): string {
  return login.split("/").at(-1) ?? login;
}

/**
 * Where agent_listing_said_made starts: its own condition (migrations/listing-said), which a query repeats
 * as it's written there, or SQLite doesn't use the index.
 */
const MADE_FROM = 1_073_741_824;

const COLUMNS =
  "account_id AS accountId, login, name, created_at AS createdAt, path, creator_id AS creatorId, " +
  "head_id AS headId, " +
  "created, revoked_at AS revokedAt, run_state AS runState, run_since AS runSince, " +
  "run_session AS runSession, goal, stopped_at AS stoppedAt, stopped_by AS stoppedBy, " +
  "stopped_why AS stoppedWhy, spent, budget, allotted, exhausted_at AS exhaustedAt, " +
  "status_id AS statusId, status_text AS statusText, status_repo AS statusRepo, " +
  "status_repo_id AS statusRepoId, status_number AS statusNumber, status_path AS statusPath, " +
  "status_at AS statusAt, model, effort, models_allowed AS modelsAllowed, " +
  "effort_max AS effortMax, incident_cause AS incidentCause, incident_about AS incidentAbout, " +
  "incident_since AS incidentSince, incident_until AS incidentUntil, " +
  "spend_own AS spendOwn, spend_pending AS spendPending, " +
  "goal_state AS goalState, goal_sentence AS goalSentence, " +
  "goal_set_by AS goalSetBy, goal_set_at AS goalSetAt, claimed_at AS claimedAt, " +
  "called_at AS calledAt, goal_said AS goalSaid, changed_at AS changedAt, ready, said_at AS saidAt, " +
  "machine_size AS machineSize, machine_state AS machineState, machine_since AS machineSince, " +
  "machine_idle_minutes AS machineIdleMinutes, machine_repo_id AS machineRepoId, " +
  "machine_login_of AS machineLoginOf";

type Row = {
  readonly accountId: number;
  readonly login: string;
  readonly name: string;
  readonly createdAt: number | null;
  readonly path: string;
  readonly creatorId: number | null;
  readonly headId: number | null;
  readonly created: number;
  readonly revokedAt: number | null;
  readonly runState: string;
  readonly runSince: number | null;
  readonly runSession: string | null;
  readonly goal: string | null;
  readonly stoppedAt: number | null;
  readonly stoppedBy: string | null;
  readonly stoppedWhy: string | null;
  readonly spent: number | null;
  readonly budget: number | null;
  readonly allotted: number | null;
  readonly exhaustedAt: number | null;
  readonly statusId: number | null;
  readonly statusText: string | null;
  readonly statusRepo: string | null;
  readonly statusRepoId: number | null;
  readonly statusNumber: number | null;
  readonly statusPath: string | null;
  readonly statusAt: number | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly modelsAllowed: string | null;
  readonly effortMax: string | null;
  readonly incidentCause: string | null;
  readonly incidentAbout: string | null;
  readonly incidentSince: number | null;
  readonly incidentUntil: number | null;
  readonly spendOwn: number | null;
  readonly spendPending: number;
  readonly goalState: Listing.GoalState | null;
  readonly goalSentence: string | null;
  readonly goalSetBy: number | null;
  readonly goalSetAt: number | null;
  readonly claimedAt: number | null;
  readonly calledAt: number | null;
  readonly goalSaid: string | null;
  readonly changedAt: number;
  readonly saidAt: number;
  readonly ready: number;
  readonly machineSize: string | null;
  readonly machineState: string | null;
  readonly machineSince: number | null;
  readonly machineIdleMinutes: number | null;
  readonly machineRepoId: number | null;
  readonly machineLoginOf: number | null;
};

const RUN_STATES: readonly Listing.RunState[] = [
  "starting",
  "running",
  "asleep",
  "stopping",
  "ended",
  "unheard",
  "none",
];

/** models_allowed as setChoice wrote it. */
function modelsOf(text: string | null): readonly string[] | null {
  if (text === null) return null;
  const models: unknown = JSON.parse(text);
  return Array.isArray(models)
    ? models.filter((m): m is string => typeof m === "string")
    : [];
}

/** What goal_said holds, as setGoal writes it. */
type GoalSaid = {
  readonly claimed: Listing.GoalClaim["evidence"] | null;
  readonly call: Listing.GoalCall | null;
  /** The goal's version: absent in what was kept before it was. */
  readonly version?: number | null;
};

function goalOf(r: Row): Listing.Goal | null {
  const { goalState: state, goalSetBy: setBy, goalSetAt: setAt } = r;
  if (state === null || setBy === null || setAt === null) return null;
  const said: unknown = JSON.parse(r.goalSaid ?? "{}");
  const { claimed, call, version } = isObject(said) ? said : {};
  return {
    state,
    sentence: r.goalSentence ?? "",
    setBy,
    setAt,
    claim:
      r.claimedAt === null
        ? null
        : { at: r.claimedAt, evidence: ListingGoal.evidenceOf(claimed) ?? [] },
    lastCall: ListingGoal.callOf(call) ?? null,
    version: typeof version === "number" ? version : null,
  };
}

/** Its machine as setMachine wrote it; null while it has none. */
function machineOf(r: Row): Listing.Machine | null {
  if (!isAgentSize(r.machineSize)) return null;
  return {
    size: r.machineSize,
    state: isMachineState(r.machineState) ? r.machineState : null,
    since: r.machineSince,
    idleMinutes: r.machineIdleMinutes,
    repoId: r.machineRepoId,
    loginOf: r.machineLoginOf,
  };
}

function fromRow(r: Row): Listing.Row {
  const state = RUN_STATES.find((s) => s === r.runState) ?? "none";
  return {
    accountId: r.accountId,
    login: r.login,
    name: r.name,
    createdAt: r.createdAt,
    path: r.path,
    depth: CreatorPath.depthOf(r.path),
    creatorId: r.creatorId,
    headId: r.headId,
    created: r.created,
    revokedAt: r.revokedAt,
    retiredAt: null,
    run: { state, since: r.runSince, session: r.runSession },
    goal: r.goal,
    held: goalOf(r),
    stop:
      r.stoppedAt === null
        ? null
        : { at: r.stoppedAt, by: r.stoppedBy ?? "", why: r.stoppedWhy ?? "" },
    incident: IncidentSql.countedOf({
      ...r,
      stoppedAt: null,
      revokedAt: null,
    }),
    spend:
      r.spent === null
        ? null
        : {
            spent: r.spent,
            budget: r.budget,
            allotted: r.allotted ?? 0,
            exhaustedAt: r.exhaustedAt,
          },
    choice: {
      model: r.model,
      effort: r.effort,
      modelsAllowed: modelsOf(r.modelsAllowed),
      effortMax: r.effortMax,
    },
    machine: machineOf(r),
    status:
      r.statusId === null || r.statusAt === null
        ? null
        : {
            id: r.statusId,
            text: r.statusText ?? "",
            issue:
              r.statusRepo === null || r.statusRepoId === null
                ? null
                : r.statusNumber !== null
                  ? {
                      repo: r.statusRepo,
                      repoId: r.statusRepoId,
                      number: r.statusNumber,
                    }
                  : {
                      repo: r.statusRepo,
                      repoId: r.statusRepoId,
                      path: r.statusPath ?? "",
                    },
            at: r.statusAt,
          },
    changedAt: r.changedAt,
    saidAt: r.saidAt,
    readyForYou: r.ready === 1,
  };
}

/** One agent's row; undefined when it has none here. */
function select(sql: SqlStorage, accountId: number): Listing.Row | undefined {
  const row = sql
    .exec<Row>(
      "SELECT " + COLUMNS + " FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/**
 * The one with this name (or `owner/name`, any case); undefined when none. Of two, one that isn't
 * revoked, then the newest.
 */
function selectByLogin(
  sql: SqlStorage,
  login: string,
): Listing.Row | undefined {
  const row = sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM agent_listing WHERE login = ? COLLATE NOCASE " +
        "ORDER BY revoked_at IS NOT NULL, account_id DESC LIMIT 1",
      nameOf(login),
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/** A creator's count of the live agents it made, moved by `by` (one with no row here: none). */
function bumpCreated(sql: SqlStorage, creatorId: number, by: 1 | -1): void {
  sql
    .exec(
      "UPDATE agent_listing SET created = max(created + ?, 0) WHERE account_id = ? RETURNING account_id",
      by,
      creatorId,
    )
    .toArray();
}

/** A new agent here (account/created): listed at the top until its chain says where. */
function insert(
  sql: SqlStorage,
  ownerId: number,
  a: {
    readonly accountId: number;
    readonly login: string;
    readonly name: string;
    readonly at: number;
  },
): void {
  sql
    .exec(
      "INSERT INTO agent_listing (account_id, login, name, created_at, path, changed_at, said_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (account_id) DO UPDATE SET login = excluded.login, " +
        "name = excluded.name RETURNING account_id",
      a.accountId,
      nameOf(a.login),
      a.name,
      a.at,
      CreatorPath.creatorPath(ownerId, [], a.accountId, isAgentId),
      a.at,
      a.at,
    )
    .toArray();
}

/** Its login or display name changed (account/renamed, account/profile). */
function setNames(
  sql: SqlStorage,
  accountId: number,
  names: { readonly login?: string; readonly name?: string },
): void {
  sql
    .exec(
      "UPDATE agent_listing SET login = coalesce(?, login), name = coalesce(?, name) " +
        "WHERE account_id = ? RETURNING account_id",
      names.login === undefined ? null : nameOf(names.login),
      names.name ?? null,
      accountId,
    )
    .toArray();
}

/**
 * Its chain (account/chain, creator first): its path and creator follow, and the counts of the
 * creator it left and the one it joined. Those below it get chain facts of their own.
 */
function setChain(
  sql: SqlStorage,
  ownerId: number,
  accountId: number,
  chain: readonly number[],
): void {
  const held = sql
    .exec<{
      creatorId: number | null;
      headId: number | null;
      path: string;
      revokedAt: number | null;
    }>(
      "SELECT creator_id AS creatorId, head_id AS headId, path, revoked_at AS revokedAt " +
        "FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  if (held === undefined) return;
  const creatorId = chain[0] ?? null;
  const last = chain.at(-1);
  const headId = last === undefined || isAgentId(last) ? null : last;
  const path = CreatorPath.creatorPath(ownerId, chain, accountId, isAgentId);
  if (
    held.creatorId === creatorId &&
    held.headId === headId &&
    held.path === path
  )
    return;
  const money = sql
    .exec<{
      spent: number | null;
      budget: number | null;
      allotted: number | null;
    }>(
      "SELECT spent, budget, allotted FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .one();
  SpendSql.moveMoney(
    sql,
    SpendSql.moneyOf({ ...money, path: held.path }),
    SpendSql.moneyOf({ ...money, path }),
  );
  sql
    .exec(
      "UPDATE agent_listing SET creator_id = ?, head_id = ?, path = ? WHERE account_id = ? " +
        "RETURNING account_id",
      creatorId,
      headId,
      path,
      accountId,
    )
    .toArray();
  if (held.creatorId === creatorId || held.revokedAt !== null) return;
  if (held.creatorId !== null) bumpCreated(sql, held.creatorId, -1);
  if (creatorId !== null) bumpCreated(sql, creatorId, 1);
}

/** It's revoked (or restored: null), and its creator counts one fewer or more. One already so keeps since when. */
function setRevoked(
  sql: SqlStorage,
  accountId: number,
  at: number | null,
): void {
  patch(
    sql,
    accountId,
    (held) =>
      (held.revokedAt === null) === (at === null) ? {} : { revoked_at: at },
    () => false,
    at ?? 0,
  );
}

/** It's retired or deleted: its row goes, and its creator counts one fewer. */
function remove(sql: SqlStorage, accountId: number): void {
  const gone = sql
    .exec<Row>(
      "DELETE FROM agent_listing WHERE account_id = ? RETURNING " + COLUMNS,
      accountId,
    )
    .toArray()[0];
  if (gone === undefined) return;
  IncidentSql.move(sql, IncidentSql.countedOf(gone), null);
  SpendSql.moveMoney(sql, SpendSql.moneyOf(gone), SpendSql.NO_MONEY);
  if (gone.creatorId !== null && gone.revokedAt === null)
    bumpCreated(sql, gone.creatorId, -1);
}

/** What a state fact changes: the columns it sets, and whether that's a change the page orders by. */
type Patch = Readonly<Record<string, string | number | null>>;

/**
 * Write `patch` to its row unless it changes nothing; when `marks` (run, stop, spent budget),
 * `changed_at` moves to `at` and `ready` is recomputed. What counts it follows: its incident, the
 * team's money, and its creator's live agents. Reads the row once. A row it has
 * none of: no-op.
 */
function patch(
  sql: SqlStorage,
  accountId: number,
  patchOf: Patch | ((held: Row) => Patch),
  marks: (held: Row) => boolean,
  at: number,
): void {
  const held = sql
    .exec<Row>(
      "SELECT " + COLUMNS + " FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  if (held === undefined) return;
  const set = typeof patchOf === "function" ? patchOf(held) : patchOf;
  const current: Readonly<Record<string, unknown>> = held;
  const names = Object.keys(set);
  if (names.every((n) => current[camel(n)] === set[n])) return;
  const moved = marks(held);
  const stopped = "stopped_at" in set ? set["stopped_at"] : held.stoppedAt;
  const exhausted =
    "exhausted_at" in set ? set["exhausted_at"] : held.exhaustedAt;
  const ready = stopped !== null || exhausted !== null ? 1 : 0;
  const columns = [
    ...names,
    ...(moved || ready !== held.ready ? ["changed_at", "ready"] : []),
  ];
  const values = [
    ...names.map((n) => set[n] ?? null),
    ...(moved || ready !== held.ready ? [at, ready] : []),
  ];
  sql
    .exec(
      "UPDATE agent_listing SET " +
        columns.map((c) => c + " = ?").join(", ") +
        " WHERE account_id = ? RETURNING account_id",
      ...values,
      accountId,
    )
    .toArray();
  const after = { ...held, ...byName(set) };
  IncidentSql.move(
    sql,
    IncidentSql.countedOf(held),
    IncidentSql.countedOf(after),
  );
  SpendSql.moveMoney(sql, SpendSql.moneyOf(held), SpendSql.moneyOf(after));
  if (after.creatorId === null) return;
  if (held.revokedAt === null && after.revokedAt !== null)
    bumpCreated(sql, after.creatorId, -1);
  if (held.revokedAt !== null && after.revokedAt === null)
    bumpCreated(sql, after.creatorId, 1);
}

/** A patch under the names COLUMNS reads. */
const byName = (set: Patch): Readonly<Record<string, string | number | null>> =>
  Object.fromEntries(Object.entries(set).map(([c, v]) => [camel(c), v]));

/** A column's name as COLUMNS reads it. */
function camel(column: string): string {
  return column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

/** Its run, as its compact state (account/run), what it's on, and what stopped it that nobody chose. */
function setRun(
  sql: SqlStorage,
  accountId: number,
  run: Listing.Run,
  goal: string | null,
  stopped: Ingest.AgentStopped | null,
  at: number,
): void {
  patch(
    sql,
    accountId,
    {
      run_state: run.state,
      run_since: run.since,
      run_session: run.session,
      goal,
      incident_cause: stopped?.cause ?? null,
      incident_about:
        stopped === null ? null : stopped.about.kind + ":" + stopped.about.id,
      incident_since: stopped?.since ?? null,
      incident_until: stopped?.until ?? null,
    },
    (held) =>
      held.runState !== run.state ||
      held.runSince !== run.since ||
      held.runSession !== run.session,
    at,
  );
}

/** Its stop, as account/grant carries it (null: none stands). */
function setStop(
  sql: SqlStorage,
  accountId: number,
  stop: Listing.Stop | null,
  at: number,
): void {
  patch(
    sql,
    accountId,
    {
      stopped_at: stop?.at ?? null,
      stopped_by: stop?.by ?? null,
      stopped_why: stop?.why ?? null,
    },
    (held) => held.stoppedAt !== (stop?.at ?? null),
    at,
  );
}

/** How late a new agent's first spend may be told: a telling that failed is tried again in five minutes. */
const FIRST_HEARD_MS = 11 * 60_000;

/**
 * Its spend (account/spend): only a budget spent or funded again moves it in the changed order. What its
 * own running total grew by is added to what the spend step has to add up: true when there's some. A
 * row that first hears a total begun over FIRST_HEARD_MS before (it was rebuilt, or restored) counts
 * from there: what's in it was spent before today's quarter hour.
 */
function setSpend(
  sql: SqlStorage,
  accountId: number,
  spend: Listing.Spend,
  at: number,
): boolean {
  const own = spend.own ?? null;
  let grew = 0;
  patch(
    sql,
    accountId,
    (held) => {
      const late =
        held.spendOwn === null && at - (spend.ownSince ?? at) > FIRST_HEARD_MS;
      grew = own === null || late ? 0 : Math.max(0, own - (held.spendOwn ?? 0));
      if (own !== null && held.spendOwn === null) SpendSql.began(sql, at);
      return {
        spent: spend.spent,
        budget: spend.budget,
        allotted: spend.allotted,
        exhausted_at: spend.exhaustedAt,
        spend_own: own ?? held.spendOwn,
        spend_pending: held.spendPending + grew,
      };
    },
    (held) => held.exhaustedAt !== spend.exhaustedAt,
    at,
  );
  return grew > 0;
}

/** The goal it was set, as it stands (account/goal): its state, claim or call moves it in the changed order. */
function setGoal(
  sql: SqlStorage,
  accountId: number,
  goal: Listing.Goal,
  at: number,
): void {
  const { claim, lastCall } = goal;
  const said: GoalSaid = {
    claimed: claim?.evidence ?? null,
    call: lastCall,
    version: goal.version,
  };
  patch(
    sql,
    accountId,
    {
      goal_state: goal.state,
      goal_sentence: goal.sentence,
      goal_set_by: goal.setBy,
      goal_set_at: goal.setAt,
      claimed_at: claim?.at ?? null,
      called_at: lastCall?.at ?? null,
      goal_said: JSON.stringify(said),
    },
    (held) =>
      held.goalState !== goal.state ||
      held.goalSetAt !== goal.setAt ||
      held.calledAt !== (lastCall?.at ?? null),
    at,
  );
}

/** Its chosen model and effort, and its caps (account/model): the row alone, never its order. */
function setChoice(
  sql: SqlStorage,
  accountId: number,
  choice: Listing.Choice,
  at: number,
): void {
  patch(
    sql,
    accountId,
    {
      model: choice.model,
      effort: choice.effort,
      models_allowed:
        choice.modelsAllowed === null
          ? null
          : JSON.stringify(choice.modelsAllowed),
      effort_max: choice.effortMax,
    },
    () => false,
    at,
  );
}

/**
 * Its machine (account/machine), null when it has none: the row alone, never its order. An index moves
 * only as it gains or loses one, or starts one for another repository.
 */
function setMachine(
  sql: SqlStorage,
  accountId: number,
  machine: Listing.Machine | null,
  at: number,
): void {
  patch(
    sql,
    accountId,
    {
      machine_size: machine?.size ?? null,
      machine_state: machine?.state ?? null,
      machine_since: machine?.since ?? null,
      machine_idle_minutes: machine?.idleMinutes ?? null,
      machine_repo_id: machine?.repoId ?? null,
      machine_login_of: machine?.loginOf ?? null,
    },
    () => false,
    at,
  );
}

/** Its newest status (null: it removed the one shown, and stands again where it was made). */
function setStatus(
  sql: SqlStorage,
  accountId: number,
  status: Listing.Status | null,
  at: number,
): void {
  const issue = status?.issue ?? null;
  patch(
    sql,
    accountId,
    (held) => ({
      status_id: status?.id ?? null,
      status_text: status?.text ?? null,
      status_repo: issue?.repo ?? null,
      status_repo_id: issue?.repoId ?? null,
      status_number: issue !== null && "number" in issue ? issue.number : null,
      status_path: issue !== null && "path" in issue ? issue.path : null,
      status_at: status?.at ?? null,
      said_at: status?.at ?? held.createdAt ?? 0,
    }),
    () => false,
    at,
  );
}

/** Where the fill stands: agents with an id above this are still to come; null: all are in. */
function fillAfter(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ after: number | null }>("SELECT after FROM agent_listing_fill")
      .toArray()[0]?.after ?? null
  );
}

function setFillAfter(sql: SqlStorage, after: number | null): void {
  sql
    .exec("UPDATE agent_listing_fill SET after = ? RETURNING id", after)
    .toArray();
}

/**
 * The next `limit` agents of `ownerId`'s the directory holds above `after`, the retired left out. It
 * names no index: it runs as a Tenant first wakes, and a hint for one the object lacks would fail it.
 */
function agentIdsAfter(
  sql: SqlStorage,
  ownerId: number,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ id: number }>(
      "SELECT account_id AS id FROM accounts WHERE owner_id = ? " +
        "AND account_id > ? AND kind = 'Bot' AND retired_at IS NULL ORDER BY account_id LIMIT ?",
      ownerId,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/**
 * A row for an agent made before this table, from what the Tenant holds of it: the directory's
 * account (login, name, chain, revoked), reach's stop on its grant, and the newest status it said and
 * hasn't removed. One already listed is left as it is. Its run, spend and choice come from the agent
 * (auth's agents/retell). changed_at is 0, so it reads after anything changed since.
 */
function fill(sql: SqlStorage, ownerId: number, accountId: number): void {
  const held = sql
    .exec<{
      login: string;
      name: string;
      chain: string | null;
      revokedAt: number | null;
      stoppedAt: number | null;
      stoppedBy: string | null;
    }>(
      "SELECT a.login, a.name, a.chain, a.revoked_at AS revokedAt, g.stopped_at AS stoppedAt, " +
        "g.stopped_by AS stoppedBy FROM accounts a " +
        "LEFT JOIN agent_grants g ON g.account_id = a.account_id " +
        "WHERE a.account_id = ? AND a.owner_id = ? AND a.kind = 'Bot' AND a.retired_at IS NULL",
      accountId,
      ownerId,
    )
    .toArray()[0];
  if (held === undefined) return;
  const chain = RetiredSql.chainOf(held.chain);
  const last = chain.at(-1);
  sql
    .exec(
      "INSERT INTO agent_listing (account_id, login, name, path, creator_id, head_id, revoked_at, " +
        "stopped_at, stopped_by, changed_at, ready, status_id, status_text, status_repo, " +
        "status_repo_id, status_number, status_path, status_at, said_at) " +
        "SELECT v.*, s.seq, s.text, s.issue_repo, s.issue_repo_id, s.issue_number, s.issue_path, s.at, " +
        "coalesce(s.at, 0) " +
        "FROM (SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?) v LEFT JOIN status s ON s.seq = (" +
        "SELECT seq FROM status WHERE agent_id = ? AND removed_at IS NULL ORDER BY seq DESC LIMIT 1) " +
        "WHERE true ON CONFLICT (account_id) DO NOTHING RETURNING account_id",
      accountId,
      nameOf(held.login),
      held.name,
      CreatorPath.creatorPath(ownerId, chain, accountId, isAgentId),
      chain[0] ?? null,
      last === undefined || isAgentId(last) ? null : last,
      held.revokedAt,
      held.stoppedAt,
      held.stoppedBy,
      held.stoppedAt === null ? 0 : 1,
      accountId,
    )
    .toArray();
}

/** Every row's count of the live agents it made, once all are in: one pass, about two reads an agent. */
function recount(sql: SqlStorage): void {
  sql
    .exec(
      "WITH made AS MATERIALIZED (SELECT creator_id AS id, count(*) AS n FROM agent_listing " +
        "WHERE creator_id IS NOT NULL AND revoked_at IS NULL GROUP BY creator_id) " +
        "UPDATE agent_listing SET created = made.n FROM made " +
        "WHERE made.id = agent_listing.account_id AND created <> made.n RETURNING account_id",
    )
    .toArray();
}

/** Where a page by time starts: the last row before it, `time.accountId`. */
function beforeOf(after: string | null): {
  readonly at: number;
  readonly id: number;
} {
  if (after === null)
    return { at: Number.MAX_SAFE_INTEGER, id: Number.MAX_SAFE_INTEGER };
  const [at, id] = after.split(".");
  return { at: Number(at), id: Number(id) };
}

/**
 * A page of rows, at most `limit` + 1: one index range (path, changed, the ready ones, the live ones
 * by when each last spoke, of the team or of those one agent made, or one incident's in the order they
 * were made), so the rows read follow the page, never the team. `below` is the
 * subtree's root path, without it.
 */
function page(
  sql: SqlStorage,
  q: {
    readonly sort: Listing.Query["sort"];
    readonly incident: Listing.Query["incident"];
    readonly below: string | null;
    readonly ready: boolean;
    /** An agent: status order alone. */
    readonly creator: number | null;
    /** A repository's id: machine order alone. */
    readonly repo: number | null;
    readonly after: string | null;
    readonly limit: number;
  },
): Listing.Row[] {
  if (q.sort === "tree") {
    const range =
      q.below === null
        ? { from: "", to: CreatorPath.RANGE_END }
        : CreatorPath.subtreeRange(q.below);
    const from =
      q.after !== null && q.after > range.from ? q.after : range.from;
    return sql
      .exec<Row>(
        "SELECT " +
          COLUMNS +
          " FROM agent_listing INDEXED BY agent_listing_path WHERE path > ? AND path < ? " +
          "ORDER BY path LIMIT ?",
        from,
        range.to,
        q.limit + 1,
      )
      .toArray()
      .map(fromRow);
  }
  if (q.sort === "machine")
    return (
      q.repo === null
        ? sql.exec<Row>(
            "SELECT " +
              COLUMNS +
              " FROM agent_listing INDEXED BY agent_listing_machine WHERE machine_size IS NOT NULL " +
              "AND account_id > ? ORDER BY account_id LIMIT ?",
            Number(q.after ?? 0),
            q.limit + 1,
          )
        : sql.exec<Row>(
            "SELECT " +
              COLUMNS +
              " FROM agent_listing INDEXED BY agent_listing_machine_repo WHERE machine_size IS NOT NULL " +
              "AND machine_repo_id = ? AND account_id > ? ORDER BY account_id LIMIT ?",
            q.repo,
            Number(q.after ?? 0),
            q.limit + 1,
          )
    )
      .toArray()
      .map(fromRow);
  if (q.sort === "incident")
    return sql
      .exec<Row>(
        "SELECT " +
          COLUMNS +
          " FROM agent_listing INDEXED BY agent_listing_incident WHERE incident_cause = ? " +
          "AND incident_about = ? AND stopped_at IS NULL AND revoked_at IS NULL " +
          "AND account_id > ? ORDER BY account_id LIMIT ?",
        q.incident?.cause ?? "",
        q.incident?.about ?? "",
        Number(q.after ?? 0),
        q.limit + 1,
      )
      .toArray()
      .map(fromRow);
  const { at, id } = beforeOf(q.after);
  if (q.sort === "status")
    return sql
      .exec<Row>(
        "SELECT " +
          COLUMNS +
          (q.creator === null
            ? " FROM agent_listing INDEXED BY agent_listing_said WHERE "
            : " FROM agent_listing INDEXED BY agent_listing_said_made WHERE creator_id = ? " +
              `AND creator_id >= ${String(MADE_FROM)} AND `) +
          "revoked_at IS NULL AND (said_at, account_id) < (?, ?) " +
          "ORDER BY said_at DESC, account_id DESC LIMIT ?",
        ...(q.creator === null ? [] : [q.creator]),
        at,
        id,
        q.limit + 1,
      )
      .toArray()
      .map(fromRow);
  return sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        (q.ready
          ? " FROM agent_listing INDEXED BY agent_listing_ready WHERE ready = 1 AND "
          : " FROM agent_listing INDEXED BY agent_listing_changed WHERE ") +
        "(changed_at, account_id) < (?, ?) ORDER BY changed_at DESC, account_id DESC LIMIT ?",
      at,
      id,
      q.limit + 1,
    )
    .toArray()
    .map(fromRow);
}

export {
  agentIdsAfter,
  beforeOf,
  bumpCreated,
  fill,
  fillAfter,
  insert,
  listingMigrations as migrations,
  page,
  recount,
  remove,
  select,
  selectByLogin,
  setChain,
  setChoice,
  setGoal,
  setFillAfter,
  setMachine,
  setNames,
  setRevoked,
  setRun,
  setSpend,
  setStatus,
  setStop,
};
