-- La nouvelle grille des offres (lot 5, décisions des 22 et 23/12/2026).
--
--   Découverte  1 Go    fichiers 300 Mo   gratuit
--   Impulsion   25 Go   1 Go              3 500 FCFA / an
--   Plus        50 Go   2 Go              6 000 FCFA / an
--   Confort     100 Go  5 Go              10 000 FCFA / an   (recommandé)
--   Business    200 Go  10 Go             18 000 FCFA / an
--   Élite       500 Go  10 Go             35 000 FCFA / an
--
--   - toutes les offres payantes donnent les avantages d'Alanya Plus (vidéo
--     HD, filtre d'appels, répondeur, médias gardés 365 jours) : elles ne
--     diffèrent que par le coffre ;
--   - l'offre « Annuel » (plus_annuel) devient « Plus » : ses abonnés passent
--     à 50 Go et 2 Go jusqu'à la fin de leur période déjà payée ;
--   - rappel 7 jours avant la fin de chaque offre (reminder_days) ;
--   - « Recommandé » (Confort) est une marque d'affichage à part
--     (plan.is_recommended) : `is_featured` désigne l'offre que vendent les
--     codes d'activation et l'abonnement offert, et reste sur Plus ;
--   - l'offre gratuite passe à 1 Go et 300 Mo par fichier. Qui dépasse 1 Go
--     passe en lecture seule ; le SURPLUS est supprimé 60 jours plus tard,
--     avec des rappels à 30, 7 et 1 jour (safebox_account.surplus_*) ;
--   - les comptes admins (type_compte 1 à 4) gardent l'espace que le
--     super-admin leur donne (safebox_account.quota_override_bytes),
--     au-dessus des abonnements ; fichiers jusqu'à 10 Go.
--
-- Après la 130. Réexécutable. À appliquer APRÈS avoir déployé le code du
-- lot 5 : il fonctionne sans elle (colonnes absentes tolérées). Dans l'autre
-- ordre, l'ancien code donnerait 1 Go à tous pendant la période de grâce,
-- comptes admins et abonnés compris (ils ne pourraient plus rien ajouter
-- jusqu'au déploiement).
--
-- Retour arrière : base_quota_bytes = 10 Go et max_file_bytes = 1 Go dans
-- safebox_settings ; plus_annuel à son ancien nom et prix (« Annuel »,
-- 1 000, 25 Go) ; désactiver les quatre nouvelles offres.

-- 1. Le compte du coffre : espace d'un admin, suppression du surplus.
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_account' AND COLUMN_NAME = 'quota_override_bytes');
SET @sql := IF(@c = 0,
  'ALTER TABLE safebox_account
     ADD COLUMN quota_override_bytes BIGINT NULL
       COMMENT ''Espace donné par le super-admin à un compte admin ; NULL = règle commune'',
     ADD COLUMN surplus_purge_at DATETIME NULL
       COMMENT ''Le coffre dépasse son espace : le surplus part à cette date (60 jours)'',
     ADD COLUMN surplus_reminded SMALLINT NULL
       COMMENT ''Dernier rappel envoyé, en jours avant la suppression (60, 30, 7, 1)''',
  'SELECT 1');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- « Recommandé » dans « Mon abonnement », sans toucher à l'offre vendue.
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'plan' AND COLUMN_NAME = 'is_recommended');
SET @sql := IF(@c = 0,
  'ALTER TABLE plan ADD COLUMN is_recommended TINYINT NOT NULL DEFAULT 0
     COMMENT ''Marqué « Recommandé » dans Mon abonnement (affichage seulement)'' AFTER is_featured',
  'SELECT 1');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- 2. L'offre gratuite : 1 Go, fichiers jusqu'à 300 Mo ; les offres payantes
--    sans taille propre : 2 Go (celle de Plus).
UPDATE safebox_settings
   SET base_quota_bytes = 1073741824,
       max_file_bytes = 314572800,
       max_file_bytes_plus = 2147483648;

-- 3. « Annuel » devient Plus.
UPDATE plan
   SET name_i18n = JSON_OBJECT('fr', 'Plus', 'en', 'Plus', 'zh', 'Plus'),
       price_amount = 6000,
       safebox_bytes = 53687091200,
       safebox_max_file_bytes = 2147483648,
       reminder_days = 7,
       sort_order = 30
 WHERE code = 'plus_annuel';

-- 4. Les quatre autres offres payantes, annuelles, en FCFA.
INSERT IGNORE INTO plan (code, name_i18n, duration_months, price_amount, currency, reminder_days,
                         is_active, is_featured, is_recommended, sort_order, safebox_bytes, safebox_max_file_bytes)
VALUES
  ('impulsion_annuel', JSON_OBJECT('fr', 'Impulsion', 'en', 'Impulsion', 'zh', 'Impulsion'),
     12, 3500, 'XAF', 7, 1, 0, 0, 20, 26843545600, 1073741824),
  ('confort_annuel', JSON_OBJECT('fr', 'Confort', 'en', 'Confort', 'zh', 'Confort'),
     12, 10000, 'XAF', 7, 1, 0, 1, 40, 107374182400, 5368709120),
  ('business_annuel', JSON_OBJECT('fr', 'Business', 'en', 'Business', 'zh', 'Business'),
     12, 18000, 'XAF', 7, 1, 0, 0, 50, 214748364800, 10737418240),
  ('elite_annuel', JSON_OBJECT('fr', 'Élite', 'en', 'Elite', 'zh', 'Élite'),
     12, 35000, 'XAF', 7, 1, 0, 0, 60, 536870912000, 10737418240);

-- 5. Les mêmes avantages que Plus pour toutes les offres payantes.
INSERT IGNORE INTO plan_feature (plan_id, feature_code)
SELECT n.id, pf.feature_code
  FROM plan n
  JOIN plan p ON p.code = 'plus_annuel'
  JOIN plan_feature pf ON pf.plan_id = p.id
 WHERE n.code IN ('impulsion_annuel', 'confort_annuel', 'business_annuel', 'elite_annuel');
