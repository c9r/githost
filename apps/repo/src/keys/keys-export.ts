// The keys Domain's part of a repository's export and restore (program#364). An export carries every key
// with its box still sealed to the engine, the givings to agents and to workflows, and the record of use:
// nothing here opens a box, on the way out or in. Repo names the accounts by login on the way out and by
// this instance's ids on the way in (export-ops.ts, restore-ops.ts).
//
// A box opens only under the key id it was sealed under (lib's key-place.ts boxContext), and a restored
// repository has a new id. So a restored key keeps the id it was sealed under as `sealed_as`, and the engine
// opens it with that (migrations/keys/0010-sealed-as.sql). Only POST /restore/keys writes it, on Repo's
// `keys-restore` claim for the administrator restoring, and only as `r<source>.<number>`, where `source` is
// the repository the restore's own manifest names: the rows sent have no say in it. So a backup's boxes can
// go only into the repository restored from that backup. Saving the value again clears it.
//
// Left out: agents' asks (an agent asks again), the CI jobs in flight (a restore runs none), and the audit
// log, which stays with the source and its owner's Tenant, as Repo's does (export-tables.ts).
import * as KeyPlace from "@githost/lib/key-place";
import { HttpError } from "@githost/lib/http-error";
import * as Keys from "./keys.ts";
import * as KeysExportSql from "./keys-export-sql.ts";
import * as KeysOps from "./keys-ops.ts";
import * as KeysSql from "./keys-sql.ts";

const refusal = (status: 409 | 422, type: string, message: string): HttpError =>
  new HttpError({ status, type, message });

const contract = (message: string): HttpError =>
  new HttpError({ status: 400, type: "contract", message });

/** GET /export/keys: every key, by number, its box as sealed. */
function exportKeys(context: Keys.Context): Keys.ExportedKeys<number> {
  const { sql } = context;
  const workflows = KeysSql.selectWorkflows(sql);
  const despite = KeysExportSql.selectSentDespite(sql);
  return {
    keys: KeysSql.selectKeys(sql)
      .toSorted((a, b) => a.number - b.number)
      .map((key) => {
        const given = workflows.get(key.number);
        return {
          number: key.number,
          name: key.name,
          about: key.about,
          box: key.box,
          place: key.place,
          shape: key.shape,
          version: key.version,
          savedBy: key.savedBy,
          savedAt: key.savedAt,
          changedBy: key.changedBy,
          changedAt: key.changedAt,
          sentDespite: despite.get(key.number) ?? null,
          restored: key.sealedAs !== undefined,
          byAgent: key.saverHome !== null,
          workflows:
            given === undefined
              ? null
              : {
                  givenBy: given.givenBy,
                  givenAt: given.givenAt,
                  until: given.until,
                },
        };
      }),
  };
}

/** `?after=` of a page of givings: `<number>.<agent>.<from>`, the last row's; none for the first page. */
function userCursorOf(after: string | null): KeysExportSql.UserCursor {
  if (after === null || after === "")
    return { number: 0, agentId: 0, fromId: -1 };
  const m = /^(\d{1,15})\.(\d{1,15})\.(\d{1,15})$/.exec(after);
  if (m === null) throw contract("after must be the last page's next");
  return { number: Number(m[1]), agentId: Number(m[2]), fromId: Number(m[3]) };
}

/** GET /export/users: a page of the givings to agents. */
function exportUsers(
  context: Keys.Context,
  after: string | null,
): Keys.ExportedPage<Keys.ExportedUser<number>> {
  const rows = KeysExportSql.selectUsersPage(
    context.sql,
    userCursorOf(after),
    Keys.EXPORT_PAGE,
  );
  const last = rows.at(-1);
  return {
    rows: rows.map((r) => ({
      number: r.number,
      agent: r.agentId,
      from: r.fromId === 0 ? null : r.fromId,
      owner: r.ownerId,
      givenBy: r.givenBy,
      givenAt: r.givenAt,
      until: r.until,
      mayPassOn: r.mayPassOn !== 0,
    })),
    next:
      rows.length < Keys.EXPORT_PAGE || last === undefined
        ? null
        : [last.number, last.agentId, last.fromId].map(String).join("."),
  };
}

/** GET /export/used: a page of the record of use. `?after=`: the last page's next, a row number. */
function exportUsed(
  context: Keys.Context,
  after: string | null,
): Keys.ExportedPage<Keys.ExportedUse<number>> {
  const from = after === null || after === "" ? 0 : Number(after);
  if (!/^\d{0,15}$/.test(after ?? ""))
    throw contract("after must be the last page's next");
  const rows = KeysExportSql.selectUsedPage(
    context.sql,
    from,
    Keys.EXPORT_PAGE,
  );
  const last = rows.at(-1);
  return {
    rows: rows.map(({ row: _row, kind, id, ...rest }) => ({
      ...rest,
      by: { kind, id },
    })),
    next:
      rows.length < Keys.EXPORT_PAGE || last === undefined
        ? null
        : String(last.row),
  };
}

/**
 * POST /restore/keys: the keys of an export of repository `body.source`, each under `r<source>.<number>`. A
 * key here already with a number or name of one restored is refused (409 `keys-here`) unless it was restored
 * itself, from a restore retried: then it's replaced, with its givings and record. One restored before and
 * not saved again (`restored`) is left out: its box opens only under the repository it was first saved in.
 * So is one an agent saved (`byAgent`), which would otherwise come back as a person's.
 */
function restoreKeys(
  access: Keys.ContextAccess,
  body: Keys.RestoreKeysBody,
  now: number,
): Keys.RestoredAnswer {
  const { sql } = access.context;
  // An agent's key isn't brought back: without its home it would come back as a person's, which may give
  // it to anyone and to workflows (keys-ops.ts). Its saver saves it again.
  const keys = body.keys.filter((k) => !k.restored && !k.byAgent);
  if (
    new Set(keys.map((k) => k.number)).size !== keys.length ||
    new Set(keys.map((k) => k.name)).size !== keys.length
  )
    throw refusal(422, "validation", "keys: each number and name once");
  const scope = Keys.keysName({ repoId: body.source });
  return KeysOps.write(access, body, now, () => {
    for (const key of keys) {
      for (const clash of KeysExportSql.selectClash(
        sql,
        key.number,
        key.name,
      )) {
        if (clash.restored === 0)
          throw refusal(
            409,
            "keys-here",
            "This repository has keys of its own saved: a restore's go only into one that has none",
          );
        KeysSql.deleteKey(sql, { number: clash.number });
      }
      if (KeysSql.countKeys(sql) >= Keys.MAX_KEYS)
        throw refusal(
          422,
          "keys-full",
          "At most " + String(Keys.MAX_KEYS) + " keys a repository",
        );
      KeysExportSql.insertRestored(
        sql,
        key,
        KeyPlace.formatKeyId({ scope, number: key.number }),
      );
      if (key.workflows !== null)
        KeysSql.putWorkflows(sql, { number: key.number, ...key.workflows });
      KeysExportSql.raiseNext(sql, key.number);
    }
    return { restored: keys.length, skipped: body.keys.length - keys.length };
  });
}

/**
 * POST /restore/users: givings of keys restored here, as the export had them. One of a key that isn't
 * (saved here, or left out) is skipped: a restore gives nobody a key it didn't bring.
 */
function restoreUsers(
  access: Keys.ContextAccess,
  body: Keys.RestoreUsersBody,
  now: number,
): Keys.RestoredAnswer {
  const { sql } = access.context;
  return KeysOps.write(access, body, now, () => {
    const restored = KeysExportSql.selectRestoredNumbers(sql);
    let n = 0;
    for (const u of body.users) {
      if (!restored.has(u.number)) continue;
      const ref = { number: u.number, agentId: u.agent, fromId: u.from ?? 0 };
      if (
        KeysSql.selectUser(sql, ref) === undefined &&
        KeysSql.selectUsers(sql, ref).length >= Keys.MAX_USERS
      )
        continue;
      KeysSql.upsertUser(sql, {
        ...ref,
        ownerId: u.owner,
        givenBy: u.givenBy,
        givenAt: u.givenAt,
        until: u.until,
        mayPassOn: u.mayPassOn,
      });
      n += 1;
    }
    return { restored: n, skipped: body.users.length - n };
  });
}

/** POST /restore/used: the record of use of keys restored here; a row of any other key is skipped. */
function restoreUsed(
  access: Keys.ContextAccess,
  body: Keys.RestoreUsedBody,
): Keys.RestoredAnswer {
  KeysOps.actingFor(access);
  const { sql, storage } = access.context;
  return storage.transactionSync(() => {
    const restored = KeysExportSql.selectRestoredNumbers(sql);
    const kept = body.used.filter((u) => restored.has(u.number));
    for (const u of kept) KeysExportSql.putUsed(sql, u);
    return { restored: kept.length, skipped: body.used.length - kept.length };
  });
}

export {
  exportKeys,
  exportUsed,
  exportUsers,
  restoreKeys,
  restoreUsed,
  restoreUsers,
};
