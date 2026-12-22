-- 127 — Version minimale de l'application.
--
-- L'application envoie son NIVEAU (un entier, `kNiveauApp` côté Flutter) à la
-- connexion, à l'inscription, au renouvellement du jeton et à
-- l'authentification de la socket. En dessous de `app_niveau_min`, le serveur
-- répond « mise à jour requise » et l'application affiche un écran de mise à
-- jour avec `app_maj_url`. Les applications d'avant ce mécanisme n'envoient
-- rien : niveau 0.
--
-- 0 par défaut : personne n'est bloqué tant que le back-office ne le monte pas.
-- Le Coffre-fort de bureau n'est jamais concerné (appareils.client = coffre).
-- Idempotente.

SET @has := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'security_settings'
    AND COLUMN_NAME = 'app_niveau_min');
SET @sql := IF(@has = 0, 'ALTER TABLE security_settings
    ADD COLUMN app_niveau_min INT NOT NULL DEFAULT 0
      COMMENT ''Niveau minimal de l application ; 0 = aucun blocage'',
    ADD COLUMN app_maj_url VARCHAR(255) NULL
      COMMENT ''Lien de téléchargement affiché sur l écran de mise à jour''',
  'DO 0');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
