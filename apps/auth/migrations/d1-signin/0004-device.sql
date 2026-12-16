-- Device grants (src/device/): gh's device flow. A client asks for a code (POST /login/device/code),
-- a signed-in person approves it on /login/device, and the client's poll (POST
-- /login/oauth/access_token) takes the token once. Keyed by the user code the person types; only
-- the device code's secret half's SHA-256 is kept, and the token is kept sealed until it's taken.
-- Where the code was asked from is kept so the approval page can show it (against code phishing).
-- Expired rows are deleted, a bounded page at a time, by each new grant and the sweep cron.
CREATE TABLE device_grants (
  user_code TEXT PRIMARY KEY NOT NULL,
  secret_hash TEXT NOT NULL,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  requested_ip TEXT NOT NULL,
  requested_place TEXT NOT NULL,
  requested_agent TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  interval_s INTEGER NOT NULL,
  polled_at INTEGER,
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'denied')),
  account_id INTEGER,
  sealed_token TEXT
) STRICT;

CREATE INDEX device_grants_expiry ON device_grants (expires_at);
