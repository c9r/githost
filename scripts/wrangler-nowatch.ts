// Preloaded into serve's `wrangler dev` (node --import): the dev server watches nothing, so it
// never reloads mid-run.
//
// Why: `wrangler dev` watches the gateway's sources (esbuild), the web UI's assets directory and
// its config files, and reloads the Worker on any event there. A reload drops what's in flight:
// wrangler's proxy answers a POST it was forwarding with 503 "Your worker restarted
// mid-request". The owner's battery saw exactly that on a loaded machine: four reloads in one
// run that no file write of ours explains, one of them under POST /acceptance/agents (program
// repository, projects/platform/notebooks/serve-reload.md). `pnpm acceptance:serve` serves one
// build for its whole life, so a reload is never wanted.
//
// wrangler has no flag for this (workers-sdk issue 10481). WRANGLER_CI_DISABLE_CONFIG_WATCHING,
// which serve sets, stops only the config watcher. The rest follow the resolved config's
// `dev.watch`, which only wrangler's programmatic API sets, so every config update gets
// `dev.watch: false` here, on its way from wrangler's ConfigController to the bundler. If
// wrangler's CLI no longer has that shape, this throws, and serve fails to start, rather than
// serving with watching on. tests/serve's "no reload" check proves it end to end.
//
// The same update clears `dev.registry`: wrangler's dev registry, a folder through which Workers in
// separate wrangler processes find each other, which miniflare watches (a chokidar watch, the one
// file watcher left once `dev.watch` is off). serve runs the gateway and the web UI in one wrangler
// process, so it has nothing to find there. A machine running many serves at once ran out of watch
// handles on it (EMFILE, program projects/platform/issues/serve-opens-file-watchers.md); tests/serve
// checks that a serve opens no file watcher at all.
import { registerHooks } from "node:module";

const CLI = /\/wrangler\/wrangler-dist\/cli\.js$/;

// Appended to wrangler's CLI module, which runs it after defining DevEnv and before main()'s
// first await resumes, so before any dev environment exists.
const NO_WATCH = `
;{
  const DevEnv = module.exports.unstable_DevEnv;
  const dispatch = DevEnv?.prototype?.dispatch;
  if (typeof dispatch !== "function")
    throw new Error("githost scripts/wrangler-nowatch.ts: wrangler's DevEnv.prototype.dispatch is gone; serve can't turn watching off");
  DevEnv.prototype.dispatch = function (event) {
    if (event?.type === "configUpdate")
      event = { ...event, config: { ...event.config, dev: { ...event.config.dev, watch: false, registry: undefined } } };
    return dispatch.call(this, event);
  };
}
`;

registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!CLI.test(url)) return loaded;
    if (loaded.source === undefined)
      throw new Error(
        `githost scripts/wrangler-nowatch.ts: no source for ${url}; serve can't turn watching off`,
      );
    const { source } = loaded;
    const text =
      typeof source === "string" ? source : new TextDecoder().decode(source);
    return { ...loaded, source: `${text}\n${NO_WATCH}` };
  },
});
