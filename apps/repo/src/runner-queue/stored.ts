// What the queue stored as JSON itself (a job's spec and result, a session's kept work), read back
// through the same checks a caller's body passes (runner-queue-parse.ts), so a row written by an
// older version that no longer fits is a 500 that names it, never a value of the wrong type.
import { isObject } from "../tenant/tenant-parse.ts";
import { keptOf, parseResult, specOf } from "./runner-queue-parse.ts";
import type * as RunnerQueue from "./runner-queue.ts";

function parsed(text: string): unknown {
  const value: unknown = JSON.parse(text);
  return value;
}

function readSpec(text: string): RunnerQueue.JobSpec {
  return specOf(parsed(text));
}

function readResult(text: string): RunnerQueue.JobResult {
  const value = parsed(text);
  if (!isObject(value)) throw new Error("a stored job result isn't an object");
  return parseResult(value);
}

function readKept(text: string): readonly RunnerQueue.KeptWork[] {
  return keptOf(parsed(text)) ?? [];
}

export { readKept, readResult, readSpec };
