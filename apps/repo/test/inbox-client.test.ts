// The Inbox client against its contract fixtures (as tenant-client.test.ts).

import { describe, it } from "vitest";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as InboxClient from "../src/inbox/inbox-client.ts";
import { replay } from "./client-replay.ts";
import { ACCOUNTS, REPOS, type Fixture } from "./fixtures/fixture.ts";
import { INBOX_FIXTURES as F } from "./fixtures/inbox.ts";

type Call = (access: Inbox.DomainAccess) => Promise<unknown>;

interface Case {
  readonly f: Fixture<unknown, unknown>;
  readonly call: Call;
}

const person: Inbox.Ref = { accountId: ACCOUNTS.person };
const agent: Inbox.Ref = { accountId: ACCOUNTS.agent };

const CASES: Readonly<Record<keyof typeof F, Case>> = {
  accountConstructsAPersonsInbox: {
    f: F.accountConstructsAPersonsInbox,
    call: (a) => InboxClient.create(a, { accountId: ACCOUNTS.stranger }),
  },
  constructingTwiceIsRefused: {
    f: F.constructingTwiceIsRefused,
    call: (a) => InboxClient.create(a, person),
  },
  accountDeletesAnInbox: {
    f: F.accountDeletesAnInbox,
    call: (a) => InboxClient.delete(a, agent),
  },
  theNotifydeliverConsumerDeliversAMention: {
    f: F.theNotifydeliverConsumerDeliversAMention,
    call: (a) =>
      InboxClient.deliver(
        a,
        person,
        F.theNotifydeliverConsumerDeliversAMention.body,
      ),
  },
  accountDeliversAnAccountNotice: {
    f: F.accountDeliversAnAccountNotice,
    call: (a) =>
      InboxClient.deliver(a, person, F.accountDeliversAnAccountNotice.body),
  },
  repoStreamsTwoNotificationsAcked: {
    f: F.repoStreamsTwoNotificationsAcked,
    call: (a) =>
      InboxClient.replicate(a, person, F.repoStreamsTwoNotificationsAcked.body),
  },
  repoStreamsPastAGap: {
    f: F.repoStreamsPastAGap,
    call: (a) => InboxClient.replicate(a, person, F.repoStreamsPastAGap.body),
  },
  repoFeedsAnOpenDecision: {
    f: F.repoFeedsAnOpenDecision,
    call: (a) => InboxClient.feed(a, person, F.repoFeedsAnOpenDecision.body),
  },
  theOwnerListsUnreadThreads: {
    f: F.theOwnerListsUnreadThreads,
    call: (a) =>
      InboxClient.threads(a, person, {
        all: false,
        participating: false,
        since: null,
        before: null,
        repoId: null,
        cursor: null,
        limit: 50,
      }),
  },
  theOwnerReadsTheUnreadCount: {
    f: F.theOwnerReadsTheUnreadCount,
    call: (a) => InboxClient.count(a, person),
  },
  theOwnerMarksOneRepositoryRead: {
    f: F.theOwnerMarksOneRepositoryRead,
    call: (a) =>
      InboxClient.markRead(a, person, F.theOwnerMarksOneRepositoryRead.body),
  },
  theSessionConsumerSaysTheAgent: {
    f: F.theSessionConsumerSaysTheAgent,
    call: (a) =>
      InboxClient.asleep(a, agent, F.theSessionConsumerSaysTheAgent.body),
  },
  theAgentTakesWhatsReady: {
    f: F.theAgentTakesWhatsReady,
    call: (a) => InboxClient.take(a, agent),
  },
  accountSaysTheAgentsChain: {
    f: F.accountSaysTheAgentsChain,
    call: (a) =>
      InboxClient.putChain(a, agent, F.accountSaysTheAgentsChain.body),
  },
  theAgentAcksATakenDelivery: {
    f: F.theAgentAcksATakenDelivery,
    call: (a) => InboxClient.ack(a, agent, "d-1"),
  },
  repoStreamsAWatchPutAndRemoved: {
    f: F.repoStreamsAWatchPutAndRemoved,
    call: (a) =>
      InboxClient.replicate(a, person, F.repoStreamsAWatchPutAndRemoved.body),
  },
  theOwnerReadsOpenDecisions: {
    f: F.theOwnerReadsOpenDecisions,
    call: (a) =>
      InboxClient.decisions(a, person, {
        repoIds: [],
        cursor: null,
        limit: 20,
      }),
  },
  retireReadsTheAgentsOpenWork: {
    f: F.retireReadsTheAgentsOpenWork,
    call: (a) => InboxClient.openWork(a, agent, { cursor: null, limit: 100 }),
  },
  theOwnerMutesARepository: {
    f: F.theOwnerMutesARepository,
    call: (a) =>
      InboxClient.putMute(
        a,
        person,
        "repo",
        String(REPOS.personRepo),
        F.theOwnerMutesARepository.body,
      ),
  },
  theHomeFeedReadsItsMark: {
    f: F.theHomeFeedReadsItsMark,
    call: (a) =>
      InboxClient.mark(a, person, "feed", F.theHomeFeedReadsItsMark.body),
  },
  theOwnerRegistersAPushDevice: {
    f: F.theOwnerRegistersAPushDevice,
    call: (a) =>
      InboxClient.putDevice(
        a,
        person,
        "dev-1",
        F.theOwnerRegistersAPushDevice.body,
      ),
  },
  aDeviceBeyondTheCapIsRefused: {
    f: F.aDeviceBeyondTheCapIsRefused,
    call: (a) =>
      InboxClient.putDevice(
        a,
        person,
        "dev-11",
        F.aDeviceBeyondTheCapIsRefused.body,
      ),
  },
  anEndpointAtNoKnownPushServiceIsRefused: {
    f: F.anEndpointAtNoKnownPushServiceIsRefused,
    call: (a) =>
      InboxClient.putDevice(
        a,
        person,
        "dev-2",
        F.anEndpointAtNoKnownPushServiceIsRefused.body,
      ),
  },
  theOwnerSendsATestPush: {
    f: F.theOwnerSendsATestPush,
    call: (a) => InboxClient.testDevice(a, person, "dev-1"),
  },
};

describe("the Inbox client", () => {
  for (const c of Object.values(CASES)) {
    it(c.f.name, () =>
      replay(
        c.f,
        (InboxDomain: { getByName(name: string): DomainStub }, token: string) =>
          c.call({ InboxDomain, token }),
      ),
    );
  }
});
