-- Coffre-fort : une réservation par envoi, même relancé deux fois (15/12/2026).
--
-- Numérotée 120 à sa création, renommée 122 le 21/12/2026 : le numéro 120 était
-- déjà pris par 120_e2ee_groupes.sql. Déjà appliquée en production sous son
-- ancien nom : ne pas la rejouer (elle est réexécutable de toute façon).
--
-- L'application ouverte et la tâche de fond d'Android pouvaient reprendre le
-- MÊME envoi gardé sur le téléphone en même temps : chacune réservait sa
-- place, le fichier arrivait deux fois dans le coffre, compté deux fois.
--
-- `client_ref` : l'identifiant de l'envoi côté application. Une réservation
-- redemandée avec la même référence, tant qu'elle est en cours, rend la
-- réservation existante au lieu d'en créer une seconde (même envoi, donc même
-- clé de chiffrement : reprendre ses blocs est sûr).
--
-- Après la 111 (source_fp). Réexécutable. Le code tourne sans cette migration
-- (pas de reprise par référence ; le refus d'un second envoi du même contenu
-- vers le même dossier reste actif). Retour arrière : retirer la colonne et
-- l'index.

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_blob' AND COLUMN_NAME = 'client_ref');
SET @sql := IF(@col = 0,
  'ALTER TABLE safebox_blob
     ADD COLUMN client_ref VARCHAR(64) NULL COMMENT ''Identifiant de l''''envoi côté application (reprise sans doublon)'' AFTER source_fp',
  'SELECT 1');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_blob' AND INDEX_NAME = 'idx_safebox_blob_ref');
SET @sql := IF(@idx = 0, 'ALTER TABLE safebox_blob ADD KEY idx_safebox_blob_ref (alanyaID, client_ref)', 'SELECT 1');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;
