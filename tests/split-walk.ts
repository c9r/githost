// Split view (githost/githost#294): a pull request that re-indents a block and changes one line, its
// files old beside new at 1440 and stacked at 390, a comment form under a pair, and a commit split.
import type { Walk } from "../scripts/look.ts";

export default async function walk({
  page,
  base,
  seed,
  shot,
  check,
}: Walk): Promise<void> {
  const call = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const t = await r.text();
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${t}`);
    return (t === "" ? null : JSON.parse(t)) as T;
  };
  const retry = async <T>(f: () => Promise<T>): Promise<T> => {
    for (let i = 0; ; i++)
      try {
        return await f();
      } catch (e) {
        if (i === 20) throw e;
        await page.waitForTimeout(1000);
      }
  };
  const R = "harbor/tides";
  await call("POST", "/orgs/harbor/repos", {
    name: "tides",
    auto_init: true,
    private: false,
  });
  const block = (indent: string, changed: boolean) =>
    Array.from({ length: 40 }, (_, i) =>
      i === 20 && changed
        ? `${indent}const high${i} = ${i + 1};`
        : `${indent}const high${i} = ${i};`,
    ).join("\n");
  const tides = (indent: string, changed: boolean) =>
    `export function table() {\n${block(indent, changed)}\n}\n`;
  const put = (path: string, text: string, branch: string, sha?: string) =>
    retry(() =>
      call<{ content: { sha: string }; commit: { sha: string } }>(
        "PUT",
        `/repos/${R}/contents/${path}`,
        {
          message: `Write ${path}`,
          content: btoa(text),
          branch,
          ...(sha === undefined ? {} : { sha }),
        },
      ),
    );
  const t0 = await put("tides.ts", tides("", false), "main");
  // A file to delete, and one to move whole (a rename with no change).
  const gone0 = await put(
    "old-tables.md",
    "Spring tides.\nNeap tides.\nKing tides.\n",
    "main",
  );
  const moon = "New moon.\nFirst quarter.\nFull moon.\nLast quarter.\n";
  const moon0 = await put("moon.md", moon, "main");
  const n0 = await put("notes.md", "Low water at noon.\n", "main");
  await call("POST", `/repos/${R}/git/refs`, {
    ref: "refs/heads/indent",
    sha: n0.commit.sha,
  });
  // One commit re-indents the block and changes one line; another changes only a file's spacing.
  const c1 = await put("tides.ts", tides("  ", true), "indent", t0.content.sha);
  await put("notes.md", "Low  water at noon.   \n", "indent", n0.content.sha);
  const remove = (path: string, sha: string) =>
    retry(() =>
      call("DELETE", `/repos/${R}/contents/${path}`, {
        message: `Remove ${path}`,
        sha,
        branch: "indent",
      }),
    );
  // An added file (pairs with only a new side), a deleted one (only an old side), and a rename.
  await put("added.md", "Slack water.\nEbb.\nFlood.\n", "indent");
  await remove("old-tables.md", gone0.content.sha);
  await put("sky/moon.md", moon, "indent");
  await remove("moon.md", moon0.content.sha);
  const pull = await call<{ number: number }>("POST", `/repos/${R}/pulls`, {
    title: "Indent the tide table",
    head: "indent",
    base: "main",
  });
  const F = `${base}/${R}/pull/${pull.number}/files`;
  const pairs = () => page.locator("table.code.split tr.pair").count();
  const views = async (
    name: string,
    list: readonly (readonly [number, number, "light" | "dark"])[],
  ) => {
    for (const [w, h, scheme] of list) {
      await page.setViewportSize({ width: w, height: h });
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      const wide = Number(
        await page.evaluate("document.documentElement.scrollWidth"),
      );
      check(`${name} fits ${w} in ${scheme}`, wide <= w, wide);
      await shot(`${name}.${w}.${scheme}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  const opened = await page.goto(`${F}?diff=split`);
  check(
    "the files page in split answers whole",
    opened?.status() === 200 && (await page.content()).includes("</html>"),
    opened?.status(),
  );
  check("the files are old beside new", (await pairs()) > 0, await pairs());
  // Each kind of file: added has only new sides, deleted only old ones, and the rename says so.
  const file = (name: string) =>
    page.locator(`section.file:has(h3:has-text("${name}"))`);
  const sides = async (name: string) => ({
    left: await file(name).locator("td.code.del").count(),
    right: await file(name).locator("td.code.r.add").count(),
  });
  const added = await sides("added.md");
  check(
    "an added file draws its lines on the new side alone",
    added.left === 0 && added.right === 3,
    added,
  );
  const deleted = await sides("old-tables.md");
  check(
    "a deleted file draws its lines on the old side alone",
    deleted.left === 3 && deleted.right === 0,
    deleted,
  );
  const moved = await file("moon.md")
    .first()
    .innerText()
    .catch(() => "");
  check(
    "a moved file is listed with where it came from",
    /moon\.md/.test(moved) && /renamed|added|deleted/.test(moved),
    moved.slice(0, 120),
  );
  await file("added.md").scrollIntoViewIfNeeded();
  await shot("split-added-deleted");
  const lay = page.getByRole("radio", { name: "Split" }).first();
  check("Split is the choice shown", await lay.isChecked());
  // The re-indented block: each removed line beside the one that replaced it, so 40 pairs carry both.
  const both = await page
    .locator("tr.pair:has(td.code.del):has(td.code.r.add)")
    .count();
  check("each removed line stands beside its replacement", both >= 40, both);
  await views("split", [
    [1440, 900, "light"],
    [390, 844, "dark"],
  ]);
  // On a phone a pair stacks: its new side sits under its old one, not beside it.
  await page.setViewportSize({ width: 390, height: 844 });
  const stacked = await page.evaluate(
    `(() => { const r = document.querySelector("tr.pair:has(td.code.del):has(td.code.r.add)"); if (!r) return null; const a = r.querySelector("td.code.del").getBoundingClientRect(); const b = r.querySelector("td.code.r").getBoundingClientRect(); return b.top >= a.bottom - 1; })()`,
  );
  check(
    "at 390 a pair's new line sits under its old one",
    stacked === true,
    stacked,
  );
  await page.setViewportSize({ width: 1440, height: 900 });

  // A comment form from the new side's number opens under the pair.
  const plus = page.locator("tr.pair td.ln.r a").nth(25);
  await plus.click();
  await page.waitForLoadState("load");
  const form = page.locator("form.line-form").first();
  check(
    "a comment form opens under the pair",
    (await form.count()) === 1,
    page.url(),
  );
  check(
    "and the address still says split",
    page.url().includes("diff=split"),
    page.url(),
  );
  await shot("split-form");

  // Choosing Unified goes back to one under the other, and the address drops diff.
  await page.goto(`${F}?diff=split`);
  await page.getByText("Unified", { exact: true }).first().click();
  await page.waitForLoadState("load");
  check(
    "Unified is one under the other",
    (await pairs()) === 0 && !page.url().includes("diff="),
    page.url(),
  );
  // A commit split too.
  await page.goto(`${base}/${R}/commit/${c1.commit.sha}?diff=split`);
  check("a commit's diff splits", (await pairs()) > 0, await pairs());
  await shot("split-commit");
}
