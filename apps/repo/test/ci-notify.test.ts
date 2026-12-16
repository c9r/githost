// A finished run's notifications (ci-jobs-ops.ts failedTell, notify-record.ts recordRun): one that
// failed tells only whoever triggered it, though they're its actor, as ci_activity, titled as GitHub
// titles it; one that passed, nobody.
import { describe, expect, it } from "vitest";
import * as EventsSql from "../src/events/events-sql.ts";
import type * as Notify from "../src/notify/notify.ts";
import * as NotifyRecord from "../src/notify/notify-record.ts";
import {
  A,
  OWNER,
  type World,
  ZERO,
  drive,
  ends,
  jobsNow,
  pushed,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";

/** What the run's `runs.completed` event delivers, recorded into a fake outbox. */
const completedDeliveries = (w: World) =>
  withAccess(w, (access) => {
    const event = EventsSql.selectAfter(access.context.sql, 0, 1000).find(
      (e) => e.type === "runs.completed",
    );
    if (event === undefined) throw new Error("no run completed");
    const puts: { dest: string; item: Notify.DeliveryItem }[] = [];
    NotifyRecord.record(access.context, event, {
      put: (dest, item) => {
        if (item.type === "inbox/delivery") puts.push({ dest, item });
      },
    });
    return puts;
  });

/** A push to main whose one job ends with `conclusion`. */
async function finished(conclusion: string): Promise<World> {
  const w = await world();
  await pushed(w, "refs/heads/main", ZERO, A);
  await drive(w);
  const [job] = Object.values(await jobsNow(w));
  if (job === undefined) throw new Error("no job started");
  await ends(w, job.id, conclusion);
  await drive(w);
  return w;
}

describe("a finished run's notifications", () => {
  it("tell whoever started a failed run, as ci_activity, with the run as the subject", async () => {
    const w = await finished("failure");
    const puts = await completedDeliveries(w);
    expect(puts.map((p) => [p.dest, p.item.delivery.reason])).toEqual([
      ["inbox:" + String(OWNER), "ci_activity"],
    ]);
    expect(puts[0]?.item.delivery).toMatchObject({
      subject: {
        type: "CheckSuite",
        title: expect.stringMatching(
          / workflow run failed for main branch$/,
        ) as string,
        url: expect.stringMatching(
          /^\/repos\/\d+\/actions\/runs\/\d+$/,
        ) as string,
      },
      actor: { accountId: OWNER },
      look: false,
    });
  });

  it("tell nobody of a run that passed", async () => {
    const w = await finished("success");
    expect(await completedDeliveries(w)).toEqual([]);
  });
});
