// One checkout asking the bin cache for binaries at the same moment as another
// (tests/build/bin-cache.test.ts): `node bin-cache-child.ts <cache dir> <counter file> <i>`. Its
// stand-in build appends a byte to the counter and takes 2 s, so the other process finds the
// lock held. Prints {built, engine}.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cachedBuild } from "../../scripts/bin-cache.ts";

const [dir, counter, i] = process.argv.slice(2);
if (dir === undefined || counter === undefined || i === undefined)
  throw new Error(
    "usage: node bin-cache-child.ts <cache dir> <counter file> <i>",
  );
const out = join(dir, "..", `concurrent-out-${i}`);
mkdirSync(out, { recursive: true });
const r = await cachedBuild(
  {
    dir,
    names: ["githost-engine", "githost-job-runner"],
    hash: (name) => `src-${name}`,
    toolchain: "test-host-000000000000",
    log: () => {},
    pollMs: 20,
  },
  async () => {
    appendFileSync(counter, i);
    await new Promise((r) => setTimeout(r, 2000));
    const paths: Record<string, string> = {};
    for (const name of ["githost-engine", "githost-job-runner"])
      writeFileSync((paths[name] = join(out, name)), `${name} from ${i}`);
    return paths;
  },
);
process.stdout.write(
  JSON.stringify({ built: r.built, engine: r.paths["githost-engine"] }),
);
