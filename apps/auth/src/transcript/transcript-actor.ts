// The transcript aspect's queued work, on the Account's actor queue: retention, scheduled (gone
// parts' keys are deleted from R2 a grace after they go, transcripts their days after their session
// ends), one message at a time under its wake mark (transcript-ops.ts scheduleAfterChange); and
// merging small parts, one merge a message under its own mark (transcript-ops.ts mergeParts).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as Transcript from "./transcript.ts";
import * as TranscriptLeaks from "./transcript-leaks.ts";
import * as TranscriptOps from "./transcript-ops.ts";

/** Let go of what's due, if the mark's generation is still this one's. */
interface TranscriptRetentionMessage {
  readonly type: "transcript/retention";
  readonly generation: number;
}

/** Merge one due transcript's small parts, and queue the next if another is due. */
interface TranscriptMergeMessage {
  readonly type: "transcript/merge";
}

type TranscriptMessage =
  | TranscriptRetentionMessage
  | TranscriptMergeMessage
  | TranscriptLeaks.LeakedMessage;

const transcriptPolicies: Queue.Policies<TranscriptMessage> = {
  "transcript/retention": {
    kind: "may-be-dropped",
    why: "Scheduled for when transcripts or their parts fall due. It clears its mark first, so a dropped message's work waits for the next append that drops a part, session end or prune, which sets the mark again; R2 keeps the bytes meanwhile.",
    cost: 1,
  },
  "transcript/merge": {
    kind: "may-be-dropped",
    why: "Queued so merging runs in the alarm, one merge at a time, never under a request or beside retention's deletes. It clears its mark first and works from the transcripts marked due, so a dropped message's merges wait for the next append that finds a run due (or a check at MAX_PARTS), which queues another; the parts stay readable meanwhile.",
    cost: Transcript.MERGE_COST,
  },
  "transcript/leaked": {
    kind: "must-not-be-lost",
    why: "Another account's credentials found in an append, past the append's MAX_REVOKE_NOW calls (transcript-leaks.ts): they're redacted already, and this ends them at their account. Nothing else would. It throws to be retried while that account doesn't answer.",
    cost: 1,
  },
};

async function receiveTranscriptMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: TranscriptMessage,
): Promise<void> {
  switch (message.type) {
    case "transcript/retention":
      return await TranscriptOps.retain(
        access.context,
        message.generation,
        Date.now(),
      );
    case "transcript/merge":
      return await TranscriptOps.mergeParts(access.context);
    case "transcript/leaked":
      return await TranscriptLeaks.receiveLeaked(access.context, message);
  }
}

export type {
  TranscriptMessage as Message,
  TranscriptRetentionMessage as RetentionMessage,
  TranscriptMergeMessage as MergeMessage,
};
export { transcriptPolicies as policies, receiveTranscriptMessage as receive };
