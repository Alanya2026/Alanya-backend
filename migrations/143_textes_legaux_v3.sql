-- Lot S7 (01/01/2027) : CGU §8 aligné sur la lecture seule du coffre, Crashlytics au §9
-- de la confidentialité. L'identité détaillée de l'éditeur (RCCM, NIU…) reste à compléter
-- dans une version ultérieure quand l'utilisateur fournit les informations.
-- Réexécutable : n'insère la version 3 que si elle n'existe pas encore.

-- ── Conditions : version 3 (§8) ──
INSERT INTO site_document_version (document, numero, titre, sous_titre, contenu, contact, note)
SELECT v.document,
       3,
       v.titre,
       v.sous_titre,
       REPLACE(
         v.contenu,
         '- l''espace du coffre-fort revient à 1 Go, et il faut de nouveau une offre pour envoyer des messages et appeler ;
- pendant **30 jours**, vos fichiers restent consultables et téléchargeables, mais vous ne pouvez plus en ajouter tant que le coffre dépasse 1 Go ; un dernier avertissement vous est envoyé 7 jours avant la fin de ce délai ;
- passé ce délai, les fichiers qui dépassent 1 Go sont définitivement supprimés : les envois inachevés, puis la corbeille, puis les fichiers les plus récents. Ce qui tient dans 1 Go est conservé. L''historique des trajets et les sonneries par liste sont effacés à la même date.',
         '- il faut de nouveau un abonnement pour envoyer des messages, appeler et ajouter des fichiers au coffre-fort. Vous recevez toujours vos messages et vos appels, et vos fichiers restent consultables, téléchargeables et supprimables ;
- l''espace du coffre-fort revient à 1 Go. Pendant **30 jours**, rien n''est supprimé ; un dernier avertissement vous est envoyé 7 jours avant la fin de ce délai ;
- passé ce délai, les fichiers qui dépassent 1 Go sont définitivement supprimés : les envois inachevés, puis la corbeille, puis les fichiers les plus récents. Ce qui tient dans 1 Go est conservé. L''historique des trajets et les sonneries par liste sont effacés à la même date.'
       ),
       v.contact,
       'CGU v3 : §8 lecture seule coffre (stores)'
  FROM site_document_version v
 WHERE v.document = 'conditions'
   AND v.numero = 2
   AND NOT EXISTS (SELECT 1 FROM site_document_version w WHERE w.document = 'conditions' AND w.numero >= 3);

-- ── Confidentialité : version 3 (Crashlytics) ──
INSERT INTO site_document_version (document, numero, titre, sous_titre, contenu, contact, note)
SELECT v.document,
       3,
       v.titre,
       v.sous_titre,
       REPLACE(
         v.contenu,
         '- **Firebase Cloud Messaging (Google)** : jetons d''appareil pour les notifications et les appels entrants. Dans une discussion chiffrée, c''est le téléphone qui déchiffre le texte affiché, pas ce service.
- **Cloudflare** : relais de secours des appels.',
         '- **Firebase Cloud Messaging (Google)** : jetons d''appareil pour les notifications et les appels entrants. Dans une discussion chiffrée, c''est le téléphone qui déchiffre le texte affiché, pas ce service.
- **Firebase Crashlytics (Google)** : rapports de plantage de l''application (modèle et système de l''appareil, version de l''application, trace de l''erreur), sans le contenu des messages ni des fichiers.
- **Cloudflare** : relais de secours des appels.'
       ),
       v.contact,
       'Confidentialité v3 : Crashlytics'
  FROM site_document_version v
 WHERE v.document = 'confidentialite'
   AND v.numero = 2
   AND NOT EXISTS (SELECT 1 FROM site_document_version w WHERE w.document = 'confidentialite' AND w.numero >= 3);