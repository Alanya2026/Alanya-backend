-- La grille définitive du 31/12/2026, qui remplace celle de la 131.
--
--   Découverte  1 Go    fichiers 300 Mo   offert 3 mois
--   Impulsion   25 Go   1 Go              3 800 FCFA / an
--   Essentiel   50 Go   2 Go              6 500 FCFA / an
--   Confort     100 Go  4 Go              12 000 FCFA / an   (recommandé)
--   Elite       200 Go  5 Go              20 000 FCFA / an
--
--   - les codes ne changent pas : plus_annuel devient Essentiel et
--     business_annuel devient Elite ;
--   - elite_annuel (500 Go, 35 000 FCFA) sort de la grille. Elle est
--     désactivée, jamais supprimée : au 31/12, elle n'a ni abonné ni code ;
--   - Découverte ne bouge pas ici : 1 Go et 300 Mo y sont depuis la 131, et
--     les 3 mois viennent de billing_settings.trial_days ;
--   - is_featured (l'offre des codes d'activation) reste sur plus_annuel, et
--     « Recommandé » reste sur Confort ;
--   - les seuls abonnés (plus_annuel) gardent 50 Go et 2 Go ;
--   - l'équipe et le compte officiel, qui prennent l'offre la plus généreuse
--     en vente, passent de 500 Go et 10 Go à 200 Go et 5 Go. Au 31/12, aucun
--     coffre n'en approche (moins de 17 Go stockés en tout) et aucun fichier
--     ne dépasse 4 Go. Un compte admin garde l'espace que le super-admin lui
--     donne (quota_override_bytes).
--
-- Après la 137. Réexécutable. Aucun code à déployer avant : l'application,
-- le site et le back-office lisent ces lignes au moment où ils s'en servent.
--
-- Retour arrière : les valeurs de la 131 (Impulsion 3 500 ; Plus 6 000 ;
-- Confort 10 000 et 5 Go par fichier ; Business 18 000 et 10 Go par fichier ;
-- elite_annuel réactivée).

UPDATE plan
   SET name_i18n = JSON_OBJECT('fr', 'Impulsion', 'en', 'Impulsion', 'zh', 'Impulsion'),
       price_amount = 3800,
       safebox_bytes = 26843545600,
       safebox_max_file_bytes = 1073741824,
       is_recommended = 0,
       sort_order = 20
 WHERE code = 'impulsion_annuel';

UPDATE plan
   SET name_i18n = JSON_OBJECT('fr', 'Essentiel', 'en', 'Essentiel', 'zh', 'Essentiel'),
       price_amount = 6500,
       safebox_bytes = 53687091200,
       safebox_max_file_bytes = 2147483648,
       is_recommended = 0,
       sort_order = 30
 WHERE code = 'plus_annuel';

UPDATE plan
   SET name_i18n = JSON_OBJECT('fr', 'Confort', 'en', 'Confort', 'zh', 'Confort'),
       price_amount = 12000,
       safebox_bytes = 107374182400,
       safebox_max_file_bytes = 4294967296,
       is_recommended = 1,
       sort_order = 40
 WHERE code = 'confort_annuel';

UPDATE plan
   SET name_i18n = JSON_OBJECT('fr', 'Elite', 'en', 'Elite', 'zh', 'Elite'),
       price_amount = 20000,
       safebox_bytes = 214748364800,
       safebox_max_file_bytes = 5368709120,
       is_recommended = 0,
       sort_order = 50
 WHERE code = 'business_annuel';

UPDATE plan
   SET is_active = 0,
       is_featured = 0,
       is_recommended = 0
 WHERE code = 'elite_annuel';
