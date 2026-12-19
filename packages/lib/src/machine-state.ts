// The states of an agent's machine, which is its codespace (MECHANISMS.md §8): GitHub's codespace words.
// Told on a transition only: githostd says what it knows from inside (`Available`, `ShuttingDown`),
// the engine's word that the container is gone makes it `Shutdown`, or `Failed` when nobody asked.

const MACHINE_STATES = [
  "Starting",
  "Available",
  "ShuttingDown",
  "Shutdown",
  "Failed",
] as const;
type MachineState = (typeof MACHINE_STATES)[number];

/** The longest idle timeout a machine says, in minutes: a week. */
const MAX_IDLE_MINUTES = 7 * 24 * 60;

function isMachineState(value: unknown): value is MachineState {
  return MACHINE_STATES.some((s) => s === value);
}

/** An idle timeout in whole minutes: 0 never shuts the machine for idleness. */
function isIdleMinutes(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_IDLE_MINUTES
  );
}

export type { MachineState };
export { MACHINE_STATES, MAX_IDLE_MINUTES, isIdleMinutes, isMachineState };
