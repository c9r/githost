// The files a change touches, for what checks only those (scripts/check.ts, scripts/gate.ts).
import { execFileSync } from "node:child_process";

/**
 * The files this checkout changes: commits since `base`, staged, unstaged and untracked; or GATE_FILES, separated
 * by commas, where whoever planned the run has read them already and this machine lacks the base. undefined when git can't say.
 */
export function changedFiles(root: string, base: string): string[] | undefined {
  const given = process.env.GATE_FILES ?? "";
  if (given !== "") return given.split(",").filter((f) => f !== "");
  const git = (...a: string[]): string =>
    execFileSync("git", ["-c", "core.quotePath=false", ...a], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    });
  try {
    const files = [
      // Both names of a moved file: what imported the old one is reached too.
      git("diff", "--name-only", "--no-renames", `${base}...HEAD`),
      git("diff", "--name-only", "--no-renames", "HEAD"),
      git("ls-files", "--others", "--exclude-standard"),
    ]
      .join("\n")
      .split("\n")
      .filter((f) => f !== "");
    return [...new Set(files)];
  } catch {
    return undefined;
  }
}
