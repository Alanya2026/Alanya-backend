-- Contenu du site alanyabox.com, géré depuis le back-office (31/12/2026).
--
-- Le site reste statique : il se régénère depuis GET /api/site/contenu, qui
-- assemble ces tables, les offres (plan) et les versions des applications
-- (android.json, version.json). Ce qui change dans le back-office est en ligne
-- au prochain passage du site, en moins d'une minute.
--
--   site_reglage           réglages du site (adresse de support, achat ouvert…) ;
--                          une clé absente prend sa valeur par défaut (code)
--   site_theme             thèmes de la page Aide
--   site_question          questions fréquentes de l'accueil, des offres et de l'aide
--   site_document          documents légaux : un brouillon au plus par document
--   site_document_version  versions publiées, jamais modifiées : l'historique
--
-- Les textes s'écrivent en « texte du site » (src/services/site/texteSite.js),
-- jamais en HTML. Le contenu repris ici est celui des pages du 31/12/2026,
-- converti puis vérifié : rendu par texteSite.js, il redonne le même HTML.
-- {support} devient l'adresse de support ; {tailles_max}, {prix_annuels} et
-- {prix_offres} suivent les offres. Les documents légaux gardent leurs prix
-- écrits : changer un prix du contrat passe par une nouvelle version publiée.
--
-- Réexécutable : CREATE TABLE IF NOT EXISTS, INSERT IGNORE sur des clés fixes.
-- Retour arrière : DROP TABLE site_document_version, site_document,
-- site_question, site_theme, site_reglage (dans cet ordre).

CREATE TABLE IF NOT EXISTS site_reglage (
  cle         VARCHAR(48) NOT NULL,
  valeur      TEXT        NOT NULL,
  updated_by  INT         NULL,
  updated_at  DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (cle),
  CONSTRAINT fk_site_reglage_auteur FOREIGN KEY (updated_by)
    REFERENCES users(alanyaID) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS site_theme (
  cle    VARCHAR(32) NOT NULL,
  titre  VARCHAR(80) NOT NULL,
  icone  VARCHAR(24) NOT NULL,
  ordre  SMALLINT    NOT NULL DEFAULT 0,
  PRIMARY KEY (cle)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Une question appartient à une page ; celles de l'aide ont un thème, les
-- autres n'en ont pas. L'ancre (facultative) permet d'y renvoyer (/aide#code).
CREATE TABLE IF NOT EXISTS site_question (
  id          INT          NOT NULL AUTO_INCREMENT,
  page        VARCHAR(16)  NOT NULL,
  theme       VARCHAR(32)  NULL,
  question    VARCHAR(255) NOT NULL,
  reponse     TEXT         NOT NULL,
  ancre       VARCHAR(48)  NULL,
  ordre       SMALLINT     NOT NULL DEFAULT 0,
  publiee     TINYINT      NOT NULL DEFAULT 1,
  updated_by  INT          NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_site_question_ancre (page, ancre),
  KEY idx_site_question_page (page, theme, ordre),
  CONSTRAINT ck_site_question_page  CHECK (page IN ('accueil', 'offres', 'aide')),
  CONSTRAINT ck_site_question_theme CHECK ((page = 'aide') = (theme IS NOT NULL)),
  CONSTRAINT fk_site_question_theme FOREIGN KEY (theme) REFERENCES site_theme(cle),
  CONSTRAINT fk_site_question_auteur FOREIGN KEY (updated_by)
    REFERENCES users(alanyaID) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Le brouillon porte titre, sous-titre, texte et ligne de contact
-- ({ titre, sousTitre, contenu, contact }) ; NULL quand il n'y en a pas.
CREATE TABLE IF NOT EXISTS site_document (
  cle            VARCHAR(32) NOT NULL,
  brouillon      JSON        NULL,
  brouillon_par  INT         NULL,
  brouillon_le   DATETIME    NULL,
  created_at     DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (cle),
  CONSTRAINT fk_site_document_auteur FOREIGN KEY (brouillon_par)
    REFERENCES users(alanyaID) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Le site montre la dernière version de chaque document. « Dernière mise à
-- jour » ({maj} dans le sous-titre) est sa date de publication.
CREATE TABLE IF NOT EXISTS site_document_version (
  id          INT          NOT NULL AUTO_INCREMENT,
  document    VARCHAR(32)  NOT NULL,
  numero      SMALLINT     NOT NULL,
  titre       VARCHAR(160) NOT NULL,
  sous_titre  VARCHAR(400) NOT NULL DEFAULT '',
  contenu     MEDIUMTEXT   NOT NULL,
  contact     VARCHAR(300) NOT NULL DEFAULT '',
  note        VARCHAR(300) NULL,
  publie_par  INT          NULL,
  publie_le   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_site_document_version (document, numero),
  CONSTRAINT ck_site_document_numero CHECK (numero >= 1),
  CONSTRAINT fk_site_document_version FOREIGN KEY (document) REFERENCES site_document(cle),
  CONSTRAINT fk_site_document_version_auteur FOREIGN KEY (publie_par)
    REFERENCES users(alanyaID) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── Contenu des pages du 31/12/2026 ─────────────────────────────────────

INSERT IGNORE INTO site_theme (cle, titre, icone, ordre) VALUES
  ('demarrer', 'Démarrer', 'download', 10),
  ('messages', 'Messages et appels', 'chat', 20),
  ('coffre', 'Coffre-fort et stockage C8x', 'vault', 30),
  ('offres', 'Offres et paiement', 'wallet', 40),
  ('compte', 'Compte et données', 'user', 50);

-- Identifiants fixes : un second passage ne duplique rien.
INSERT IGNORE INTO site_question (id, page, theme, question, reponse, ancre, ordre) VALUES
  (1, 'aide', 'demarrer', 'Comment installer AlanyaBox sur Android ?',
   'Sur la page [Télécharger pour Android](android), appuyez sur le bouton de téléchargement, ouvrez le fichier, puis autorisez l''installation si le téléphone le demande. Si l''application est déjà installée, elle est mise à jour sans perdre vos discussions.',
   NULL, 10),
  (2, 'aide', 'demarrer', 'AlanyaBox existe-t-il sur iPhone ?',
   'La version iOS est en préparation. Le coffre-fort est déjà disponible sur ordinateur.',
   NULL, 20),
  (3, 'aide', 'demarrer', 'Qu''est-ce que l''ID AlanyaBox ?',
   'Le numéro qui vous identifie auprès des autres, attribué à l''inscription. Vous vous connectez avec votre ID AlanyaBox et votre mot de passe.',
   NULL, 30),
  (4, 'aide', 'demarrer', 'Comment utiliser AlanyaBox sur ordinateur ?',
   'Installez le [coffre-fort pour Windows ou Linux](coffre). À l''ouverture, il affiche un code QR : sur votre téléphone, ouvrez *Compte et sécurité › Lier un nouvel appareil* et scannez-le.',
   NULL, 40),
  (5, 'aide', 'messages', 'Mes messages sont-ils chiffrés ?',
   'Oui. Les discussions, à deux comme en groupe, sont chiffrées de bout en bout : messages, vocaux, photos et fichiers ne se déchiffrent que sur les appareils des participants. Le chiffrement s''active de lui-même dès que tous ont une version à jour de l''application ; les messages envoyés avant restent tels quels.',
   NULL, 10),
  (6, 'aide', 'messages', 'Mes appels sont-ils chiffrés ?',
   'Les appels audio et vidéo sont chiffrés pendant tout leur trajet. Quand une connexion directe est impossible, ils passent par un relais qui ne peut pas les écouter. Ils ne relèvent pas du chiffrement de bout en bout des discussions.',
   NULL, 20),
  (7, 'aide', 'messages', 'Comment n''être appelé que par mes contacts ?',
   'Activez le filtre d''appels dans les réglages des appels. Il fait partie des fonctions comprises dans les offres.',
   NULL, 30),
  (8, 'aide', 'messages', 'Qu''est-ce qu''un trajet de confiance ?',
   'Vous partagez votre route en direct avec les personnes de votre liste Confiance, jusqu''à votre arrivée. En cas de problème, un SOS les prévient d''un seul geste. Votre position n''est collectée que pendant un trajet que vous avez démarré.',
   NULL, 40),
  (9, 'aide', 'coffre', 'Qui peut voir les fichiers de mon coffre ?',
   'Vous, et les personnes avec qui vous les partagez. Ils sont chiffrés sur votre téléphone avant l''envoi et stockés sous cette forme. AlanyaBox garde les clés, protégées par une clé maîtresse, pour que vous retrouviez votre coffre sur un nouveau téléphone : ce n''est pas du chiffrement de bout en bout. Nous n''ouvrons pas vos fichiers, sauf l''aperçu d''un fichier partagé qui nous est signalé.',
   NULL, 10),
  (10, 'aide', 'coffre', 'Qu''est-ce que le stockage C8x ?',
   'Le volume estimé de photos et de vidéos que vous pouvez confier à AlanyaBox. En format Compressé, la compression C8x divise leur taille par 8 en moyenne, et jusqu''à 17 selon les fichiers : un forfait de 25 Go correspond ainsi à environ 200 Go de photos et de vidéos.',
   NULL, 20),
  (11, 'aide', 'coffre', 'Mes photos perdent-elles en qualité ?',
   'En format Original, non : le fichier est gardé tel quel. HD et Compressé réduisent la taille en préservant une excellente qualité visuelle. Vous choisissez à chaque ajout, ou l''application retient votre choix.',
   NULL, 30),
  (12, 'aide', 'coffre', 'Quelle est la taille maximale d''un fichier ?',
   '{tailles_max}.',
   NULL, 40),
  (13, 'aide', 'offres', 'Combien coûte AlanyaBox ?',
   'Les 3 premiers mois sont offerts. Ensuite, l''abonnement annuel coûte {prix_annuels} selon l''espace : [comparer les offres](offres).',
   NULL, 10),
  (14, 'aide', 'offres', 'Comment payer ?',
   'Par Mobile Money, sur la page des offres : MTN MoMo, Orange Money, Wave, Moov Money, Airtel Money, M-Pesa, Free Money ou T-Money selon votre pays. Aucune carte bancaire.',
   NULL, 20),
  (15, 'aide', 'offres', 'Où saisir mon code d''activation ?',
   'Dans l''application, ouvrez *Profil* et touchez le bouton de la carte d''abonnement : « S''abonner » pendant l''essai, « Me réabonner » ou « Renouveler » ensuite. Touchez « J''ai un code », collez le code reçu après le paiement, puis touchez « Activer ». Le même panneau s''ouvre quand vous essayez d''envoyer un message sans abonnement.',
   'code', 30),
  (16, 'aide', 'offres', 'Que se passe-t-il à la fin de mon abonnement ?',
   'Un rappel arrive 7 jours avant l''échéance. Sans renouvellement, votre espace revient à 1 Go ; vous avez 30 jours pour renouveler ou faire de la place avant que les fichiers au-delà de 1 Go soient supprimés. Pour renouveler, il suffit d''un nouveau code.',
   NULL, 40),
  (17, 'aide', 'compte', 'Comment sauvegarder mes discussions ?',
   'Dans les réglages de sauvegarde, choisissez de garder la sauvegarde sur le téléphone ou dans votre Google Drive. Elle couvre l''historique des messages, pas les médias.',
   NULL, 10),
  (18, 'aide', 'compte', 'Comment exporter mes données ?',
   'Dans *Profil › Mon compte › Données et compte*, demandez l''export. Il reste disponible 7 jours.',
   NULL, 20),
  (19, 'aide', 'compte', 'Comment supprimer mon compte ?',
   'Dans l''application : *Profil › Mon compte › Données et compte › Supprimer le compte*. Sans accès à l''application, écrivez à {support} depuis l''adresse de votre compte, avec votre ID AlanyaBox. La suppression devient définitive 7 jours après la demande ; pendant ce délai, vous pouvez l''annuler. Ce qui est effacé, ce qui est gardé et pendant combien de temps : [politique de confidentialité](confidentialite#conservation).',
   'supprimer', 30),
  (20, 'accueil', NULL, 'Combien coûte AlanyaBox ?',
   'Les 3 premiers mois sont offerts, avec 1 Go de coffre-fort. Ensuite, l''abonnement annuel coûte {prix_offres}.',
   NULL, 10),
  (21, 'accueil', NULL, 'Que se passe-t-il après les 3 mois gratuits ?',
   'Vous recevez toujours vos messages et vos appels, et les fichiers de votre coffre-fort restent consultables. Pour envoyer des messages, appeler et ajouter des fichiers, il faut un abonnement. Vous pouvez le prendre pendant l''essai : il commencera à la fin de l''essai.',
   NULL, 20),
  (22, 'accueil', NULL, 'Qui peut lire mes messages ?',
   'Seuls les participants de la discussion. Les discussions, à deux comme en groupe, sont chiffrées de bout en bout : nos serveurs les transmettent sans pouvoir les lire. Les fichiers du coffre-fort sont chiffrés sur votre téléphone, mais AlanyaBox garde leurs clés pour que vous retrouviez votre coffre sur un nouveau téléphone : [voir le détail](confidentialite#coffre).',
   NULL, 30),
  (23, 'accueil', NULL, 'Faut-il une carte bancaire ?',
   'Non. Le paiement se fait par Mobile Money (MTN MoMo, Orange Money, Wave, Moov Money, Airtel Money…) dans 10 pays d''Afrique francophone.',
   NULL, 40),
  (24, 'accueil', NULL, 'AlanyaBox existe-t-il sur iPhone ?',
   'La version iOS est en préparation. Le coffre-fort est déjà disponible sur ordinateur, pour Windows et Linux.',
   NULL, 50),
  (25, 'offres', NULL, 'Comment payer ?',
   'Par Mobile Money, sur cette page : choisissez votre pays, saisissez votre numéro, puis validez le paiement sur votre téléphone. Le paiement est traité par CinetPay ; AlanyaBox ne voit jamais votre code secret. En Guinée et en RD Congo, le montant est converti en monnaie locale au taux du jour.',
   NULL, 10),
  (26, 'offres', NULL, 'Où saisir mon code d''activation ?',
   'Dans l''application, ouvrez *Profil*, touchez « S''abonner » sur la carte de votre essai, puis « J''ai un code ». Collez le code et touchez « Activer » : votre nouvel espace apparaît aussitôt dans le coffre-fort, et l''année d''abonnement commence à la fin de l''essai.',
   NULL, 20),
  (27, 'offres', NULL, 'Que se passe-t-il après l''essai gratuit ?',
   'Vous recevez toujours vos messages et vos appels, et les fichiers de votre coffre-fort restent consultables. Pour envoyer des messages, appeler et ajouter des fichiers, il faut une offre. Prise pendant l''essai, elle commence à la fin de l''essai.',
   NULL, 30),
  (28, 'offres', NULL, 'Que se passe-t-il à la fin de mon abonnement ?',
   'Nous vous prévenons 7 jours avant l''échéance. Sans renouvellement, votre espace revient à 1 Go : vos fichiers restent consultables, mais vous ne pouvez plus en ajouter. Vous avez alors 30 jours pour renouveler ou faire de la place ; ensuite, les fichiers au-delà de 1 Go sont supprimés, les plus récents d''abord, après un dernier rappel.',
   NULL, 40),
  (29, 'offres', NULL, 'Mes photos perdent-elles en qualité ?',
   'En format Original, non : le fichier est gardé tel quel. Les formats HD et Compressé réduisent la taille en préservant une excellente qualité visuelle.',
   NULL, 50),
  (30, 'offres', NULL, 'Puis-je être remboursé ?',
   'Une fois le code activé, l''offre est consommée : elle n''est pas remboursable, sauf panne avérée de notre fait qui empêche tout accès au service pendant plus de 72 heures. Voir les [conditions générales](conditions#remboursement).',
   NULL, 60);

INSERT IGNORE INTO site_document (cle) VALUES
  ('confidentialite'),
  ('conditions'),
  ('licences');

-- Version 1 : le texte en ligne le 31/12/2026 (date affichée : 31 décembre 2026).
INSERT IGNORE INTO site_document_version (document, numero, titre, sous_titre, contenu, contact, note, publie_le) VALUES
  ('confidentialite', 1, 'Politique de confidentialité',
   'Application AlanyaBox et site alanyabox.com
Dernière mise à jour : {maj}
Responsable : Alanya Technologie (Yaoundé, Cameroun)',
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

- **le numéro Mobile Money** à débiter, et le pays ;
- **votre adresse e-mail**, si vous la donnez, pour vous envoyer votre code d''activation ;
- **la transaction** : offre choisie, montant, devise, référence CinetPay, statut du paiement et code d''activation délivré.

*Nous ne voyons ni ne conservons jamais votre code secret Mobile Money.* Le site n''utilise ni cookie publicitaire ni outil de mesure d''audience. Comme tout site, son serveur note dans un journal technique l''adresse IP et la page demandée, pour sa sécurité.

## 9. Prestataires {#services}

- **OVHcloud** : serveurs, base de données et site.
- **Cloudflare (R2)** et **Backblaze (B2)** : fichiers envoyés dans les discussions (chiffrés de bout en bout quand la discussion l''est), photos de profil et stickers.
- **MEGA (S4)** et **Cloudflare (R2)** : fichiers du coffre-fort, chiffrés sur votre téléphone.
- **Postmark**, et **Bird** en secours : envoi des e-mails (récupération du compte, avis de service, code d''activation).
- **Firebase Cloud Messaging (Google)** : jetons d''appareil pour les notifications et les appels entrants. Dans une discussion chiffrée, c''est le téléphone qui déchiffre le texte affiché, pas ce service.
- **Cloudflare** : relais de secours des appels.
- **Sentry** : rapports d''erreur du serveur, expurgés des mots de passe, messages, e-mails et jetons.
- **CinetPay** et votre opérateur Mobile Money : numéro, montant et pays, pour exécuter le paiement.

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
   'Une question sur vos données ? Écrivez à {support}.',
   'Reprise des pages du site du 31/12/2026', '2026-12-31 12:00:00'),
  ('conditions', 1, 'Conditions générales d''utilisation et de vente',
   'CGU / CGV
Dernière mise à jour : {maj}
Éditeur : Alanya Technologie (Yaoundé, Cameroun)',
   'Les présentes conditions générales d''utilisation et de vente (« CGU/CGV ») régissent l''application **AlanyaBox** (Android, Windows et Linux), le site **alanyabox.com** et les offres payantes, édités par **Alanya Technologie**. En créant un compte ou en achetant une offre, vous les acceptez.

## 1. Le service {#service}

AlanyaBox réunit une messagerie chiffrée de bout en bout, à deux et en groupe, des appels audio et vidéo, des réunions vidéo, des trajets de confiance, un coffre-fort numérique et une sauvegarde facultative. Le coffre-fort permet de :

- stocker documents, photos, vidéos et musique, **chiffrés sur votre téléphone** avant l''envoi ;
- réduire au choix la taille des photos, des vidéos et de la musique avant l''envoi, sur le téléphone : formats Original, HD ou Compressé ;
- créer des albums, des dossiers et des playlists ;
- retrouver ses fichiers sur le téléphone et sur ordinateur (Windows, Linux), et libérer la mémoire du téléphone une fois les fichiers envoyés.

## 2. Votre compte {#compte}

Vous vous connectez avec votre ID AlanyaBox et votre mot de passe. Vous êtes responsable de ce mot de passe, de votre code de récupération, de vos codes d''activation et de l''usage de vos appareils. Un compte peut être supprimé depuis l''application ; la suppression est effective après 7 jours, délai pendant lequel vous pouvez l''annuler.

## 3. Essai gratuit et abonnement {#essai}

Pendant les 3 premiers mois, tout est ouvert : c''est l''offre **Découverte**, avec 1 Go de coffre-fort et des fichiers jusqu''à 300 Mo. Ensuite, vous recevez toujours vos messages et vos appels, et les fichiers du coffre-fort restent consultables et téléchargeables ; il faut un abonnement pour envoyer des messages, appeler et ajouter des fichiers au coffre-fort.

Un abonnement dure un an à compter de son activation. Il agrandit le coffre-fort et donne accès à toutes les fonctions : envoyer des messages et appeler, traduire, sauvegarder, trajets de confiance, vidéo HD, filtre d''appels et répondeur, sonneries par liste. Activé pendant l''essai, il commence à la fin de l''essai.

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

## 6. Paiement et code d''activation {#paiement}

Le paiement se fait en Mobile Money sur **alanyabox.com**, par l''intermédiaire de notre partenaire agréé **CinetPay** (MTN MoMo, Orange Money, Wave, Moov Money, Airtel Money, M-Pesa, Free Money, T-Money…), dans 10 pays d''Afrique francophone. Pour les pays hors zone FCFA (Guinée, RD Congo), le montant est converti en monnaie locale au taux du jour de la transaction.

Après le paiement, vous recevez un **code d''activation**, à saisir dans l''application (*Profil › S''abonner › J''ai un code*). Un code peut aussi vous être offert : il ouvre les mêmes droits. Pour renouveler, il faut un nouveau code ; un rappel vous est envoyé 7 jours avant l''échéance.

## 7. Activation, rétractation et remboursement {#remboursement}

Le code d''activation est délivré dès que l''opérateur Mobile Money confirme le paiement, et l''offre est active **dès sa saisie dans l''application**. S''agissant d''un service numérique fourni immédiatement avec votre accord exprès, aucun remboursement n''est dû une fois le code activé, sauf dysfonctionnement technique avéré imputable à AlanyaBox empêchant tout accès au service pendant plus de 72 heures consécutives.

## 8. Fin de l''abonnement {#fin}

Un rappel vous est envoyé 7 jours avant l''échéance. Sans renouvellement :

- l''espace du coffre-fort revient à 1 Go, et il faut de nouveau une offre pour envoyer des messages et appeler ;
- pendant **30 jours**, vos fichiers restent consultables et téléchargeables, mais vous ne pouvez plus en ajouter tant que le coffre dépasse 1 Go ; un dernier avertissement vous est envoyé 7 jours avant la fin de ce délai ;
- passé ce délai, les fichiers qui dépassent 1 Go sont définitivement supprimés : les envois inachevés, puis la corbeille, puis les fichiers les plus récents. Ce qui tient dans 1 Go est conservé. L''historique des trajets et les sonneries par liste sont effacés à la même date.

Un nouveau code activé avant la fin du délai annule la suppression. Un coffre gratuit qui dépasse 1 Go pour une autre raison, par exemple après le passage de l''offre gratuite de 10 Go à 1 Go, dispose de 60 jours pour libérer de la place ou prendre une offre, avec des rappels 30, 7 et 1 jour avant la suppression.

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
   'Une question sur ces conditions ? Écrivez à {support}.',
   'Reprise des pages du site du 31/12/2026', '2026-12-31 12:00:00'),
  ('licences', 1, 'Licences open source',
   'Application AlanyaBox
Dernière mise à jour : {maj}',
   'AlanyaBox s''appuie sur des bibliothèques libres (Flutter, Google Sign-In, API Google Drive, et d''autres). La liste complète et le texte de chaque licence sont affichés dans l''application, à **Paramètres › À propos et mentions légales › Licences open source**.

L''usage des API Google est aussi soumis aux [Conditions des API Google](https://developers.google.com/terms). Les polices du site, Newsreader et Inter, sont publiées sous licence SIL Open Font License.',
   'Questions : {support}.',
   'Reprise des pages du site du 31/12/2026', '2026-12-31 12:00:00');
