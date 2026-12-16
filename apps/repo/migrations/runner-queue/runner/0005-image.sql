-- RunnerQueue aspect "runner-queue" v5: a `container` runner's image, as the last start that chose one
-- asked (lib's agent-image.ts), sent with each boot. Null: nobody chose, and the engine starts its default.
ALTER TABLE runner ADD COLUMN image TEXT;
