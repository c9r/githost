// Repository invitations in the Repo DO (threat review H6): an invitation grants nothing until
// its invitee accepts; one per login; at most INVITATIONS_PER_DAY new ones a day; 7 days to accept.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  MAX_HELD_INVITATIONS,
  type RepoInvitationHeld,
} from "../src/accounts/account";
import { accountStubByLogin, repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import {
  INVITATION_TTL_MS,
  INVITATIONS_PER_DAY,
  dropInvitation,
  invitations,
  invite,
  policyFor,
  setCollaborator,
} from "../src/repo/access";

const by = { login: "ann", id: 1 };
const who = (login: string, id: number) => ({
  login,
  type: "User",
  role: "write" as const,
  refs: null,
  paths: null,
  id,
});

describe("repository invitations", () => {
  it("grant nothing until accepted; repeat invitations keep their id; a collaborator with the role is changed at once", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "acceptance/invitations-a")),
      async (_: Repo, state) => {
        const sql = state.storage.sql;
        const now = Date.now();
        const a = invite(sql, who("bo", 7), by, now, () => 11);
        expect("invitation" in a && a.invitation.id).toBe(11);
        expect(
          sql
            .exec(
              "SELECT count(*) AS n FROM collaborators WHERE login_lc = 'bo'",
            )
            .one().n,
        ).toBe(0);
        const again = invite(
          sql,
          { ...who("BO", 7), role: "admin" },
          by,
          now + 1,
          () => 12,
        );
        expect(
          "invitation" in again && [
            again.invitation.id,
            again.invitation.role,
            again.renewed,
          ],
        ).toEqual([11, "admin", true]);
        // Someone else can't take it; the invitee can.
        expect(dropInvitation(sql, 11, 8)).toBeNull();
        expect(dropInvitation(sql, 11, 7)?.login).toBe("BO");
        expect(invitations(sql, now)).toEqual([]);
        // A collaborator who holds the role or more: changed at once, no invitation.
        setCollaborator(sql, { ...who("cy", 9), role: "admin" });
        expect(invite(sql, who("cy", 9), by, now, () => 13)).toEqual({
          added: "admin",
        });
        // One with less: invited to the more.
        expect(
          "invitation" in
            invite(sql, { ...who("cy", 9), role: "admin" }, by, now, () => 14),
        ).toBe(true);
      },
    );
  });

  it("the Repo DO's accept: only the invitee's, only before it expires; then a collaborator", async () => {
    const stub = await constructed(repoStub(env, "acceptance/invitations-b"));
    await runInDurableObject(stub, async (repo: Repo, state) => {
      const sql = state.storage.sql;
      sql.exec("DELETE FROM access_meta");
      sql.exec(
        "INSERT INTO access_meta (id, owner, owner_type, name, created_at) VALUES (5, 'acceptance', 'Organization', 'invitations-b', 0)",
      );
      const actor = {
        repo: "invitations-b",
        name: "dee",
        kind: "user" as const,
        id: 20,
      };
      const out = await repo.inviteCollaborator(
        who("dee", 20),
        { ...actor, name: "ann", id: 1 },
        31,
      );
      expect("invitation" in out).toBe(true);
      expect(await repo.acceptInvitation(31, 21, actor)).toBeNull();
      expect((await repo.acceptInvitation(31, 20, actor))?.role).toBe("write");
      expect(policyFor(sql, "dee")?.collaborators.get("dee")?.role).toBe(
        "write",
      );
      expect(await repo.acceptInvitation(31, 20, actor)).toBeNull();
      // Expired: refused, and dropped.
      await repo.inviteCollaborator(who("eve", 22), actor, 32);
      sql.exec(
        "UPDATE repo_invitations SET expires_at = ? WHERE id = 32",
        Date.now() - 1,
      );
      expect(await repo.acceptInvitation(32, 22, actor)).toBeNull();
      expect(policyFor(sql, "eve")?.collaborators.get("eve")).toBeUndefined();
    });
  });

  it("at most INVITATIONS_PER_DAY new invitations a day; changing a pending one doesn't count", async () => {
    await runInDurableObject(
      await constructed(repoStub(env, "acceptance/invitations-c")),
      async (_: Repo, state) => {
        const sql = state.storage.sql;
        const now = Date.now();
        let id = 100;
        for (let i = 0; i < INVITATIONS_PER_DAY; i++)
          expect(
            "invitation" in
              invite(sql, who(`u${i}`, 1000 + i), by, now, () => id++),
          ).toBe(true);
        expect(invite(sql, who("late", 2000), by, now, () => id++)).toEqual({
          limited: true,
        });
        expect(
          "invitation" in
            invite(
              sql,
              { ...who("u0", 1000), role: "read" },
              by,
              now,
              () => id++,
            ),
        ).toBe(true);
        // A day on: room again. The first week's invitations are still pending.
        expect(
          "invitation" in
            invite(sql, who("late", 2000), by, now + 86_400_001, () => id++),
        ).toBe(true);
        expect(invitations(sql, now + 86_400_001).length).toBe(
          INVITATIONS_PER_DAY + 1,
        );
        // A week on, they have expired.
        expect(
          invitations(sql, now + INVITATION_TTL_MS).map((i) => i.login),
        ).toEqual(["late"]);
      },
    );
  });

  it("an account holds at most MAX_HELD_INVITATIONS; a renewed one still fits; expired copies are deleted", async () => {
    const stub = await constructed(accountStubByLogin(env, "inv-holder"));
    const now = Date.now();
    const h = (i: number, at = now): RepoInvitationHeld => ({
      id: 5000 + i,
      repo: `o${i}/r`,
      repoId: i,
      invitee: { id: 77, login: "inv-holder", type: "User" },
      owner: null,
      role: "read",
      inviter: "x",
      inviterId: null,
      createdAt: at,
      expiresAt: at + INVITATION_TTL_MS,
    });
    for (let i = 0; i < MAX_HELD_INVITATIONS; i++)
      expect(await stub.holdRepoInvitation(h(i))).toBe(true);
    expect(await stub.holdRepoInvitation(h(MAX_HELD_INVITATIONS))).toBe(false);
    expect(await stub.holdRepoInvitation({ ...h(3), role: "write" })).toBe(
      true,
    );
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec(
        "UPDATE repo_invitations_in SET expires_at = ? WHERE id = 5000",
        now - 1,
      );
    });
    expect(await stub.holdRepoInvitation(h(MAX_HELD_INVITATIONS))).toBe(true);
    await runInDurableObject(stub, (_, state) => {
      expect(
        state.storage.sql
          .exec("SELECT count(*) AS n FROM repo_invitations_in WHERE id = 5000")
          .one().n,
      ).toBe(0);
    });
    expect((await stub.repoInvitations()).length).toBe(MAX_HELD_INVITATIONS);
  });
});
