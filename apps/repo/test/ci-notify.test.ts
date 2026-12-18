// A finished run's notifications (ci-jobs-ops.ts failedTell, notify-record.ts recordRun): one that
// failed tells only whoever triggered it, though they're its actor, as ci_activity, titled as GitHub
// titles it; one that passed, nobody. One held for approval (recordRun's `asks`) tells the people who
// administer the repository, and its approval takes that back.
import { describe, expect, it } from "vitest";
import type * as Events from "../src/events/events.ts";
import * as CiControlOps from "../src/ci/ci-control-ops.ts";
import * as EventsSql from "../src/events/events-sql.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import type * as Notify from "../src/notify/notify.ts";
import * as NotifyRecord from "../src/notify/notify-record.ts";
import { recorded } from "../src/repo/acting.ts";
import { actBy } from "./fixtures/acts.ts";
import {
  A,
  B,
  OWNER,
  person,
  type World,
  ZERO,
  drive,
  ends,
  forkPull,
  jobsNow,
  pushed,
  runNow,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";

/** What the run's last event of `type` delivers, recorded into a fake outbox. */
const deliveries = (w: World, type: Events.Type) =>
  withAccess(w, (access) => {
    const event = EventsSql.selectAfter(access.context.sql, 0, 1000).findLast(
      (e) => e.type === type,
    );
    if (event === undefined) throw new Error("no " + type);
    const puts: { dest: string; item: Notify.DeliveryItem }[] = [];
    NotifyRecord.record(access.context, event, {
      put: (dest, item) => {
        if (item.type === "inbox/delivery") puts.push({ dest, item });
      },
    });
    return puts;
  });

const completedDeliveries = (w: World) => deliveries(w, "runs.completed");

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

describe("a run held for approval", () => {
  const APPROVAL = "approval:.github/workflows/ci.yml";

  it("tells who administers the repository, and its approval takes it back, its approver having seen it", async () => {
    const w = await world();
    const stranger = { accountId: 77, ownerId: null };
    w.roles.set(stranger.accountId, null);
    await forkPull(w, stranger);
    const { runId } = await runNow(w);
    const subject = {
      type: "PullRequest",
      number: 1,
      title: "Fix from a fork",
      url: "/repos/" + String(w.repoId) + "/pulls/1",
    };
    const asked = await deliveries(w, "runs.requested");
    expect(asked.map((p) => [p.dest, p.item.delivery.reason])).toEqual([
      ["inbox:" + String(OWNER), "approval_requested"],
    ]);
    expect(asked[0]?.item.delivery).toMatchObject({
      subject,
      look: false,
      state: { now: { [APPROVAL]: B }, was: { [APPROVAL]: "" } },
    });
    await withAccess(w, (a) =>
      CiControlOps.approve(
        a,
        recorded({
          actor: person,
          role: "write",
          relation: "owner",
          act: actBy(person),
        }),
        runId,
        Date.now(),
      ),
    );
    const given = await deliveries(w, "runs.approved");
    expect(given.map((p) => p.dest)).toEqual(["inbox:" + String(OWNER)]);
    expect(given[0]?.item.delivery).toMatchObject({
      subject,
      reason: null,
      look: true,
      state: { now: { [APPROVAL]: "" }, was: { [APPROVAL]: B } },
    });
  });

  it("stops waiting when its pull request closes, for whoever was asked and told nothing else", async () => {
    const w = await world();
    const stranger = { accountId: 77, ownerId: null };
    w.roles.set(stranger.accountId, null);
    await forkPull(w, stranger);
    await withAccess(w, (a) => {
      const row = IssuesSql.selectRow(a.context.sql, 1);
      if (row === undefined) throw new Error("no pull request");
      a.context.storage.transactionSync(() =>
        IssuesOps.setState(
          a,
          recorded({
            actor: stranger,
            role: null,
            relation: "none",
            act: actBy(stranger),
          }),
          row,
          { state: "closed", stateReason: null },
          Date.now(),
        ),
      );
    });
    const told = (await deliveries(w, "pulls.closed")).filter(
      (p) => p.dest === "inbox:" + String(OWNER),
    );
    expect(told.map((p) => p.item.delivery)).toMatchObject([
      {
        subject: { type: "PullRequest", number: 1 },
        reason: "approval_requested",
        state: { now: { [APPROVAL]: "" }, was: { [APPROVAL]: B } },
      },
    ]);
    expect(Object.keys(told[0]?.item.delivery.state?.now ?? {})).toEqual([
      APPROVAL,
    ]);
  });

  it("that waits for no one tells nobody", async () => {
    const w = await finished("success");
    expect(await deliveries(w, "runs.requested")).toEqual([]);
  });
});
