// Preloaded (NODE_OPTIONS=--import) into every Node process of the serve tests/serve starts: each
// file watcher one opens (fs.watch, fs.watchFile, fs/promises watch) is appended to the file
// GITHOST_WATCH_TRACE names, as `<pid> <call> <path>`, and then opened as asked. A serve should
// open none (scripts/wrangler-nowatch.ts): each is a handle that many serves at once run out of.
import { appendFileSync } from "node:fs";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

const out = process.env.GITHOST_WATCH_TRACE;
if (out !== undefined && out !== "") {
  const note = (call: string, path: unknown) =>
    appendFileSync(out, `${process.pid} ${call} ${String(path)}\n`);
  const watch = fs.watch;
  const watchFile = fs.watchFile;
  const pwatch = fsp.watch;
  fs.watch = ((path: fs.PathLike, ...rest: unknown[]) => {
    note("fs.watch", path);
    return Reflect.apply(watch, fs, [path, ...rest]) as fs.FSWatcher;
  }) as typeof fs.watch;
  fs.watchFile = ((path: fs.PathLike, ...rest: unknown[]) => {
    note("fs.watchFile", path);
    return Reflect.apply(watchFile, fs, [path, ...rest]) as fs.StatWatcher;
  }) as typeof fs.watchFile;
  fsp.watch = ((path: fs.PathLike, ...rest: unknown[]) => {
    note("fs/promises.watch", path);
    return Reflect.apply(pwatch, fsp, [path, ...rest]) as ReturnType<
      typeof fsp.watch
    >;
  }) as typeof fsp.watch;
  // `import { watch } from "node:fs"` elsewhere sees the wrapped ones too.
  syncBuiltinESMExports();
}
