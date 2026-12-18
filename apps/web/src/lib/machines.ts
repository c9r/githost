// A person's own machines that their agents connected from through githost's plugin, and their
// answer for each machine's transcripts (requirements §7): auth's machine aspect, at their own
// Account. Home shows those still waiting for an answer as "Transcripts from <machine>".
import type * as Machine from "@githost/auth/machine";
import * as MachineClient from "@githost/auth/machine-client";
import type { Services } from "./services/request";

/** The viewer's machines waiting for their answer (one call; none for a stranger). */
export async function machinesWaiting(
  s: Services,
): Promise<readonly Machine.Val[]> {
  const accountId = s.viewerId;
  if (accountId === null) return [];
  const e = await s.env();
  const list = await s.withSeal((on) => {
    s.budget.spend("auth machines");
    return MachineClient.listMachines(
      { AccountDomain: e.AccountDomain, token: on ?? undefined },
      { accountId },
    );
  });
  return list.machines.filter((m) => m.answer === "unasked");
}

/** The viewer's answer for a machine's transcripts (one call). */
export async function answerMachine(
  s: Services,
  machineId: string,
  answer: "githost" | "machine",
): Promise<Machine.Val> {
  const accountId = s.viewerId;
  if (accountId === null) throw new Error("Sign in first");
  const e = await s.env();
  return await s.withSeal((on) => {
    s.budget.spend("auth machine answer");
    return MachineClient.answerMachine(
      { AccountDomain: e.AccountDomain, token: on ?? undefined },
      { accountId },
      machineId,
      { answer },
    );
  });
}
