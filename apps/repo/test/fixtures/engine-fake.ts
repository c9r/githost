// Engine fakes for the Repo Domain's ports: `noEngine` for tests that never reach the engine (a
// call fails the test), and `engineAnswering` for those that do, recording each call.
import type { CodeActions } from "@githost/engine/contract";
import type * as Engine from "../../src/repo/engine-port.ts";

const noEngine: Engine.Port = {
  code(action) {
    return Promise.reject(new Error("unexpected engine call: " + action));
  },
};

interface EngineCall {
  readonly action: keyof CodeActions;
  readonly params: unknown;
  readonly purpose: "code" | "push";
}

/** A fake answering `mergeability` with `answer`, recording calls in `calls`. */
function engineAnswering(
  answer: Engine.Answer<CodeActions["mergeability"]["answer"]>,
  calls: EngineCall[],
): Engine.Port {
  return {
    code(action, params, purpose) {
      calls.push({ action, params, purpose });
      if (action !== "mergeability")
        return Promise.reject(new Error("unexpected engine call: " + action));
      // The one action this fake answers: its answer is mergeability's.
      return Promise.resolve(
        answer as Engine.Answer<CodeActions[typeof action]["answer"]>,
      );
    },
  };
}

export type { EngineCall };
export { noEngine, engineAnswering };
