// The notice aspect's queued work: a notice's delivery into its people's Inboxes (notice/page), the
// person's own, or an organization's owners a page at a time (notice-ops.ts deliverPage).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as NoticeOps from "./notice-ops.ts";

/** Deliver notice `key` to the owners after account id `after` (0: from the first; a person: itself). */
interface NoticePageMessage {
  readonly type: "notice/page";
  readonly key: string;
  readonly after: number;
}

type NoticeMessage = NoticePageMessage;

const noticePolicies: Queue.Policies<NoticeMessage> = {
  "notice/page": {
    kind: "must-not-be-lost",
    why: "A failed payment or a lapsed plan reaches the people who pay only through this: nothing else sends it to their Inboxes. Queued because an organization's owners are delivered a page at a time, each page its own message, and an Inbox or Tenant that's away is tried again with backoff. Each delivery is idempotent by the notice's event, so a retried page repeats nothing.",
    cost: NoticeOps.PAGE_COST,
    // 5 s doubling to an hour, about eleven hours in all: a notice is worth a long wait.
    retry: { attempts: 16, baseMs: 5_000, capMs: 3600_000 },
  },
};

async function receiveNoticeMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: NoticeMessage,
): Promise<void> {
  await NoticeOps.deliverPage(access.context, message.key, message.after);
}

export type { NoticeMessage as Message };
export { noticePolicies as policies, receiveNoticeMessage as receive };
