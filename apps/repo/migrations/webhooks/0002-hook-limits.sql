-- The webhooks aspect, version 2: what keeps a hook from being used to send at will.
-- `asks`: the pings and redeliveries asked for since `asks_from`, an hour's window (WebhooksSql.takeAsk).
-- `failures`: failed delivery attempts in a row since `failing_since`; a success sets both back. Enough of
-- them, over long enough, turn the hook off (WebhooksSql.insertDelivery).
ALTER TABLE webhooks ADD COLUMN asks INTEGER NOT NULL DEFAULT 0;
ALTER TABLE webhooks ADD COLUMN asks_from INTEGER NOT NULL DEFAULT 0;
ALTER TABLE webhooks ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE webhooks ADD COLUMN failing_since INTEGER;
