-- 003 copied body into content only WHERE content IS NOT NULL, which matched no rows,
-- so every older note was left with an empty content. 003 has already run in
-- production and must not be edited, so this copies the text now.
UPDATE notes SET content = body WHERE content IS NULL;
