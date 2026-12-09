import type { Api, EventPage } from "./api";

/** The newest `n` events (oldest first) and the cursor to poll from. */
export async function latest(load: (q: { last: number; after?: string; limit: number }) => Promise<EventPage>, n: number): Promise<EventPage> {
  let page = await load({ last: n, limit: n });
  // Until the API honours `last`, page forward to the head (bounded).
  let events = page.events;
  for (let i = 0; i < 50 && page.events.length === n; i++) {
    page = await load({ last: n, after: page.cursor, limit: n });
    events = [...events, ...page.events].slice(-n);
  }
  return { events: events.slice(-n), cursor: page.cursor };
}

export const allEvents = (api: Api) => (q: { last: number; after?: string; limit: number }) => api.events(q);
