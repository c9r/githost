// A Domain's routing state (the owner's backend-routing): the dispatch tree peels one path segment
// per level with nextPathSegment, and each level's signature names the parameters it has extracted
// (`Routing<Env> & { sessionId: string }`). Generic over the Worker's Env, which it carries for the
// handlers and never reads (architect, 2026-12-14), so the library knows no Worker's bindings.
import { HttpError } from "./http-error.ts";

interface Routing<E> {
  readonly env: E;
  readonly url: URL;
  /** What's left of the path, from its next "/": "" or "/" at the end. */
  readonly path: string;
  readonly request: Request;
}

/**
 * The path's next segment, percent-decoded, and the rest of the path; [undefined, ""] at the end.
 * A malformed escape is a 400, thrown as any routing error is.
 */
function nextPathSegment(path: string): [string | undefined, string] {
  const trimmed = path.startsWith("/") ? path.slice(1) : path;
  if (trimmed === "") return [undefined, ""];
  const slash = trimmed.indexOf("/");
  const raw = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const rest = slash === -1 ? "" : trimmed.slice(slash);
  try {
    return [decodeURIComponent(raw), rest];
  } catch {
    throw new HttpError({
      status: 400,
      type: "bad-path",
      message: "Malformed percent-escape in the path",
    });
  }
}

/** Whether the path is at its end: a leaf asserts it before switching on the method. */
function isPathEnd(path: string): boolean {
  return path === "" || path === "/";
}

export type { Routing };
export { nextPathSegment, isPathEnd };
