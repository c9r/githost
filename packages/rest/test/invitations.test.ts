import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  invitationId,
  invitationRef,
} from "@githost/github-shapes/invitations";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  acceptReceivedInvitation,
  declineReceivedInvitation,
  listReceivedInvitations,
} from "../src/invitations.ts";
import { cursorOf } from "../src/page.ts";
import {
  AGENT,
  MONA,
  ORG,
  mona,
  stranger,
  within,
  world,
} from "./fakes.ts";

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

void describe("invitation ids", () => {
  void it("carry the inviting Tenant, and read back", () => {
    const id = invitationId(MONA, 12);
    assert.deepEqual(invitationRef(id), { tenantId: MONA, inviteId: 12 });
    assert.ok(Number.isSafeInteger(invitationId(2 ** 31 - 1, 2 ** 22 - 1)));
  });

  void it("name no invitation for a number outside them", () => {
    for (const n of [0, -1, 1.5, 12, 2 ** 53])
      assert.equal(invitationRef(n), undefined, String(n));
    assert.throws(() => invitationId(MONA, 2 ** 22), RangeError);
    assert.throws(() => invitationId(2 ** 31, 1), RangeError);
  });
});

void describe("received invitations", () => {
  void it("lists the caller's repository invitations as GitHub's, with the home's cursor", async () => {
    const { deps, counts } = world(stranger);
    const page = await listReceivedInvitations(deps, {});
    assert.deepEqual(
      page.items.map((i) => [
        i.id,
        i.repository.full_name,
        i.invitee.login,
        i.inviter.login,
        i.permissions,
      ]),
      [[invitationId(MONA, 12), "mona/kiosk", "stranger", "mona", "read"]],
    );
    assert.equal(page.next, cursorOf("invitations", "next"));
    within(counts, BOUNDS.listReceivedInvitations, 2);
  });

  void it("names each invitation's own invitee: a person's list holds their agents' too", async () => {
    const { deps, counts } = world(mona);
    const page = await listReceivedInvitations(deps, {});
    assert.deepEqual(
      page.items.map((i) => [i.id, i.invitee.id, i.invitee.login !== "ghost"]),
      [[invitationId(MONA, 15), AGENT, true]],
    );
    within(counts, BOUNDS.listReceivedInvitations, 2);
  });

  void it("accepts and declines at the inviting Tenant, in one call", async () => {
    const { deps, counts } = world(stranger);
    await acceptReceivedInvitation(deps, invitationId(MONA, 12));
    within(counts, BOUNDS.acceptReceivedInvitation, 1);
    const declining = world(stranger);
    await declineReceivedInvitation(declining.deps, invitationId(MONA, 12));
    within(declining.counts, BOUNDS.declineReceivedInvitation, 1);
  });

  void it("keeps a refusal of the caller's credential 403, with its reason: it isn't about whose invitation it is", async () => {
    const { deps } = world(stranger);
    await assert.rejects(
      acceptReceivedInvitation(deps, invitationId(MONA, 14)),
      (e: unknown) =>
        e instanceof HttpError &&
        e.status === 403 &&
        e.message.includes("not by an agent or a token"),
    );
  });

  void it("answers 404 for someone else's invitation or a number that isn't one, 401 signed out", async () => {
    const { deps, counts } = world(stranger);
    await assert.rejects(
      acceptReceivedInvitation(deps, invitationId(ORG, 3)),
      status(404),
    );
    await assert.rejects(
      declineReceivedInvitation(deps, invitationId(MONA, 13)),
      status(404),
    );
    await assert.rejects(acceptReceivedInvitation(deps, 12), status(404));
    within(counts, 2, 2);
    await assert.rejects(
      acceptReceivedInvitation(world(undefined).deps, invitationId(MONA, 12)),
      status(401),
    );
    await assert.rejects(
      listReceivedInvitations(world(undefined).deps, {}),
      status(401),
    );
    assert.ok(mona.accountId !== stranger.accountId);
  });
});
