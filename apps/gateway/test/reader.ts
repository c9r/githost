// A Tenant reader with nothing narrowing it: no token list, no grant, its home from its name.
import type { Reader } from "../src/events/feed";

export const reader = (name: string, admin = false): Reader => ({
  name,
  admin,
  repos: "all",
  grant: "all",
  home: undefined,
});
