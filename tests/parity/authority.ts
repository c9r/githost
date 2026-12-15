// The parity rows for authority, rev-authority's: main's checks and the system's (tests/parity/parity.ts says how
// a row reads and when the area is complete).
import type { Area } from "./parity.ts";

export const area: Area = {
  id: "authority",
  reviewer: "rev-authority",
  covers:
    "auth (accounts, tokens, agents, sign-in, OAuth, plans and billing), the Tenant and reach (orgs, members, teams, invitations, collaborators), collab (issues, pulls, reviews, decisions, record files, conversations), and the api and mcp callers",
  inventoried: false,
  rows: [],
};
