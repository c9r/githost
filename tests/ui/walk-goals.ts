// A walk for scripts/look.ts (--walk): goals on /agents, as mara, on the seeded team (scripts/seed-team.ts
// sets five). She answers agents-routes' claim Done, with what shows it, and sets its next goal; starts a "Not yet" on
// main-fix's, which platform-head set; and changes lead's in place. Pictures at 1440 in light and 390 in dark.
//
//   node $CARGO_HOME/../look.ts --mine --walk tests/ui/walk-goals.ts /agents
import type { Walk } from "../../scripts/look.ts";

export default async function walk({
  page,
  base,
  shot,
  check,
}: Walk): Promise<void> {
  const row = (name: string) => page.locator(`#a-${name}`);
  const goal = (name: string) => row(name).locator("details.gl");

  await page.goto(`${base}/agents`);
  // agents-routes says the goal mara set is done: the question is open, and her Done is the loud one.
  await row("agents-routes").scrollIntoViewIfNeeded();
  check(
    "agents-routes asks",
    await goal("agents-routes").evaluate((d) => (d as HTMLDetailsElement).open),
  );
  await shot("claimed");
  // Done asks what shows it, as Not yet asks what's missing.
  await row("agents-routes").getByText("Done…").click();
  await row("agents-routes")
    .locator("textarea[name=reason]")
    .first()
    .fill("It reads 300 agents in one call; routes-tests holds it there.");
  await shot("done-why");
  await Promise.all([
    page.waitForURL(/answered=/),
    row("agents-routes")
      .getByRole("button", { name: "Mark the goal met" })
      .click(),
  ]);
  await page.waitForLoadState("load");
  check(
    "Done went, and came back to its row",
    page.url().includes("answered=") && page.url().includes("#a-agents-routes"),
    {
      url: page.url(),
      row: (await goal("agents-routes").textContent())?.replace(/\s+/g, " "),
    },
  );
  await row("agents-routes").scrollIntoViewIfNeeded();
  await shot("done");
  // Its next goal, set in place: no session needed.
  await row("agents-routes").getByText("Set its next goal…").click();
  await row("agents-routes")
    .locator("textarea[name=sentence]")
    .fill("Agents' pages read their rows in one call at any team size");
  await shot("next-goal");
  await row("agents-routes")
    .getByRole("button", { name: "Set its goal" })
    .click();
  await page.waitForURL(/answered=/);
  check(
    "its next goal shows",
    (await goal("agents-routes").textContent())?.includes(
      "in one call at any team size",
    ) === true,
  );

  // main-fix's goal is platform-head's: mara can answer for them, quietly.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(`${base}/agents`);
  await row("main-fix").scrollIntoViewIfNeeded();
  await row("main-fix").getByText("Not yet…").click();
  await row("main-fix")
    .locator("textarea[name=reason]")
    .last()
    .fill("The test passes, but the page still says roster in its title.");
  await shot("not-yet");

  // lead's goal, changed in place: it reads it after the step it's on.
  await goal("lead").locator("summary").first().click();
  await row("lead").getByText("Change goal…").click();
  await row("lead").scrollIntoViewIfNeeded();
  check(
    "says when it reads it",
    (await row("lead").textContent())?.includes(
      "reads this after the step it's on",
    ) === true,
  );
  await shot("change");
}
