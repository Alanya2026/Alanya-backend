-- Migration 117 : adresse e-mail obligatoire à l'inscription, réglable depuis
-- le back-office.
--
-- Aujourd'hui l'e-mail est facultatif à la création de compte : il ne sert
-- qu'à récupérer le mot de passe, et un compte sans e-mail reçoit un code de
-- récupération. L'administrateur veut pouvoir l'exiger, puis revenir en
-- arrière, sans nouvelle version de l'application.
--
-- ── Pourquoi `security_settings` ──
--
-- Même raison que la migration 084 pour le verrou d'appareil : un réglage qui
-- décide qui peut entrer doit être vu identique par toutes les instances du
-- serveur, ce qu'un fichier data/app-settings.json local ne garantit pas. La
-- table a déjà sa ligne unique (id = 1), son cache de 30 s et son écran.
--
-- ── Pourquoi 0 par défaut ──
--
-- Poser la migration ne change rien : l'inscription sans e-mail reste
-- possible tant qu'un administrateur ne bascule pas l'interrupteur. Le code
-- lit de son côté une colonne absente comme 0, donc déployer le backend avant
-- cette migration ne bloque aucune inscription ; seule la bascule depuis le
-- back-office échoue (et le dit) tant qu'elle n'est pas jouée.
--
-- Réexécutable : colonne testée dans information_schema. Ajoutée en fin de
-- table, sans AFTER : ALGORITHM=INSTANT ne l'accepte qu'à partir de MySQL
-- 8.0.29. Application manuelle, après 116.

SET @has := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'security_settings'
    AND COLUMN_NAME = 'signup_email_required');
SET @sql := IF(@has = 0, 'ALTER TABLE security_settings
    ADD COLUMN signup_email_required TINYINT NOT NULL DEFAULT 0
      COMMENT ''1 = une adresse e-mail est exigee pour creer un compte'',
    ALGORITHM=INSTANT', 'DO 0');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
