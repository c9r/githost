// The sweep of abandoned joins (auth's scheduled handler, resources.ts `crons`): a join that
// claimed a login and stopped before linking its identity holds that login with its join key
// (signin-flow.ts join). The same identity's next join takes it over; one nobody comes back for is
// freed here once it's JOIN_WINDOW_MS old, so no name is held forever. Each run takes at most
// SWEEP_BATCH stale joins: 2 subrequests, whatever is waiting. The cron runs it every minute, so a
// backlog drains at SWEEP_BATCH a minute (6,000 an hour), and an empty run is one D1 statement.
// Faster is a setting: a larger batch (up to the directory's 100 keys a release) or more runs.
//
// The joins rows go first, in one statement: a join that starts again meanwhile either stamped
// its row before (so it isn't stale, and isn't taken) or finds none and gets a fresh key, which
// this run's release can't touch. A run that stops between the two leaves those claims held.
import { reads } from "@githost/directory/d1";
import { releaseJoinClaims } from "@githost/directory/accounts";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import type { Env } from "../cloudflare.ts";
import * as SignInD1 from "./signin-d1.ts";

/** How long an unfinished join holds its login: a day, far past any pending-join cookie. */
const JOIN_WINDOW_MS = 24 * 60 * 60_000;
/** The most stale joins one run takes (the directory's release takes at most 100 keys). */
const SWEEP_BATCH = 100;

/** Free the logins of joins abandoned for JOIN_WINDOW_MS. The account ids freed. */
async function sweepJoins(env: Env, now: number): Promise<number[]> {
  const [stale] = await SignInD1.write(SignInD1.writer(reads(env.signin)), [
    SignInD1.takeStaleJoinsQuery(now - JOIN_WINDOW_MS, SWEEP_BATCH),
  ]);
  if (stale.length === 0) return [];
  return await releaseJoinClaims(
    { reads: reads(env.directory), expected: DIRECTORY_MIGRATIONS.length },
    stale.map((row) => row.join_key),
  );
}

export { JOIN_WINDOW_MS, SWEEP_BATCH, sweepJoins };
