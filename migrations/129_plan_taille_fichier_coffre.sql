-- Coffre-fort : taille maximale d'un fichier propre à chaque offre
-- (22/12/2026, lot « Mon abonnement »).
--
-- La nouvelle grille des offres (décidée le 22/12/2026, appliquée au lot 5)
-- donne à chaque offre son espace ET sa taille maximale d'un fichier :
-- Impulsion 1 Go, Plus 2 Go, Confort 5 Go, Business et Élite 10 Go.
-- `plan.safebox_bytes` existe déjà (migration 103) ; voici la seconde.
-- NULL = la taille de Plus des réglages du coffre (max_file_bytes_plus),
-- comme avant.
--
-- Après la 128. Réexécutable. Le code fonctionne avec ou sans elle.
-- Retour arrière : ALTER TABLE plan DROP COLUMN safebox_max_file_bytes.

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'plan' AND COLUMN_NAME = 'safebox_max_file_bytes');
SET @sql := IF(@col = 0,
  'ALTER TABLE plan
     ADD COLUMN safebox_max_file_bytes BIGINT NULL
       COMMENT ''Taille maximale d''''un fichier du coffre (NULL = celle de Plus des réglages)''
       AFTER safebox_bytes',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
