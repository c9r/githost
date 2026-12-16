// A container's minutes: the wall-clock time an agent's container ran, counted into its owner's
// minutes, the same allowance CI's checks draw on (program projects/product, pricing). Asleep, an
// agent has no container and uses none. Each run is charged once, as it ends, by the engine's word of
// when it started and ended (POST /ended's `ran`), rounded up to a whole minute as a CI job is. The
// key is the runner and the start, so the engine telling the same end again charges nothing more.
import type * as RunnerQueue from "../runner-queue.ts";
import type * as Usage from "../../tenant/usage/usage.ts";

const MINUTE_MS = 60_000;

/** The month a run is charged in, as the Tenant keys its periods ("YYYY-MM", UTC): when it ended. */
const periodOf = (at: number): string => new Date(at).toISOString().slice(0, 7);

/** The charge for one run of `runnerId`'s container. */
function minutesCharge(
  runnerId: string,
  ran: NonNullable<RunnerQueue.EndedBody["ran"]>,
): Usage.CiChargeBody {
  return {
    chargeKey: "container:" + runnerId + ":" + String(ran.from),
    period: periodOf(ran.to),
    seconds: Math.ceil((ran.to - ran.from) / MINUTE_MS) * 60,
  };
}

export { minutesCharge };
