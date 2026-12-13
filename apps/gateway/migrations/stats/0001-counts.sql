-- Inbox aspect "stats" v1 (src/events/stats.ts): how much reached this principal, by the hour.
-- `what` is `delivery:<channel>` (inbox, push, plugin), `lines:<channel>`, `nil` (a slot that
-- settled to nothing) or `fold` (a change folded into an unread thread without ringing). Kept a
-- week; githost-product's "not overwhelmed" measure reads it (scripts/notify-stats.ts).
CREATE TABLE stats (
  hour INTEGER NOT NULL,
  what TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (hour, what)
);
