-- The rest of main's hourly counters (the gateway's events/stats.ts): pushes and plugin takes as
-- deliveries (pushed and taken count their lines), slots that settled to nothing, and changes
-- folded into an unread thread without ringing.
ALTER TABLE stats ADD COLUMN pushes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stats ADD COLUMN takes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stats ADD COLUMN nil INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stats ADD COLUMN fold INTEGER NOT NULL DEFAULT 0;
