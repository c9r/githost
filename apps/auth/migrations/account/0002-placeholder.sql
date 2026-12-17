-- A placeholder: an identity from before githost (an import's author, say), made an agent of its
-- organization already retired, so history can name it. Never revived or empowered: every path that
-- could is refused it by this flag, not only by its retirement (rev-auth, product-head's import).
ALTER TABLE Account ADD COLUMN placeholder INTEGER NOT NULL DEFAULT 0 CHECK (placeholder IN (0, 1));
