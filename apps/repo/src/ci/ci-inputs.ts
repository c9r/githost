// What running a workflow by hand asks for, read from its file for the form that asks it. The planner
// (crates/workflow) has the last word on what's filled in, and on everything else in the file.
import { parse } from "yaml";

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;

/** One of `on.workflow_dispatch`'s inputs, as a form asks for it. */
interface DispatchInput {
  readonly name: string;
  readonly description: string | null;
  readonly required: boolean;
  /** Its default as a form field's text; "" without one. */
  readonly default: string;
  readonly kind: "string" | "boolean" | "number" | "choice" | "environment";
  /** A choice's options; none for the rest. */
  readonly options: readonly string[];
}

const KINDS: readonly DispatchInput["kind"][] = [
  "string",
  "boolean",
  "number",
  "choice",
  "environment",
];

const scalar = (v: unknown): string =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean"
    ? String(v)
    : "";

/**
 * What running workflow file `content` by hand asks for: its `workflow_dispatch` inputs, none for
 * one that takes none, null for a file without that trigger (or one that doesn't parse). The runner
 * has the last word on what's filled in.
 */
function dispatchInputsOf(content: string): readonly DispatchInput[] | null {
  let top: Record<string, unknown> | null;
  try {
    top = record(parse(content));
  } catch {
    return null;
  }
  if (top === null) return null;
  const on = "on" in top ? top["on"] : top["true"];
  const map = record(on);
  if (map === null) {
    const names: readonly unknown[] = Array.isArray(on) ? on : [on];
    return names.includes("workflow_dispatch") ? [] : null;
  }
  if (!("workflow_dispatch" in map)) return null;
  const inputs = record(record(map["workflow_dispatch"])?.["inputs"]);
  return Object.entries(inputs ?? {}).map(([name, v]): DispatchInput => {
    const i = record(v) ?? {};
    return {
      name,
      description:
        typeof i["description"] === "string" ? i["description"] : null,
      required: i["required"] === true,
      default: scalar(i["default"]),
      kind: KINDS.find((k) => k === i["type"]) ?? "string",
      options: Array.isArray(i["options"]) ? i["options"].map(scalar) : [],
    };
  });
}

export type { DispatchInput };
export { dispatchInputsOf };
