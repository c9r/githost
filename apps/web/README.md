# apps/web: the githost UI

Astro 7.5, server-rendered on a Worker (`@astrojs/cloudflare`), React only for the live
activity feed (`src/islands/ActivityFeed.tsx`). The gateway forwards every path that isn't
git, `/api`, `/acceptance` or `/internal` here through its `WebService` service binding; this Worker
reads and writes only through the JSON API (`docs/API.md`) over its `GatewayService` binding, as the
signed-in person (session token in the `githost_session` HttpOnly cookie).

- Actions (comment, approve/reject, merge, sign in/out) are plain HTML form posts that
  redirect with the outcome: they work without JavaScript. A refused one
  answers with the page and what was typed (docs/contributing/ui.md). Astro's origin check guards them.
- Design tokens are in `src/styles/global.css` (light and dark via `light-dark()`).

Tests (`pnpm test` here, or from the root):

- `test/ui.test.ts` builds the app and runs it in one Miniflare (`scripts/workers.ts`) behind
  `test/mock`, a stand-in for the gateway's API with fixtures; checks auth, redirects, CSRF and review
  actions; runs axe-core (WCAG 2.2 A/AA + best practice) over every page in jsdom; and, where
  Chrome can start (`CHROME_PATH`, `REQUIRE_BROWSER=1` to insist), runs axe in a real browser
  in light and dark themes, plus keyboard and island checks.
- `test/contrast.test.ts` holds every token pairing to WCAG contrast in both themes.

To design against the fixtures: `pnpm build`, then
`npx wrangler dev -c test/mock/wrangler.jsonc -c dist/server/wrangler.json` and sign in as
`ada` / `secret`.
