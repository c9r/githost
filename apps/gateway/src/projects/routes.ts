// Making a project (docs/api/record.md "Projects"): a folder with its status file, one commit as
// the caller on the default branch. Any repository can: no setup, nothing to configure first.
//
// Subrequests, besides authorize(): one Repo DO read (projectTarget) and one commit.
import {
  type CollabCtx,
  type Route,
  body,
  fail,
  optStr,
  reply,
  str,
} from "../issues/http";

const enc = new TextEncoder();

/**
 * A project's folder name from its name: lowercase words joined by hyphens, at most 60 characters.
 * Accents go with the combining marks NFKD splits off, so "Ünïcode" is "unicode", not "u-ni-code".
 */
export function projectSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
}

/** A project's title: its status heading, when its folder is named for it (start writes both). */
export function projectTitle(
  name: string,
  heading: string | null,
): string | null {
  return heading !== null && heading !== name && projectSlug(heading) === name
    ? heading
    : null;
}

/** A parent folder as given: slashes trimmed; each segment a plain name (no `.`, `..` or dot-folder). */
function parentOf(v: unknown): string {
  const p = (optStr(v, "parent", 1024) ?? "").replace(/^\/+|\/+$/g, "");
  if (p === "") return "";
  if (p.split("/").some((s) => s === "" || s.startsWith(".")))
    fail(
      422,
      "parent must be a folder's path from the root, such as projects, without . or .. segments or dot-folders",
    );
  return p;
}

export const projectRoutes: Route[] = [
  {
    // A new project: <parent>/<slug(name)>/<status file>, "# <name>\n\nJust started.\n".
    method: "POST",
    pattern: "/projects",
    action: "contents:read",
    async handler(c: CollabCtx) {
      const v = await body(c.req);
      const name = str(v.name, "name", 200).trim();
      const slug = projectSlug(name);
      if (slug === "")
        fail(
          422,
          "name must have a letter or digit: the folder is named for it",
        );
      const parent = parentOf(v.parent);
      const t = await c.stub.projectTarget();
      if (t === null)
        return fail(
          409,
          "this repository has no commits yet: a project is a commit on its default branch",
        );
      if (t.status === null)
        return fail(
          422,
          "status files are turned off in this repository (`status: []` in .githost/config), so a project has no file to start with",
        );
      if (!c.can("contents:write", t.ref))
        fail(403, `making a project is a push: you may not push to ${t.ref}`);
      if (c.isProtected(t.ref))
        fail(422, `${t.ref} is protected: add the project with a pull request`);
      const dir = parent === "" ? slug : `${parent}/${slug}`;
      const path = `${dir}/${t.status}`;
      const refused = c.paths.check([path], true, true);
      if (!refused.ok) return fail(refused.status, refused.reason);
      const r = await c.stub.conversationCommit(c.actor, {
        ref: t.ref,
        expect: t.tip,
        edits: [
          {
            path,
            content: enc.encode(`# ${name}\n\nJust started.\n`),
            base: null,
          },
        ],
        message: `Project: ${name}\n`,
      });
      if ("ok" in r) return reply({ path, commit: r.ok.commit }, 201);
      if (r.conflict?.paths.some((p) => p.path === path) === true)
        return fail(409, `${dir} already holds a status file (${path})`);
      return fail(r.status, r.error);
    },
  },
];
