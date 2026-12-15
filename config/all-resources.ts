// Every Worker's resources module, by role: how one Worker's config finds a resource another
// declares (`uses`), and what the check and selfhost read. Data only.
import { resources as api } from "../apps/api/resources.ts";
import { resources as auth } from "../apps/auth/resources.ts";
import { resources as engine } from "../apps/engine/resources.ts";
import { resources as git } from "../apps/git/resources.ts";
import { resources as hooks } from "../apps/hooks/resources.ts";
import { resources as mcp } from "../apps/mcp/resources.ts";
import { resources as repo } from "../apps/repo/resources.ts";
import { resources as router } from "../apps/router/resources.ts";
import { resources as web } from "../apps/web/resources.ts";
import type { ResourcesOf } from "./resources.ts";
import type { Role } from "./workers.ts";

export const RESOURCES: Readonly<Record<Role, ResourcesOf>> = {
  router,
  web,
  api,
  mcp,
  git,
  auth,
  repo,
  hooks,
  engine,
};
