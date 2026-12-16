// A container's minutes: the wall-clock time an agent's container ran, counted into its owner's
// minutes, the same allowance CI's checks draw on (program projects/product, pricing). Asleep, an
// agent has no container and uses none. The engine charges a running one each hour (POST /ran), and
// the rest as it ends (POST /ended), rounded up to a whole minute as a CI job is. Each stretch is
// keyed by the run's start and its own, so the engine telling one again charges nothing more.
import type * as RunnerQueue from "../runner-queue.ts";
import type * as Usage from "../../tenant/usage/usage.ts";

const MINUTE_MS = 60_000;

/** The month a run is charged in, as the Tenant keys its periods ("YYYY-MM", UTC): when it ended. */
const periodOf = (at: number): string => new Date(at).toISOString().slice(0, 7);

/**
 * The charge for a stretch of `runnerId`'s container's run, keyed by its start and the stretch's.
 * An hour's stretch is charged as it ran, to the second; the last (`end`) brings the whole run up to
 * a whole minute, as a CI job is rounded.
 */
function minutesCharge(
  runnerId: string,
  ran: RunnerQueue.Ran,
  end: boolean,
): Usage.CiChargeBody {
  const charged = Math.ceil((ran.from - ran.start) / 1000);
  const upTo = end
    ? Math.ceil((ran.to - ran.start) / MINUTE_MS) * 60
    : Math.ceil((ran.to - ran.start) / 1000);
  return {
    chargeKey:
      "container:" +
      runnerId +
      ":" +
      String(ran.start) +
      ":" +
      String(ran.from),
    period: periodOf(ran.to),
    seconds: Math.max(0, upTo - charged),
  };
}

export { minutesCharge };
