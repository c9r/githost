-- RunnerQueue aspect "runner-queue" v10: whether its owner's Account was last told this computer is online
-- (1) or offline (0); null: never told. Kept so that a computer that drops and comes back within the grace,
-- however often, tells it nothing.
ALTER TABLE runner ADD COLUMN link_told INTEGER CHECK (link_told IN (0, 1));
