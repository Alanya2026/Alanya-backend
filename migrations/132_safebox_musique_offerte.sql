-- Coffre-fort : écouter sa propre musique sans compter, jusqu'à une franchise
-- par mois (24/12/2026).
--
-- Décision du 24/12/2026 : écouter SES PROPRES morceaux rangés dans Musique ne
-- compte pas dans « Téléchargements du mois » tant que la personne reste sous
-- `egress_music_free_bytes` de musique ce mois-ci (500 Mio par défaut, réglable
-- dans le back-office ; 0 = pas de franchise). Au-delà, chaque écoute compte
-- comme avant. Les écoutes offertes ne comptent ni dans la limite du jour ni
-- dans celle du mois.
--
--   safebox_settings.egress_music_free_bytes  la franchise
--   safebox_egress.free                       1 = téléchargement offert (non compté)
--   safebox_egress_month.music_free_bytes     musique offerte ce mois-ci
--
-- Après la 123. Réexécutable. Le code tourne sans cette migration (la musique
-- compte comme le reste). Retour arrière : retirer les trois colonnes.

SET @a := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_settings' AND COLUMN_NAME = 'egress_music_free_bytes');
SET @sql := IF(@a = 0, 'ALTER TABLE safebox_settings
    ADD COLUMN egress_music_free_bytes BIGINT NOT NULL DEFAULT 524288000
      COMMENT ''Sa propre musique écoutée sans compter, par mois ; 0 = pas de franchise''',
  'DO 0');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @a := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_egress' AND COLUMN_NAME = 'free');
SET @sql := IF(@a = 0, 'ALTER TABLE safebox_egress
    ADD COLUMN free TINYINT(1) NOT NULL DEFAULT 0
      COMMENT ''1 = offert (musique sous la franchise) : ne compte dans aucune limite''',
  'DO 0');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @a := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_egress_month' AND COLUMN_NAME = 'music_free_bytes');
SET @sql := IF(@a = 0, 'ALTER TABLE safebox_egress_month
    ADD COLUMN music_free_bytes BIGINT NOT NULL DEFAULT 0
      COMMENT ''Sa propre musique écoutée sans compter ce mois-ci''',
  'DO 0');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
