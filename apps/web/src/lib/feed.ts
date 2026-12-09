import type { Api, EventPage } from "./api";

/** The newest `n` events (oldest first) and the cursor to poll from: one call. */
export async function latest(load: (q: { last: number; limit: number }) => Promise<EventPage>, n: number): Promise<EventPage> {
  return load({ last: n, limit: n });
}

export const allEvents = (api: Api) => (q: { last: number; after?: string; limit: number }) => api.events(q);
