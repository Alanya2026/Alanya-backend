-- 126 — Quel logiciel porte chaque session : `appareils.client`.
--
-- Le Coffre-fort de bureau (Windows, Linux) se connecte par QR et reçoit une
-- ligne `appareils`, comme un téléphone. Il ne fait pas de messagerie et ne
-- publiera jamais de clés de chiffrement. Or la règle d'activation exige que
-- TOUS les appareils actifs d'un compte aient des clés : un Coffre connecté
-- suffisait à garder en clair toutes les conversations de son propriétaire
-- (14 comptes le 22/12/2026).
--
--   messagerie = l'application Alanya, sur téléphone ou ailleurs ;
--   coffre = le Coffre-fort de bureau, sans messagerie.
--
-- Les lignes existantes en Windows ou Linux sont des Coffres : c'est la seule
-- application de bureau distribuée. Idempotente : rejouable sans effet.

SET @has := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'appareils'
    AND COLUMN_NAME = 'client');
SET @sql := IF(@has = 0, 'ALTER TABLE appareils
    ADD COLUMN client VARCHAR(16) NOT NULL DEFAULT ''messagerie''
      COMMENT ''messagerie = application Alanya, coffre = Coffre-fort de bureau (sans messagerie)''',
  'DO 0');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

UPDATE appareils SET client = 'coffre'
 WHERE platform IN ('windows', 'linux') AND client = 'messagerie';
