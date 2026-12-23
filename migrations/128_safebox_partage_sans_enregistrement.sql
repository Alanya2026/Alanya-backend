-- Coffre-fort : partage sans enregistrement (22/12/2026).
--
-- Décisions du 22/12/2026 :
--   - à l'envoi, une case « Empêcher l'enregistrement », décochée par défaut,
--     qui ne se change plus après l'envoi ;
--   - le destinataire n'a simplement pas les boutons « Garder dans mon
--     coffre » et « Télécharger » des photos et vidéos ; la visionneuse
--     bloque les captures d'écran sur Android ; aucun message ne le dit ;
--   - les documents et audios s'ouvrent comme avant (dans une autre
--     application du téléphone, qui peut les enregistrer) : l'expéditeur en
--     est prévenu avant l'envoi ;
--   - le serveur refuse « Garder dans mon coffre » pour TOUT le partage
--     (SAFEBOX_SHARE_NO_SAVE), quel que soit le type du fichier ;
--   - les partages déjà envoyés ne changent pas (0 par défaut).
--
-- Après la 127 (numérotée 126 au départ, renommée le 23/12/2026 : main avait
-- déjà ses 126 et 127). Réexécutable. À appliquer AVANT de déployer le code (qui lit
-- et écrit la colonne). Retour arrière : ALTER TABLE safebox_share DROP
-- COLUMN no_save.

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_share' AND COLUMN_NAME = 'no_save');
SET @sql := IF(@col = 0,
  'ALTER TABLE safebox_share
     ADD COLUMN no_save TINYINT(1) NOT NULL DEFAULT 0
       COMMENT ''1 : sans enregistrement, choisi à l''''envoi, jamais modifié''
       AFTER revoked_at',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
