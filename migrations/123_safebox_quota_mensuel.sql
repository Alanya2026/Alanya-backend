-- Coffre-fort : limite mensuelle de téléchargement (21/12/2026).
--
-- Décisions du 21/12/2026 :
--   - chaque compte a une limite par MOIS calendaire (heure de Douala, remise
--     à zéro le 1er à minuit) : `egress_monthly_factor` fois l'espace OFFERT
--     de son coffre (1 Gio → 3 Gio par mois ; 25 Gio avec Plus → 75 Gio).
--     0 = sans limite. Compte : ses fichiers, les partages reçus, les copies
--     gardées. Ses propres fichiers comptent dans le total mais ne sont jamais
--     bloqués par cette limite (la limite du jour, elle, les bloque) ;
--   - la limite du jour (`egress_personal_quota_factor`, migration 119) reste,
--     mais repart à minuit au lieu de porter sur 24 h glissantes (code) ;
--   - le compteur « N téléchargements par personne et par jour pour un même
--     partage » revient (`share_downloads_per_day`, migration 102, 3 par
--     défaut ; 0 = sans limite) ;
--   - on compte chez celui qui télécharge, plus chez l'expéditeur : le budget
--     expéditeur est éteint (mis à 0 une seule fois, quand cette migration
--     ajoute ses colonnes ; l'admin peut le rallumer).
--
-- `safebox_egress_month` et `safebox_egress_day` tiennent les compteurs de
-- l'écran « Ma consommation » : `safebox_egress` est purgée après 31 jours.
-- Les mois ne sont jamais purgés ; les jours le sont après 400 jours.
-- `alert_level` : dernière alerte envoyée ce mois-ci (0, 80 ou 100).
--
-- Après la 119. Réexécutable. Le code tourne sans cette migration (pas de
-- limite mensuelle, ni de compteurs). Retour arrière : DROP TABLE
-- safebox_egress_day, safebox_egress_month ; retirer egress_monthly_factor.

CREATE TABLE IF NOT EXISTS safebox_egress_month (
  alanyaID             INT       NOT NULL,
  period               CHAR(7)   NOT NULL COMMENT 'AAAA-MM, heure de Douala',
  own_bytes            BIGINT    NOT NULL DEFAULT 0 COMMENT 'Ses propres fichiers',
  received_bytes       BIGINT    NOT NULL DEFAULT 0 COMMENT 'Partages reçus',
  kept_bytes           BIGINT    NOT NULL DEFAULT 0 COMMENT 'Copies gardées depuis un partage',
  read_by_others_bytes BIGINT    NOT NULL DEFAULT 0 COMMENT 'Ses partages lus par d''autres, pour information',
  alert_level          TINYINT   NOT NULL DEFAULT 0 COMMENT 'Dernière alerte envoyée : 0, 80 ou 100',
  updated_at           DATETIME  NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (alanyaID, period),
  KEY idx_safebox_egress_month_period (period),
  CONSTRAINT fk_safebox_egress_month_user FOREIGN KEY (alanyaID)
    REFERENCES users(alanyaID) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS safebox_egress_day (
  alanyaID       INT     NOT NULL,
  day            DATE    NOT NULL COMMENT 'Heure de Douala',
  own_bytes      BIGINT  NOT NULL DEFAULT 0,
  received_bytes BIGINT  NOT NULL DEFAULT 0,
  kept_bytes     BIGINT  NOT NULL DEFAULT 0,
  PRIMARY KEY (alanyaID, day),
  KEY idx_safebox_egress_day_day (day),
  CONSTRAINT fk_safebox_egress_day_user FOREIGN KEY (alanyaID)
    REFERENCES users(alanyaID) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_settings' AND COLUMN_NAME = 'egress_monthly_factor');

-- Budget expéditeur éteint, une seule fois : avant d'ajouter la colonne.
SET @sql := IF(@col = 0,
  'UPDATE safebox_settings SET egress_sender_daily_bytes = 0, egress_sender_daily_bytes_plus = 0',
  'SELECT 1');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;

SET @sql := IF(@col = 0,
  'ALTER TABLE safebox_settings
     ADD COLUMN egress_monthly_factor SMALLINT NOT NULL DEFAULT 3 COMMENT ''Téléchargements d''''un compte par mois, en fois son espace ; 0 = sans limite''',
  'SELECT 1');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;
