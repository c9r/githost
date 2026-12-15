// A serve for reviewing web's pages as a person sees them, signed in and out, while the system
// serve can't make an account yet: web's Build Output with the stand-in auth and repo beside it
// (mock/auth.ts, mock/repo.ts), joining open and the first-administrator claim unclaimed, so every sign-in page shows
// each of its states. Not a test: it runs until stopped.
//
//   node apps/web/test/review-serve.ts [port]     (build web first: pnpm --filter @githost/web build)
//
// It prints the address and the session cookie to set (githost_session, as ada, an administrator)
// for the signed-in states. Pages still pending answer 404 with x-githost-pending, as on the system
// serve.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Service from "@githost/auth/service";
import { makeKeys } from "../../../config/keys.ts";
import { startWorkers } from "../../../scripts/workers.ts";
import { SESSION, TOKEN, mockAuth } from "./mock/auth-worker.ts";
import { mockRepo, seedDirectory } from "./mock/repo-worker.ts";

/** Joining open, two providers, the claim unclaimed: every state of the sign-in pages is reachable. */
const SIGN_IN: Service.SignInInfo = {
  name: "githost",
  join: "open",
  providers: [
    { id: "github", name: "GitHub" },
    { id: "google", name: "Google" },
  ],
  claimOpen: true,
  plans: null,
  billing: false,
};

const app = join(import.meta.dirname, "..");
const state = mkdtempSync(join(tmpdir(), "githost-web-review-"));
const server = await startWorkers({
  workers: [
    { dir: app, text: { SERVICE_KEYS: makeKeys().service.web ?? "" } },
    mockAuth(SIGN_IN),
    mockRepo(),
  ],
  port: Number(process.argv[2] ?? 8790),
  persist: state,
  onLog: (l) => console.error(l),
});
const base = (await server.ready).origin;
// The directory's tables and acceptance/atlas (and ada, her agent builder-1, empty-repo), as
// ui.test seeds them: the repository pages read names and ids there.
await seedDirectory(server);
const stop = async (): Promise<void> => {
  await server.dispose();
  rmSync(state, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
console.log(`ready: ${base}`);
console.log(`signed in: set the cookie githost_session=${SESSION} on ${base}`);
console.log(`or sign in at ${base}/signin as ada with the token ${TOKEN}`);
