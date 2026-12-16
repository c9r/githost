-- Why its runner last refused to wake an asleep session; null once it has run again, or if none did.
ALTER TABLE Session ADD COLUMN wakeRefused TEXT;
