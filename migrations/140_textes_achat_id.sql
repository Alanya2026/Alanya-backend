-- Textes du site, version 2 : achat par ID AlanyaBox, sans code d'activation
-- (31/12/2026, textes validés le même jour).
--
-- Depuis le lot 3, l'abonnement s'achète sur alanyabox.com en saisissant
-- l'ID AlanyaBox du compte à abonner (le sien ou celui d'un proche) : aucun
-- code n'est émis ni saisi. Les textes qui décrivaient encore le code
-- d'activation changent :
--  - conditions générales, version 2 : §2, §3, §6 « Achat et paiement »,
--    §7 « Activation, rétractation et remboursement », §8 ;
--  - politique de confidentialité, version 2 : §8 « Achats sur alanyabox.com »,
--    §9 (reçus d'achat, adresse transmise à CinetPay), §11 (adresse du reçu
--    effacée 12 mois après l'achat : balayage horaire, recuAchat.js) ;
--  - six questions fréquentes : 14, 15 (ancre « code » gardée pour les anciens
--    liens), 16, 25, 26 et 30.
--
-- Une version publiée ne change jamais : les documents reçoivent une version 2,
-- avec le titre, le sous-titre et la ligne de contact de la version 1.
-- « Dernière mise à jour » ({maj}) affichera la date du passage de la migration.
-- Une question n'est récrite que si elle porte encore exactement le texte de la
-- migration 137 : une retouche faite entre-temps au back-office est respectée.
--
-- Après la 139. Réexécutable : un second passage ne change rien (version 2
-- déjà là, questions déjà récrites). Le site lit le contenu au plus 10 s après.
-- Contrôle après passage : 2 versions de note « Achat par ID AlanyaBox, sans code d'activation »,
-- et plus de « code d'activation » dans les questions 14, 16, 25, 26 et 30.
-- Retour arrière :
--   DELETE FROM site_document_version
--    WHERE numero = 2 AND document IN ('conditions', 'confidentialite')
--      AND note = 'Achat par ID AlanyaBox, sans code d''activation';
--   les six questions : reprendre leurs textes dans la migration 137 (mêmes id).

START TRANSACTION;

-- ── Conditions générales : version 2 ──
INSERT INTO site_document_version (document, numero, titre, sous_titre, contenu, contact, note)
SELECT v.document, 2, v.titre, v.sous_titre,
'Les présentes conditions générales d''utilisation et de vente (« CGU/CGV ») régissent l''application **AlanyaBox** (Android, Windows et Linux), le site **alanyabox.com** et les offres payantes, édités par **Alanya Technologie**. En créant un compte ou en achetant une offre, vous les acceptez.

## 1. Le service {#service}

AlanyaBox réunit une messagerie chiffrée de bout en bout, à deux et en groupe, des appels audio et vidéo, des réunions vidéo, des trajets de confiance, un coffre-fort numérique et une sauvegarde facultative. Le coffre-fort permet de :

- stocker documents, photos, vidéos et musique, **chiffrés sur votre téléphone** avant l''envoi ;
- réduire au choix la taille des photos, des vidéos et de la musique avant l''envoi, sur le téléphone : formats Original, HD ou Compressé ;
- créer des albums, des dossiers et des playlists ;
- retrouver ses fichiers sur le téléphone et sur ordinateur (Windows, Linux), et libérer la mémoire du téléphone une fois les fichiers envoyés.

## 2. Votre compte {#compte}

Vous vous connectez avec votre ID AlanyaBox et votre mot de passe. Vous êtes responsable de ce mot de passe, de votre code de récupération et de l''usage de vos appareils. Un compte peut être supprimé depuis l''application ; la suppression est effective après 7 jours, délai pendant lequel vous pouvez l''annuler.

## 3. Essai gratuit et abonnement {#essai}

Pendant les 3 premiers mois, tout est ouvert : c''est l''offre **Découverte**, avec 1 Go de coffre-fort et des fichiers jusqu''à 300 Mo. Ensuite, vous recevez toujours vos messages et vos appels, et les fichiers du coffre-fort restent consultables et téléchargeables ; il faut un abonnement pour envoyer des messages, appeler et ajouter des fichiers au coffre-fort.

Un abonnement dure un an à compter de son activation. Il agrandit le coffre-fort et donne accès à toutes les fonctions : envoyer des messages et appeler, traduire, sauvegarder, trajets de confiance, vidéo HD, filtre d''appels et répondeur, sonneries par liste. Pris pendant l''essai, il commence à la fin de l''essai ; pris avant l''échéance d''un abonnement en cours, il s''ajoute à sa suite.

## 4. Offres et prix {#offres}

Prix en francs CFA. Découverte est offerte pendant 3 mois ; les autres offres durent un an :

- **Découverte** : 1 Go (≈ 8 Go en Stockage C8x), fichiers jusqu''à 300 Mo — **gratuite pendant 3 mois** ;
- **Impulsion** : 25 Go (≈ 200 Go en Stockage C8x), fichiers jusqu''à 1 Go — **3 800 FCFA par an** ;
- **Essentiel** : 50 Go (≈ 400 Go en Stockage C8x), fichiers jusqu''à 2 Go — **6 500 FCFA par an** ;
- **Confort** : 100 Go (≈ 800 Go en Stockage C8x), fichiers jusqu''à 4 Go — **12 000 FCFA par an** ;
- **Elite** : 200 Go (≈ 1,56 To en Stockage C8x), fichiers jusqu''à 5 Go — **20 000 FCFA par an**.

## 5. Espace réel et Stockage C8x {#c8x}

> [!info compress] Transparence technique
> Chaque offre donne un espace en **octets réels** : 1, 25, 50, 100 ou 200 Go. Le **Stockage C8x** est le volume estimé de photos et de vidéos que cet espace accueille quand elles sont enregistrées en format **Compressé** : la compression C8x, faite sur votre téléphone avant le chiffrement, divise leur taille par 8 en moyenne, et jusqu''à 17 selon les fichiers. En format **Original**, les fichiers gardent leur taille : 25 Go valent 25 Go. Les documents et les archives déjà compressées (ZIP, RAR) ne sont pas compressés.

## 6. Achat et paiement {#paiement}

L''abonnement s''achète sur **alanyabox.com**, page *Offres* : vous choisissez l''offre, puis vous saisissez l''**ID AlanyaBox** du compte à abonner, le vôtre ou celui d''un proche à qui vous l''offrez. Avant le paiement, le site affiche le nom du titulaire de cet ID, en partie masqué : vérifiez-le. L''abonnement est ajouté au compte indiqué et ne peut pas être reporté sur un autre.

Le paiement se fait en Mobile Money, sur la page de notre partenaire agréé **CinetPay** (MTN MoMo, Orange Money, Wave, Moov Money, Airtel Money, M-Pesa, Free Money, T-Money…), dans 10 pays d''Afrique francophone. Pour les pays hors zone FCFA (Guinée, RD Congo), le montant est converti en monnaie locale au taux du jour de la transaction. Le prix applicable est celui affiché sur alanyabox.com au moment de l''achat.

Il n''y a rien à saisir dans l''application. Pour renouveler, il suffit d''un nouvel achat ; un rappel est envoyé 7 jours avant l''échéance. Un code d''activation remis par AlanyaBox, par exemple en cadeau, ouvre les mêmes droits : il se saisit dans l''application (*Profil › S''abonner › J''ai un code*).

## 7. Activation, rétractation et remboursement {#remboursement}

L''abonnement est ajouté au compte indiqué dès que l''opérateur Mobile Money confirme le paiement. Le titulaire en est prévenu dans l''application et, si vous avez donné une adresse e-mail, un reçu vous est envoyé. En validant votre commande, vous demandez expressément que le service commence dès cette confirmation. S''agissant d''un service numérique fourni immédiatement avec votre accord exprès, aucun remboursement n''est dû une fois l''abonnement ajouté au compte, sauf dysfonctionnement technique avéré imputable à AlanyaBox empêchant tout accès au service pendant plus de 72 heures consécutives.

Si votre compte Mobile Money a été débité sans que l''abonnement soit ajouté, écrivez à {support} avec la référence du paiement : l''abonnement est ajouté ou le paiement remboursé.

## 8. Fin de l''abonnement {#fin}

Un rappel vous est envoyé 7 jours avant l''échéance. Sans renouvellement :

- l''espace du coffre-fort revient à 1 Go, et il faut de nouveau une offre pour envoyer des messages et appeler ;
- pendant **30 jours**, vos fichiers restent consultables et téléchargeables, mais vous ne pouvez plus en ajouter tant que le coffre dépasse 1 Go ; un dernier avertissement vous est envoyé 7 jours avant la fin de ce délai ;
- passé ce délai, les fichiers qui dépassent 1 Go sont définitivement supprimés : les envois inachevés, puis la corbeille, puis les fichiers les plus récents. Ce qui tient dans 1 Go est conservé. L''historique des trajets et les sonneries par liste sont effacés à la même date.

Un nouvel abonnement pris avant la fin de ce délai annule la suppression. Un coffre gratuit qui dépasse 1 Go pour une autre raison, par exemple après le passage de l''offre gratuite de 10 Go à 1 Go, dispose de 60 jours pour libérer de la place ou prendre une offre, avec des rappels 30, 7 et 1 jour avant la suppression.

## 9. Usage acceptable et contenus interdits {#usage}

Pas de harcèlement, d''usurpation ni de spam. Il est strictement interdit d''utiliser AlanyaBox, dans les discussions comme dans le coffre-fort, pour héberger, partager ou diffuser :

- des contenus illicites, pédopornographiques, violents, haineux ou portant atteinte à l''ordre public ;
- des œuvres protégées par le droit d''auteur sans autorisation ;
- des logiciels malveillants (virus, rançongiciels, chevaux de Troie).

Un fichier partagé peut être signalé, puis examiné par la modération. Un manquement grave entraîne la suspension immédiate et définitive du compte, sans préavis ni remboursement.

## 10. Sauvegarde {#sauvegarde}

La sauvegarde couvre l''historique des messages, pas les médias. Sur le téléphone, elle ne survit pas à la perte, au vol ou à l''effacement de l''appareil. Sur Google Drive, elle ne survit que tant que le dossier Alanya reste dans ce Drive et que l''autorisation n''est pas révoquée. Son chiffrement n''est pas de bout en bout : voir la [politique de confidentialité](confidentialite#drive).

## 11. Disponibilité {#disponibilite}

Nous visons un service continu, sans le garantir. Une panne, une maintenance ou un cas de force majeure peuvent interrompre AlanyaBox.

## 12. Propriété intellectuelle {#propriete}

La marque **AlanyaBox**, le logo, l''interface graphique et le code de l''application sont la propriété exclusive d''**Alanya Technologie**.

## 13. Droit applicable et litiges {#droit}

Les présentes CGU/CGV sont régies par le droit camerounais et les actes uniformes OHADA applicables, sans préjudice des dispositions impératives du pays où vous résidez. En cas de litige, une solution amiable sera recherchée avant toute saisine des juridictions compétentes de Yaoundé (Cameroun).

## 14. Contact {#contact}

Pour toute question technique, réclamation ou demande d''assistance : {support}.',
       v.contact, 'Achat par ID AlanyaBox, sans code d''activation'
  FROM site_document_version v
 WHERE v.document = 'conditions' AND v.numero = 1
   AND NOT EXISTS (SELECT 1 FROM site_document_version w WHERE w.document = 'conditions' AND w.numero >= 2);

-- ── Politique de confidentialité : version 2 ──
INSERT INTO site_document_version (document, numero, titre, sous_titre, contenu, contact, note)
SELECT v.document, 2, v.titre, v.sous_titre,
'AlanyaBox est une application de messagerie et de coffre-fort numérique, éditée par Alanya Technologie à Yaoundé (Cameroun). Cette politique couvre l''application (Android, Windows, Linux) et le site alanyabox.com, où l''on achète les offres. Elle décrit les données que nous traitons, et ce que nous pouvons lire ou non. Contact : {support}.

## 1. Votre compte {#compte}

À l''inscription, vous donnez votre nom, un pseudo, une adresse e-mail et un mot de passe. L''adresse e-mail sert à récupérer votre compte et à vous écrire au sujet du service ; le mot de passe est conservé sous forme hachée. Nous vous attribuons un **ID AlanyaBox**, le numéro qui vous identifie auprès des autres. Vous pouvez ajouter une photo, une bio et votre pays.

Nous conservons aussi vos appareils liés, vos réglages (confidentialité, notifications, apparence) et les traces techniques nécessaires au service : jetons de session, journaux de connexion avec l''adresse IP.

## 2. Messages, appels et médias {#messages}

Les discussions, à deux comme en groupe, sont **chiffrées de bout en bout** : messages, vocaux, photos, vidéos et fichiers sont chiffrés sur votre téléphone et ne se déchiffrent que sur les appareils des participants. Nos serveurs les transmettent sans pouvoir les lire. Le chiffrement s''active de lui-même dès que les participants ont une version à jour de l''application ; les messages envoyés avant restent tels quels.

Pour délivrer les messages, nos serveurs voient en revanche qui écrit à qui et quand, la taille des fichiers, et l''historique des appels (participants, heure, durée). Les stories ordinaires expirent après 24 heures.

Les appels audio et vidéo sont chiffrés pendant tout leur trajet (WebRTC). Quand une connexion directe est impossible, ils passent par un relais, le nôtre ou en secours celui de Cloudflare, qui ne peut pas les écouter. Ils ne relèvent pas du chiffrement de bout en bout des discussions.

La traduction des messages se fait sur votre téléphone : le texte ne quitte pas l''appareil.

## 3. Coffre-fort {#coffre}

Les fichiers du coffre-fort sont chiffrés sur votre téléphone (AES-256-GCM) avant l''envoi, puis stockés sous cette forme chez nos hébergeurs. **Ce n''est pas du chiffrement de bout en bout** : nous gardons la clé de chaque fichier, elle-même chiffrée sous une clé maîtresse qui n''est pas en base de données, pour que vous retrouviez votre coffre sur un nouveau téléphone sans rien avoir à retenir. AlanyaBox peut donc, techniquement, déchiffrer un fichier du coffre.

Nous ne le faisons pas, à une exception près : quand un fichier est signalé par une personne avec qui il a été partagé, la modération peut en voir un aperçu de quelques dizaines de kilo-octets pour juger du signalement. Nous connaissons aussi la taille de vos fichiers, l''espace utilisé et les partages que vous créez. La compression C8x se fait sur votre téléphone, avant le chiffrement.

## 4. Documents sensibles {#sensibles}

Un document envoyé comme *sensible* ne s''ouvre que dans la visionneuse protégée de l''application. Chaque ouverture y est notée (qui, sur quel appareil, quand), et l''expéditeur la voit. Chaque copie qui sort de l''application est signée au nom de la personne qui l''enregistre et porte une empreinte numérique. Nous gardons cette empreinte avec la personne et l''appareil, pour qu''un fichier retrouvé ailleurs désigne qui l''a fait sortir.

Une recherche par empreinte ne répond qu''aux personnes qui pouvaient voir le document ; notre équipe peut aussi en faire une, depuis l''administration.

## 5. Vérification d''identité {#verification}

Si vous demandez la coche de compte vérifié, vous nous envoyez une pièce d''identité et un selfie avec cette pièce. Ces fichiers sont chiffrés sur nos serveurs, ne sont jamais publics, et ne sont ouverts que par l''équipe chargée de l''examen ; chaque ouverture est journalisée. Ils sont détruits 90 jours après la décision.

## 6. Sauvegarde et Google Drive {#drive}

La sauvegarde est facultative. Sans Google Drive, elle reste sur le téléphone, dans *Téléchargements › Alanya › Sauvegardes*.

Si vous choisissez de sauvegarder hors du téléphone, AlanyaBox demande l''accès à Google Drive avec le seul champ `https://www.googleapis.com/auth/drive.file`. Ce champ limite l''application **aux fichiers qu''elle a elle-même créés** (ou que vous lui avez explicitement ouverts). AlanyaBox ne liste pas, ne lit pas et ne modifie pas le reste de votre Drive — documents, photos, dossiers personnels inclus.

Concrètement, AlanyaBox :

- crée un dossier visible nommé **Alanya** dans votre Drive ;
- y dépose des archives chiffrées (historique des messages, pas les médias) et un descriptif `latest.json` ;
- peut lister, remplacer ou supprimer uniquement ces fichiers ;
- affiche l''adresse du compte Google connecté, pour que vous vérifiiez sur quel Drive la sauvegarde part.

Les archives sont chiffrées (AES-256-GCM) avant l''envoi. **Ce n''est pas du chiffrement de bout en bout** : la clé est dérivée côté serveur, pour qu''une sauvegarde reste restaurable si vous oubliez un mot de passe. AlanyaBox peut donc, techniquement, déchiffrer une archive, y compris les messages des discussions chiffrées de bout en bout qu''elle contient. Chaque délivrance de clé est journalisée. Le serveur ne stocke pas le contenu de la sauvegarde : seulement une date, une taille, un numéro de version de clé, un décompte de messages, et une adresse e-mail *masquée* (par exemple `a•••@gmail.com`) pour vous aider à retrouver le bon compte Google le jour d''une restauration.

Vous pouvez déconnecter Google dans l''application, supprimer le dossier Alanya dans Drive, ou révoquer l''accès depuis [votre compte Google](https://myaccount.google.com/permissions). AlanyaBox n''utilise pas les données Google pour de la publicité, ne les revend pas, et n''en fait pas un profilage.

L''usage qu''AlanyaBox fait des informations reçues des API Google respecte la [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), y compris les exigences d''utilisation limitée (Limited Use).

## 7. Trajets de confiance {#trajets}

Votre position n''est collectée que pendant un trajet que vous avez démarré, ou quand vous lancez un SOS, et elle n''est partagée qu''avec les personnes que vous avez choisies. Les cartes viennent de notre propre serveur de cartes, construit sur les données OpenStreetMap.

## 8. Achats sur alanyabox.com {#achats}

Le site ne vous crée pas de compte et ne vous demande pas de mot de passe. Pour un achat, il traite seulement :

- **l''ID AlanyaBox** du compte à abonner. Pour que vous puissiez vérifier que c''est le bon, le site affiche le nom de son titulaire, en partie masqué ;
- **votre adresse e-mail**, si vous la donnez, pour vous envoyer le reçu. CinetPay demande une adresse pour chaque paiement : c''est celle-ci qui lui est transmise ;
- **la transaction** : offre choisie, montant, devise, compte bénéficiaire, références du paiement et statut. Avec le résultat du paiement, CinetPay nous indique le numéro Mobile Money qui a payé : il est gardé avec la transaction, pour retrouver un paiement en cas de réclamation.

Votre pays et votre numéro se saisissent sur la page de CinetPay. *Nous ne voyons ni ne conservons jamais votre code secret Mobile Money.* Le titulaire du compte est prévenu dans l''application que l''abonnement a été ajouté ; ni votre numéro ni votre adresse e-mail ne lui sont montrés.

Le site n''utilise ni cookie publicitaire ni outil de mesure d''audience. Comme tout site, son serveur note dans un journal technique l''adresse IP et la page demandée, pour sa sécurité.

## 9. Prestataires {#services}

- **OVHcloud** : serveurs, base de données et site.
- **Cloudflare (R2)** et **Backblaze (B2)** : fichiers envoyés dans les discussions (chiffrés de bout en bout quand la discussion l''est), photos de profil et stickers.
- **MEGA (S4)** et **Cloudflare (R2)** : fichiers du coffre-fort, chiffrés sur votre téléphone.
- **Postmark**, et **Bird** en secours : envoi des e-mails (récupération du compte, avis de service, reçus d''achat).
- **Firebase Cloud Messaging (Google)** : jetons d''appareil pour les notifications et les appels entrants. Dans une discussion chiffrée, c''est le téléphone qui déchiffre le texte affiché, pas ce service.
- **Cloudflare** : relais de secours des appels.
- **Sentry** : rapports d''erreur du serveur, expurgés des mots de passe, messages, e-mails et jetons.
- **CinetPay** et votre opérateur Mobile Money : numéro, montant et pays, pour exécuter le paiement. CinetPay reçoit aussi l''adresse e-mail du reçu, si vous la donnez.

Nous ne vendons ni ne louons aucune donnée personnelle, et aucun de ces prestataires ne reçoit vos données à des fins publicitaires.

## 10. Pourquoi nous traitons ces données {#finalites}

Pour fournir le service (compte, messages, appels, trajets, coffre-fort, sauvegarde), le sécuriser, lutter contre les abus, respecter la loi, vendre les offres et gérer votre abonnement. Base : exécution du contrat et, pour certaines traces techniques, intérêt légitime à faire fonctionner et protéger le service. Nous ne faisons ni publicité ciblée ni revente de données.

## 11. Conservation {#conservation}

- Compte : jusqu''à sa suppression, effective 7 jours après la demande (annulable pendant ce délai).
- Fichiers envoyés dans les discussions : 365 jours au plus, puis effacés. Sans offre payante dans la discussion, cette durée peut être ramenée à 30 jours.
- Coffre-fort : tant que le compte existe. À la fin d''un abonnement, les fichiers qui dépassent l''espace gratuit sont supprimés 30 jours après l''échéance (voir les [conditions générales](conditions#fin)).
- Trajets : positions effacées 30 jours après le trajet, trajet lui-même gardé 12 mois.
- Historique d''appels : jusqu''à 12 mois.
- Journaux de connexion : 90 jours.
- Appareils révoqués : 90 jours.
- Pièces d''identité : 90 jours après la décision.
- Export de vos données : 7 jours.
- Transactions : le temps qu''imposent les obligations comptables et fiscales.
- Adresse e-mail donnée pour un reçu : 12 mois après l''achat.
- Fichiers Drive : tant que vous les laissez dans votre Drive. Les supprimer de Drive les fait disparaître de l''application ; les supprimer de l''application ne vide pas automatiquement Drive.

## 12. Vos droits et la suppression du compte {#droits}

Vous disposez d''un droit d''accès, de rectification, de portabilité et d''effacement de vos données. Depuis l''application, dans *Profil › Mon compte › Données et compte* : export de vos données, suppression du compte. Les réglages de visibilité (dernière connexion, photo, accusés de lecture) sont dans les réglages de confidentialité. Pour le reste, écrivez à {support}. Si vous êtes dans l''Union européenne, vous pouvez aussi saisir une autorité de contrôle.

> [!alerte] Supprimer votre compte
> Vous pouvez demander à tout moment la suppression de votre compte AlanyaBox et de tous ses fichiers :
>
> - **dans l''application** : *Profil › Mon compte › Données et compte › Supprimer le compte* ;
> - **par e-mail** : écrivez à {support} depuis l''adresse de votre compte, avec votre ID AlanyaBox et l''objet *« Suppression de compte AlanyaBox »*.
>
> La suppression devient définitive **7 jours** après la demande ; pendant ce délai, vous pouvez l''annuler. Les journaux comptables des transactions sont conservés selon les obligations légales.

## 13. Mineurs {#mineurs}

AlanyaBox n''est pas destinée aux enfants de moins de 13 ans. Nous ne collectons pas sciemment leurs données.

## 14. Modifications {#modifications}

Une mise à jour de cette politique sera datée en tête de page. Un changement majeur sur l''usage des données Google Drive sera annoncé dans l''application.',
       v.contact, 'Achat par ID AlanyaBox, sans code d''activation'
  FROM site_document_version v
 WHERE v.document = 'confidentialite' AND v.numero = 1
   AND NOT EXISTS (SELECT 1 FROM site_document_version w WHERE w.document = 'confidentialite' AND w.numero >= 2);

-- ── Questions fréquentes ──

-- 14 · aide › offres · « Comment payer ? »
UPDATE site_question
   SET reponse = 'Sur la [page des offres](offres) : choisissez votre offre, saisissez votre ID AlanyaBox, puis payez par Mobile Money (MTN MoMo, Orange Money, Wave, Moov Money, Airtel Money, M-Pesa, Free Money ou T-Money selon votre pays). Aucune carte bancaire. L''abonnement s''ajoute à votre compte dès que le paiement est confirmé.'
 WHERE id = 14
   AND question = 'Comment payer ?'
   AND reponse = 'Par Mobile Money, sur la page des offres : MTN MoMo, Orange Money, Wave, Moov Money, Airtel Money, M-Pesa, Free Money ou T-Money selon votre pays. Aucune carte bancaire.';

-- 15 · aide › offres · « Faut-il saisir un code dans l'application ? »
UPDATE site_question
   SET question = 'Faut-il saisir un code dans l''application ?',
       reponse = 'Non. Un achat fait sur la [page des offres](offres) s''ajoute directement au compte dont l''ID AlanyaBox a été saisi : une notification arrive dans l''application et le nouvel espace apparaît dans le coffre-fort. Pris pendant l''essai, l''abonnement commence à la fin de l''essai.

Si AlanyaBox vous a remis un code d''activation, par exemple en cadeau : ouvrez *Profil*, touchez le bouton de la carte d''abonnement, puis « J''ai un code ». Collez le code et touchez « Activer ».'
 WHERE id = 15
   AND question = 'Où saisir mon code d''activation ?'
   AND reponse = 'Dans l''application, ouvrez *Profil* et touchez le bouton de la carte d''abonnement : « S''abonner » pendant l''essai, « Me réabonner » ou « Renouveler » ensuite. Touchez « J''ai un code », collez le code reçu après le paiement, puis touchez « Activer ». Le même panneau s''ouvre quand vous essayez d''envoyer un message sans abonnement.';

-- 16 · aide › offres · « Que se passe-t-il à la fin de mon abonnement ? »
UPDATE site_question
   SET reponse = 'Un rappel arrive 7 jours avant l''échéance. Sans renouvellement, votre espace revient à 1 Go ; vous avez 30 jours pour renouveler ou faire de la place avant que les fichiers au-delà de 1 Go soient supprimés. Pour renouveler, faites un nouvel achat sur la [page des offres](offres) : avant l''échéance, il prolonge l''abonnement d''un an à la suite.'
 WHERE id = 16
   AND question = 'Que se passe-t-il à la fin de mon abonnement ?'
   AND reponse = 'Un rappel arrive 7 jours avant l''échéance. Sans renouvellement, votre espace revient à 1 Go ; vous avez 30 jours pour renouveler ou faire de la place avant que les fichiers au-delà de 1 Go soient supprimés. Pour renouveler, il suffit d''un nouveau code.';

-- 25 · offres · « Comment payer ? »
UPDATE site_question
   SET reponse = 'Choisissez votre offre, saisissez l''ID AlanyaBox du compte à abonner et vérifiez le nom affiché. Vous passez ensuite sur la page sécurisée de CinetPay : choisissez votre pays et votre moyen de paiement, saisissez votre numéro, puis validez sur votre téléphone. AlanyaBox ne voit jamais votre code secret. En Guinée et en RD Congo, le montant est converti en monnaie locale au taux du jour.'
 WHERE id = 25
   AND question = 'Comment payer ?'
   AND reponse = 'Par Mobile Money, sur cette page : choisissez votre pays, saisissez votre numéro, puis validez le paiement sur votre téléphone. Le paiement est traité par CinetPay ; AlanyaBox ne voit jamais votre code secret. En Guinée et en RD Congo, le montant est converti en monnaie locale au taux du jour.';

-- 26 · offres · « Puis-je offrir un abonnement ? »
UPDATE site_question
   SET question = 'Puis-je offrir un abonnement ?',
       reponse = 'Oui : saisissez l''ID AlanyaBox de la personne à la place du vôtre. Le site affiche son nom, en partie masqué, pour que vous vérifiiez que c''est le bon compte avant de payer. L''abonnement s''ajoute à son compte dès la confirmation du paiement, et elle en est prévenue dans l''application. Si vous avez donné votre adresse e-mail, le reçu vous est envoyé.'
 WHERE id = 26
   AND question = 'Où saisir mon code d''activation ?'
   AND reponse = 'Dans l''application, ouvrez *Profil*, touchez « S''abonner » sur la carte de votre essai, puis « J''ai un code ». Collez le code et touchez « Activer » : votre nouvel espace apparaît aussitôt dans le coffre-fort, et l''année d''abonnement commence à la fin de l''essai.';

-- 30 · offres · « Puis-je être remboursé ? »
UPDATE site_question
   SET reponse = 'Une fois l''abonnement ajouté au compte, l''offre est consommée : elle n''est pas remboursable, sauf panne avérée de notre fait qui empêche tout accès au service pendant plus de 72 heures. Si vous avez été débité sans que l''abonnement soit ajouté, écrivez à {support} avec la référence du paiement. Voir les [conditions générales](conditions#remboursement).'
 WHERE id = 30
   AND question = 'Puis-je être remboursé ?'
   AND reponse = 'Une fois le code activé, l''offre est consommée : elle n''est pas remboursable, sauf panne avérée de notre fait qui empêche tout accès au service pendant plus de 72 heures. Voir les [conditions générales](conditions#remboursement).';

COMMIT;
