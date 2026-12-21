-- Coffre-fort : choix du fournisseur de stockage depuis l'administration
-- (21/12/2026).
--
-- Le coffre peut ranger ses NOUVEAUX fichiers chez MEGA S4 ou chez
-- Cloudflare R2, ou les répartir entre les deux. Chaque fichier reste chez le
-- fournisseur où il a été déposé : son préfixe le dit (`u/…` chez MEGA,
-- `r2:u/…` chez Cloudflare). Aucune colonne n'est donc ajoutée aux fichiers.
--
--   storage_mode            mega | r2 | split (répartir)
--   storage_r2_percent      part des comptes envoyés chez Cloudflare en mode
--                           « répartir » ; un compte garde toujours le même
--                           fournisseur (son coffre est « lié » à l'un des deux)
--   storage_mega_cap_bytes  plafond de ce que le coffre peut stocker chez MEGA,
--   storage_r2_cap_bytes    et chez Cloudflare ; 0 = sans plafond. Un
--                           fournisseur plein passe la main à l'autre.
--
-- Cloudflare reste inutilisable tant que le serveur n'a pas les clés d'un
-- espace réservé au coffre (SAFEBOX_R2_*) : l'administration refuse alors
-- « Cloudflare » et « Répartir ».
--
-- Réexécutable. Le code tourne sans cette migration : tout va chez MEGA.
-- Retour arrière : retirer les quatre colonnes de safebox_settings.

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_settings' AND COLUMN_NAME = 'storage_mode');
SET @sql := IF(@col = 0,
  'ALTER TABLE safebox_settings
     ADD COLUMN storage_mode ENUM(''mega'',''r2'',''split'') NOT NULL DEFAULT ''mega'' COMMENT ''Où vont les nouveaux fichiers'',
     ADD COLUMN storage_r2_percent TINYINT UNSIGNED NOT NULL DEFAULT 50 COMMENT ''Mode répartir : part des comptes chez Cloudflare'',
     ADD COLUMN storage_mega_cap_bytes BIGINT NOT NULL DEFAULT 0 COMMENT ''Plafond chez MEGA ; 0 = sans plafond'',
     ADD COLUMN storage_r2_cap_bytes BIGINT NOT NULL DEFAULT 0 COMMENT ''Plafond chez Cloudflare ; 0 = sans plafond''',
  'SELECT 1');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;
