-- A refused event is kept as it came, words and all, for whoever looks into why. Those from before
-- events stopped keeping the text an edit replaced (events/words.ts) go.
DELETE FROM rejected WHERE stream_kind = 'repo';
