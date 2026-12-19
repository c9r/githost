// What a save sends of a secret's held-back setting. Absent, its store keeps the setting the secret has, and
// null puts the value in machines: so null is sent only when someone was offered the choice and chose it.
import type { HeldBack } from "./secrets";

/** Whether the form offers holding a Codespaces secret back. Off, a save never changes the setting. */
export const OFFERS_HELD_BACK = false as boolean;

export function heldToSend(a: {
  /** The form offered the choice. */
  readonly offered: boolean;
  /** Chosen: held back, to `hosts`. */
  readonly held: boolean;
  readonly hosts: readonly string[];
  /** The secret's setting before the save: null, not held back, or a new secret. */
  readonly had: HeldBack | null;
}): { readonly heldBack?: HeldBack | null } {
  if (!a.offered) return {};
  if (!a.held) return { heldBack: null };
  // Unchanged, it isn't sent; with other hosts, it keeps the headers and calls it was set with.
  if (a.had !== null && a.had.hosts.join(" ") === a.hosts.join(" ")) return {};
  return { heldBack: { ...a.had, hosts: a.hosts } };
}
