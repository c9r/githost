// A person's own computers that their agents connected from through githost's plugin, and their
// answer for whether those agents' transcripts come to githost (auth's machine aspect, on the
// viewer's own Account with their seal: nobody else is answered).
//
// Bounds, in subrequests: readMachine 1 (the Account's list); answerMachine 1.
import * as MachineClient from "@githost/auth/machine-client";
import type * as Machine from "@githost/auth/machine";
import type { Services } from "../services/request";
import { viewerRef } from "./read";

/** One of the viewer's computers by its id, or null when they have none by it. */
export async function readMachine(
  s: Services,
  id: string,
): Promise<Machine.Val | null> {
  const list = await s.withSeal(async (on) => {
    s.budget.spend("auth machines");
    return MachineClient.listMachines(
      { AccountDomain: (await s.env()).AccountDomain, token: on ?? undefined },
      viewerRef(s),
    );
  });
  return list.machines.find((m) => m.machineId === id) ?? null;
}

/** The viewer's answer for a computer's transcripts. */
export async function answerMachine(
  s: Services,
  id: string,
  answer: "githost" | "machine",
): Promise<Machine.Val> {
  return await s.withSeal(async (on) => {
    s.budget.spend("auth machine answer");
    return MachineClient.answerMachine(
      { AccountDomain: (await s.env()).AccountDomain, token: on ?? undefined },
      viewerRef(s),
      id,
      { answer },
    );
  });
}
