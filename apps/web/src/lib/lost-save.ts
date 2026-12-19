// In the browser: what to say when a change a script posted (a card moved on a board) didn't come
// back as the page it should have. The card is already drawn where it was dropped, so without a word
// on the page it looks saved. Each reason comes with the one step that helps.

import { NOT_SAVED } from "./changeover.ts";

/** What the post came back as (a fetch Response has both). */
export interface Answer {
  /** Where it ended up: fetch follows the redirect to the sign-in page. */
  url: string;
  headers: Pick<Headers, "get">;
}

export interface Lost {
  why: string;
  /** The link's words and address. */
  step: string;
  href: string;
}

/** Why a change posted from the page at `here` (its path and search) was lost. */
export function lostSave(answer: Answer | null, here: string): Lost {
  const reload = { step: "Reload", href: here };
  if (answer === null)
    return {
      why: "Couldn't reach githost, so this may not be saved. Reload to see where things stand.",
      ...reload,
    };
  if (new URL(answer.url).pathname === "/signin")
    return {
      why: "Your session ended, so this wasn't saved. Sign in and you'll come straight back here.",
      step: "Sign in again",
      href: `/signin?${new URLSearchParams({ next: here, again: "1" }).toString()}`,
    };
  // Only when githost says so: any other 503 may be Cloudflare's, or the page drawn after a write
  // that was saved.
  if (answer.headers.get(NOT_SAVED) === "updating")
    return {
      why: "githost is updating, so this wasn't saved. Try again in a minute or two.",
      ...reload,
    };
  return {
    why: "githost couldn't finish this, so it may not be saved. Reload to see where things stand.",
    ...reload,
  };
}

/** Says it in `slot`, where the page shows outcomes, from LostSave.astro's template. */
export function showLost(slot: Element | null, answer: Answer | null): void {
  const t = document.querySelector<HTMLTemplateElement>("#lost-save");
  if (slot === null || t === null) return;
  const lost = lostSave(answer, location.pathname + location.search);
  const flash = t.content.cloneNode(true) as DocumentFragment;
  const why = flash.querySelector("[data-why]");
  const step = flash.querySelector("a");
  if (why !== null) why.textContent = lost.why;
  if (step !== null) {
    step.textContent = lost.step;
    step.setAttribute("href", lost.href);
  }
  slot.replaceChildren(flash);
  // A board can be scrolled well past its outcomes.
  slot.scrollIntoView({ block: "nearest" });
}
