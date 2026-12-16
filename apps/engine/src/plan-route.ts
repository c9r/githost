// EngineService's planning calls (POST /plan/start, /plan/step; plan.ts has their types): repo sends
// a run's workflow files and what has happened so far, and workflow.wasm (crates/workflow) says what
// to do next. It runs here and not in the repository's own object because reading a large file takes
// seconds, which would hold up everything else there; here it uses up its own call.
//
// Pure: no secret's value comes in, and it reaches nothing. Each call gets a wasm instance of its own,
// dropped after it, so one repository's file leaves nothing in memory for the next one's.
import { HttpError } from "@githost/lib/http-error";
import { bytesWithin, type JsonBody } from "./json-within.ts";

/**
 * Most bytes of a call: a commit's workflow files (4 MiB, 100 of them) or one file and a run's jobs
 * with their outputs (4 MiB), as JSON, which can double what it escapes.
 */
const MAX_PLAN = 16 * 1024 * 1024;

interface Exports {
  readonly memory: WebAssembly.Memory;
  readonly wf_alloc: (len: number) => number;
  readonly wf_start: (ptr: number, len: number) => bigint;
  readonly wf_step: (ptr: number, len: number) => bigint;
}

const isExports = (x: object): x is Exports =>
  Reflect.get(x, "memory") instanceof WebAssembly.Memory &&
  ["wf_alloc", "wf_start", "wf_step"].every(
    (n) => typeof Reflect.get(x, n) === "function",
  );

const CALLS = { start: "wf_start", step: "wf_step" } as const;

/**
 * Plan: `input` is a call's JSON, and the answer's JSON is `{"ok"}` or `{"error"}`. A file that takes more
 * memory or depth than the module has traps it, which is the file's error and not a fault to retry.
 */
function plan(
  module: WebAssembly.Module,
  call: keyof typeof CALLS,
  input: Uint8Array,
): string {
  const { exports } = new WebAssembly.Instance(module, {});
  if (!isExports(exports))
    throw new Error("workflow.wasm: an export is missing; run pnpm build");
  try {
    const at = exports.wf_alloc(input.length);
    new Uint8Array(exports.memory.buffer, at, input.length).set(input);
    const ret = BigInt.asUintN(64, exports[CALLS[call]](at, input.length));
    return new TextDecoder().decode(
      new Uint8Array(
        exports.memory.buffer,
        Number(ret >> 32n),
        Number(ret & 0xffffffffn),
      ),
    );
  } catch (e) {
    if (!(e instanceof WebAssembly.RuntimeError) && !(e instanceof RangeError))
      throw e;
    console.warn("plan: the module trapped", e.message);
    return JSON.stringify({
      error:
        "These workflow files take more memory to read than githost allows. Make them smaller, or split them.",
    });
  }
}

/** `/plan/<route>`, its caller already checked. */
async function planRoute(
  route: string,
  req: JsonBody,
  module: WebAssembly.Module,
): Promise<Response> {
  if (route !== "start" && route !== "step")
    throw new HttpError({ status: 404, message: "Not found" });
  const input = await bytesWithin(req, MAX_PLAN, {
    status: 413,
    type: "too-large",
    message: "A planning call is at most " + String(MAX_PLAN) + " bytes",
  });
  if (input === null) throw new HttpError({ status: 400, message: "No call" });
  return new Response(plan(module, route, input), {
    headers: { "content-type": "application/json" },
  });
}

export { MAX_PLAN, plan, planRoute };
