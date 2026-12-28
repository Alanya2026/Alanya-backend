-- Coffre-fort : l'ordre d'une liste gardée en plusieurs fois (28/12/2026).
--
-- Un dossier montre le fichier au plus grand numéro en tête. Garder d'abord
-- trois morceaux d'un envoi, puis les autres, mettait donc les derniers venus
-- devant. `sort_key` remplace alors le numéro pour le classement ; NULL : le
-- numéro. Les morceaux d'une liste échangent leurs clés entre eux, si bien
-- qu'une clé n'est jamais portée par deux fichiers.
--
-- Après la 133. Réexécutable. Le code tourne sans elle, avec l'ancien ordre.
-- Retour arrière : ALTER TABLE safebox_file DROP COLUMN sort_key.

SET @a := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_file' AND COLUMN_NAME = 'sort_key');
SET @sql := IF(@a = 0, 'ALTER TABLE safebox_file
    ADD COLUMN sort_key BIGINT NULL COMMENT ''Classement dans le dossier ; NULL : id''',
  'DO 0');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
