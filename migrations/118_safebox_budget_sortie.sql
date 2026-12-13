-- Coffre-fort : budget de sortie des téléchargements (13/12/2026).
--
-- Depuis le 05/11/2026, un fichier partagé se télécharge sans limite : un
-- groupe de 1 000 membres pouvait faire du coffre un serveur de vidéos, et la
-- sortie de données chez MEGA n'avait aucun plafond. On compte désormais les
-- OCTETS servis (pas les personnes), sur 24 heures glissantes :
--   - par fichier (blob) : au plus `egress_file_factor` fois sa taille, jamais
--     moins que `egress_file_floor_bytes` (les petits fichiers ne sont pas
--     gênés) ; 0 = pas de limite par fichier ;
--   - par expéditeur : tout ce que ses partages font sortir, au plus
--     `egress_sender_daily_bytes` (gratuit) ou `..._plus` (Alanya Plus) ;
--     0 = pas de limite.
-- Le propriétaire qui télécharge ce qu'il a envoyé n'est jamais compté. Une
-- copie gardée depuis un partage compte dans le budget du fichier. Le même
-- fichier repris par la même personne dans les 2 heures ne compte qu'une fois.
--
-- Réexécutable. Le code tourne sans cette migration (aucune limite). Retour
-- arrière : DROP TABLE safebox_egress, puis retirer les quatre colonnes.

CREATE TABLE IF NOT EXISTS safebox_egress (
  id         BIGINT   NOT NULL AUTO_INCREMENT,
  blob_id    BIGINT   NOT NULL,
  alanyaID   INT      NOT NULL COMMENT 'Qui télécharge',
  sender_id  INT      NULL COMMENT 'Qui paie : l''expéditeur du partage ; NULL = copie gardée',
  share_id   BIGINT   NULL,
  bytes      BIGINT   NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_safebox_egress_blob (blob_id, created_at),
  KEY idx_safebox_egress_sender (sender_id, created_at),
  KEY idx_safebox_egress_user (alanyaID, blob_id, created_at),
  KEY idx_safebox_egress_date (created_at),
  CONSTRAINT fk_safebox_egress_blob FOREIGN KEY (blob_id)
    REFERENCES safebox_blob(id) ON DELETE CASCADE,
  CONSTRAINT fk_safebox_egress_user FOREIGN KEY (alanyaID)
    REFERENCES users(alanyaID) ON DELETE CASCADE,
  CONSTRAINT fk_safebox_egress_sender FOREIGN KEY (sender_id)
    REFERENCES users(alanyaID) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_settings' AND COLUMN_NAME = 'egress_file_factor');
SET @sql := IF(@col = 0,
  'ALTER TABLE safebox_settings
     ADD COLUMN egress_file_factor SMALLINT NOT NULL DEFAULT 10 COMMENT ''Sortie par fichier et par 24 h, en fois sa taille ; 0 = sans limite'',
     ADD COLUMN egress_file_floor_bytes BIGINT NOT NULL DEFAULT 2147483648 COMMENT ''Plancher par fichier, 2 Gio'',
     ADD COLUMN egress_sender_daily_bytes BIGINT NOT NULL DEFAULT 10737418240 COMMENT ''Sortie des partages d''''un expéditeur par 24 h, 10 Gio ; 0 = sans limite'',
     ADD COLUMN egress_sender_daily_bytes_plus BIGINT NOT NULL DEFAULT 53687091200 COMMENT ''Idem avec Alanya Plus, 50 Gio''',
  'SELECT 1');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;
