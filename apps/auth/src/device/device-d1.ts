// The device aspect's D1 (auth's `signin` database, migrations/d1-signin/0004-device.sql): gh's device
// grants, by user code. Queries built apart from running them (backend-d1's Query<T>), each by primary
// key or the expiry index, over a bounded number of rows.
import { read, type Query, type Read } from "@githost/directory/d1";

/** A device grant as stored. */
type DeviceGrantRow = {
  user_code: string;
  secret_hash: string;
  client_id: string;
  scope: string;
  requested_at: number;
  requested_ip: string;
  requested_place: string;
  requested_agent: string;
  expires_at: number;
  interval_s: number;
  polled_at: number | null;
  state: "pending" | "approved" | "denied";
  account_id: number | null;
  sealed_token: string | null;
};

const COLUMNS =
  "user_code, secret_hash, client_id, scope, requested_at, requested_ip, requested_place, " +
  "requested_agent, expires_at, interval_s, polled_at, state, account_id, sealed_token";

/** The most expired grants one statement deletes. */
const SWEEP_PAGE = 100;

/** Delete up to SWEEP_PAGE grants expired by `now`. */
function sweepQuery(now: number): Query<{ user_code: string }[]> {
  return {
    sql:
      "DELETE FROM device_grants WHERE user_code IN (SELECT user_code FROM device_grants " +
      "WHERE expires_at <= ? LIMIT ?) RETURNING user_code",
    params: [now, SWEEP_PAGE],
  };
}

/**
 * A new pending grant, unless its user code is held by a live one: nothing then (the caller draws
 * again), so one request can never take over another's code. An expired row with the same code is
 * deleted first, with a page of other expired ones.
 */
function insertQueries(
  row: DeviceGrantRow,
): readonly [Query<{ user_code: string }[]>, Query<{ user_code: string }[]>] {
  return [
    sweepQuery(row.requested_at),
    {
      sql:
        "INSERT INTO device_grants (" +
        COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (user_code) DO NOTHING RETURNING user_code",
      params: [
        row.user_code,
        row.secret_hash,
        row.client_id,
        row.scope,
        row.requested_at,
        row.requested_ip,
        row.requested_place,
        row.requested_agent,
        row.expires_at,
        row.interval_s,
        row.polled_at,
        row.state,
        row.account_id,
        row.sealed_token,
      ],
    },
  ];
}

/** A grant that hasn't expired, by user code. */
function liveQuery(userCode: string, now: number): Read<DeviceGrantRow[]> {
  return read(
    "SELECT " +
      COLUMNS +
      " FROM device_grants WHERE user_code = ? AND expires_at > ?",
    [userCode, now],
  );
}

/** Stamp a pending, live grant's poll at `now`, with the interval it has from here. */
function stampQuery(
  userCode: string,
  now: number,
  intervalS: number,
): Query<{ user_code: string }[]> {
  return {
    sql:
      "UPDATE device_grants SET polled_at = ?, interval_s = ? " +
      "WHERE user_code = ? AND state = 'pending' AND expires_at > ? RETURNING user_code",
    params: [now, intervalS, userCode, now],
  };
}

/** Take an approved grant's token: the row deleted, once. */
function takeQuery(
  userCode: string,
  now: number,
): Query<{ sealed_token: string | null; account_id: number | null }[]> {
  return {
    sql:
      "DELETE FROM device_grants WHERE user_code = ? AND state = 'approved' AND expires_at > ? " +
      "RETURNING sealed_token, account_id",
    params: [userCode, now],
  };
}

/** A denied grant, deleted once its client has been told. */
function deleteQuery(userCode: string): Query<{ user_code: string }[]> {
  return {
    sql: "DELETE FROM device_grants WHERE user_code = ? RETURNING user_code",
    params: [userCode],
  };
}

/** Approve a pending, live grant for `accountId`, with its token sealed: the code, or nothing. */
function approveQuery(
  userCode: string,
  accountId: number,
  sealedToken: string,
  now: number,
): Query<{ user_code: string }[]> {
  return {
    sql:
      "UPDATE device_grants SET state = 'approved', account_id = ?, sealed_token = ? " +
      "WHERE user_code = ? AND state = 'pending' AND expires_at > ? RETURNING user_code",
    params: [accountId, sealedToken, userCode, now],
  };
}

/** Deny a pending, live grant: the code, or nothing. */
function denyQuery(
  userCode: string,
  accountId: number,
  now: number,
): Query<{ user_code: string }[]> {
  return {
    sql:
      "UPDATE device_grants SET state = 'denied', account_id = ? " +
      "WHERE user_code = ? AND state = 'pending' AND expires_at > ? RETURNING user_code",
    params: [accountId, userCode, now],
  };
}

export type { DeviceGrantRow };
export {
  approveQuery,
  deleteQuery,
  denyQuery,
  insertQueries,
  liveQuery,
  stampQuery,
  sweepQuery,
  takeQuery,
};
