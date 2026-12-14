-- Chiffrement de bout en bout des groupes : le trousseau (14/12/2026).
--
-- Un groupe chiffré a une clé AES par VERSION, tirée au hasard par l'appareil
-- d'un administrateur. Chaque message est chiffré UNE fois avec la clé de la
-- version courante et signé par l'appareil expéditeur (XEdDSA). Le serveur
-- ne voit jamais de clé : il numérote les versions et garde, pour chaque
-- appareil membre, une « boîte » où le trousseau est scellé pour la clé
-- d'identité de cet appareil.
--
--   conversation.cle_version    version courante (0 = jamais chiffré en groupe)
--   message_e2ee.cle_version    version qui a chiffré ce message (NULL = à deux)
--   e2ee_cle_versions           qui a créé quelle version, et pourquoi
--   e2ee_boites                 le trousseau scellé pour un appareil
--
-- Après la 119. Réexécutable. Additive : le code d'avant l'ignore.
-- Retour arrière : DROP des deux tables, des deux colonnes.

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'conversation' AND COLUMN_NAME = 'cle_version');
SET @sql := IF(@col = 0,
  'ALTER TABLE conversation
     ADD COLUMN cle_version INT NOT NULL DEFAULT 0 COMMENT ''Groupe chiffré : version courante du trousseau, 0 = aucune'',
     ALGORITHM=INSTANT',
  'DO 0');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'message_e2ee' AND COLUMN_NAME = 'cle_version');
SET @sql := IF(@col = 0,
  'ALTER TABLE message_e2ee
     ADD COLUMN cle_version INT NULL COMMENT ''Message de groupe : version du trousseau ; NULL = à deux (enveloppes)'',
     ALGORITHM=INSTANT',
  'DO 0');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;

CREATE TABLE IF NOT EXISTS e2ee_cle_versions (
  conversID         BIGINT      NOT NULL,
  version           INT         NOT NULL,
  cree_par          INT         NOT NULL,
  cree_par_appareil BIGINT      NULL,
  motif             VARCHAR(16) NOT NULL COMMENT 'ACTIVATION, EXCLUSION, MANUEL',
  cree_le           DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (conversID, version),
  CONSTRAINT fk_e2ee_cv_conv FOREIGN KEY (conversID)
    REFERENCES conversation(conversID) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS e2ee_boites (
  conversID         BIGINT      NOT NULL,
  appareil_id       BIGINT      NOT NULL,
  -- Dénormalisé : le départ d'un membre supprime ses boîtes d'un coup.
  alanyaID          INT         NOT NULL,
  deposant          INT         NOT NULL,
  deposant_appareil BIGINT      NOT NULL,
  -- Version la plus haute contenue : une boîte plus ancienne ne remplace
  -- jamais une plus récente.
  version_max       INT         NOT NULL,
  corps             MEDIUMTEXT  NOT NULL,
  maj_le            DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (conversID, appareil_id),
  KEY idx_e2ee_boites_appareil (appareil_id),
  KEY idx_e2ee_boites_membre (conversID, alanyaID),
  CONSTRAINT fk_e2ee_boites_conv FOREIGN KEY (conversID)
    REFERENCES conversation(conversID) ON DELETE CASCADE,
  CONSTRAINT fk_e2ee_boites_appareil FOREIGN KEY (appareil_id)
    REFERENCES appareils(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
