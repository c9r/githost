-- A retirement's child page goes up with each child that joins while the page awaits its moves
-- (retireGen), so the page's own write keeps the rewound cursor rather than skipping past the
-- child, the way a revocation's cascade does with `gen`.
ALTER TABLE TreeState ADD COLUMN retireGen INTEGER NOT NULL DEFAULT 0;
