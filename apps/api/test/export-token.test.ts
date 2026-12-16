// A backup job's token (program#375): which principals api reads as one. Whether its person is an
// administrator now is auth's answer, asked by exportReader; here, only the seal's shape.
import type { Principal } from "@githost/lib/claims";
import { describe, expect, it } from "vitest";
import { exportTokenHolder } from "../src/admin/export-token.ts";

const BACKUP: Principal = {
  kind: "user",
  id: 7,
  login: "root",
  owner: null,
  chain: [],
  grantVersion: null,
  token: {
    id: "t-backup",
    scopes: { instance_export: "read" },
    repos: [],
    refs: null,
    paths: null,
    expiresAt: Date.now() + 3600_000,
    agentsOrg: null,
  },
  credential: {
    kind: "token",
    id: "t-backup",
    expiresAt: Date.now() + 3600_000,
    madeSignedIn: true,
  },
  session: null,
};

describe("exportTokenHolder", () => {
  it("names the administrator who made a backup's token", () => {
    expect(exportTokenHolder(BACKUP)).toBe(7);
  });

  it("reads nothing else as one", () => {
    const token = BACKUP.token;
    if (token === null) throw new Error("no token");
    const others: readonly Principal[] = [
      { ...BACKUP, token: null },
      { ...BACKUP, kind: "agent", owner: 1 },
      { ...BACKUP, token: { ...token, scopes: { contents: "read" } } },
      { ...BACKUP, token: { ...token, expiresAt: null } },
      {
        ...BACKUP,
        credential: { kind: "token", id: "t-backup", expiresAt: null },
      },
      { ...BACKUP, credential: { kind: "signed-in" } },
      {
        ...BACKUP,
        credential: {
          kind: "token",
          id: "t-other",
          expiresAt: null,
          madeSignedIn: true,
        },
      },
    ];
    for (const p of others) expect(exportTokenHolder(p)).toBeUndefined();
  });
});
