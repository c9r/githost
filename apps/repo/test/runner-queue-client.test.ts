// The RunnerQueue client against its contract fixtures (as tenant-client.test.ts).

import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type * as RunnerQueue from "../src/runner-queue/runner-queue.ts";
import * as RunnerQueueClient from "../src/runner-queue/runner-queue-client.ts";
import { replay } from "./client-replay.ts";
import type { Fixture } from "./fixtures/fixture.ts";
import { RUNNER_QUEUE_FIXTURES as F } from "./fixtures/runner-queue.ts";

type Call = (access: RunnerQueue.DomainAccess) => Promise<unknown>;

interface Case {
  readonly f: Fixture<unknown, unknown>;
  readonly call: Call;
}

const rn1: RunnerQueue.Ref = { runnerId: "rn1" };

const CASES: Readonly<Record<keyof typeof F, Case>> = {
  theOwnerRegistersARunner: {
    f: F.theOwnerRegistersARunner,
    call: (a) => RunnerQueueClient.create(a, F.theOwnerRegistersARunner.body),
  },
  theRunnerReadsItsView: {
    f: F.theRunnerReadsItsView,
    call: (a) => RunnerQueueClient.view(a, rn1),
  },
  theOwnerSetsCapacity: {
    f: F.theOwnerSetsCapacity,
    call: (a) =>
      RunnerQueueClient.setCapacity(a, rn1, F.theOwnerSetsCapacity.body),
  },
  theWakeConsumerEnqueuesAWake: {
    f: F.theWakeConsumerEnqueuesAWake,
    call: (a) =>
      RunnerQueueClient.enqueue(a, rn1, F.theWakeConsumerEnqueuesAWake.body),
  },
  anAgentOfAnotherOwnerIs: {
    f: F.anAgentOfAnotherOwnerIs,
    call: (a) =>
      RunnerQueueClient.enqueue(a, rn1, F.anAgentOfAnotherOwnerIs.body),
  },
  theRunnerTakesTheNextJob: {
    f: F.theRunnerTakesTheNextJob,
    call: (a) => RunnerQueueClient.take(a, rn1),
  },
  theRunnerAcksAJob: {
    f: F.theRunnerAcksAJob,
    call: (a) => RunnerQueueClient.ack(a, rn1, "j-1", F.theRunnerAcksAJob.body),
  },
  theRunnerSaysASessionIs: {
    f: F.theRunnerSaysASessionIs,
    call: (a) =>
      RunnerQueueClient.state(a, rn1, "s-1", F.theRunnerSaysASessionIs.body),
  },
  theRunnerAsksWhoseSessionIt: {
    f: F.theRunnerAsksWhoseSessionIt,
    call: (a) => RunnerQueueClient.agent(a, rn1, "s-1"),
  },
  theRunnerReconciles: {
    f: F.theRunnerReconciles,
    call: (a) => RunnerQueueClient.report(a, rn1, F.theRunnerReconciles.body),
  },
  theContainerEnded: {
    f: F.theContainerEnded,
    call: (a) => RunnerQueueClient.ended(a, rn1, F.theContainerEnded.body),
  },
  theOwnerRevokesTheRunner: {
    f: F.theOwnerRevokesTheRunner,
    call: (a) => RunnerQueueClient.revoke(a, rn1),
  },
};

describe("the RunnerQueue client", () => {
  for (const c of Object.values(CASES)) {
    it(c.f.name, () =>
      replay(
        c.f,
        (
          RunnerQueueDomain: { getByName(name: string): DomainStub },
          token: string,
        ) => c.call({ RunnerQueueDomain, token }),
      ),
    );
  }
});
