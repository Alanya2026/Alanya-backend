-- Coffre-fort : demande d'aide pour un code PIN oublié sans accès à l'e-mail
-- (21/12/2026).
--
-- Décisions du 21/12/2026 :
--   - l'admin ne voit rien du code PIN d'un inscrit, et ne peut pas le
--     retirer, sans une demande faite par l'inscrit depuis son application ;
--   - une demande vaut 7 jours ; le retrait n'est possible que 24 heures après
--     la demande. Pendant ce délai, tous les appareils de l'inscrit sont
--     prévenus et peuvent l'annuler (« Ce n'est pas moi ») ;
--   - l'admin est prévenu sur la page Coffre-fort et par e-mail au support ;
--     il vérifie l'identité de l'inscrit avant de retirer le code.
--
-- Une seule demande ouverte par inscrit. `status` : pending (ouverte),
-- cancelled (annulée par l'inscrit), done (code retiré). Une demande
-- pending dont `expires_at` est passée est simplement périmée.
--
-- Après la 124. Réexécutable. Sans cette migration, l'admin ne peut plus
-- retirer de code PIN (le code le refuse). Retour arrière : DROP TABLE
-- safebox_pin_help.

CREATE TABLE IF NOT EXISTS safebox_pin_help (
  id           BIGINT       NOT NULL AUTO_INCREMENT,
  alanyaID     INT          NOT NULL,
  message      VARCHAR(500) NULL COMMENT 'Écrit par l''inscrit, facultatif',
  status       ENUM('pending','cancelled','done') NOT NULL DEFAULT 'pending',
  created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  available_at DATETIME     NOT NULL COMMENT 'Retrait possible à partir de (demande + 24 h)',
  expires_at   DATETIME     NOT NULL COMMENT 'Demande + 7 jours',
  cancelled_at DATETIME     NULL,
  handled_by   INT          NULL COMMENT 'Admin qui a retiré le code',
  handled_at   DATETIME     NULL,
  PRIMARY KEY (id),
  KEY idx_safebox_pin_help_user (alanyaID, status),
  KEY idx_safebox_pin_help_status (status, expires_at),
  CONSTRAINT fk_safebox_pin_help_user FOREIGN KEY (alanyaID)
    REFERENCES users(alanyaID) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
