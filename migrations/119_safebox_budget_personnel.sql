-- Coffre-fort : budget personnel de téléchargement (13/12/2026).
--
-- La migration 118 bornait ce que les PARTAGES font sortir. Restait un trou :
-- un compte qui télécharge sans fin ses propres fichiers (un script qui
-- redemande les adresses toutes les 15 minutes et rediffuse le contenu
-- ailleurs). Chaque compte a désormais un budget sur 24 heures glissantes,
-- tout compris (ses fichiers, ses copies gardées, les partages reçus) :
-- `egress_personal_quota_factor` fois l'espace de son coffre (1 Gio offert
-- → 3 Gio par jour ; 25 Gio avec Plus → 75 Gio). Un changement de téléphone
-- passe sans encombre ; un script de diffusion est vite arrêté. 0 = sans limite.
--
-- `own` marque les téléchargements de ce qu'on a déposé soi-même : ils
-- comptent dans le budget personnel, jamais dans celui du fichier.
--
-- Après la 118. Réexécutable. Le code tourne sans cette migration (budget
-- personnel éteint, la 118 continue de s'appliquer). Retour arrière :
-- retirer `own` de safebox_egress et `egress_personal_quota_factor` de
-- safebox_settings.

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_egress' AND COLUMN_NAME = 'own');
SET @sql := IF(@col = 0,
  'ALTER TABLE safebox_egress
     ADD COLUMN own TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''1 = son propre fichier : budget personnel seulement'' AFTER share_id',
  'SELECT 1');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_settings' AND COLUMN_NAME = 'egress_personal_quota_factor');
SET @sql := IF(@col = 0,
  'ALTER TABLE safebox_settings
     ADD COLUMN egress_personal_quota_factor SMALLINT NOT NULL DEFAULT 3 COMMENT ''Téléchargements d''''un compte par 24 h, en fois son espace ; 0 = sans limite''',
  'SELECT 1');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;
