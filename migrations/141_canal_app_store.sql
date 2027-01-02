-- Canal de l'application (01/01/2027) : versions Google Play et App Store.
--
-- Les versions des stores ne vendent rien et ne renvoient pas au paiement :
-- l'achat se fait sur alanyabox.com, lié à l'ID AlanyaBox. L'application dit
-- son canal dans l'en-tête X-Alanya-Canal (apk, play, appstore). Un compte
-- qui a servi une fois depuis une version des stores est noté ici, une fois
-- pour toutes : les textes que le serveur compose pour lui (notifications de
-- l'abonnement, annonces du compte officiel) n'invitent plus à payer sur le
-- site ni ne donnent de prix (src/utils/canalApp.js).
--
-- À passer AVANT le déploiement du code qui la lit (les annonces filtrées
-- sur app_store la demandent). Sans elle, l'ancien code ne change pas.
-- Réexécutable. Ajout en fin de table : instantané en MySQL 8.
-- Retour arrière :
--   ALTER TABLE users DROP COLUMN app_store;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'app_store');
SET @sql := IF(@col = 0,
  'ALTER TABLE users
     ADD COLUMN app_store TINYINT(1) NOT NULL DEFAULT 0
       COMMENT ''1 = compte utilisé depuis une version Google Play ou App Store''',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
