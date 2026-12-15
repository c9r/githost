// The transcript aspect's queued work: retention, on the Account's actor queue. Scheduled (gone
// parts' keys are deleted from R2 a grace after they go, transcripts their days after their session
// ends), one message at a time under the aspect's wake mark (transcript-ops.ts scheduleAfterChange).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as TranscriptOps from "./transcript-ops.ts";

/** Let go of what's due, if the mark's generation is still this one's. */
interface TranscriptRetentionMessage {
  readonly type: "transcript/retention";
  readonly generation: number;
}

type TranscriptMessage = TranscriptRetentionMessage;

const transcriptPolicies: Queue.Policies<TranscriptMessage> = {
  "transcript/retention": {
    kind: "may-be-dropped",
    why: "Scheduled for when transcripts or their parts fall due. It clears its mark first, so a dropped message's work waits for the next append that drops a part, session end or prune, which sets the mark again; R2 keeps the bytes meanwhile.",
    cost: 1,
  },
};

async function receiveTranscriptMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: TranscriptMessage,
): Promise<void> {
  // One message type so far: transcript/retention.
  await TranscriptOps.retain(access.context, message.generation, Date.now());
}

export type {
  TranscriptMessage as Message,
  TranscriptRetentionMessage as RetentionMessage,
};
export { transcriptPolicies as policies, receiveTranscriptMessage as receive };
