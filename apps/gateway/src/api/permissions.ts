// GitHub's repository `permissions` object, from the caller's role (roleOf()).
import { rank, type Role } from "../auth/actions";

export interface Permissions {
  admin: boolean;
  maintain: boolean;
  push: boolean;
  triage: boolean;
  pull: boolean;
}

export function permissionsOf(role: Role | null): Permissions {
  const r = rank(role);
  return {
    admin: r >= rank("admin"),
    maintain: r >= rank("maintain"),
    push: r >= rank("write"),
    triage: r >= rank("triage"),
    pull: r >= rank("read"),
  };
}
