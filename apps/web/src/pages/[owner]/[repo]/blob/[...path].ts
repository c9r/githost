import type { APIRoute } from "astro";
import { fromGitHubPath } from "../../../../lib/path-ref";

/** GitHub's address for a file, sent to ours (lib/path-ref.ts). */
export const GET: APIRoute = (context) => fromGitHubPath("blob", context);
