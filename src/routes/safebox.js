const express = require('express');
const rateLimit = require('express-rate-limit');
const auth = require('../middleware/auth');
const requireOutgoing = require('../middleware/requireOutgoing');
const c = require('../controllers/safeboxController');
const pin = require('../controllers/safeboxPinController');
const { safeboxLock: verrou } = require('../middleware/safeboxLock');

const router = express.Router();

/**
 * Coffre-fort — conception : docs/conception/coffre-fort.html.
 *
 * Les octets des fichiers ne passent jamais par ici : le téléphone envoie et
 * télécharge directement chez MEGA S4 avec les adresses signées que rendent
 * ces routes. Tout est réservé au propriétaire du coffre (le partage arrive
 * au lot 3).
 *
 * Lecture seule (lot 4, 31/12/2026) : Découverte finie ou abonnement échu,
 * même règle que l'envoi de messages. Le service refuse alors ce qui ajoute
 * du contenu (nouvel envoi, commentaire, « Garder ») en 403
 * `SUBSCRIPTION_REQUIRED`, `feature: "safebox_write"` ; consulter, télécharger,
 * ranger, supprimer et finir un envoi commencé restent permis. Partager dans
 * une discussion, c'est envoyer : `requireOutgoing`, comme les messages.
 *
 * Limites par compte, et non par IP (une classe ou un réseau mobile partagent
 * une adresse). Un album de 200 photos fait 200 réservations et autant de
 * fins d'envoi : la limite d'écriture le laisse passer en une minute.
 */
const parCompte = (req) => `u${req.user?.alanyaID ?? 'anonyme'}`;
const limite = (max) => rateLimit({
  windowMs: 60 * 1000,
  max,
  keyGenerator: parCompte,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de demandes au coffre-fort, patientez un instant', code: 'RATE_LIMITED' },
});
const lecture = limite(240);
const ecriture = limite(600);
// Code PIN : les essais ratés sont déjà comptés en base (attentes) ; ceci
// évite seulement qu'un script martèle les routes.
const essaisPin = limite(20);

/**
 * @swagger
 * /api/safebox:
 *   get:
 *     summary: Ouvre le coffre (création des six dossiers racines à la première visite) — espace, racines, limites
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: "{ readOnly, quota: { quotaBytes, usedBytes, pendingBytes, trashBytes, byRoot }, roots: [{ id, root }], limits } — `readOnly` : Découverte finie sans abonnement, le coffre n'accepte plus de nouveaux fichiers (lot 4)"
 *       503:
 *         description: SAFEBOX_UNAVAILABLE — MEGA S4 ou SAFEBOX_KEY non configurés
 */
router.get('/', auth, lecture, c.overview);

/**
 * @swagger
 * /api/safebox/folders/{id}:
 *   get:
 *     summary: Contenu d'un dossier — sous-dossiers, puis fichiers par pages de 100 (`?cursor=`)
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: "{ folder, breadcrumbs, folders, files: [{ …, key, previewUrl }], nextCursor }"
 *       404:
 *         description: SAFEBOX_NOT_FOUND
 *   patch:
 *     summary: Renommer (`name`) et/ou déplacer (`parentId`, même famille) un sous-dossier
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *   delete:
 *     summary: Mettre un sous-dossier à la corbeille, avec son contenu
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 * /api/safebox/albums/recent:
 *   get:
 *     summary: "Albums de l'accueil (?limit=, 3 par défaut, 12 au plus) — les derniers remplis, avec leur nombre de fichiers et 4 fichiers de couverture (photos et vidéos d'abord)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 * /api/safebox/folders:
 *   post:
 *     summary: "Créer un sous-dossier — { parentId, name }"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       201:
 *         description: Le dossier créé
 *       409:
 *         description: SAFEBOX_NAME_TAKEN, SAFEBOX_TOO_DEEP ou SAFEBOX_FOLDER_LIMIT
 * /api/safebox/folders/{id}/all:
 *   get:
 *     summary: "Les fichiers d'un dossier et de ses sous-dossiers, dans l'ordre (500 par page)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: "{ files, nextCursor }"
 *       404:
 *         description: SAFEBOX_NOT_FOUND
 * /api/safebox/folders/{id}/files:
 *   post:
 *     summary: "Ajouter des fichiers du coffre à un album, sans copie — { fileIds: [...] } (100 au plus)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: "Les exemplaires dans l'album ({ files }) ; un fichier déjà présent n'est pas ajouté deux fois"
 *       400:
 *         description: "SAFEBOX_INVALID_MOVE (dossier hors d'Albums, liste vide ou trop longue)"
 */
router.get('/albums/recent', auth, verrou, lecture, c.recentAlbums);
router.get('/folders/:id', auth, verrou, lecture, c.listFolder);
router.get('/folders/:id/all', auth, verrou, lecture, c.listFolderFiles);
router.post('/folders', auth, verrou, ecriture, c.createFolder);
router.patch('/folders/:id', auth, verrou, ecriture, c.updateFolder);
router.delete('/folders/:id', auth, verrou, ecriture, c.trashFolder);
router.post('/folders/:id/restore', auth, verrou, ecriture, c.restoreFolder);
router.post('/folders/:id/files', auth, verrou, ecriture, c.addToFolder);

/**
 * @swagger
 * /api/safebox/uploads:
 *   post:
 *     summary: Réserver l'espace d'un fichier et obtenir les adresses d'envoi de ses blocs
 *     description: >
 *       Corps : `{ folderId, name, mime, size, plainSize, originalSize?, compressed?, previewSize?, cipherFormat, meta? }`.
 *       `meta` (facultatif, migration 104) : `{ durationMs?, width?, height?, pages?, title?, artist? }`,
 *       relevé par le téléphone et affiché par la carte d'un fichier partagé ; un champ hors bornes est ignoré.
 *       `size` est la taille chiffrée, découpée en blocs de 8 Mio ; chaque adresse signée impose la taille de son bloc.
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       201:
 *         description: "{ fileId, blockSize, blockCount, size, blocks: [{ n, size, url }], preview, urlTtlSeconds }"
 *       403:
 *         description: "SUBSCRIPTION_REQUIRED, feature safebox_write — coffre en lecture seule ; la reprise d'un envoi déjà réservé (même clientRef) passe"
 *       409:
 *         description: SAFEBOX_QUOTA_EXCEEDED (usedBytes, quotaBytes, neededBytes joints)
 *       413:
 *         description: SAFEBOX_FILE_TOO_LARGE (maxBytes joint)
 * /api/safebox/uploads/{id}/blocks:
 *   get:
 *     summary: Blocs déjà reçus chez MEGA, pour reprendre un envoi
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *   post:
 *     summary: "Adresses d'envoi de blocs choisis — { blocks: [n…], preview? }, 64 au plus"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 * /api/safebox/uploads/{id}/complete:
 *   post:
 *     summary: "Terminer l'envoi — { key }, la clé du fichier en base64 (32 octets)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Le fichier, désormais visible dans son dossier
 *       409:
 *         description: SAFEBOX_UPLOAD_INCOMPLETE (missing, previewMissing joints)
 * /api/safebox/uploads/{id}:
 *   delete:
 *     summary: Abandonner un envoi et libérer l'espace réservé
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 */
router.post('/uploads', auth, ecriture, c.reserveUpload);
router.get('/uploads/:id/blocks', auth, ecriture, c.uploadStatus);
router.post('/uploads/:id/blocks', auth, ecriture, c.uploadUrls);
router.post('/uploads/:id/complete', auth, ecriture, c.completeUpload);
router.delete('/uploads/:id', auth, ecriture, c.cancelUpload);

/**
 * @swagger
 * /api/safebox/files/{id}:
 *   patch:
 *     summary: "Renommer (`name`, même famille) et/ou déplacer (`folderId` : le dossier de sa famille, Albums ou Partager)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *   delete:
 *     summary: "Mettre à la corbeille cet exemplaire ; avec `?everywhere=1`, tous les exemplaires du même contenu (Photos et albums)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 * /api/safebox/files/{id}/download:
 *   get:
 *     summary: "Clé du fichier et adresses de lecture de tous ses blocs (15 minutes) — budget personnel sur 24 h ; une copie gardée depuis un partage entre aussi dans le budget du fichier"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       429:
 *         description: "SAFEBOX_PERSONAL_EGRESS_LIMIT, ou SAFEBOX_FILE_EGRESS_LIMIT pour une copie gardée (limitBytes, retryAt)"
 */
router.patch('/files/:id', auth, verrou, ecriture, c.updateFile);
router.delete('/files/:id', auth, verrou, ecriture, c.trashFile);

/**
 * @swagger
 * /api/safebox/files/{id}/note:
 *   put:
 *     summary: "Texte du commentaire d'une photo (200 caractères au plus ; null ou vide : effacé). Privé. Coffre en lecture seule : écrire est refusé (403 SUBSCRIPTION_REQUIRED, feature safebox_write), effacer passe"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 * /api/safebox/files/{id}/note/audio:
 *   post:
 *     summary: "Réserver l'audio du commentaire (5 minutes au plus) : corps { size, plainSize, durationMs }, rend l'adresse d'envoi. 403 SUBSCRIPTION_REQUIRED (feature safebox_write) en lecture seule"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *   delete:
 *     summary: "Supprimer l'audio du commentaire (le texte reste)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 * /api/safebox/files/{id}/note/audio/complete:
 *   post:
 *     summary: "Terminer l'envoi de l'audio : corps { key }, vérifié chez MEGA"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 */
router.put('/files/:id/note', auth, verrou, ecriture, c.setNoteText);
router.post('/files/:id/note/audio', auth, verrou, ecriture, c.reserveNoteAudio);
router.post('/files/:id/note/audio/complete', auth, verrou, ecriture, c.completeNoteAudio);
router.delete('/files/:id/note/audio', auth, verrou, ecriture, c.deleteNoteAudio);
router.post('/files/:id/restore', auth, verrou, ecriture, c.restoreFile);
router.get('/files/:id/download', auth, verrou, lecture, c.downloadFile);

/**
 * @swagger
 * /api/safebox/largest:
 *   get:
 *     summary: "Les plus gros fichiers du coffre (?limit=50, 200 au plus) et le poids de la corbeille — écran « Libérer de l'espace »"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: "{ trashBytes, files: [{ …, folderName }] }"
 */
router.get('/largest', auth, verrou, lecture, c.largestFiles);

/**
 * @swagger
 * /api/safebox/usage:
 *   get:
 *     summary: "« Ma consommation » : téléchargements du mois (?period=AAAA-MM, le mois en cours sinon) face à la limite, détail, jours, envois vers le coffre et partages lus par d'autres (migration 123)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: "{ period, current, factor, limitBytes, usedBytes, resetsAt, ownBytes, receivedBytes, keptBytes, uploadBytes, readByOthersBytes, days: [{ day, ownBytes, receivedBytes, keptBytes }] }"
 *       503:
 *         description: "SAFEBOX_UNAVAILABLE : migration 123 absente"
 */
router.get('/usage', auth, verrou, lecture, c.usage);

/**
 * @swagger
 * /api/safebox/plans:
 *   get:
 *     summary: "« Mon abonnement » : mon offre (espace, taille d'un fichier, téléchargements du mois, fin), l'offre gratuite et les offres en vente (non cliquables)"
 *     description: >
 *       Pas derrière le code PIN : rien du contenu du coffre. `current.endsAt` sert au rappel
 *       7 jours avant la fin, calculé par l'application. `plans[].maxFileBytes` vient de
 *       `plan.safebox_max_file_bytes` (migration 129), sinon de la taille de Plus des réglages.
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: "{ current: { plan, name, free, team, quotaBytes, maxFileBytes, monthlyBytes, endsAt, autoRenew }, free: { quotaBytes, maxFileBytes }, plans: [{ code, name, safeboxBytes, maxFileBytes, price, currency, durationMonths, recommended }] }"
 */
router.get('/plans', auth, lecture, c.plans);

/**
 * @swagger
 * /api/safebox/shares:
 *   post:
 *     summary: "Partager dans une discussion dont je suis membre — { conversationId, fileId | fileIds + title | folderId + subfolders?, noSave? }"
 *     description: >
 *       Un fichier fait un partage simple ; plusieurs fichiers (500 au plus) ou un album font un lot, une
 *       seule carte. `subfolders: true` (migration 133) : l'album part avec ses sous-dossiers, qui arrivent
 *       tels quels (`folderCount`) ; avec `fileIds`, seulement ces fichiers-là. `again: shareId` avec `fileIds` :
 *       renvoyer ailleurs un de mes envois, avec ses sous-dossiers. `noSave: true` : sans enregistrement (migration 128), choisi ici et jamais modifié.
 *       Rend `{ shareId, kind, name, family, plainBytes, count, families, meta, cover, noSave }` ;
 *       `cover` : mes fichiers des quatre premiers éléments. Le message de type 11 ne porte ensuite que
 *       `{ v: 1, share: shareId }` et les mini-images ; le serveur en réécrit le contenu
 *       (utils/safeboxShareMessage.js).
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       400:
 *         description: SAFEBOX_SHARE_TOO_MANY (max joint), SAFEBOX_SHARE_INVALID
 *       403:
 *         description: "SUBSCRIPTION_REQUIRED, feature outgoing — partager, c'est envoyer : même verrou que les messages (le partage serait visible dans Reçus même sans message)"
 * /api/safebox/shares/received:
 *   get:
 *     summary: "Onglet Reçus — ce qu'on m'a envoyé par le coffre, du plus récent au plus ancien (?cursor=, ?pending=1 : pas encore entièrement gardés)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 * /api/safebox/shares/{id}:
 *   get:
 *     summary: "La carte du message : disponible ou retiré, expéditeur, aperçu, clé ; mosaïque d'un lot ; suivi pour l'expéditeur"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       404:
 *         description: SAFEBOX_NOT_FOUND — partage inconnu, ou plus membre de la discussion
 * /api/safebox/shares/{id}/items:
 *   get:
 *     summary: "Les éléments d'un lot avec aperçu et clé, par pages de 100 (?cursor=), `path` : ses sous-dossiers ; un partage simple rend son fichier (élément 0)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 * /api/safebox/shares/{id}/download:
 *   get:
 *     summary: "Clé et adresses de tous les blocs (15 minutes), de l'élément ?item= pour un lot — budget de sortie sur 24 h par fichier, par expéditeur et par compte ; l'expéditeur n'use jamais son budget d'expéditeur"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       400:
 *         description: SAFEBOX_SHARE_ITEM_REQUIRED — un lot se télécharge élément par élément
 *       410:
 *         description: SAFEBOX_SHARE_REVOKED — l'expéditeur a supprimé le fichier ou retiré le partage
 *       429:
 *         description: "SAFEBOX_FILE_EGRESS_LIMIT, SAFEBOX_SENDER_EGRESS_LIMIT ou SAFEBOX_PERSONAL_EGRESS_LIMIT (limitBytes, retryAt, senderPlus)"
 * /api/safebox/shares/{id}/save:
 *   post:
 *     summary: "Garder dans mon coffre — { itemId? | itemIds?, folderId?, into?: 'recus' } ; un lot devient un dossier de Reçus avec ses sous-dossiers (un album dans Albums sans `into`) ; aucune copie chez MEGA, compté dans mon espace"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       403:
 *         description: "SAFEBOX_SHARE_NO_SAVE — l'expéditeur a envoyé ce partage sans enregistrement ; SUBSCRIPTION_REQUIRED, feature safebox_write — mon coffre est en lecture seule"
 * /api/safebox/shares/{id}/recipients:
 *   get:
 *     summary: "Le suivi, pour l'expéditeur : chaque membre (gardé, téléchargé, pas encore)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 * /api/safebox/shares/{id}/revoke:
 *   post:
 *     summary: "Retirer le partage (expéditeur) : la carte dit « retiré par l'expéditeur », le fichier reste dans son coffre"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 */
router.post('/shares', auth, verrou, ecriture, requireOutgoing, c.createShare);
// Avant /shares/:id, que « received » ne prenne pas la place d'un numéro.
router.get('/shares/received', auth, verrou, lecture, c.receivedShares);
router.get('/shares/:id', auth, lecture, c.shareInfo);
router.get('/shares/:id/items', auth, lecture, c.shareItems);
router.get('/shares/:id/download', auth, lecture, c.shareDownload);
router.post('/shares/:id/save', auth, ecriture, c.saveShare);
router.get('/shares/:id/recipients', auth, verrou, lecture, c.shareRecipients);
router.post('/shares/:id/revoke', auth, verrou, ecriture, c.revokeShare);

/**
 * @swagger
 * /api/safebox/backup/check:
 *   post:
 *     summary: "Sauvegarde automatique — { fps: [empreintes de l'original, 500 au plus], link? } → saved | elsewhere | uploading | skip | new"
 *     description: >
 *       Avec `link: true`, un contenu déjà ailleurs dans le coffre (un album, Partager) est ajouté sans copie
 *       au dossier de son type. L'empreinte est liée au compte par le serveur.
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 * /api/safebox/backup/skip:
 *   post:
 *     summary: "« Ne plus sauvegarder » ces originaux — { fps }"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 */
router.post('/backup/check', auth, ecriture, c.backupCheck);
router.post('/backup/skip', auth, ecriture, c.backupSkip);

/**
 * @swagger
 * /api/safebox/trash:
 *   get:
 *     summary: Contenu de la corbeille, avec la date à laquelle chaque élément partira
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *   delete:
 *     summary: Vider la corbeille — supprimé tout de suite chez MEGA
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 */
router.get('/trash', auth, verrou, lecture, c.listTrash);
router.delete('/trash', auth, verrou, ecriture, c.emptyTrash);
router.delete('/trash/files/:id', auth, verrou, ecriture, c.deleteTrashedFile);
router.delete('/trash/folders/:id', auth, verrou, ecriture, c.deleteTrashedFolder);

/**
 * @swagger
 * /api/safebox/pin:
 *   get:
 *     summary: "Code PIN du coffre (migration 124) : { enabled, email (masqué), hasEmail, lockedUntil, emailOnly, attemptsLeft }"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *   post:
 *     summary: "Activer : { pin } (6 chiffres) ; 409 SAFEBOX_PIN_EMAIL_REQUIRED sans e-mail ; rend { unlockToken, expiresAt }"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *   put:
 *     summary: "Changer : { oldPin, newPin } (coffre déverrouillé) ; les autres appareils se reverrouillent"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *   delete:
 *     summary: "Retirer : { pin } (coffre déverrouillé)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 * /api/safebox/pin/unlock:
 *   post:
 *     summary: "Déverrouiller cet appareil : { pin } → { unlockToken, expiresAt } (5 min, à envoyer dans X-Safebox-Unlock) ; 403 SAFEBOX_PIN_WRONG, 423 SAFEBOX_PIN_BLOCKED"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 * /api/safebox/pin/renew:
 *   post:
 *     summary: "Prolonger le déverrouillage tant que le coffre est ouvert (X-Safebox-Unlock valable)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 * /api/safebox/pin/forgot:
 *   post:
 *     summary: "PIN oublié : un code à 6 chiffres par e-mail (10 min, 3 envois par heure)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 * /api/safebox/pin/reset:
 *   post:
 *     summary: "{ code, newPin } : nouveau PIN avec le code reçu par e-mail ; débloque le coffre"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 */
router.get('/pin', auth, lecture, pin.status);
router.post('/pin', auth, essaisPin, pin.enable);
router.put('/pin', auth, verrou, essaisPin, pin.change);
router.delete('/pin', auth, verrou, essaisPin, pin.disable);
router.post('/pin/unlock', auth, essaisPin, pin.unlock);
router.post('/pin/renew', auth, verrou, lecture, pin.renew);
router.post('/pin/forgot', auth, essaisPin, pin.forgot);
router.post('/pin/reset', auth, essaisPin, pin.reset);

/**
 * @swagger
 * /api/safebox/pin/help:
 *   post:
 *     summary: "« Je n'ai plus accès à mon e-mail » : demande d'aide à l'administrateur ({ message } facultatif). Retrait possible 24 h plus tard ; tous les appareils de l'inscrit sont prévenus (migration 125)"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 *   delete:
 *     summary: "« Ce n'est pas moi » : annuler la demande d'aide en cours"
 *     tags: [Safebox]
 *     security:
 *       - bearerAuth: []
 */
router.post('/pin/help', auth, essaisPin, pin.requestHelp);
router.delete('/pin/help', auth, essaisPin, pin.cancelHelp);

module.exports = router;
