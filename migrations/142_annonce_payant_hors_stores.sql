-- Les annonces de facturation déjà publiées par le compte officiel donnent un
-- prix et invitent à s'abonner : le passage au payant (09/10/2026) et le
-- rappel du 31/12/2026 (ancienne fin de grâce). Elles partent à chaque compte
-- au moment où il se connecte (broadcastService.materializeForUser) : un
-- compte revenu par une version des stores les recevrait encore. On les
-- réserve aux comptes qui n'ont pas servi depuis une version des stores
-- (users.app_store = 0). Les prochaines naissent ainsi (billingJobs).
--
-- À passer APRÈS le déploiement du code qui connaît le critère app_store
-- (criteriaResolver) : l'ancien code l'ignorerait et ne remettrait plus
-- l'annonce à personne. Après la 141. Réexécutable.
-- Retour arrière : retirer la condition app_store de broadcast.criteria.

UPDATE broadcast
   SET criteria = JSON_ARRAY_APPEND(criteria, '$.conditions',
                    JSON_OBJECT('field', 'app_store', 'op', 'eq', 'value', 0))
 WHERE (client_id LIKE 'billing-activation:%' OR client_id LIKE 'billing-grace-reminder:%')
   AND client_id NOT LIKE '%:store'
   AND JSON_SEARCH(criteria, 'one', 'app_store', NULL, '$.conditions[*].field') IS NULL;
