-- RunnerQueue aspect "runner-queue" v4: a `container` runner's size, as the last start that chose one
-- asked (lib's agent-size.ts), sent with each boot. Null: nobody chose, and the engine starts its default.
ALTER TABLE runner ADD COLUMN size TEXT;
