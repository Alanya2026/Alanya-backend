-- Coffre-fort : code PIN facultatif de 6 chiffres (21/12/2026).
--
-- Décisions du 21/12/2026 :
--   - activé par l'inscrit lui-même, s'il a une adresse e-mail sur son compte
--     (sans elle, un oubli bloquerait le coffre) ; saisi deux fois ;
--   - vérifié par le SERVEUR : les clés des fichiers sont chez lui, un verrou
--     seulement dans l'application se contournerait par l'API ou le PC.
--     Parcourir, ouvrir, télécharger, partager, la corbeille demandent un
--     jeton de déverrouillage ; la sauvegarde automatique, les envois et les
--     cartes de partage des discussions restent ouverts ;
--   - déverrouillé par appareil, tant que le coffre est ouvert puis 5 minutes ;
--   - 5 essais ratés, puis 15 min d'attente, puis des attentes doublées ; au
--     10e, seul le code reçu par e-mail débloque ;
--   - PIN oublié : un code à 6 chiffres par e-mail, 10 minutes, 5 essais,
--     3 envois par heure ; gardé haché, jamais en clair ;
--   - le super-admin peut retirer le PIN d'un inscrit (journal d'audit,
--     e-mail à l'inscrit).
--
-- Pas de ligne = PIN désactivé. `pin_version` augmente à chaque changement :
-- les déverrouillages en cours deviennent invalides.
--
-- Réexécutable. Le code tourne sans cette migration (pas de PIN possible).
-- Retour arrière : DROP TABLE safebox_pin (tous les coffres se rouvrent).

CREATE TABLE IF NOT EXISTS safebox_pin (
  alanyaID              INT          NOT NULL,
  pin_hash              VARCHAR(100) NOT NULL COMMENT 'bcrypt',
  pin_version           INT          NOT NULL DEFAULT 1,
  failed_count          SMALLINT     NOT NULL DEFAULT 0,
  locked_until          DATETIME     NULL,
  email_only            TINYINT(1)   NOT NULL DEFAULT 0 COMMENT '10 essais ratés : seul le code e-mail débloque',
  reset_code_hash       CHAR(64)     NULL COMMENT 'HMAC-SHA256 du code e-mail',
  reset_code_expires_at DATETIME     NULL,
  reset_attempts        SMALLINT     NOT NULL DEFAULT 0,
  reset_sent_count      SMALLINT     NOT NULL DEFAULT 0,
  reset_window_start    DATETIME     NULL COMMENT 'Début de l''heure des 3 envois',
  created_at            DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at            DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (alanyaID),
  CONSTRAINT fk_safebox_pin_user FOREIGN KEY (alanyaID)
    REFERENCES users(alanyaID) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
