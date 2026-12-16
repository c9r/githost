// The viewer's agents whose tokens end within a week, or have ended, and carrying them on: auth's list
// at their Account, which each agent told (auth's src/credential/ending-ops.ts), grouped by when
// they end. auth takes the press only from a session the person signed in to, and its queue does the
// agents one by one, so one still under way says so here.
//
// Bounds, in subrequests: endingAgents 1; carryAgentsOn 1, however many are ticked.
import * as CredentialClient from "@githost/auth/credential-client";
import type * as Credential from "@githost/auth/credential";
import type { Services } from "../services/request";

/** Carried on, an agent's tokens last this much longer than they would have, or than now. */
const LONGER_MS = 90 * 86_400_000;

/** Agents whose tokens end together, those to look at first first (auth's order). */
export interface EndingGroup {
  readonly endsAt: number;
  /** They've ended: these agents are paused. */
  readonly ended: boolean;
  /** Until when they go on, if carried on now. */
  readonly until: number;
  readonly agents: readonly Credential.EndingListed[];
}

/** Whose agent a login names: the part before the slash. */
export const ownerOf = (login: string): string => login.split("/")[0] ?? login;

/**
 * Whether an agent starts ticked: not one already being carried on, one refused, one never used, or
 * one that a token since replaced, revoked or gone made. A person ticks those knowing them.
 */
export const startsTicked = (a: Credential.EndingListed): boolean =>
  a.until === null &&
  a.refused === null &&
  a.usedAt !== null &&
  a.madeWith === null;

const self = async (s: Services, viewerId: number, on: string | null) =>
  [
    {
      AccountDomain: (await s.env()).AccountDomain,
      token: on ?? undefined,
    },
    { accountId: viewerId },
  ] as const;

/** Until when agents whose tokens end at `endsAt` go on, carried on at `now`. */
export const longer = (endsAt: number, now: number): number =>
  Math.max(endsAt, now) + LONGER_MS;

/** The viewer's agents whose tokens end soon or have ended, soonest first; `more` than the list holds. */
export async function endingAgents(
  s: Services,
  viewerId: number,
  now: number,
): Promise<{ groups: EndingGroup[]; more: boolean }> {
  const list = await s.withSeal(async (on) => {
    s.budget.spend("auth tokens ending");
    return CredentialClient.listEnding(...(await self(s, viewerId, on)));
  });
  const byEnd = Map.groupBy(list.agents, (a) => a.endsAt);
  return {
    groups: [...byEnd].map(([endsAt, agents]) => ({
      endsAt,
      ended: endsAt <= now,
      until: longer(endsAt, now),
      agents,
    })),
    more: list.more,
  };
}

/** Carry on the agents picked, whose tokens end at `endsAt`: until when. auth's queue does each. */
export async function carryAgentsOn(
  s: Services,
  viewerId: number,
  agents: readonly number[],
  endsAt: number,
  now: number,
): Promise<number> {
  const until = longer(endsAt, now);
  await s.withSeal(async (on) => {
    s.budget.spend("auth carry on");
    return CredentialClient.carryListed(...(await self(s, viewerId, on)), {
      agents,
      expiresAt: until,
    });
  });
  return until;
}
