-- What the gateway's ref log records beside who: why (a push, a merge, a fork …), and the push's
-- session option.
ALTER TABLE ref_log ADD COLUMN reason TEXT NOT NULL DEFAULT 'push';
ALTER TABLE ref_log ADD COLUMN session TEXT;
