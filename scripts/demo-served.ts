// The demo served for a script that reads its pages (scripts/ui-shots.ts, tests/ui/run.ts): starts
// scripts/demo-system.ts on a free port, which serves the split system and seeds the story.
import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";

export interface ServedDemo {
  readonly base: string;
  /** Written when `seeded` resolves. */
  readonly seedFile: string;
  /** The caller's to stop (SIGTERM stops the serve with it). */
  readonly child: ChildProcess;
  /** Resolves once the story is in; rejects with the last lines said if the serve or the seed stops. */
  readonly seeded: Promise<void>;
}

/** Serves and seeds the tree at `root`, with `work` for the seed's files. */
export function serveDemo(o: {
  root: string;
  work: string;
  port: number;
  /** Told when the host answers, before the seed. */
  serving?: (base: string) => void;
}): ServedDemo {
  const base = `http://127.0.0.1:${String(o.port)}`;
  const child = spawn(
    process.execPath,
    [join(o.root, "scripts/demo-system.ts"), o.work],
    {
      cwd: o.root,
      env: {
        ...process.env,
        PORT: String(o.port),
        ACCEPTANCE_TOKEN: `demo-${String(process.pid)}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  // Its last lines, for a serve or a seed that fails.
  const last: string[] = [];
  const heard = (l: string): void => {
    last.push(l);
    if (last.length > 20) last.shift();
  };
  createInterface({ input: child.stderr }).on("line", heard);
  const seeded = new Promise<void>((ok, bad) => {
    createInterface({ input: child.stdout }).on("line", (l) => {
      heard(l);
      if (l.startsWith("githost ready on")) o.serving?.(base);
      if (l.startsWith("demo: ")) ok();
    });
    child.on("exit", (c) =>
      bad(new Error(`demo-system exited (${String(c)}):\n${last.join("\n")}`)),
    );
  });
  return { base, seedFile: join(o.work, "seed.json"), child, seeded };
}

/** A port nothing listens on now. */
export function freePort(): Promise<number> {
  return new Promise((ok, bad) => {
    const s = createServer();
    s.on("error", bad);
    s.listen(0, "127.0.0.1", () => {
      const at = s.address();
      s.close(() =>
        at !== null && typeof at === "object"
          ? ok(at.port)
          : bad(new Error("no port")),
      );
    });
  });
}
