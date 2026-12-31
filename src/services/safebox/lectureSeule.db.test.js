/**
 * Coffre en lecture seule (lot 4, 31/12/2026) contre une VRAIE base —
 * `npm run test:safebox:lecture:db`.
 *
 * ⚠ Le .env de ce dépôt vise la base de production. Ce test refuse de tourner
 * ailleurs que sur une base locale dont le nom finit par `_test`. Il exige le
 * schéma de la prod (coffre jusqu'à la migration 134, offres, périodes,
 * `billing_settings`). Il règle la fin de la grâce de `billing_settings` le
 * temps du test, puis remet la ligne comme il l'a trouvée.
 *
 *   DB_HOST=127.0.0.1 DB_PORT=3399 DB_USER=root DB_PASSWORD= DB_NAME=lot4_test \
 *     npm run test:safebox:lecture:db
 *
 * Le service garde son `canAdd` par défaut : le vrai verrou de l'émission
 * (outgoingGate, réglages et faits lus en base, horloge réelle). MEGA S4 est
 * remplacé par un faux stockage en mémoire. Ce qu'il prouve :
 *  1. Pendant la grâce, un compte de plus de trois mois sans abonnement ajoute.
 *  2. Grâce finie, ce compte est en lecture seule : nouvel envoi, commentaire,
 *     audio, « Garder » refusés (403 SUBSCRIPTION_REQUIRED, safebox_write) sans
 *     rien écrire, et partager (route des messages) refusé ; l'envoi réservé
 *     pendant la grâce reprend et se termine ; lister, télécharger, renommer,
 *     ranger, corbeille, restaurer, vider, effacer un commentaire : permis.
 *  3. Grâce finie : Découverte en cours (inscrit depuis moins de trois mois),
 *     abonné, équipe et compte officiel ajoutent.
 *  4. Un abonnement pris ensuite rouvre le coffre dès que le cache du verrou
 *     est vidé (ce que fait `notifyEntitlementsChanged` à chaque achat).
 */

const hote = process.env.DB_HOST || '';
const base = process.env.DB_NAME || '';
if (!/^(127\.0\.0\.1|localhost)$/.test(hote) || !/_test$/.test(base)) {
  console.error(
    `✗ lectureSeule.db.test : refusé sur ${hote || '?'}/${base || '?'}. `
    + 'Lancer avec DB_HOST=127.0.0.1 et DB_NAME=<base>_test (une base jetable, jamais la production).',
  );
  process.exit(1);
}

// Posé AVANT tout chargement : le .env n'écrase jamais une variable existante.
process.env.BILLING_TEST_USERS = '';

const assert = require('assert');
const crypto = require('crypto');

const pool = require('../../config/db');
const { createSafeboxService } = require('./service');
const { normalize } = require('./settings');
const { SafeboxError } = require('./errors');
const { Mio } = require('../../constants/safebox');
const { ACCOUNT_TYPE } = require('../../constants/accountTypes');
const { invalidateBillingSettings } = require('../billing/settings');
const { clearOutgoingCache, invalidateOutgoing } = require('../billing/outgoingGate');
const requireOutgoing = require('../../middleware/requireOutgoing');
const { generateUniquePhone } = require('../alanyaPhoneService');

const JOUR = 24 * 3600 * 1000;
const env = { SAFEBOX_KEY: crypto.randomBytes(32).toString('base64') };

/** MEGA S4 en mémoire : ce que le service signe, liste et efface. */
function fauxStockage() {
  const objets = new Map();
  return {
    objets,
    uploadUrl: async (key, size) => `https://s4.test/put/${key}?size=${size}`,
    downloadUrl: async (key) => `https://s4.test/get/${key}`,
    list: async (prefix) => [...objets].filter(([k]) => k.startsWith(prefix)).map(([key, size]) => ({ key, size })),
    listPage: async (prefix) => ({
      objects: [...objets].filter(([k]) => k.startsWith(prefix)).map(([key, size]) => ({ key, size, lastModified: new Date() })),
      next: undefined,
    }),
    removeKeys: async (keys) => { for (const k of keys) objets.delete(k); },
    removePrefix: async (prefix) => {
      let n = 0;
      for (const k of [...objets.keys()]) if (k.startsWith(prefix)) { objets.delete(k); n += 1; }
      return n;
    },
  };
}

const stockage = fauxStockage();
const reglages = normalize({ base_quota_bytes: 50 * Mio });
const svc = createSafeboxService({
  db: pool,
  getStorage: () => stockage,
  env,
  getSettings: async () => reglages,
  trashDays: async () => 30,
  // Pas de calcul d'offre ici : l'espace de base (plusSpace.test.js a le sien).
  spaceFor: async (id, r) => ({ quotaBytes: r.baseQuotaBytes, maxFileBytes: r.maxFileBytes, plus: false }),
  // canAdd : celui par défaut, le verrou de l'émission.
});

let ok = 0;
const etapes = [];
const etape = (nom, fn) => etapes.push([nom, fn]);

/** Le refus de la lecture seule : 403, SUBSCRIPTION_REQUIRED, le coffre pour motif. */
async function refuseLecture(promesse) {
  try {
    await promesse;
  } catch (e) {
    assert.ok(e instanceof SafeboxError, `SafeboxError attendue, reçu ${e.stack}`);
    assert.strictEqual(e.code, 'SUBSCRIPTION_REQUIRED');
    assert.strictEqual(e.status, 403);
    assert.strictEqual(e.extra && e.extra.feature, 'safebox_write');
    return;
  }
  throw new Error('SUBSCRIPTION_REQUIRED attendu, rien levé');
}

/** Fin de la grâce du régime essai (payant allumé, essai de 90 jours). */
async function finDeGrace(date) {
  await pool.execute(
    'UPDATE billing_settings SET paid_enabled = 1, model = 2, trial_days = 90, grace_until = ? WHERE id = 1',
    [date],
  );
  invalidateBillingSettings();
  clearOutgoingCache();
}

const comptes = [];
const discussions = [];
let idPays;
let planId;

async function compte(nom, { jours, typeCompte = 0, accountType = 0 }) {
  const numero = await generateUniquePhone(8);
  const [r] = await pool.execute(
    `INSERT INTO users (nom, pseudo, alanyaPhone, password, idPays, type_compte, account_type, created_at)
     VALUES (?, ?, ?, 'test-sans-connexion', ?, ?, ?, ?)`,
    [nom, `coffre${numero}`, numero, idPays, typeCompte, accountType, new Date(Date.now() - jours * JOUR)],
  );
  comptes.push(r.insertId);
  return r.insertId;
}

const periode = (qui) => pool.execute(
  `INSERT INTO subscription_period (alanyaID, plan_id, starts_at, ends_at, source, reason)
   VALUES (?, ?, ?, ?, 2, 'test lecture seule')`,
  [qui, planId, new Date(Date.now() - 10 * JOUR), new Date(Date.now() + 355 * JOUR)],
);

const racinesDe = async (qui) => Object.fromEntries((await svc.overview(qui)).roots.map((r) => [r.root, r.id]));

/** Ce que ferait le téléphone : déposer chaque bloc à sa taille exacte. */
function deposer(reserve) {
  const prefix = reserve.blocks[0].url.replace('https://s4.test/put/', '').replace(/\d{5}\?size=\d+$/, '');
  for (let n = 1; n <= reserve.blockCount; n += 1) {
    const taille = n < reserve.blockCount ? reserve.blockSize : reserve.size - (reserve.blockCount - 1) * reserve.blockSize;
    stockage.objets.set(`${prefix}${String(n).padStart(5, '0')}`, taille);
  }
}

const cle = crypto.randomBytes(32).toString('base64');
const fichier = (folderId, name, taille, extra = {}) => ({
  folderId, name, size: taille, plainSize: taille, cipherFormat: 'E2C1', ...extra,
});
async function envoyer(qui, folderId, name, taille = 10) {
  const r = await svc.reserveUpload(qui, fichier(folderId, name, taille));
  deposer(r);
  return svc.completeUpload(qui, r.fileId, { key: cle });
}

/** La réponse de `requireOutgoing` (la route de partage) pour ce compte : 403 ou suivant. */
async function routePartage(qui) {
  const res = { code: null, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  let suivant = false;
  await requireOutgoing({ user: { alanyaID: qui } }, res, () => { suivant = true; });
  return suivant ? 'suivant' : `${res.code} ${res.body.code} ${res.body.feature}`;
}

let A; // inscrit il y a 200 jours, sans abonnement
let B; // inscrit il y a 10 jours : Découverte en cours
let racinesA;
let photoA;
let enAttente;
let partage;

etape('pendant la grâce : un compte de plus de trois mois sans abonnement ajoute', async () => {
  await finDeGrace(new Date(Date.now() + 30 * JOUR));
  A = await compte('lecture-a', { jours: 200 });
  assert.strictEqual((await svc.overview(A)).readOnly, false);
  racinesA = await racinesDe(A);
  photoA = await envoyer(A, racinesA.photos, 'Mariage.jpg');
  await svc.setNoteText(A, photoA.id, { text: 'Le mariage de Paul' });
  // Réservé pendant la grâce, pas encore fini (réseau coupé) : il finira après.
  enAttente = await svc.reserveUpload(A, fichier(racinesA.documents, 'Contrat.pdf', 20, { clientRef: 'envoi-1' }));
  assert.strictEqual(await routePartage(A), 'suivant');
});

etape('grâce finie, sans abonnement : lecture seule, nouvel envoi refusé sans rien écrire', async () => {
  await finDeGrace(new Date(Date.now() - JOUR));
  assert.strictEqual((await svc.overview(A)).readOnly, true);
  const compter = async () => Number((await pool.query('SELECT COUNT(*) AS n FROM safebox_blob WHERE alanyaID = ?', [A]))[0][0].n);
  const avant = await compter();
  await refuseLecture(svc.reserveUpload(A, fichier(racinesA.photos, 'Nouvelle.jpg', 10, { clientRef: 'envoi-2' })));
  await refuseLecture(svc.reserveUpload(A, fichier(racinesA.photos, 'Nouvelle.jpg', 10)));
  assert.strictEqual(await compter(), avant);
  // Partager, c'est envoyer : la route refuse comme pour un message.
  assert.strictEqual(await routePartage(A), '403 SUBSCRIPTION_REQUIRED outgoing');
});

etape('grâce finie : l\'envoi réservé pendant la grâce reprend et se termine', async () => {
  const reprise = await svc.reserveUpload(A, fichier(racinesA.documents, 'Contrat.pdf', 20, { clientRef: 'envoi-1' }));
  assert.strictEqual(reprise.resumed, true);
  assert.strictEqual(reprise.fileId, enAttente.fileId);
  assert.deepStrictEqual((await svc.uploadStatus(A, enAttente.fileId)).missing, [1]);
  assert.strictEqual((await svc.uploadUrls(A, enAttente.fileId, { blocks: [1] })).blocks.length, 1);
  deposer(enAttente);
  const fini = await svc.completeUpload(A, enAttente.fileId, { key: cle });
  assert.strictEqual(fini.name, 'Contrat.pdf');
  // Rejoué (réponse perdue) : signalé terminé, sans nouvelle réservation.
  const rejoue = await svc.reserveUpload(A, fichier(racinesA.documents, 'Contrat.pdf', 20, { clientRef: 'envoi-1' }));
  assert.deepStrictEqual(rejoue, { fileId: enAttente.fileId, completed: true });
});

etape('grâce finie : commentaire et audio refusés, effacer le commentaire passe', async () => {
  await refuseLecture(svc.setNoteText(A, photoA.id, { text: 'Autre texte' }));
  await refuseLecture(svc.reserveNoteAudio(A, photoA.id, { size: 2000, plainSize: 1000, durationMs: 3000 }));
  const [[note]] = await pool.query('SELECT text FROM safebox_note WHERE file_id = ?', [photoA.id]);
  assert.strictEqual(note.text, 'Le mariage de Paul', 'le refus n\'a rien écrit');
  await svc.setNoteText(A, photoA.id, { text: '' });
  const [restes] = await pool.query('SELECT 1 FROM safebox_note WHERE file_id = ?', [photoA.id]);
  assert.strictEqual(restes.length, 0);
});

etape('grâce finie : consulter, télécharger, ranger, corbeille, restaurer, vider restent permis', async () => {
  assert.ok((await svc.listFolder(A, racinesA.photos)).files.some((f) => f.id === photoA.id));
  assert.strictEqual((await svc.downloadFile(A, photoA.id)).blocks.length, 1);
  await svc.updateFile(A, photoA.id, { name: 'Mariage 2026.jpg' });
  const album = await svc.createFolder(A, { parentId: racinesA.albums, name: 'Famille' });
  await svc.addToFolder(A, album.id, { fileIds: [photoA.id] });
  await svc.trashFile(A, photoA.id);
  await svc.restoreFile(A, photoA.id);
  const avant = (await svc.usageOf(A)).usedBytes;
  await svc.trashFile(A, enAttente.fileId);
  await svc.emptyTrash(A);
  assert.ok((await svc.usageOf(A)).usedBytes < avant, 'vider la corbeille libère de la place');
});

etape('grâce finie : « Garder » un partage reçu est refusé, le télécharger passe', async () => {
  B = await compte('lecture-b', { jours: 10 });
  const [c] = await pool.query('INSERT INTO conversation () VALUES ()');
  discussions.push(c.insertId);
  await pool.query('INSERT INTO conv_participants (conversID, alanyaID) VALUES (?, ?), (?, ?)', [c.insertId, A, c.insertId, B]);
  const fichierB = await envoyer(B, (await racinesDe(B)).documents, 'Facture.pdf', 30);
  assert.strictEqual(await routePartage(B), 'suivant');
  partage = await svc.createShare(B, { fileId: fichierB.id, conversationId: c.insertId });
  await refuseLecture(svc.saveShare(A, partage.shareId));
  await refuseLecture(svc.saveShare(A, partage.shareId, { into: 'recus' }));
  const [gardes] = await pool.query('SELECT 1 FROM safebox_file WHERE alanyaID = ? AND name = ?', [A, 'Facture.pdf']);
  assert.strictEqual(gardes.length, 0);
  assert.strictEqual((await svc.shareDownload(A, partage.shareId)).blocks.length, 1);
});

etape('grâce finie : Découverte en cours, abonné, équipe et compte officiel ajoutent', async () => {
  const C = await compte('lecture-c', { jours: 200 });
  await periode(C);
  const D = await compte('lecture-d', { jours: 200, typeCompte: 1 });
  const O = await compte('lecture-o', { jours: 200, accountType: ACCOUNT_TYPE.OFFICIEL });
  for (const qui of [B, C, D, O]) {
    assert.strictEqual((await svc.overview(qui)).readOnly, false, `compte ${qui}`);
    await envoyer(qui, (await racinesDe(qui)).photos, 'Photo.jpg');
    assert.strictEqual(await routePartage(qui), 'suivant');
  }
});

etape('abonnement pris ensuite : le coffre rouvre dès que le cache du verrou est vidé', async () => {
  await periode(A);
  invalidateOutgoing(A); // ce que fait notifyEntitlementsChanged à chaque achat
  assert.strictEqual((await svc.overview(A)).readOnly, false);
  await envoyer(A, racinesA.photos, 'Après achat.jpg');
  await svc.saveShare(A, partage.shareId);
});

(async () => {
  const [[ligne]] = await pool.query('SELECT paid_enabled, model, trial_days, grace_until FROM billing_settings WHERE id = 1');
  if (!ligne) throw new Error('billing_settings vide : migration 080 et suivantes nécessaires');
  [[{ idPays }]] = await pool.query('SELECT idPays FROM pays ORDER BY idPays LIMIT 1');
  [[{ id: planId }]] = await pool.query('SELECT id FROM plan WHERE is_active = 1 ORDER BY id LIMIT 1');
  try {
    for (const [nom, fn] of etapes) {
      try {
        await fn();
        ok += 1;
        console.log(`  ✓ ${nom}`);
      } catch (e) {
        console.error(`✗ ${nom}\n  ${e.stack || e.message}`);
        process.exitCode = 1;
        break;
      }
    }
  } finally {
    // La ligne de réglage comme elle était, puis le ménage.
    await pool.execute(
      'UPDATE billing_settings SET paid_enabled = ?, model = ?, trial_days = ?, grace_until = ? WHERE id = 1',
      [ligne.paid_enabled, ligne.model, ligne.trial_days, ligne.grace_until],
    );
    if (comptes.length) {
      const marques = comptes.map(() => '?').join(',');
      const [blobs] = await pool.query(`SELECT id FROM safebox_blob WHERE alanyaID IN (${marques})`, comptes);
      if (discussions.length) await pool.query('DELETE FROM conversation WHERE conversID IN (?)', [discussions]);
      await pool.query(`DELETE FROM users WHERE alanyaID IN (${marques})`, comptes);
      if (blobs.length) await pool.query('DELETE FROM safebox_blob WHERE id IN (?)', [blobs.map((b) => b.id)]);
    }
    await pool.end();
  }
  if (!process.exitCode) console.log(`✓ coffre en lecture seule, contre la base : ${ok}/${etapes.length} étapes`);
})().catch(async (e) => {
  console.error(e);
  process.exitCode = 1;
  await pool.end().catch(() => {});
});
