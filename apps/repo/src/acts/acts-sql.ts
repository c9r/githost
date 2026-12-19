// The acts aspect's table (migrations/acts): an act recorded once, and read back with what set it off.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isBuiltinBot } from "@githost/directory/read";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/acts/0001-acts.sql";
import { isRole } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";
import * as Reach from "../tenant/reach/reach.ts";
import * as Acts from "./acts.ts";

const actsMigrations: readonly Migration[] = [
  { aspect: "acts", version: 1, name: "acts", sql: migration0001 },
];

/** How far back an act's causes are read: a run, run again by hand, time after time. */
const MAX_CAUSES = 50;

/** The act's row: the one already there, or a new one. In the write it's for. */
function put(sql: SqlStorage, act: Acts.Def): Acts.Id {
  if (act.accountId === null) return Acts.NOBODY;
  const values = [
    act.accountId,
    act.ownerId,
    act.login,
    JSON.stringify(act.chain),
    act.role,
    act.roleFrom?.accountId ?? null,
    act.roleFrom?.login ?? null,
    JSON.stringify(credentialOf(act.credential)),
    act.session,
    act.job?.runId ?? null,
    act.job?.jobId ?? null,
    act.hook,
    act.cause,
  ];
  const had = sql
    .exec<{ id: number }>(
      "SELECT id FROM acts WHERE account_id = ? AND owner_id IS ? AND login IS ? AND chain = ? AND role IS ? " +
        "AND role_from IS ? AND role_from_login IS ? AND credential = ? AND session IS ? AND run_id IS ? " +
        "AND job_id IS ? AND hook IS ? AND cause IS ? LIMIT 1",
      ...values,
    )
    .toArray()[0];
  if (had !== undefined) return had.id;
  return sql
    .exec<{ id: number }>(
      "INSERT INTO acts (account_id, owner_id, login, chain, role, role_from, role_from_login, credential, session, " +
        "run_id, job_id, hook, cause) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      ...values,
    )
    .one().id;
}

/** A credential with its fields and its permissions in one order, so the same one reads the same. */
const credentialOf = (c: Acts.Credential): Acts.Credential => ({
  kind: c.kind,
  id: c.id,
  ...(c.limited === undefined ? {} : { limited: c.limited }),
  scopes:
    c.scopes === null
      ? null
      : Object.fromEntries(
          Object.entries(c.scopes).toSorted(([a], [b]) => (a < b ? -1 : 1)),
        ),
  refs: c.refs.map((r) => [...r]),
  paths: c.paths.map(({ source, paths }) => ({ source, paths: [...paths] })),
  ...Acts.viaIn(c),
});

type ActRow = {
  readonly id: number;
  readonly accountId: number | null;
  readonly ownerId: number | null;
  readonly login: string | null;
  readonly chain: string;
  readonly role: string | null;
  readonly roleFrom: number | null;
  readonly roleFromLogin: string | null;
  readonly credential: string;
  readonly session: string | null;
  readonly runId: number | null;
  readonly jobId: number | null;
  readonly hook: string | null;
  readonly cause: number | null;
};

const COLUMNS =
  "id, account_id AS accountId, owner_id AS ownerId, login, chain, role, role_from AS roleFrom, " +
  "role_from_login AS roleFromLogin, credential, session, run_id AS runId, job_id AS jobId, hook, cause";

const fromRow = (r: ActRow): Acts.Val => ({
  id: r.id,
  accountId: r.accountId,
  ownerId: r.ownerId,
  login: r.login,
  // Written only by put, from typed values, as is the credential.
  chain: JSON.parse(r.chain) as readonly Repo.AccountId[],
  role: isRole(r.role) ? r.role : null,
  roleFrom:
    r.roleFrom === null
      ? null
      : { accountId: r.roleFrom, login: r.roleFromLogin ?? "" },
  credential: JSON.parse(r.credential) as Acts.Credential,
  session: r.session,
  job:
    r.runId === null || r.jobId === null
      ? null
      : { runId: r.runId, jobId: r.jobId },
  hook: r.hook,
  cause: r.cause,
});

/** Act `id`; one that isn't there is nobody's, which is let do nothing. */
function select(sql: SqlStorage, id: Acts.Id): Acts.Val {
  const row = sql
    .exec<ActRow>(`SELECT ${COLUMNS} FROM acts WHERE id = ?`, id)
    .toArray()[0];
  return row === undefined ? { ...Acts.nobody, id: Acts.NOBODY } : fromRow(row);
}

/** Each of `ids` that's there, by id: one seek each. */
function selectMany(
  sql: SqlStorage,
  ids: readonly Acts.Id[],
): Map<Acts.Id, Acts.Val> {
  if (ids.length === 0) return new Map();
  return new Map(
    sql
      .exec<ActRow>(
        `SELECT ${COLUMNS} FROM acts WHERE id IN (SELECT value FROM json_each(?))`,
        JSON.stringify([...new Set(ids)]),
      )
      .toArray()
      .map((r) => [r.id, fromRow(r)]),
  );
}

/** The acts that set `act` off, nearest first, at most MAX_CAUSES: a seek each. */
function selectCauses(sql: SqlStorage, act: Acts.Def): Acts.Val[] {
  const out: Acts.Val[] = [];
  let next = act.cause;
  while (next !== null && out.length < MAX_CAUSES) {
    const act = select(sql, next);
    out.push(act);
    next = act.cause;
  }
  return out;
}

/**
 * The people and agents `act` was done for: whoever did it and each who set that off, as themselves
 * and as whomever a required review counts them. A CI run is its pusher's, its dispatcher's and that
 * of each who ran it again, so none of them is the someone else a review asks for.
 */
function peopleOf(sql: SqlStorage, act: Acts.Def): Repo.AccountId[] {
  return [
    ...new Set(
      [act, ...selectCauses(sql, act)].flatMap((a) =>
        a.accountId === null || isBuiltinBot(a.accountId)
          ? []
          : [a.accountId, Reach.countedAs(a.accountId, a.roleFrom)],
      ),
    ),
  ];
}

/** Whom a CI job or a mod acted for when it did `act`, who can't approve it; [] when neither did. */
const runPeopleOf = (sql: SqlStorage, act: Acts.Def): Repo.AccountId[] =>
  act.accountId !== null && isBuiltinBot(act.accountId)
    ? peopleOf(sql, act)
    : [];

/** `act` and what set it off, to tell another repository. */
function tell(sql: SqlStorage, act: Acts.Def): Acts.Told {
  // A run's number is this repository's own, so it isn't told.
  return [act, ...selectCauses(sql, act)].map((a) => ({
    accountId: a.accountId,
    ownerId: a.ownerId,
    login: a.login,
    chain: a.chain,
    role: a.role,
    roleFrom: a.roleFrom,
    credential: a.credential,
    session: a.session,
    job: null,
    hook: a.hook,
    cause: null,
  }));
}

/** An act another repository told of, its causes recorded here first, so it points at them. */
function hear(sql: SqlStorage, told: Acts.Told): Acts.Def {
  const [act, ...causes] = told.slice(0, MAX_CAUSES + 1);
  if (act === undefined) return Acts.nobody;
  let cause: Acts.Id | null = null;
  for (const c of causes.toReversed()) cause = put(sql, { ...c, cause });
  return { ...act, cause };
}

export {
  actsMigrations as migrations,
  hear,
  peopleOf,
  put,
  runPeopleOf,
  select,
  selectCauses,
  selectMany,
  tell,
};
