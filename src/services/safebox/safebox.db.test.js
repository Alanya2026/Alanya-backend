/**
 * Le coffre-fort contre une VRAIE base, MEGA S4 remplacé par un faux stockage
 * en mémoire — `npm run test:safebox:db`.
 *
 * ⚠ Le .env de ce dépôt vise la base de production. Ce test refuse de tourner
 * ailleurs que sur une base jetable : DB_HOST local, DB_NAME finissant par
 * `_test`. Il lui faut les tables `users` et `scheduler_leases`, puis la
 * migration 101. Base jetable (MySQL 8, dossier temporaire D) :
 *
 *   mysqld --no-defaults --initialize-insecure --datadir=D/data
 *   cd D && mysqld --no-defaults --datadir=D/data --socket=m.sock \
 *     --port=33071 --bind-address=127.0.0.1 --mysqlx=OFF &
 *   mysql --no-defaults -h127.0.0.1 -P33071 -uroot -e "
 *     ALTER USER 'root'@'localhost' IDENTIFIED BY 'jetable';
 *     CREATE USER 'root'@'127.0.0.1' IDENTIFIED BY 'jetable';
 *     GRANT ALL ON *.* TO 'root'@'127.0.0.1';
 *     CREATE DATABASE talky_test; USE talky_test;
 *     CREATE TABLE users (alanyaID INT AUTO_INCREMENT PRIMARY KEY, nom VARCHAR(50),
 *       pseudo VARCHAR(80) NOT NULL DEFAULT 'alanyaUser', avatar_url VARCHAR(255) NOT NULL DEFAULT 'NON DEFINI');
 *     CREATE TABLE scheduler_leases (name VARCHAR(64) PRIMARY KEY);
 *     CREATE TABLE conversation (conversID BIGINT AUTO_INCREMENT PRIMARY KEY);
 *     CREATE TABLE conv_participants (conversID BIGINT, alanyaID INT, PRIMARY KEY (conversID, alanyaID));"
 *   for m in 101_safebox 102_safebox_partage 104_safebox_apercu_destinataires 106_safebox_perdus 107_safebox_commentaires 108_safebox_six_dossiers 109_safebox_partage_lots 111_safebox_sauvegarde_auto 118_safebox_budget_sortie 119_safebox_budget_personnel 121_safebox_fournisseurs 122_safebox_reservation_unique 123_safebox_quota_mensuel 124_safebox_pin 125_safebox_pin_aide 128_safebox_partage_sans_enregistrement 130_safebox_musique 131_grille_offres 132_safebox_musique_offerte 133_safebox_recus 134_safebox_ordre; do
 *     mysql --no-defaults -h127.0.0.1 -P33071 -uroot -pjetable talky_test < migrations/$m.sql; done
 *   DB_HOST=127.0.0.1 DB_PORT=33071 DB_USER=root DB_PASSWORD=jetable \
 *     DB_NAME=talky_test npm run test:safebox:db
 *
 * (Le socket relatif évite la limite de 107 caractères d'un chemin de socket.)
 */

const assert = require('assert');
const crypto = require('crypto');

const hote = process.env.DB_HOST || '';
const base = process.env.DB_NAME || '';
if (!/^(127\.0\.0\.1|localhost)$/.test(hote) || !/_test$/.test(base)) {
  console.error(
    `✗ safebox.db.test : refusé sur ${hote || '?'}/${base || '?'}. `
    + 'Lancer avec DB_HOST=127.0.0.1 et DB_NAME=<base>_test (une base jetable, jamais la production).',
  );
  process.exit(1);
}

const pool = require('../../config/db');
const { createSafeboxService } = require('./service');
const { normalize } = require('./settings');
const { runSafeboxPurge, collectOrphans, reconcile, reconcileFull } = require('./purge');
const { encryptPreview } = require('./cipher');
const { createRouter } = require('./storage');
const { resolveSafeboxShareFields } = require('../../utils/safeboxShareMessage');
const { SafeboxError } = require('./errors');
const { Mio, BLOCK_BYTES } = require('../../constants/safebox');

const env = { SAFEBOX_KEY: crypto.randomBytes(32).toString('base64') };

function fauxStockage() {
  const objets = new Map();
  const ages = new Map();
  const contenus = new Map(); // octets des rares objets lus par le serveur (aperçus)
  return {
    objets,
    ages,
    contenus,
    getSmall: async (key, max) => {
      const c = contenus.get(key);
      if (!c || !objets.has(key)) throw new Error(`NoSuchKey ${key}`);
      if (c.length > max) throw new Error('trop gros');
      return c;
    },
    listPage: async (prefix) => ({
      objects: [...objets]
        .filter(([k]) => k.startsWith(prefix))
        .map(([key, size]) => ({ key, size, lastModified: ages.get(key) || new Date() })),
      next: undefined,
    }),
    removeKeys: async (keys) => { for (const k of keys) objets.delete(k); },
    uploadUrl: async (key, size) => `https://s4.test/put/${key}?size=${size}`,
    downloadUrl: async (key) => `https://s4.test/get/${key}`,
    list: async (prefix) => [...objets]
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, size]) => ({ key, size })),
    removePrefix: async (prefix) => {
      let n = 0;
      for (const k of [...objets.keys()]) if (k.startsWith(prefix)) { objets.delete(k); n += 1; }
      return n;
    },
  };
}

const stockage = fauxStockage();
const reglages = normalize({ base_quota_bytes: 50 * Mio, max_folders: 8, max_depth: 5 });
const svc = createSafeboxService({
  db: pool,
  getStorage: () => stockage,
  env,
  getSettings: async () => reglages,
  trashDays: async () => 30,
  // Pas de tables d'abonnement dans la base jetable : l'espace de base. Le
  // calcul Alanya Plus a son propre test (plusSpace.test.js).
  spaceFor: async (id, r) => ({ quotaBytes: r.baseQuotaBytes, maxFileBytes: r.maxFileBytes, plus: false }),
  // Ni réglage ni période de facturation non plus : le coffre accepte les
  // ajouts. La lecture seule (lot 4) a son test : lectureSeule.db.test.js.
  canAdd: async () => true,
});

let ok = 0;
const etapes = [];
const test = (nom, fn) => etapes.push([nom, fn]);

async function refuse(promesse, code) {
  try {
    await promesse;
  } catch (e) {
    assert.ok(e instanceof SafeboxError, `SafeboxError attendue, reçu ${e.stack}`);
    assert.strictEqual(e.code, code);
    return e;
  }
  throw new Error(`${code} attendu, rien levé`);
}

const comptes = [];
async function compte(nom) {
  const [r] = await pool.query('INSERT INTO users (nom) VALUES (?)', [nom]);
  comptes.push(r.insertId);
  return r.insertId;
}

/** Ce que ferait le téléphone : déposer chaque bloc à sa taille exacte. */
function deposer(reserve, { sauf = [], apercu = true } = {}) {
  const prefix = reserve.blocks[0].url.replace('https://s4.test/put/', '').replace(/\d{5}\?size=\d+$/, '');
  for (let n = 1; n <= reserve.blockCount; n += 1) {
    if (sauf.includes(n)) continue;
    const taille = n < reserve.blockCount ? reserve.blockSize : reserve.size - (reserve.blockCount - 1) * reserve.blockSize;
    stockage.objets.set(`${prefix}${String(n).padStart(5, '0')}`, taille);
  }
  if (apercu && reserve.preview) stockage.objets.set(`${prefix}apercu`, reserve.preview.size);
  return prefix;
}

const cle = crypto.randomBytes(32);
let A;
let B;
let racinesA;
let mariage;
let video;

test('ouverture : huit racines (Musique, migration 130 ; Reçus, 133), une seule fois même en parallèle', async () => {
  A = await compte('coffre-a');
  B = await compte('coffre-b');
  const vues = await Promise.all([svc.overview(A), svc.overview(A), svc.overview(A)]);
  const [[n]] = await pool.query('SELECT COUNT(*) AS n FROM safebox_folder WHERE alanyaID = ?', [A]);
  assert.strictEqual(Number(n.n), 8);
  assert.deepStrictEqual(
    vues[0].roots.map((r) => r.root),
    ['photos', 'videos', 'audios', 'documents', 'musique', 'albums', 'partager', 'recus'],
  );
  assert.deepStrictEqual(Object.keys(vues[0].quota.byRoot),
    ['photos', 'videos', 'audios', 'documents', 'musique', 'albums', 'partager', 'recus']);
  assert.deepStrictEqual(vues[0].roots, vues[2].roots);
  assert.strictEqual(vues[0].quota.quotaBytes, 50 * Mio);
  assert.strictEqual(vues[0].quota.usedBytes, 0);
  racinesA = Object.fromEntries(vues[0].roots.map((r) => [r.root, r.id]));
});

test('dossiers : création, nom pris (casse ignorée), profondeur bornée', async () => {
  mariage = await svc.createFolder(A, { parentId: racinesA.videos, name: 'Mariage' });
  assert.strictEqual(mariage.depth, 1);
  assert.strictEqual(mariage.root, 'videos');
  await refuse(svc.createFolder(A, { parentId: racinesA.videos, name: 'mariage' }), 'SAFEBOX_NAME_TAKEN');
  // Même nom ailleurs : permis.
  await svc.createFolder(A, { parentId: racinesA.photos, name: 'Mariage' });
  let p = mariage;
  for (let i = 2; i <= 5; i += 1) p = await svc.createFolder(A, { parentId: p.id, name: `n${i}` });
  assert.strictEqual(p.depth, 5);
  await refuse(svc.createFolder(A, { parentId: p.id, name: 'n6' }), 'SAFEBOX_TOO_DEEP');
});

test('dossiers : plafond par compte', async () => {
  // 1 (Mariage) + 1 (photos/Mariage) + 4 (n2..n5) = 6 ; le plafond est 8.
  await svc.createFolder(A, { parentId: racinesA.documents, name: 'Banque' });
  const sante = await svc.createFolder(A, { parentId: racinesA.documents, name: 'Santé' });
  await refuse(svc.createFolder(A, { parentId: racinesA.documents, name: 'Trop' }), 'SAFEBOX_FOLDER_LIMIT');
  // La corbeille compte jusqu'à ce qu'elle soit vidée.
  await svc.trashFolder(A, sante.id);
  await refuse(svc.createFolder(A, { parentId: racinesA.documents, name: 'Trop' }), 'SAFEBOX_FOLDER_LIMIT');
  await svc.emptyTrash(A);
});

test('dossiers : un autre compte ne voit rien', async () => {
  await svc.overview(B);
  await refuse(svc.listFolder(B, mariage.id), 'SAFEBOX_NOT_FOUND');
  await refuse(svc.createFolder(B, { parentId: racinesA.videos, name: 'Intrus' }), 'SAFEBOX_NOT_FOUND');
  await refuse(svc.updateFolder(B, mariage.id, { name: 'Volé' }), 'SAFEBOX_NOT_FOUND');
});

test('dossiers : renommer, déplacer avec la descendance, garde-fous', async () => {
  const cible = await svc.createFolder(B, { parentId: (await svc.overview(B)).roots[1].id, name: 'Cible' });
  const sous = await svc.createFolder(B, { parentId: cible.id, name: 'Sous' });
  const feuille = await svc.createFolder(B, { parentId: sous.id, name: 'Feuille' });
  const autre = await svc.createFolder(B, { parentId: cible.parentId, name: 'Autre' });
  await svc.updateFolder(B, sous.id, { name: 'Sous renommé', parentId: autre.id });
  const [[f]] = await pool.query('SELECT path, depth FROM safebox_folder WHERE id = ?', [feuille.id]);
  assert.strictEqual(f.path, `/${cible.parentId}/${autre.id}/${sous.id}/${feuille.id}/`);
  assert.strictEqual(Number(f.depth), 3);
  await refuse(svc.updateFolder(B, autre.id, { parentId: feuille.id }), 'SAFEBOX_INVALID_MOVE');
  const racinesB = Object.fromEntries((await svc.overview(B)).roots.map((r) => [r.root, r.id]));
  // Un dossier va où l'on veut si l'endroit accepte ce qu'il contient (28/12/2026) : vide, partout.
  await svc.updateFolder(B, autre.id, { parentId: racinesB.photos });
  assert.strictEqual((await svc.listFolder(B, feuille.id)).folder.root, 'photos', 'la descendance suit');
  await svc.updateFolder(B, autre.id, { parentId: racinesB.albums });
  await svc.updateFolder(B, autre.id, { parentId: racinesB.videos });
  await refuse(svc.updateFolder(B, racinesB.photos, { name: 'Images' }), 'SAFEBOX_ROOT_LOCKED');
  await refuse(svc.trashFolder(B, racinesB.partager), 'SAFEBOX_ROOT_LOCKED');
});

test('envoi : famille, espace réservé, blocs manquants, fin, clé', async () => {
  await refuse(svc.reserveUpload(A, {
    folderId: mariage.id, name: 'photo.jpg', size: 100, plainSize: 100, cipherFormat: 'E2C1',
  }), 'SAFEBOX_WRONG_FAMILY');
  const taille = 2 * BLOCK_BYTES + 3 * Mio;
  video = await svc.reserveUpload(A, {
    folderId: mariage.id, name: 'Cérémonie.mp4', mime: 'video/mp4',
    size: taille, plainSize: taille - 300, originalSize: 60 * Mio, compressed: true,
    previewSize: 1000, cipherFormat: 'E2C1',
  });
  assert.strictEqual(video.blockCount, 3);
  assert.deepStrictEqual(video.blocks.map((b) => b.size), [BLOCK_BYTES, BLOCK_BYTES, 3 * Mio]);
  assert.match(video.blocks[0].url, /\/u\/[0-9a-f]{20}\/[0-9a-f-]{36}\/00001\?size=/);
  assert.strictEqual(video.preview.size, 1000);

  // La réservation compte : 19 Mio réservés, 50 Mio d'espace, 40 de plus ne passent pas.
  const e = await refuse(svc.reserveUpload(A, {
    folderId: racinesA.documents, name: 'gros.pdf', size: 40 * Mio, plainSize: 40 * Mio, cipherFormat: 'E2C1',
  }), 'SAFEBOX_QUOTA_EXCEEDED');
  assert.strictEqual(e.extra.usedBytes, taille + 1000);

  // Invisible tant qu'il n'est pas fini.
  assert.strictEqual((await svc.listFolder(A, mariage.id)).files.length, 0);

  const etat = await svc.uploadStatus(A, video.fileId);
  assert.deepStrictEqual(etat.missing, [1, 2, 3]);
  assert.strictEqual(etat.previewMissing, true);

  const prefix = deposer(video, { sauf: [2] });
  stockage.objets.set(`${prefix}00003`, 3 * Mio - 1); // bloc tronqué
  const inc = await refuse(svc.completeUpload(A, video.fileId, { key: cle.toString('base64') }), 'SAFEBOX_UPLOAD_INCOMPLETE');
  assert.deepStrictEqual(inc.extra.missing, [2, 3]);

  const urls = await svc.uploadUrls(A, video.fileId, { blocks: [2, 3] });
  assert.deepStrictEqual(urls.blocks.map((b) => b.n), [2, 3]);
  await refuse(svc.uploadUrls(A, video.fileId, { blocks: [4] }), 'SAFEBOX_INVALID_BLOCKS');
  await refuse(svc.uploadUrls(A, video.fileId, { blocks: [1, 1] }), 'SAFEBOX_INVALID_BLOCKS');
  await refuse(svc.completeUpload(B, video.fileId, { key: cle.toString('base64') }), 'SAFEBOX_NOT_FOUND');

  deposer(video);
  const fichier = await svc.completeUpload(A, video.fileId, { key: cle.toString('base64') });
  assert.strictEqual(fichier.name, 'Cérémonie.mp4');
  assert.strictEqual(fichier.family, 'videos');
  assert.strictEqual(fichier.key, cle.toString('base64'));
  assert.strictEqual(fichier.originalBytes, 60 * Mio);
  assert.strictEqual(fichier.quality, 'hd', 'un ancien client ne dit que « compressed » : lu comme HD');
  // 21/12/2026 : taille d'origine du coffre, et le gain de la compression.
  const occupe = await svc.usageOf(A);
  const gagne = 60 * Mio - (taille - 300);
  assert.strictEqual(occupe.originalBytes, occupe.usedBytes + gagne);
  assert.deepStrictEqual(occupe.savings, { storedBytes: taille + 1000, originalBytes: taille + 1000 + gagne });
  assert.strictEqual((await svc.overview(A)).quota.originalBytes, occupe.originalBytes);
  assert.ok(fichier.previewUrl.endsWith('/apercu'));
  await refuse(svc.uploadUrls(A, video.fileId, { blocks: [1] }), 'SAFEBOX_NOT_FOUND');

  // 14/12/2026 : la fin d'envoi est rejouable (réponse perdue) : même
  // fichier, pas de 404. Avec une autre clé, ou pour un autre compte : 404.
  const rejoue = await svc.completeUpload(A, video.fileId, { key: cle.toString('base64') });
  assert.strictEqual(rejoue.id, fichier.id);
  assert.strictEqual(rejoue.key, cle.toString('base64'));
  await refuse(svc.completeUpload(A, video.fileId, { key: crypto.randomBytes(32).toString('base64') }), 'SAFEBOX_NOT_FOUND');
  await refuse(svc.completeUpload(B, video.fileId, { key: cle.toString('base64') }), 'SAFEBOX_NOT_FOUND');

  const [[b]] = await pool.query('SELECT wrapped_key FROM safebox_blob b JOIN safebox_file f ON f.blob_id = b.id WHERE f.id = ?', [video.fileId]);
  assert.ok(!b.wrapped_key.includes(cle), 'la clé ne doit pas être en clair en base');
});

test('lecture : liste, téléchargement, isolement', async () => {
  const l = await svc.listFolder(A, mariage.id);
  assert.strictEqual(l.files.length, 1);
  assert.deepStrictEqual(l.breadcrumbs.map((d) => d.name), [null, 'Mariage']);
  assert.ok(l.folders.some((d) => d.name === 'n2'));
  const d = await svc.downloadFile(A, video.fileId);
  assert.strictEqual(d.key, cle.toString('base64'));
  assert.deepStrictEqual(d.blocks.map((x) => x.size), [BLOCK_BYTES, BLOCK_BYTES, 3 * Mio]);
  await refuse(svc.downloadFile(B, video.fileId), 'SAFEBOX_NOT_FOUND');
});

test('plus gros fichiers : triés par poids, avec leur dossier, d\'un seul compte', async () => {
  const petit = await svc.reserveUpload(A, {
    folderId: racinesA.documents, name: 'petit.pdf', size: 10, plainSize: 10, cipherFormat: 'E2C1',
  });
  deposer(petit);
  await svc.completeUpload(A, petit.fileId, { key: cle.toString('base64') });
  const r = await svc.largestFiles(A, { limit: 10 });
  assert.deepStrictEqual(r.files.map((f) => f.name), ['Cérémonie.mp4', 'petit.pdf']);
  assert.strictEqual(r.files[0].folderName, 'Mariage');
  assert.strictEqual(r.files[1].folderName, null, 'racine : nom traduit par l\'application');
  assert.strictEqual(r.files[1].folderRoot, 'documents');
  assert.strictEqual(r.trashBytes, 0);
  assert.strictEqual((await svc.largestFiles(B)).files.length, 0);
  assert.strictEqual((await svc.largestFiles(A, { limit: 1 })).files.length, 1);
  await svc.trashFile(A, petit.fileId);
  assert.strictEqual((await svc.largestFiles(A)).files.length, 1, 'la corbeille n\'est pas listée');
  assert.ok((await svc.largestFiles(A)).trashBytes > 0);
  await svc.emptyTrash(A);
});

test('fichiers : renommer dans la famille ; déplacer vers sa famille, Albums ou Partager', async () => {
  const f = await svc.updateFile(A, video.fileId, { name: 'Cérémonie.mov' });
  assert.strictEqual(f.ext, 'mov');
  await refuse(svc.updateFile(A, video.fileId, { name: 'Cérémonie.pdf' }), 'SAFEBOX_WRONG_FAMILY');
  await refuse(svc.updateFile(A, video.fileId, { folderId: racinesA.photos }), 'SAFEBOX_WRONG_FAMILY');
  const g = await svc.updateFile(A, video.fileId, { folderId: racinesA.videos });
  assert.strictEqual(g.folderId, racinesA.videos);
  assert.strictEqual((await svc.updateFile(A, video.fileId, { folderId: racinesA.albums })).folderId, racinesA.albums);
  const p = await svc.updateFile(A, video.fileId, { folderId: racinesA.partager });
  assert.strictEqual(p.folderId, racinesA.partager);
  assert.strictEqual(p.family, 'videos', 'le type ne change pas avec le dossier');
  await svc.updateFile(A, video.fileId, { folderId: mariage.id });
});

test('abandon d\'un envoi : l\'espace revient, rien ne reste chez MEGA', async () => {
  const avant = (await svc.usageOf(A)).usedBytes;
  const r = await svc.reserveUpload(A, {
    folderId: racinesA.documents, name: 'brouillon.pdf', size: 2000, plainSize: 1900, cipherFormat: 'E2C1',
  });
  const prefix = deposer(r);
  assert.strictEqual((await svc.usageOf(A)).usedBytes, avant + 2000);
  await svc.cancelUpload(A, r.fileId);
  assert.strictEqual((await svc.usageOf(A)).usedBytes, avant);
  assert.strictEqual((await stockage.list(prefix)).length, 0);
  const [[n]] = await pool.query('SELECT COUNT(*) AS n FROM safebox_blob WHERE prefix = ?', [prefix]);
  assert.strictEqual(Number(n.n), 0);
});

test('corbeille : dossier avec son contenu, nom libéré puis « (2) » au retour', async () => {
  await svc.trashFolder(A, mariage.id);
  await refuse(svc.listFolder(A, mariage.id), 'SAFEBOX_NOT_FOUND');
  await refuse(svc.downloadFile(A, video.fileId), 'SAFEBOX_NOT_FOUND');
  const t = await svc.listTrash(A);
  assert.strictEqual(t.folders.length, 1);
  assert.strictEqual(t.folders[0].files, 1);
  assert.strictEqual(t.files.length, 0, 'le fichier part avec son dossier, pas comme entrée à part');
  assert.ok((await svc.usageOf(A)).trashBytes > 0);
  const neuf = await svc.createFolder(A, { parentId: racinesA.videos, name: 'Mariage' });
  const revenu = await svc.restoreFolder(A, mariage.id);
  assert.strictEqual(revenu.name, 'Mariage (2)');
  assert.strictEqual((await svc.listFolder(A, mariage.id)).files.length, 1);
  assert.strictEqual((await svc.listFolder(A, mariage.id)).folders[0].name, 'n2');
  await svc.trashFolder(A, neuf.id);
});

test('corbeille : un fichier dont le dossier est à la corbeille revient à la racine', async () => {
  await svc.trashFile(A, video.fileId);
  await svc.trashFolder(A, mariage.id);
  // Restaurer le dossier ne ramène pas ce qui avait été jeté avant lui.
  await svc.restoreFolder(A, mariage.id);
  assert.strictEqual((await svc.listFolder(A, mariage.id)).files.length, 0);
  await svc.trashFolder(A, mariage.id);
  const f = await svc.restoreFile(A, video.fileId);
  assert.strictEqual(f.folderId, racinesA.videos);
});

test('vider la corbeille : supprimé tout de suite chez MEGA', async () => {
  const prefixes = [...stockage.objets.keys()].map((k) => k.replace(/[^/]+$/, ''));
  await svc.trashFile(A, video.fileId);
  const r = await svc.emptyTrash(A);
  assert.strictEqual(r.ok, true);
  assert.strictEqual((await svc.listTrash(A)).folders.length, 0);
  assert.strictEqual(stockage.objets.size, 0, `restent : ${[...stockage.objets.keys()]} (préfixes ${prefixes})`);
  assert.strictEqual((await svc.usageOf(A)).usedBytes, 0);
});

test('purge : corbeille échue, envoi abandonné, garde-fou, suppression de compte', async () => {
  // Un fichier prêt, mis à la corbeille il y a 31 jours.
  const r1 = await svc.reserveUpload(B, {
    folderId: (await svc.overview(B)).roots[3].id, name: 'vieux.pdf', size: 10, plainSize: 10, cipherFormat: 'E2C1',
  });
  deposer(r1);
  await svc.completeUpload(B, r1.fileId, { key: cle.toString('base64') });
  await svc.trashFile(B, r1.fileId);
  await pool.query('UPDATE safebox_file SET trashed_at = DATE_SUB(NOW(), INTERVAL 31 DAY) WHERE id = ?', [r1.fileId]);
  // Un envoi sans nouvelles depuis trois jours.
  const r2 = await svc.reserveUpload(B, {
    folderId: (await svc.overview(B)).roots[3].id, name: 'perdu.pdf', size: 10, plainSize: 10, cipherFormat: 'E2C1',
  });
  deposer(r2, { sauf: [1] });
  await pool.query(
    'UPDATE safebox_blob b JOIN safebox_file f ON f.blob_id = b.id SET b.activity_at = DATE_SUB(NOW(), INTERVAL 3 DAY) WHERE f.id = ?',
    [r2.fileId],
  );
  const opts = { trashDays: 30, abandonHours: 48, alertFloor: 1 };
  // Deux orphelins, seuil à 1 : la nuit s'arrête avant MEGA…
  await assert.rejects(runSafeboxPurge(opts, { trigger: 'auto', db: pool, storage: stockage }), /seuil/);
  // … la main confirme.
  const res = await runSafeboxPurge(opts, { trigger: 'manual', db: pool, storage: stockage });
  assert.strictEqual(res.supprimes, 2);
  assert.strictEqual(res.echecs, 0);

  // Suppression de compte : la cascade rend ses blobs orphelins, la purge les efface.
  const r3 = await svc.reserveUpload(B, {
    folderId: (await svc.overview(B)).roots[3].id, name: 'reste.pdf', size: 10, plainSize: 10, cipherFormat: 'E2C1',
  });
  deposer(r3);
  await svc.completeUpload(B, r3.fileId, { key: cle.toString('base64') });
  await pool.query('DELETE FROM users WHERE alanyaID = ?', [B]);
  const fin = await runSafeboxPurge({ ...opts, alertFloor: 100 }, { trigger: 'auto', db: pool, storage: stockage });
  assert.strictEqual(fin.supprimes, 1);
  assert.strictEqual(stockage.objets.size, 0);
  const [[n]] = await pool.query('SELECT COUNT(*) AS n FROM safebox_blob');
  assert.strictEqual(Number(n.n), 0);
});

test('ramassage : un blob encore désigné n\'est jamais supprimé', async () => {
  const r = await svc.reserveUpload(A, {
    folderId: racinesA.documents, name: 'garde.pdf', size: 10, plainSize: 10, cipherFormat: 'E2C1',
  });
  deposer(r);
  await svc.completeUpload(A, r.fileId, { key: cle.toString('base64') });
  const [[b]] = await pool.query('SELECT blob_id FROM safebox_file WHERE id = ?', [r.fileId]);
  const res = await collectOrphans(pool, stockage, { blobIds: [Number(b.blob_id)] });
  assert.deepStrictEqual(res, { supprimes: 0, echecs: 0 });
  assert.strictEqual((await svc.downloadFile(A, r.fileId)).blocks.length, 1);
});

// ── Lot 3 : partage entre inscrits ─────────────────────────────────────────
let E;
let D;
let X;
let conv;
let fichierE;
let partage;

async function deposerFichier(qui, folderId, name, taille = 10) {
  const r = await svc.reserveUpload(qui, { folderId, name, size: taille, plainSize: taille, cipherFormat: 'E2C1' });
  deposer(r);
  return svc.completeUpload(qui, r.fileId, { key: cle.toString('base64') });
}

test('Musique (lot 4) : seulement de l\'audio, à la main ; un morceau d\'Audios s\'y déplace', async () => {
  const M = await compte('musique');
  const racines = Object.fromEntries((await svc.overview(M)).roots.map((r) => [r.root, r.id]));
  assert.ok(racines.musique, 'la racine Musique existe');
  await refuse(svc.reserveUpload(M, {
    folderId: racines.musique, name: 'acte.pdf', size: 10, plainSize: 10, cipherFormat: 'E2C1',
  }), 'SAFEBOX_WRONG_FAMILY');
  await refuse(svc.reserveUpload(M, {
    folderId: racines.musique, name: 'clip.mp4', size: 10, plainSize: 10, cipherFormat: 'E2C1',
  }), 'SAFEBOX_WRONG_FAMILY');
  const chanson = await deposerFichier(M, racines.musique, 'Lumiere.mp3', 30);
  assert.strictEqual(chanson.family, 'audios', 'le type reste « audios »');
  // Une liste de lecture : un sous-dossier de Musique, qui n'accepte que l'audio aussi.
  const liste = await svc.createFolder(M, { parentId: racines.musique, name: 'Gospel' });
  await refuse(svc.reserveUpload(M, {
    folderId: liste.id, name: 'photo.jpg', size: 10, plainSize: 10, cipherFormat: 'E2C1',
  }), 'SAFEBOX_WRONG_FAMILY');
  const vocal = await deposerFichier(M, racines.audios, 'Vocal.m4a', 20);
  const deplace = await svc.updateFile(M, vocal.id, { folderId: liste.id });
  assert.strictEqual(deplace.folderId, liste.id);
  const v = await svc.overview(M);
  assert.strictEqual(v.quota.byRoot.musique.files, 2, 'les deux morceaux comptent dans Musique');
  assert.strictEqual(v.quota.byRoot.audios.files, 0);
  // Racine verrouillée, comme les autres.
  await refuse(svc.updateFolder(M, racines.musique, { name: 'Sons' }), 'SAFEBOX_ROOT_LOCKED');

  // Un dossier d'Audios passe dans Musique avec ses sous-dossiers (24/12/2026).
  const album = await svc.createFolder(M, { parentId: racines.audios, name: 'Concert' });
  const sous = await svc.createFolder(M, { parentId: album.id, name: 'Rappels' });
  await deposerFichier(M, sous.id, 'Final.mp3', 10);
  await svc.updateFolder(M, album.id, { parentId: racines.musique });
  const [lignes] = await pool.query('SELECT id, root, depth FROM safebox_folder WHERE id IN (?, ?) ORDER BY id', [album.id, sous.id]);
  assert.deepStrictEqual(lignes.map((l) => l.root), ['musique', 'musique'], 'toute la descendance suit');
  assert.deepStrictEqual(lignes.map((l) => Number(l.depth)), [1, 2]);
  assert.strictEqual((await svc.overview(M)).quota.byRoot.musique.files, 3);
  // Et revient dans Audios.
  await svc.updateFolder(M, album.id, { parentId: racines.audios });
  const [[retour]] = await pool.query('SELECT root FROM safebox_folder WHERE id = ?', [sous.id]);
  assert.strictEqual(retour.root, 'audios');
  // Des photos dans Musique, jamais.
  const photos = await svc.createFolder(M, { parentId: racines.photos, name: 'Vacances' });
  await deposerFichier(M, photos.id, 'Plage.jpg', 10);
  await refuse(svc.updateFolder(M, photos.id, { parentId: racines.musique }), 'SAFEBOX_WRONG_FAMILY');
  // Franchise musique (migration 132) : écouter sa musique ne compte pas,
  // le même fichier rangé dans Audios si.
  await svc.downloadFile(M, chanson.id);
  const [[offert]] = await pool.query(
    'SELECT own, free FROM safebox_egress WHERE alanyaID = ? AND blob_id = (SELECT blob_id FROM safebox_file WHERE id = ?)',
    [M, chanson.id]);
  assert.deepStrictEqual([Number(offert.own), Number(offert.free)], [1, 1], 'noté, offert');
  const enAudios = await deposerFichier(M, racines.audios, 'Brouillon.mp3', 15);
  await svc.downloadFile(M, enAudios.id);
  const [[mois]] = await pool.query(
    'SELECT own_bytes, music_free_bytes FROM safebox_egress_month WHERE alanyaID = ?', [M]);
  assert.ok(Number(mois.music_free_bytes) > 0, 'musique offerte comptée à part');
  assert.ok(Number(mois.own_bytes) > 0, 'Audios compte comme avant');
  const conso = await svc.usage(M);
  assert.strictEqual(conso.musicFreeBytes, Number(mois.music_free_bytes));
  assert.strictEqual(conso.musicFreeAllowanceBytes, 500 * 1024 * 1024);
});

test('six dossiers (24/10/2026) : types acceptés, un contenu à plusieurs endroits compté une fois', async () => {
  const M = await compte('six-dossiers');
  const racines = Object.fromEntries((await svc.overview(M)).roots.map((r) => [r.root, r.id]));
  // Les dossiers automatiques n'acceptent que leur type ; Albums et Partager tout.
  await refuse(svc.reserveUpload(M, {
    folderId: racines.photos, name: 'acte.pdf', size: 10, plainSize: 10, cipherFormat: 'E2C1',
  }), 'SAFEBOX_WRONG_FAMILY');
  const zip = await deposerFichier(M, racines.partager, 'chantier.zip', 40);
  assert.strictEqual(zip.family, 'documents');
  const clip = await deposerFichier(M, racines.albums, 'danse.mp4', 20);
  assert.strictEqual(clip.family, 'videos');
  assert.strictEqual(clip.quality, 'original');
  // Format choisi au dépôt (24/10/2026), et sa copie dans un album le garde.
  const r480 = await svc.reserveUpload(M, {
    folderId: racines.videos, name: 'fete.mp4', size: 15, plainSize: 15, cipherFormat: 'SBX1',
    quality: 'compressed', compressed: true, meta: { durationMs: 4000, codec: 'hevc' },
  });
  deposer(r480);
  const fete = await svc.completeUpload(M, r480.fileId, { key: cle.toString('base64') });
  assert.strictEqual(fete.quality, 'compressed');
  assert.strictEqual(fete.meta.codec, 'hevc');

  const photo = await deposerFichier(M, racines.photos, 'Plage.jpg', 30);
  const avant = await svc.usageOf(M);
  const kribi = await svc.createFolder(M, { parentId: racines.albums, name: 'Kribi 2026' });
  const { files: [copie] } = await svc.addToFolder(M, kribi.id, { fileIds: [photo.id] });
  assert.notStrictEqual(copie.id, photo.id);
  assert.strictEqual(copie.folderId, kribi.id);
  assert.strictEqual(copie.family, 'photos');
  const { files: [feteAlbum] } = await svc.addToFolder(M, kribi.id, { fileIds: [fete.id] });
  assert.strictEqual(feteAlbum.quality, 'compressed');
  assert.deepStrictEqual(copie.alsoIn, [{ fileId: photo.id, folderId: racines.photos, root: 'photos', folderName: null }]);
  // Pas de copie chez MEGA, pas de place en plus.
  assert.deepStrictEqual(await svc.usageOf(M), avant);
  // Ajouté deux fois : un seul exemplaire.
  assert.strictEqual((await svc.addToFolder(M, kribi.id, { fileIds: [photo.id, copie.id] })).files.every((f) => f.id === copie.id), true);
  await refuse(svc.addToFolder(M, racines.photos, { fileIds: [photo.id] }), 'SAFEBOX_INVALID_MOVE');
  await refuse(svc.addToFolder(M, kribi.id, { fileIds: [] }), 'SAFEBOX_INVALID_MOVE');
  await refuse(svc.addToFolder(M, kribi.id, { fileIds: [video.fileId] }), 'SAFEBOX_NOT_FOUND'); // fichier d'un autre
  const dansPhotos = (await svc.listFolder(M, racines.photos)).files.find((f) => f.id === photo.id);
  assert.deepStrictEqual(dansPhotos.alsoIn, [{ fileId: copie.id, folderId: kribi.id, root: 'albums', folderName: 'Kribi 2026' }]);

  // Par racine, chaque contenu une fois, dans la première racine où il se trouve.
  const parRacine = (await svc.overview(M)).quota.byRoot;
  assert.strictEqual(parRacine.photos.files, 1);
  assert.strictEqual(parRacine.albums.files, 1, 'seulement la vidéo déposée dans Albums');
  assert.strictEqual(parRacine.partager.files, 1);
  // « Libérer de l'espace » ne montre le contenu qu'une fois.
  assert.strictEqual((await svc.largestFiles(M)).files.filter((f) => f.name === 'Plage.jpg').length, 1);

  // Retirer de l'album seulement : la photo reste dans Photos, rien n'est libéré.
  assert.strictEqual((await svc.trashFile(M, copie.id)).trashed, 1);
  assert.strictEqual((await svc.usageOf(M)).trashBytes, 0, 'vider la corbeille ne libérerait rien');
  assert.deepStrictEqual((await svc.listFolder(M, racines.photos)).files.find((f) => f.id === photo.id).alsoIn, []);
  await svc.restoreFile(M, copie.id);
  // Supprimer partout : les deux exemplaires, puis la place à la corbeille vidée.
  assert.strictEqual((await svc.trashFile(M, photo.id, { everywhere: true })).trashed, 2);
  assert.strictEqual((await svc.usageOf(M)).trashBytes, 30);
  await svc.emptyTrash(M);
  assert.strictEqual((await svc.usageOf(M)).usedBytes, avant.usedBytes - 30);
  await refuse(svc.downloadFile(M, copie.id), 'SAFEBOX_NOT_FOUND');
});

test('partage : seulement un fichier à moi, dans une discussion dont je suis membre', async () => {
  E = await compte('expediteur');
  D = await compte('destinataire');
  X = await compte('etranger');
  const [c] = await pool.query('INSERT INTO conversation () VALUES ()');
  conv = c.insertId;
  await pool.query('INSERT INTO conv_participants (conversID, alanyaID) VALUES (?, ?), (?, ?)', [conv, E, conv, D]);
  const racinesE = Object.fromEntries((await svc.overview(E)).roots.map((r) => [r.root, r.id]));
  fichierE = await deposerFichier(E, racinesE.documents, 'Contrat.pdf', 20);
  await refuse(svc.createShare(X, { fileId: fichierE.id, conversationId: conv }), 'SAFEBOX_NOT_FOUND');
  await refuse(svc.createShare(E, { fileId: fichierE.id, conversationId: conv + 999 }), 'SAFEBOX_NOT_FOUND');
  partage = await svc.createShare(E, { fileId: fichierE.id, conversationId: conv });
  assert.strictEqual(partage.name, 'Contrat.pdf');
  assert.strictEqual(partage.plainBytes, 20);
});

test('message de type 11 : contenu réécrit depuis le partage', async () => {
  const r = await resolveSafeboxShareFields(
    { type: 11, content: JSON.stringify({ v: 1, share: partage.shareId }), senderID: E, conversationID: conv },
    { db: pool },
  );
  assert.strictEqual(JSON.parse(r.content).name, 'Contrat.pdf');
  assert.ok(r.mediaName.startsWith('📦 Contrat.pdf'));
  await assert.rejects(resolveSafeboxShareFields(
    { type: 11, content: JSON.stringify({ v: 1, share: partage.shareId }), senderID: D, conversationID: conv },
    { db: pool },
  ), /invalide/);
});

test('carte : membres seulement, avec la clé', async () => {
  await refuse(svc.shareInfo(X, partage.shareId), 'SAFEBOX_NOT_FOUND');
  const vu = await svc.shareInfo(D, partage.shareId);
  assert.strictEqual(vu.available, true);
  assert.strictEqual(vu.key, cle.toString('base64'));
  assert.strictEqual(typeof vu.downloadsLeft, 'number', 'de retour le 21/12/2026 : N par personne et par jour');
  assert.strictEqual(vu.isSender, false);
  assert.strictEqual(vu.savedFileId, null);
  const parE = await svc.shareInfo(E, partage.shareId);
  assert.strictEqual(parE.isSender, true);
  assert.strictEqual(parE.savedFileId, fichierE.id, 'déjà dans le coffre de l\'expéditeur');
});

test('téléchargement : 3 par personne et par jour (de retour le 21/12/2026), noté une fois par 2 h', async () => {
  const t = await svc.shareDownload(D, partage.shareId);
  assert.strictEqual(t.blocks.length, 1);
  assert.strictEqual(t.file.id, null, 'rien du coffre de l\'expéditeur ne sort');
  await svc.shareDownload(D, partage.shareId); // reprise : pas de nouvelle ligne
  const lignes = async () => Number((await pool.query(
    'SELECT COUNT(*) AS n FROM safebox_share_download WHERE share_id = ? AND alanyaID = ?', [partage.shareId, D],
  ))[0][0].n);
  assert.strictEqual(await lignes(), 1);
  const debut = require('./egress').doualaDay().start;
  const [[h]] = await pool.query('SELECT TIMESTAMPDIFF(MINUTE, ?, UTC_TIMESTAMP()) AS m', [debut]);
  if (Number(h.m) >= 130) {
    // Chaque téléchargement repoussé à minuit (Douala) : plus une reprise, mais d'aujourd'hui.
    const aMinuit = () => pool.query('UPDATE safebox_share_download SET created_at = ? WHERE share_id = ? AND alanyaID = ?', [debut, partage.shareId, D]);
    for (let i = 0; i < 2; i += 1) {
      await aMinuit();
      assert.strictEqual((await svc.shareDownload(D, partage.shareId)).blocks.length, 1);
    }
    assert.strictEqual(await lignes(), 3);
    await aMinuit();
    await refuse(svc.shareDownload(D, partage.shareId), 'SAFEBOX_DOWNLOAD_LIMIT');
    // Ceux d'hier ne comptent plus.
    await pool.query('UPDATE safebox_share_download SET created_at = ? - INTERVAL 1 MINUTE WHERE share_id = ? AND alanyaID = ?', [debut, partage.shareId, D]);
    assert.strictEqual((await svc.shareDownload(D, partage.shareId)).blocks.length, 1);
  } else {
    console.log('  (moins de 2 h depuis minuit à Douala : refus non vérifié)');
  }
  // L'expéditeur n'est jamais limité.
  for (let i = 0; i < 5; i += 1) await svc.shareDownload(E, partage.shareId);
});

test('enregistrer dans mon coffre : mêmes blocs, compté chez moi, survit au retrait', async () => {
  const avant = (await svc.usageOf(D)).usedBytes;
  const f = await svc.saveShare(D, partage.shareId);
  assert.strictEqual(f.family, 'documents');
  assert.strictEqual(f.key, cle.toString('base64'));
  assert.strictEqual((await svc.usageOf(D)).usedBytes, avant + 20);
  const encore = await svc.saveShare(D, partage.shareId);
  assert.strictEqual(encore.id, f.id, 'pas de doublon');
  const [[b]] = await pool.query(
    'SELECT COUNT(DISTINCT blob_id) AS n FROM safebox_file WHERE id IN (?, ?)', [f.id, fichierE.id]);
  assert.strictEqual(Number(b.n), 1, 'aucune copie chez MEGA');
  // L'expéditeur retire le fichier : la carte le dit, mais la copie du destinataire reste.
  await svc.trashFile(E, fichierE.id);
  assert.strictEqual((await svc.shareInfo(D, partage.shareId)).available, false);
  await refuse(svc.shareDownload(D, partage.shareId), 'SAFEBOX_SHARE_REVOKED');
  await svc.emptyTrash(E);
  assert.strictEqual((await svc.downloadFile(D, f.id)).blocks.length, 1, 'les blocs sont restés pour le destinataire');
  await refuse(svc.saveShare(X, partage.shareId), 'SAFEBOX_NOT_FOUND');
});

test('sans enregistrement (migration 128) : rien ne se garde, tout se regarde', async () => {
  const racinesE = Object.fromEntries((await svc.overview(E)).roots.map((r) => [r.root, r.id]));
  const a = await deposerFichier(E, racinesE.documents, 'Protege-1.pdf');
  const b = await deposerFichier(E, racinesE.documents, 'Protege-2.pdf');
  const normal = await svc.createShare(E, { fileId: a.id, conversationId: conv });
  assert.strictEqual(normal.noSave, false, 'décoché par défaut');
  assert.strictEqual((await svc.shareInfo(D, normal.shareId)).noSave, false);
  // Seul `true` compte : une chaîne « true » ne coche rien.
  assert.strictEqual((await svc.createShare(E, { fileId: a.id, conversationId: conv, noSave: 'true' })).noSave, false);

  const seul = await svc.createShare(E, { fileId: a.id, conversationId: conv, noSave: true });
  assert.strictEqual(seul.noSave, true);
  const vu = await svc.shareInfo(D, seul.shareId);
  assert.strictEqual(vu.noSave, true);
  assert.strictEqual(vu.available, true);
  await refuse(svc.saveShare(D, seul.shareId), 'SAFEBOX_SHARE_NO_SAVE');
  assert.strictEqual((await svc.shareDownload(D, seul.shareId)).blocks.length, 1, 'regarder reste possible');
  assert.strictEqual((await svc.shareDownload(D, seul.shareId)).share.noSave, true);
  // Une application d'avant le niveau 3 ne le reçoit pas : elle proposerait de le garder.
  await refuse(svc.shareDownload(D, seul.shareId, { niveau: 2 }), 'SAFEBOX_SHARE_UPDATE_REQUIRED');
  await refuse(svc.shareDownload(D, seul.shareId, { niveau: 0 }), 'SAFEBOX_SHARE_UPDATE_REQUIRED');
  assert.strictEqual((await svc.shareDownload(D, seul.shareId, { niveau: 3 })).blocks.length, 1);
  // L'expéditeur rouvre le sien, quel que soit le niveau ; un partage normal aussi.
  assert.strictEqual((await svc.shareDownload(E, seul.shareId, { niveau: 0 })).blocks.length, 1);
  assert.strictEqual((await svc.shareDownload(D, normal.shareId, { niveau: 0 })).blocks.length, 1);
  // L'expéditeur a déjà le fichier : « Garder » lui rend le sien.
  assert.strictEqual((await svc.saveShare(E, seul.shareId)).id, a.id);

  const lot = await svc.createShare(E, { fileIds: [a.id, b.id], title: 'Protégés', conversationId: conv, noSave: true });
  assert.strictEqual(lot.noSave, true);
  assert.strictEqual((await svc.shareInfo(D, lot.shareId)).noSave, true);
  const { items } = await svc.shareItems(D, lot.shareId);
  await refuse(svc.saveShare(D, lot.shareId), 'SAFEBOX_SHARE_NO_SAVE');
  await refuse(svc.saveShare(D, lot.shareId, { itemId: items[0].id }), 'SAFEBOX_SHARE_NO_SAVE');
  assert.strictEqual((await svc.shareDownload(D, lot.shareId, { item: items[0].id })).blocks.length, 1);
  const recu = (await svc.receivedShares(D)).shares.find((s) => s.id === lot.shareId);
  assert.ok(recu && recu.noSave === true, '« Reçus » le sait aussi');
  const [[ligne]] = await pool.query('SELECT no_save FROM safebox_share WHERE id = ?', [normal.shareId]);
  assert.strictEqual(Number(ligne.no_save), 0);
});

test('un membre qui quitte la discussion perd l\'accès', async () => {
  const racinesE = Object.fromEntries((await svc.overview(E)).roots.map((r) => [r.root, r.id]));
  const f = await deposerFichier(E, racinesE.documents, 'Second.pdf');
  const p2 = await svc.createShare(E, { fileId: f.id, conversationId: conv });
  await svc.shareInfo(D, p2.shareId);
  await pool.query('DELETE FROM conv_participants WHERE conversID = ? AND alanyaID = ?', [conv, D]);
  await refuse(svc.shareInfo(D, p2.shareId), 'SAFEBOX_NOT_FOUND');
  await refuse(svc.shareDownload(D, p2.shareId), 'SAFEBOX_NOT_FOUND');
});

test('détails de la carte et badge de l\'expéditeur (migration 104, ou son absence tolérée)', async () => {
  // Sans la migration 104, tout doit marcher quand même : ni détails, ni « reçu par ».
  const [[col]] = await pool.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_blob' AND COLUMN_NAME = 'meta'`,
  );
  const avec104 = Number(col.n) > 0;
  const recu = (n) => (avec104 ? n : null);
  const M = await compte('membre3');
  const [c] = await pool.query('INSERT INTO conversation () VALUES ()');
  const conv2 = c.insertId;
  await pool.query('INSERT INTO conv_participants (conversID, alanyaID) VALUES (?, ?), (?, ?), (?, ?)',
    [conv2, E, conv2, D, conv2, M]);
  const racinesE = Object.fromEntries((await svc.overview(E)).roots.map((r) => [r.root, r.id]));
  const r = await svc.reserveUpload(E, {
    folderId: racinesE.videos, name: 'Mariage.mp4', size: 30, plainSize: 30, cipherFormat: 'E2C1',
    meta: { durationMs: 767000, width: 1920, height: 1080, intrus: 'x' },
  });
  deposer(r);
  const f = await svc.completeUpload(E, r.fileId, { key: cle.toString('base64') });
  const attendu = avec104 ? { durationMs: 767000, width: 1920, height: 1080 } : null;
  assert.deepStrictEqual(f.meta, attendu);
  const liste = () => svc.listFolder(E, racinesE.videos).then((p) => p.files.find((x) => x.id === f.id));
  // Lot 9 : la discussion du dernier partage (« Famille Ngono · téléchargé par 5 sur 8 »).
  const envoi = (recipients, received) => ({ shares: 1, recipients, received: recu(received), lastConversationId: conv2 });
  assert.strictEqual((await liste()).sent, null, 'jamais partagé');

  const p3 = await svc.createShare(E, { fileId: f.id, conversationId: conv2 });
  assert.deepStrictEqual(p3.meta, attendu);
  const msg = await resolveSafeboxShareFields(
    { type: 11, content: JSON.stringify({ v: 1, share: p3.shareId }), senderID: E, conversationID: conv2 },
    { db: pool },
  );
  assert.deepStrictEqual(JSON.parse(msg.content).meta ?? null, attendu, 'la carte du destinataire les reçoit');
  assert.deepStrictEqual((await svc.shareInfo(D, p3.shareId)).meta, attendu);
  assert.deepStrictEqual((await liste()).sent, envoi(2, 0));

  await svc.shareDownload(D, p3.shareId);
  await svc.shareDownload(D, p3.shareId);
  await svc.shareDownload(E, p3.shareId); // l'expéditeur ne compte pas
  assert.deepStrictEqual((await liste()).sent, envoi(2, 1));
  const copie = await svc.saveShare(M, p3.shareId);
  assert.deepStrictEqual(copie.meta, attendu, 'même blob, mêmes détails');
  assert.deepStrictEqual((await liste()).sent, envoi(2, 2));
  // Survit à la purge du journal des téléchargements (31 jours).
  await pool.query('DELETE FROM safebox_share_download WHERE share_id = ?', [p3.shareId]);
  assert.strictEqual((await liste()).sent.received, recu(2));
  const gros = (await svc.largestFiles(E)).files.find((x) => x.id === f.id);
  assert.deepStrictEqual(gros.sent, envoi(2, 2));

  // Un destinataire qui quitte la discussion ne compte plus, ni comme destinataire ni comme reçu.
  await pool.query('DELETE FROM conv_participants WHERE conversID = ? AND alanyaID = ?', [conv2, M]);
  assert.deepStrictEqual((await liste()).sent, envoi(1, 1));

  const sans = await svc.reserveUpload(E, {
    folderId: racinesE.documents, name: 'Note.pdf', size: 5, plainSize: 5, cipherFormat: 'E2C1',
    meta: { width: 'x', pages: -2 },
  });
  deposer(sans);
  assert.strictEqual((await svc.completeUpload(E, sans.fileId, { key: cle.toString('base64') })).meta, null);
});

// ── Lot 9 : un lot en une carte, Reçus, suivi, retrait (migration 109) ─────

let lot9;
test('lot 9 : un album en un seul partage, sa carte, ses éléments', async () => {
  const Ex = await compte('Clarisse');
  const Dx = await compte('Paul');
  const Mx = await compte('Lina');
  const Hx = await compte('hors-discussion');
  const [c] = await pool.query('INSERT INTO conversation () VALUES ()');
  const conv = c.insertId;
  await pool.query('INSERT INTO conv_participants (conversID, alanyaID) VALUES (?, ?), (?, ?), (?, ?)',
    [conv, Ex, conv, Dx, conv, Mx]);
  const racines = Object.fromEntries((await svc.overview(Ex)).roots.map((r) => [r.root, r.id]));
  const album = await svc.createFolder(Ex, { parentId: racines.albums, name: 'Kribi 2026' });
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(100)]);
  const deposerDans = async (folderId, name, size) => {
    const apercu = encryptPreview(cle, jpeg);
    const r = await svc.reserveUpload(Ex, {
      folderId, name, size, plainSize: size, previewSize: apercu.length, cipherFormat: 'SBX1',
    });
    stockage.contenus.set(`${deposer(r)}apercu`, apercu);
    return svc.completeUpload(Ex, r.fileId, { key: cle.toString('base64') });
  };
  const plage = await deposerDans(album.id, 'Plage.jpg', 100);
  const danse = await deposerDans(album.id, 'Danse.mp4', 300);
  const hotel = await deposerDans(album.id, 'Hotel.pdf', 50);
  const coucher = await deposerDans(album.id, 'Coucher.jpg', 120);
  const seule = await deposerDans(racines.photos, 'Seule.jpg', 70);

  // Un album fait un lot ; un seul fichier reste un partage simple.
  await refuse(svc.createShare(Hx, { folderId: album.id, conversationId: conv }), 'SAFEBOX_NOT_FOUND');
  await refuse(svc.createShare(Ex, { fileIds: [plage.id, 999999], conversationId: conv }), 'SAFEBOX_NOT_FOUND');
  await refuse(svc.createShare(Ex, { fileIds: [], conversationId: conv }), 'SAFEBOX_SHARE_INVALID');
  const vide = await svc.createFolder(Ex, { parentId: racines.albums, name: 'Vide' });
  await refuse(svc.createShare(Ex, { folderId: vide.id, conversationId: conv }), 'SAFEBOX_SHARE_INVALID');
  const simple = await svc.createShare(Ex, { fileIds: [seule.id], conversationId: conv });
  assert.strictEqual(simple.kind, 'file');
  const p = await svc.createShare(Ex, { folderId: album.id, conversationId: conv });
  assert.strictEqual(p.kind, 'batch');
  assert.strictEqual(p.name, 'Kribi 2026');
  assert.strictEqual(p.count, 4);
  assert.strictEqual(p.plainBytes, 570);
  assert.deepStrictEqual(p.families, { photos: 2, videos: 1, documents: 1 });
  assert.strictEqual(p.family, 'photos');
  assert.deepStrictEqual(p.cover, [coucher.id, hotel.id, danse.id, plage.id], 'les plus récents d\'abord');
  const selection = await svc.createShare(Ex, { fileIds: [danse.id, plage.id], title: 'Pour Paul', conversationId: conv });
  assert.strictEqual(selection.name, 'Pour Paul');

  // Le message porte le lot ; les anciennes applications lisent titre et taille.
  const msg = await resolveSafeboxShareFields(
    { type: 11, content: JSON.stringify({ v: 1, share: p.shareId, bs: ['QUJD', '', 'REVG'] }), senderID: Ex, conversationID: conv },
    { db: pool },
  );
  const contenu = JSON.parse(msg.content);
  assert.deepStrictEqual(
    { kind: contenu.kind, count: contenu.count, families: contenu.families, name: contenu.name, size: contenu.size, bs: contenu.bs },
    { kind: 'batch', count: 4, families: { photos: 2, videos: 1, documents: 1 }, name: 'Kribi 2026', size: 570, bs: ['QUJD', '', 'REVG'] },
  );

  // La carte : mosaïque des quatre premiers, clé, expéditeur ; le suivi pour l'expéditeur seul.
  await refuse(svc.shareInfo(Hx, p.shareId), 'SAFEBOX_NOT_FOUND');
  const carte = await svc.shareInfo(Dx, p.shareId);
  assert.strictEqual(carte.kind, 'batch');
  assert.strictEqual(carte.available, true);
  assert.strictEqual(carte.availableCount, 4);
  assert.deepStrictEqual(carte.cover.map((e) => e.name), ['Coucher.jpg', 'Hotel.pdf', 'Danse.mp4', 'Plage.jpg']);
  assert.ok(carte.cover.every((e) => e.key && e.previewUrl && e.available));
  assert.deepStrictEqual(carte.sender, { id: Ex, name: 'Clarisse', avatarUrl: null });
  assert.strictEqual(carte.savedCount, 0);
  assert.strictEqual(carte.tracking, undefined);
  const vueExpediteur = await svc.shareInfo(Ex, p.shareId);
  assert.deepStrictEqual(vueExpediteur.tracking, { members: 2, downloaded: 0, saved: 0 });
  assert.deepStrictEqual(vueExpediteur.fileIds, [coucher.id, hotel.id, danse.id, plage.id], 'pour « Envoyer ailleurs »');
  assert.strictEqual(carte.fileIds, undefined, 'rien du coffre de l\'expéditeur pour les autres');

  // Les éléments, par pages ; un partage simple rend son fichier en élément 0.
  const { items, nextCursor } = await svc.shareItems(Dx, p.shareId);
  assert.deepStrictEqual(items.map((i) => [i.position, i.name, i.family]), [
    [0, 'Coucher.jpg', 'photos'], [1, 'Hotel.pdf', 'documents'], [2, 'Danse.mp4', 'videos'], [3, 'Plage.jpg', 'photos'],
  ]);
  assert.strictEqual(nextCursor, null);
  assert.deepStrictEqual((await svc.shareItems(Dx, p.shareId, { cursor: 1 })).items.map((i) => i.position), [2, 3]);
  const unSeul = (await svc.shareItems(Dx, simple.shareId)).items;
  assert.deepStrictEqual(unSeul.map((i) => [i.id, i.name, i.available]), [[0, 'Seule.jpg', true]]);
  lot9 = { Ex, Dx, Mx, Hx, conv, p, simple, selection, items, plage, danse, hotel, coucher, album };
});

test('lot 9 : un lot se télécharge élément par élément, noté une fois par 2 h', async () => {
  const { Ex, Dx, p, items } = lot9;
  await refuse(svc.shareDownload(Dx, p.shareId), 'SAFEBOX_SHARE_ITEM_REQUIRED');
  await refuse(svc.shareDownload(Dx, p.shareId, { item: 999999 }), 'SAFEBOX_NOT_FOUND');
  for (const i of items) {
    const plan = await svc.shareDownload(Dx, p.shareId, { item: i.id });
    assert.strictEqual(plan.file.id, null, 'rien du coffre de l\'expéditeur ne sort');
    assert.ok(plan.blocks.length >= 1);
  }
  const [[n]] = await pool.query('SELECT COUNT(*) AS n FROM safebox_share_download WHERE share_id = ? AND alanyaID = ?', [p.shareId, Dx]);
  assert.strictEqual(Number(n.n), 1, 'tout l\'album dans la fenêtre de 2 h : un seul téléchargement');
  assert.deepStrictEqual((await svc.shareInfo(Ex, p.shareId)).tracking, { members: 2, downloaded: 1, saved: 0 });
});

test('lot 9 : garder un lot en fait un album, sans doublon d\'espace', async () => {
  const { Ex, Mx, p, items } = lot9;
  // Lina garde d'abord une vidéo seule, puis l'album entier.
  const video = items.find((i) => i.name === 'Danse.mp4');
  const seule = await svc.saveShare(Mx, p.shareId, { itemId: video.id });
  assert.strictEqual(seule.family, 'videos');
  const avant = (await svc.usageOf(Mx)).usedBytes;
  const garde = await svc.saveShare(Mx, p.shareId);
  assert.strictEqual(garde.folder.name, 'Kribi 2026');
  assert.strictEqual(garde.folder.root, 'albums');
  assert.strictEqual(garde.files, 4);
  const apres = (await svc.usageOf(Mx)).usedBytes;
  const [[nouveaux]] = await pool.query(
    'SELECT SUM(b.stored_bytes + b.preview_bytes) AS t FROM safebox_blob b JOIN safebox_file f ON f.blob_id = b.id WHERE f.id IN (?)',
    [[lot9.plage.id, lot9.hotel.id, lot9.coucher.id]],
  );
  assert.strictEqual(apres - avant, Number(nouveaux.t), 'seuls les contenus nouveaux comptent');
  // Ce que Lina avait déjà (la vidéo) ne compte pas deux fois.
  const [blobs] = await pool.query(
    'SELECT COALESCE(SUM(t), 0) AS t FROM (SELECT DISTINCT b.id, b.stored_bytes + b.preview_bytes AS t FROM safebox_file f JOIN safebox_blob b ON b.id = f.blob_id WHERE f.alanyaID = ? AND f.trashed_at IS NULL) x',
    [Mx],
  );
  assert.strictEqual(apres, Number(blobs[0].t));
  const contenu = await svc.listFolder(Mx, garde.folder.id);
  assert.deepStrictEqual(contenu.files.map((f) => f.name).sort(), ['Coucher.jpg', 'Danse.mp4', 'Hotel.pdf', 'Plage.jpg']);
  // Garder encore : un second album « (2) ».
  assert.strictEqual((await svc.saveShare(Mx, p.shareId)).folder.name, 'Kribi 2026 (2)');
  const carte = await svc.shareInfo(Mx, p.shareId);
  assert.strictEqual(carte.savedCount, 4);
  assert.deepStrictEqual((await svc.shareInfo(Ex, p.shareId)).tracking, { members: 2, downloaded: 1, saved: 1 });
  // Pas d'espace : rien n'est gardé.
  const Px = await compte('sans-place');
  await pool.query('INSERT INTO conv_participants (conversID, alanyaID) VALUES (?, ?)', [lot9.conv, Px]);
  const petit = createSafeboxService({
    db: pool, getStorage: () => stockage, env, getSettings: async () => reglages, trashDays: async () => 30,
    spaceFor: async () => ({ quotaBytes: 100, maxFileBytes: reglages.maxFileBytes, plus: false }),
  });
  await refuse(petit.saveShare(Px, p.shareId), 'SAFEBOX_QUOTA_EXCEEDED');
  const [[dossiers]] = await pool.query('SELECT COUNT(*) AS n FROM safebox_folder WHERE alanyaID = ? AND parent_id IS NOT NULL', [Px]);
  assert.strictEqual(Number(dossiers.n), 0, 'l\'album n\'est pas resté à moitié');
  await pool.query('DELETE FROM conv_participants WHERE conversID = ? AND alanyaID = ?', [lot9.conv, Px]);
});

test('lot 9 : Reçus, suivi, badge des fichiers partagés en lot', async () => {
  const { Ex, Dx, Hx, p, simple, selection, plage, danse, album } = lot9;
  const recus = await svc.receivedShares(Dx);
  assert.deepStrictEqual(recus.shares.map((s) => s.id), [selection.shareId, p.shareId, simple.shareId]);
  const albumRecu = recus.shares.find((s) => s.id === p.shareId);
  assert.strictEqual(albumRecu.kind, 'batch');
  assert.strictEqual(albumRecu.count, 4);
  assert.deepStrictEqual(albumRecu.sender, { id: Ex, name: 'Clarisse', avatarUrl: null });
  assert.ok(albumRecu.receivedAt, 'téléchargé');
  assert.ok(albumRecu.cover.previewUrl && albumRecu.cover.key);
  const simpleRecu = recus.shares.find((s) => s.id === simple.shareId);
  assert.strictEqual(simpleRecu.receivedAt, null);
  assert.strictEqual(simpleRecu.quality, 'original');
  assert.deepStrictEqual((await svc.receivedShares(Ex)).shares, [], 'mes envois n\'y sont pas');
  assert.deepStrictEqual((await svc.receivedShares(Hx)).shares, [], 'pas membre : rien');
  assert.deepStrictEqual((await svc.receivedShares(Dx, { cursor: selection.shareId })).shares.map((s) => s.id), [p.shareId, simple.shareId]);

  // Le suivi : l'expéditeur seul.
  await refuse(svc.shareRecipients(Dx, p.shareId), 'SAFEBOX_NOT_FOUND');
  const suivi = await svc.shareRecipients(Ex, p.shareId);
  assert.deepStrictEqual(suivi.members.map((m) => [m.name, m.state]), [['Lina', 'saved'], ['Paul', 'downloaded']]);
  assert.deepStrictEqual(suivi.tracking, { members: 2, downloaded: 1, saved: 1 });

  // Le badge d'un fichier compte aussi les partages en lot.
  const vus = (await svc.listFolder(Ex, album.id)).files;
  const badge = (f) => vus.find((x) => x.id === f.id).sent;
  assert.deepStrictEqual(badge(danse), { shares: 2, recipients: 2, received: 2, lastConversationId: lot9.conv });
  assert.deepStrictEqual(badge(plage), { shares: 2, recipients: 2, received: 2, lastConversationId: lot9.conv });
});

test('lot 9 : retirer le partage, fichier supprimé dans un lot, modération d\'un lot', async () => {
  const { Ex, Dx, Hx, p, selection, plage, hotel } = lot9;
  // Un élément mis à la corbeille par l'expéditeur n'est plus disponible ; le reste oui.
  await svc.trashFile(Ex, hotel.id);
  const carte = await svc.shareInfo(Dx, p.shareId);
  assert.strictEqual(carte.availableCount, 3);
  const hotelItem = (await svc.shareItems(Dx, p.shareId)).items.find((i) => i.name === 'Hotel.pdf');
  assert.deepStrictEqual([hotelItem.available, hotelItem.key], [false, undefined]);
  await refuse(svc.shareDownload(Dx, p.shareId, { item: hotelItem.id }), 'SAFEBOX_SHARE_REVOKED');

  // Retirer le partage : l'expéditeur seul ; la carte le dit, le fichier reste chez lui.
  await refuse(svc.revokeShare(Dx, selection.shareId), 'SAFEBOX_NOT_FOUND');
  await refuse(svc.revokeShare(Hx, selection.shareId), 'SAFEBOX_NOT_FOUND');
  assert.deepStrictEqual(await svc.revokeShare(Ex, selection.shareId), { id: selection.shareId, revoked: true });
  assert.deepStrictEqual(await svc.revokeShare(Ex, selection.shareId), { id: selection.shareId, revoked: true }, 'rejouable');
  const retiree = await svc.shareInfo(Dx, selection.shareId);
  assert.deepStrictEqual(
    [retiree.available, retiree.revokedBySender, retiree.removedByModeration, retiree.cover],
    [false, true, false, []],
  );
  const [elementRetire] = (await svc.shareItems(Dx, selection.shareId)).items;
  assert.strictEqual(elementRetire.available, false);
  await refuse(svc.shareDownload(Dx, selection.shareId, { item: elementRetire.id }), 'SAFEBOX_SHARE_REVOKED');
  assert.strictEqual((await svc.downloadFile(Ex, plage.id)).blocks.length, 1, 'le fichier reste dans le coffre');
  await assert.rejects(resolveSafeboxShareFields(
    { type: 11, content: JSON.stringify({ v: 1, share: selection.shareId }), senderID: Ex, conversationID: lot9.conv },
    { db: pool },
  ), (e) => e.code === 'SAFEBOX_SHARE_INVALID', 'un partage retiré ne repart pas dans un message');

  // Modération d'un lot : un aperçu, tous ses contenus retirés puis supprimés partout.
  const vu = await svc.moderationView(p.shareId);
  assert.deepStrictEqual([vu.kind, vu.count], ['batch', 4]);
  assert.ok(vu.preview.startsWith('data:image/jpeg;base64,'));
  assert.ok(vu.activeShares >= 1);
  assert.ok((await svc.moderationRevoke(p.shareId)).revoked >= 1);
  const apres = await svc.shareInfo(Dx, p.shareId);
  assert.deepStrictEqual([apres.available, apres.removedByModeration, apres.revokedBySender], [false, true, false]);
  const sup = await svc.moderationDelete(p.shareId);
  assert.strictEqual(sup.megaDeleted, true);
  await refuse(svc.downloadFile(Ex, plage.id), 'SAFEBOX_NOT_FOUND');
  assert.strictEqual((await svc.usageOf(lot9.Mx)).usedBytes, 0, 'les copies gardées partent aussi');
});

test('une liste gardée en plusieurs fois reste dans l\'ordre de l\'expéditeur (migration 134)', async () => {
  const [[c134]] = await pool.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_file' AND COLUMN_NAME = 'sort_key'`);
  const avec134 = Number(c134.n) > 0;
  const P = await compte('Paul-ordre');
  const G = await compte('Awa-ordre');
  const [conv] = await pool.query('INSERT INTO conversation () VALUES ()');
  await pool.query('INSERT INTO conv_participants (conversID, alanyaID) VALUES ?', [[[conv.insertId, P], [conv.insertId, G]]]);
  const musique = async (qui) => (await svc.overview(qui)).roots.find((r) => r.root === 'musique').id;
  const depot = async (qui, dossier, nom, taille) => {
    const r = await svc.reserveUpload(qui, { folderId: dossier, name: nom, size: taille, plainSize: taille, cipherFormat: 'SBX1' });
    deposer(r);
    return svc.completeUpload(qui, r.fileId, { key: cle.toString('base64') });
  };
  const noms = async (id) => (await svc.listFolder(G, id)).files.map((f) => f.name);

  const liste = await svc.createFolder(P, { parentId: await musique(P), name: 'Louanges' });
  for (const [i, n] of ['S5', 'S4', 'S3', 'S2', 'S1'].entries()) await depot(P, liste.id, `${n}.mp3`, 40 + i);
  const envoi = await svc.createShare(P, { conversationId: conv.insertId, folderId: liste.id, subfolders: true });
  const { items } = await svc.shareItems(G, envoi.shareId);
  assert.deepStrictEqual(items.map((i) => i.name), ['S1.mp3', 'S2.mp3', 'S3.mp3', 'S4.mp3', 'S5.mp3']);
  const garder = (i) => svc.saveShare(G, envoi.shareId, { into: 'recus', itemIds: [items[i].id] });

  // La 2e, puis un morceau à moi, puis la 4e, puis le reste.
  const id = (await garder(1)).folder.id;
  const mien = await depot(G, await musique(G), 'Le mien.mp3', 50);
  await svc.updateFile(G, mien.id, { folderId: id });
  await garder(3);
  assert.deepStrictEqual(await noms(id), avec134
    ? ['S2.mp3', 'Le mien.mp3', 'S4.mp3'] : ['S4.mp3', 'Le mien.mp3', 'S2.mp3']);
  await svc.saveShare(G, envoi.shareId, { into: 'recus' });
  const vus = await noms(id);
  assert.strictEqual(vus.length, 6);
  if (!avec134) return;
  assert.deepStrictEqual(vus.filter((n) => n.startsWith('S')), items.map((i) => i.name));
  const [[cles]] = await pool.query('SELECT COUNT(*) AS n, COUNT(DISTINCT COALESCE(sort_key, id)) AS d FROM safebox_file');
  assert.strictEqual(Number(cles.n), Number(cles.d), 'une clé, un fichier');
  assert.deepStrictEqual((await svc.listFolderFiles(G, id)).files.map((f) => f.name), vus);
  // Envoyé à son tour : le même ordre.
  const renvoi = await svc.createShare(G, { conversationId: conv.insertId, folderId: id, subfolders: true });
  assert.deepStrictEqual((await svc.shareItems(P, renvoi.shareId)).items.map((i) => i.name), vus);
});

test('Reçus (28/12/2026, migration 133) : sous-dossiers conservés, garder en partie, ranger ailleurs', async () => {
  const P = await compte('Paul-musique');
  const G = await compte('Awa');
  const [conv] = await pool.query('INSERT INTO conversation () VALUES ()');
  await pool.query('INSERT INTO conv_participants (conversID, alanyaID) VALUES ?', [[[conv.insertId, P], [conv.insertId, G]]]);
  const racines = async (qui) => Object.fromEntries((await svc.overview(qui)).roots.map((r) => [r.root, r.id]));
  const rP = await racines(P);
  const rG = await racines(G);
  const depot = async (dossier, nom, taille) => {
    const r = await svc.reserveUpload(P, { folderId: dossier, name: nom, size: taille, plainSize: taille, cipherFormat: 'SBX1' });
    deposer(r);
    return svc.completeUpload(P, r.fileId, { key: cle.toString('base64') });
  };
  const noms = async (qui, id) => (await svc.listFolder(qui, id)).files.map((f) => f.name);

  // « Ma musique » : un morceau, deux listes dont une dans une liste, un dossier vide.
  const tout = await svc.createFolder(P, { parentId: rP.musique, name: 'Ma musique' });
  const makossa = await svc.createFolder(P, { parentId: tout.id, name: 'Makossa' });
  const gospel = await svc.createFolder(P, { parentId: tout.id, name: 'Gospel' });
  const live = await svc.createFolder(P, { parentId: gospel.id, name: 'Live' });
  await svc.createFolder(P, { parentId: tout.id, name: 'Vide' });
  await depot(tout.id, 'Intro.mp3', 11);
  await depot(gospel.id, 'G1.mp3', 12);
  await depot(gospel.id, 'G2.mp3', 13);
  await depot(live.id, 'L1.mp3', 14);
  const m1 = await depot(makossa.id, 'M1.mp3', 15);
  // La même chanson dans deux listes.
  await pool.query(
    `INSERT INTO safebox_file (alanyaID, folder_id, blob_id, name, ext, mime, family)
     SELECT alanyaID, ?, blob_id, name, ext, mime, family FROM safebox_file WHERE id = ?`, [live.id, m1.id]);

  // Une ancienne application n'envoie que les fichiers du dossier.
  const ancien = await svc.createShare(P, { conversationId: conv.insertId, folderId: tout.id });
  assert.deepStrictEqual([ancien.count, ancien.folderCount], [1, 0]);

  const p = await svc.createShare(P, { conversationId: conv.insertId, folderId: tout.id, subfolders: true });
  assert.deepStrictEqual([p.name, p.count, p.folderCount, p.families], ['Ma musique', 6, 3, { audios: 6 }]);
  const champs = await resolveSafeboxShareFields(
    { type: 11, content: JSON.stringify({ v: 1, share: p.shareId }), senderID: P, conversationID: conv.insertId }, { db: pool });
  assert.strictEqual(JSON.parse(champs.content).folders, 3);
  assert.strictEqual((await svc.shareInfo(G, p.shareId)).folderCount, 3);
  const { items } = await svc.shareItems(G, p.shareId);
  assert.deepStrictEqual(items.map((i) => [i.name, i.path.join('/')]), [
    ['Intro.mp3', ''], ['G2.mp3', 'Gospel'], ['G1.mp3', 'Gospel'],
    ['M1.mp3', 'Gospel/Live'], ['L1.mp3', 'Gospel/Live'], ['M1.mp3', 'Makossa'],
  ]);
  const enAttente = async () => (await svc.receivedShares(G, { pending: true })).shares.map((s) => s.id);
  assert.deepStrictEqual(await enAttente(), [p.shareId, ancien.shareId]);

  // Garder une liste seulement.
  const gospelIds = items.filter((i) => i.path[0] === 'Gospel').map((i) => i.id);
  const garde = await svc.saveShare(G, p.shareId, { into: 'recus', itemIds: gospelIds });
  assert.deepStrictEqual([garde.folder.root, garde.folder.parentId, garde.folder.name, garde.files], ['recus', rG.recus, 'Ma musique', 4]);
  await refuse(svc.saveShare(G, p.shareId, { into: 'recus', itemIds: [999999] }), 'SAFEBOX_NOT_FOUND');
  assert.ok((await enAttente()).includes(p.shareId), 'pas encore tout gardé');

  // Reçus : d'où ça vient et ce qu'il y a dedans.
  const [vu] = (await svc.listFolder(G, rG.recus)).folders;
  assert.deepStrictEqual(vu.summary, { folders: 2, files: 4, plainBytes: 12 + 13 + 14 + 15, families: { audios: 4 } });
  assert.deepStrictEqual([vu.received.shareId, vu.received.conversationId, vu.received.sender],
    [p.shareId, conv.insertId, { id: P, name: 'Paul-musique' }]);

  // Rangé dans Musique, puis le reste : le même dossier se complète, dans l'ordre.
  await svc.updateFolder(G, garde.folder.id, { parentId: rG.musique });
  const suite = await svc.saveShare(G, p.shareId, { into: 'recus' });
  assert.deepStrictEqual([suite.folder.id, suite.folder.root, suite.files], [garde.folder.id, 'musique', 2]);
  const liste = await svc.listFolder(G, garde.folder.id);
  assert.deepStrictEqual(liste.folders.map((d) => d.name), ['Gospel', 'Makossa']);
  assert.deepStrictEqual(await noms(G, garde.folder.id), await noms(P, tout.id));
  assert.deepStrictEqual(await noms(G, liste.folders[0].id), await noms(P, gospel.id));
  const [liveG] = (await svc.listFolder(G, liste.folders[0].id)).folders;
  assert.deepStrictEqual(await noms(G, liveG.id), ['M1.mp3', 'L1.mp3']);
  const carte = await svc.shareInfo(G, p.shareId);
  assert.deepStrictEqual([carte.savedCount, carte.availableCount], [6, 6]);
  assert.deepStrictEqual(await enAttente(), [], 'tout est gardé, l\'autre envoi aussi : même contenu');
  assert.strictEqual((await svc.usageOf(G)).usedBytes, 11 + 12 + 13 + 14 + 15, 'la chanson en double compte une fois');
  assert.strictEqual((await svc.saveShare(G, p.shareId, { into: 'recus' })).files, 0, 'rejouable');

  // Tout le dossier en une demande, dans l'ordre où on le voit.
  const enUneFois = await svc.listFolderFiles(G, garde.folder.id);
  assert.deepStrictEqual(enUneFois.files.map((f) => f.name), items.map((i) => i.name));
  assert.strictEqual(enUneFois.nextCursor, null);
  assert.deepStrictEqual((await svc.listFolderFiles(G, garde.folder.id, { cursor: '4' })).files.map((f) => f.name), ['L1.mp3', 'M1.mp3']);
  await refuse(svc.listFolderFiles(P, garde.folder.id), 'SAFEBOX_NOT_FOUND');

  // Un dossier de chansons ne va pas dans Photos ; il revient dans Reçus.
  await refuse(svc.updateFolder(G, garde.folder.id, { parentId: rG.photos }), 'SAFEBOX_WRONG_FAMILY');
  await svc.updateFolder(G, garde.folder.id, { parentId: rG.recus });

  // Un fichier gardé seul arrive aussi dans Reçus, avec son expéditeur.
  const photo = await depot(rP.photos, 'Noce.jpg', 16);
  const seul = await svc.createShare(P, { conversationId: conv.insertId, fileId: photo.id });
  const gardee = await svc.saveShare(G, seul.shareId, { into: 'recus' });
  assert.deepStrictEqual([gardee.folderId, gardee.folderRoot], [rG.recus, 'recus']);
  const [dansRecus] = (await svc.listFolder(G, rG.recus)).files;
  assert.deepStrictEqual([dansRecus.id, dansRecus.received.sender.name], [gardee.id, 'Paul-musique']);

  // Rangé ailleurs, puis « Garder » une deuxième fois : le même fichier, là où il est.
  await svc.updateFile(G, gardee.id, { folderId: rG.albums });
  const encore = await svc.saveShare(G, seul.shareId, { into: 'recus' });
  assert.deepStrictEqual([encore.id, encore.folderId, encore.folderRoot], [gardee.id, rG.albums, 'albums']);

  // Une photo jetée d'un dossier devenu de Musique revient dans Photos.
  await svc.updateFile(G, gardee.id, { folderId: garde.folder.id });
  await svc.trashFile(G, gardee.id);
  await svc.updateFolder(G, garde.folder.id, { parentId: rG.musique });
  assert.strictEqual((await svc.restoreFile(G, gardee.id)).folderId, rG.photos);

  // Une partie du dossier (grande liste en plusieurs cartes), puis « Envoyer
  // ailleurs » : les sous-dossiers suivent dans les deux cas.
  const chemins = async (id) => (await svc.shareItems(G, id)).items.map((i) => [i.name, i.path.join('/')]);
  const l1 = (await svc.listFolder(P, live.id)).files.find((f) => f.name === 'L1.mp3');
  const partie = await svc.createShare(P, {
    conversationId: conv.insertId, folderId: tout.id, subfolders: true, fileIds: [l1.id, m1.id], title: 'Ma musique · 1/2',
  });
  const attendu = [['L1.mp3', 'Gospel/Live'], ['M1.mp3', 'Makossa']];
  // « 1/2 » : la barre, interdite dans un nom, est remplacée par sa jumelle.
  assert.deepStrictEqual([partie.name, partie.folderCount, await chemins(partie.shareId)], ['Ma musique · 1\u22152', 3, attendu]);
  await refuse(svc.createShare(P, {
    conversationId: conv.insertId, folderId: gospel.id, subfolders: true, fileIds: [m1.id] }), 'SAFEBOX_NOT_FOUND');
  const ailleurs = await svc.createShare(P, {
    conversationId: conv.insertId, fileIds: [l1.id, m1.id], title: 'Ma musique', again: partie.shareId });
  assert.deepStrictEqual([ailleurs.folderCount, await chemins(ailleurs.shareId)], [3, attendu]);
  // Le numéro d'un envoi d'un autre n'apprend rien : pas de sous-dossiers.
  const aG = await svc.createShare(G, { conversationId: conv.insertId, again: partie.shareId, title: 'x',
    fileIds: (await svc.listFolder(G, liste.folders[0].id)).files.map((f) => f.id) });
  assert.strictEqual(aG.folderCount, 0);

  // L'envoi retiré, ce qui est gardé reste ; le partage supprimé, aussi.
  await svc.revokeShare(P, p.shareId);
  await pool.query('DELETE FROM safebox_share WHERE id = ?', [p.shareId]);
  assert.strictEqual((await noms(G, liste.folders[0].id)).length, 2);
});

// ── Lot 10 : sauvegarde automatique (migration 111) ───────────────────────

test('sauvegarde automatique : doublons, ajout sans copie à Photos, « ne plus sauvegarder »', async () => {
  const P = await compte('sauvegarde');
  const Q = await compte('autre-telephone');
  const racines = Object.fromEntries((await svc.overview(P)).roots.map((r) => [r.root, r.id]));
  const fp = (n) => crypto.createHash('sha256').update(`original-${n}`).digest('hex');
  const deposerAvec = async (qui, folderId, name, empreinte, plus = {}) => {
    const r = await svc.reserveUpload(qui, {
      folderId, name, size: 20, plainSize: 20, cipherFormat: 'SBX1', sourceFp: empreinte, ...plus,
    });
    deposer(r);
    return svc.completeUpload(qui, r.fileId, { key: cle.toString('base64') });
  };
  await refuse(svc.reserveUpload(P, { folderId: racines.photos, name: 'x.jpg', size: 20, plainSize: 20, cipherFormat: 'SBX1', sourceFp: 'zz' }), 'SAFEBOX_INVALID_FINGERPRINT');

  // Sauvegardée dans Photos, ajoutée à la main dans un album, envoi en cours.
  const sauvee = await deposerAvec(P, racines.photos, 'Sauvee.jpg', fp(1));
  const album = await svc.createFolder(P, { parentId: racines.albums, name: 'Kribi' });
  const dansAlbum = await deposerAvec(P, album.id, 'Album.jpg', fp(2));
  await svc.reserveUpload(P, { folderId: racines.videos, name: 'EnCours.mp4', size: 20, plainSize: 20, cipherFormat: 'SBX1', sourceFp: fp(3) });

  const etats = (r) => Object.fromEntries(Object.entries(r.results).map(([k, v]) => [k, v.state]));
  const avant = await svc.backupCheck(P, { fps: [fp(1), fp(2), fp(3), fp(4)] });
  assert.deepStrictEqual(etats(avant), { [fp(1)]: 'saved', [fp(2)]: 'elsewhere', [fp(3)]: 'uploading', [fp(4)]: 'new' });
  assert.strictEqual(avant.results[fp(1)].fileId, sauvee.id);
  // 11/11/2026 : la qualité, pour ne retirer du téléphone que ce que le coffre garde en Original.
  assert.strictEqual(avant.results[fp(1)].original, true);
  assert.strictEqual(avant.results[fp(2)].original, true);
  assert.strictEqual('original' in avant.results[fp(3)], false);
  assert.strictEqual('original' in avant.results[fp(4)], false);
  await deposerAvec(P, racines.photos, 'EnHd.jpg', fp(6), { compressed: true, quality: 'hd', originalSize: 40 });
  const hd = (await svc.backupCheck(P, { fps: [fp(6)] })).results[fp(6)];
  assert.deepStrictEqual([hd.state, hd.original], ['saved', false]);

  // L'empreinte est liée au compte : le même original n'est pas « déjà là » chez un autre.
  assert.deepStrictEqual(etats(await svc.backupCheck(Q, { fps: [fp(1)] })), { [fp(1)]: 'new' });

  // « link » : la photo de l'album rejoint Photos, sans copie ni espace en plus.
  const espace = (await svc.usageOf(P)).usedBytes;
  const origineAvant = (await svc.usageOf(P)).originalBytes;
  assert.ok(origineAvant > espace, 'EnHd.jpg a été compressée');
  const lie = await svc.backupCheck(P, { fps: [fp(2)], link: true });
  assert.strictEqual(lie.results[fp(2)].state, 'saved');
  assert.strictEqual(lie.results[fp(2)].linked, true);
  const photos = await svc.listFolder(P, racines.photos);
  assert.ok(photos.files.some((f) => f.name === 'Album.jpg'), 'dans Photos aussi');
  assert.strictEqual((await svc.usageOf(P)).usedBytes, espace);
  assert.strictEqual((await svc.usageOf(P)).originalBytes, origineAvant, 'un contenu à deux endroits compte une fois');
  assert.strictEqual((await svc.backupCheck(P, { fps: [fp(2)] })).results[fp(2)].state, 'saved');

  // Supprimée d'un seul endroit : encore là. Supprimée partout : ne plus sauvegarder.
  const lienPhotos = photos.files.find((f) => f.name === 'Album.jpg');
  await svc.trashFile(P, dansAlbum.id);
  assert.strictEqual((await svc.backupCheck(P, { fps: [fp(2)] })).results[fp(2)].state, 'saved');
  await svc.trashFile(P, lienPhotos.id);
  assert.strictEqual((await svc.backupCheck(P, { fps: [fp(2)] })).results[fp(2)].state, 'skip');
  await svc.emptyTrash(P);
  assert.strictEqual((await svc.backupCheck(P, { fps: [fp(2)] })).results[fp(2)].state, 'skip', 'même après la corbeille vidée');

  // Restaurée : elle se sauvegarde de nouveau.
  await svc.trashFile(P, sauvee.id);
  assert.strictEqual((await svc.backupCheck(P, { fps: [fp(1)] })).results[fp(1)].state, 'skip');
  await svc.restoreFile(P, sauvee.id);
  assert.strictEqual((await svc.backupCheck(P, { fps: [fp(1)] })).results[fp(1)].state, 'saved');

  // Un dossier mis à la corbeille avec ses photos sauvegardées : pareil, et son retour aussi.
  const sous = await svc.createFolder(P, { parentId: racines.photos, name: 'Vacances' });
  await deposerAvec(P, sous.id, 'Plage.jpg', fp(5));
  await svc.trashFolder(P, sous.id);
  assert.strictEqual((await svc.backupCheck(P, { fps: [fp(5)] })).results[fp(5)].state, 'skip');
  await svc.restoreFolder(P, sous.id);
  assert.strictEqual((await svc.backupCheck(P, { fps: [fp(5)] })).results[fp(5)].state, 'saved');

  // « Ne plus sauvegarder » demandé par le téléphone.
  await svc.backupSkip(P, { fps: [fp(4), fp(4)] });
  assert.strictEqual((await svc.backupCheck(P, { fps: [fp(4)] })).results[fp(4)].state, 'skip');
  await refuse(svc.backupCheck(P, { fps: [] }), 'SAFEBOX_INVALID_FINGERPRINT');
  await refuse(svc.backupSkip(P, { fps: ['x'] }), 'SAFEBOX_INVALID_FINGERPRINT');
});

// ── Lot 4 : espace Alanya Plus ─────────────────────────────────────────────

test('Alanya Plus : espace et taille de fichier du plan', async () => {
  const plus = createSafeboxService({
    db: pool, getStorage: () => stockage, env, getSettings: async () => reglages, trashDays: async () => 30,
    spaceFor: async () => ({ quotaBytes: 200 * Mio, maxFileBytes: 2 * 1024 * Mio, plus: true }),
  });
  const v = await plus.overview(E);
  assert.strictEqual(v.quota.quotaBytes, 200 * Mio);
  assert.strictEqual(v.quota.plus, true);
  assert.strictEqual(v.quota.baseQuotaBytes, 50 * Mio);
  assert.strictEqual(v.limits.maxFileBytes, 2 * 1024 * Mio);
  // 60 Mio passe avec Plus, alors que l'espace de base (50 Mio) le refuserait.
  const racines = Object.fromEntries(v.roots.map((r) => [r.root, r.id]));
  const r = await plus.reserveUpload(E, { folderId: racines.documents, name: 'gros.pdf', size: 60 * Mio, plainSize: 60 * Mio, cipherFormat: 'E2C1' });
  await refuse(svc.reserveUpload(E, { folderId: racines.documents, name: 'gros2.pdf', size: 60 * Mio, plainSize: 60 * Mio, cipherFormat: 'E2C1' }), 'SAFEBOX_QUOTA_EXCEEDED');
  await plus.cancelUpload(E, r.fileId);
});

test('« Mon abonnement » : mon offre, l\'offre gratuite et les offres en vente (migration 129)', async () => {
  const avecAbonnement = (space, abonnement) => createSafeboxService({
    db: pool, getStorage: () => stockage, env, getSettings: async () => reglages, trashDays: async () => 30,
    spaceFor: async () => space,
    subscriptionOf: async () => abonnement,
  });
  const gratuit = { quotaBytes: 50 * Mio, maxFileBytes: reglages.maxFileBytes, plus: false };
  // Sans la table `plan` (abonnement pas installé) : aucune offre, l'offre gratuite.
  let r = await avecAbonnement(gratuit, null).plans(E);
  assert.deepStrictEqual(r.plans, []);
  assert.strictEqual(r.current.free, true);
  assert.strictEqual(r.current.plan, null);
  assert.strictEqual(r.current.endsAt, null);
  assert.strictEqual(r.current.quotaBytes, 50 * Mio);
  assert.strictEqual(r.free.quotaBytes, 50 * Mio);
  assert.strictEqual(r.current.monthlyBytes, 3 * 50 * Mio, 'trois fois l\'espace par défaut (migration 123)');

  // La table d'avant la migration 129 : la taille de Plus pour toutes les offres.
  await pool.query(`CREATE TABLE plan (id INT AUTO_INCREMENT PRIMARY KEY, code VARCHAR(40), name_i18n JSON,
    safebox_bytes BIGINT NULL, price_amount INT, currency CHAR(3), duration_months TINYINT,
    is_active TINYINT, is_featured TINYINT, is_recommended TINYINT NOT NULL DEFAULT 0, sort_order SMALLINT)`);
  try {
    await pool.query(`INSERT INTO plan (code, name_i18n, safebox_bytes, price_amount, currency, duration_months, is_active, is_featured, sort_order)
      VALUES ('plus', '{"fr":"Plus"}', 200 * 1048576, 6000, 'XAF', 12, 1, 0, 2),
             ('confort', '{"fr":"Confort"}', 400 * 1048576, 10000, 'XAF', 12, 1, 0, 3),
             ('ancien', '{"fr":"Ancien"}', 10, 1, 'XAF', 12, 0, 0, 1)`);
    r = await avecAbonnement(gratuit, null).plans(E);
    assert.deepStrictEqual(r.plans.map((p) => p.code), ['plus', 'confort'], 'actives seulement, dans l\'ordre');
    assert.strictEqual(r.plans[0].maxFileBytes, Math.max(reglages.maxFileBytes, reglages.maxFileBytesPlus));
    assert.deepStrictEqual(r.plans[1].name, { fr: 'Confort' });
    assert.strictEqual(r.plans[1].price, 10000);

    // Après la migration 129 : la taille propre à chaque offre.
    const sql = require('fs').readFileSync(require('path').join(__dirname, '../../../migrations/129_plan_taille_fichier_coffre.sql'), 'utf8');
    for (const q of sql.replace(/^--.*$/gm, '').split(';').map((x) => x.trim()).filter(Boolean)) await pool.query(q);
    await pool.query("UPDATE plan SET safebox_max_file_bytes = 5 * 1073741824, is_recommended = 1 WHERE code = 'confort'");
    // Abonné à Plus : son offre, sa fin, son renouvellement.
    const plus = { quotaBytes: 200 * Mio, maxFileBytes: 2 * 1024 * Mio, plus: true };
    r = await avecAbonnement(plus, { plan: 'plus', endsAt: '2027-03-14T00:00:00.000Z', autoRenew: false, exempt: false }).plans(E);
    assert.strictEqual(r.plans.find((p) => p.code === 'confort').maxFileBytes, 5 * 1073741824);
    assert.strictEqual(r.plans.find((p) => p.code === 'confort').recommended, true, '« Recommandé » : is_recommended');
    assert.strictEqual(r.plans.find((p) => p.code === 'plus').recommended, false);
    assert.strictEqual(r.current.plan, 'plus');
    assert.deepStrictEqual(r.current.name, { fr: 'Plus' });
    assert.strictEqual(r.current.free, false);
    assert.strictEqual(r.current.endsAt, '2027-03-14T00:00:00.000Z');
    assert.strictEqual(r.current.quotaBytes, 200 * Mio);
    // Une période hors phase payante ne donne rien : l'offre affichée est celle qu'on a.
    r = await avecAbonnement(gratuit, { plan: 'plus', endsAt: '2027-03-14T00:00:00.000Z', autoRenew: true, exempt: false }).plans(E);
    assert.strictEqual(r.current.free, true);
    assert.strictEqual(r.current.endsAt, null);
    // L'équipe, sans période : ni offre ni fin.
    r = await avecAbonnement(plus, { plan: null, endsAt: null, autoRenew: false, exempt: true }).plans(E);
    assert.strictEqual(r.current.team, true);
    assert.strictEqual(r.current.plan, null);
  } finally {
    await pool.query('DROP TABLE IF EXISTS plan');
  }
});

test('surplus après la grille (lot 5) : 60 jours, rappels à 30, 7 et 1 jour, puis suppression', async () => {
  const S = await compte('surplus');
  const L = await compte('surplus-libere');
  const racinesS = Object.fromEntries((await svc.overview(S)).roots.map((r) => [r.root, r.id]));
  const racinesL = Object.fromEntries((await svc.overview(L)).roots.map((r) => [r.root, r.id]));
  const ancien = await deposerFichier(S, racinesS.documents, 'ancien.pdf', 60);
  await new Promise((r) => setTimeout(r, 1100)); // created_at à la seconde
  const recent = await deposerFichier(S, racinesS.documents, 'recent.pdf', 60);
  const aLiberer = await deposerFichier(L, racinesL.documents, 'gros.pdf', 150);
  const messages = [];
  const petit = createSafeboxService({
    db: pool, getStorage: () => stockage, env, trashDays: async () => 30,
    getSettings: async () => ({ ...reglages, baseQuotaBytes: 100 }),
    // 100 octets pour les deux comptes du test, beaucoup pour les autres :
    // le passage voit tous les coffres de la base.
    spaceFor: async (id, r) => ({
      quotaBytes: [S, L].includes(id) ? r.baseQuotaBytes : 1024 ** 4, maxFileBytes: r.maxFileBytes, plus: false,
    }),
    notify: async (id, m) => { messages.push({ id, ...m }); },
  });
  const JOUR = 24 * 3600 * 1000;
  const t0 = new Date();
  const date = async (id) => (await pool.query(
    'SELECT surplus_purge_at, surplus_reminded FROM safebox_account WHERE alanyaID = ?', [id]))[0][0];

  let b = await petit.surplusSweep({ now: t0 });
  assert.strictEqual(b.dates, 2, 'une date pour chacun des deux coffres');
  const d = await date(S);
  assert.ok(Math.abs(new Date(d.surplus_purge_at) - t0 - 60 * JOUR) < 5000, 'dans 60 jours');
  assert.strictEqual(Number(d.surplus_reminded), 60);
  const premier = messages.find((m) => m.id === S);
  assert.strictEqual(premier.type, 'safebox_surplus');
  assert.match(premier.title, /votre espace est maintenant de/);
  assert.ok((await petit.overview(S)).quota.surplusPurgeAt, 'l\'application voit la date');

  // Rien de neuf le lendemain.
  messages.length = 0;
  await petit.surplusSweep({ now: new Date(t0.getTime() + JOUR) });
  assert.strictEqual(messages.filter((m) => m.id === S).length, 0);
  // L libère sa place : la date tombe, sans message.
  await svc.trashFile(L, aLiberer.id);
  await svc.emptyTrash(L);
  b = await petit.surplusSweep({ now: new Date(t0.getTime() + 2 * JOUR) });
  assert.strictEqual((await date(L)).surplus_purge_at, null);
  assert.ok(b.annules >= 1);

  // Rappels : à 30 jours, puis 7, puis 1, une seule fois chacun.
  const rappel = async (jours) => {
    messages.length = 0;
    await petit.surplusSweep({ now: new Date(t0.getTime() + (60 - jours) * JOUR + 60_000) });
    return messages.filter((m) => m.id === S);
  };
  assert.strictEqual((await rappel(30)).length, 1);
  assert.strictEqual(Number((await date(S)).surplus_reminded), 30);
  assert.strictEqual((await rappel(29)).length, 0, 'pas deux fois');
  const sept = await rappel(7);
  assert.strictEqual(sept.length, 1);
  assert.match(sept[0].title, /supprimés dans/);
  assert.strictEqual((await rappel(1)).length, 1);
  assert.match(messages[0].title, /demain/);

  // Le jour venu : le surplus part, le plus récent d'abord.
  messages.length = 0;
  b = await petit.surplusSweep({ now: new Date(t0.getTime() + 60 * JOUR + 60_000) });
  assert.strictEqual(b.purges, 1);
  assert.ok((await petit.usageOf(S)).usedBytes <= 100);
  const [[reste]] = await pool.query('SELECT COUNT(*) n FROM safebox_file WHERE id = ?', [ancien.id]);
  const [[parti]] = await pool.query('SELECT COUNT(*) n FROM safebox_file WHERE id = ?', [recent.id]);
  assert.strictEqual(Number(reste.n), 1, 'le plus ancien reste');
  assert.strictEqual(Number(parti.n), 0, 'le plus récent est parti');
  assert.strictEqual((await date(S)).surplus_purge_at, null);
  assert.match(messages[0].title, /supprimés/);
});

test('fin d\'Alanya Plus : envois et corbeille d\'abord, puis les plus récents', async () => {
  const reduit = createSafeboxService({
    db: pool, getStorage: () => stockage, env, getSettings: async () => reglages, trashDays: async () => 30,
    spaceFor: async () => ({ quotaBytes: 25 * Mio, maxFileBytes: 1024 * Mio, plus: false }),
  });
  const racines = Object.fromEntries((await svc.overview(X)).roots.map((r) => [r.root, r.id]));
  const vieux = await deposerFichier(X, racines.documents, 'vieux.pdf', 10 * Mio);
  await pool.query('UPDATE safebox_file SET created_at = DATE_SUB(NOW(), INTERVAL 10 DAY) WHERE id = ?', [vieux.id]);
  const moyen = await deposerFichier(X, racines.documents, 'moyen.pdf', 10 * Mio);
  await pool.query('UPDATE safebox_file SET created_at = DATE_SUB(NOW(), INTERVAL 5 DAY) WHERE id = ?', [moyen.id]);
  const recent = await deposerFichier(X, racines.documents, 'recent.pdf', 10 * Mio);
  const jete = await deposerFichier(X, racines.documents, 'jete.pdf', 5 * Mio);
  await svc.trashFile(X, jete.id);
  await svc.reserveUpload(X, { folderId: racines.documents, name: 'en-cours.pdf', size: 3 * Mio, plainSize: 3 * Mio, cipherFormat: 'E2C1' });
  // 38 Mio pour 25 : partent l'envoi (3), la corbeille (5), puis le plus récent (10) → 20 Mio.
  const r = await reduit.purgeExcess(X);
  assert.strictEqual(r.files, 3);
  const restants = (await svc.largestFiles(X)).files.map((f) => f.name).sort();
  assert.deepStrictEqual(restants, ['moyen.pdf', 'vieux.pdf']);
  assert.strictEqual((await svc.usageOf(X)).usedBytes, 20 * Mio);
  assert.ok(recent.id);
  // Sous l'espace, ou abonné : rien ne part.
  assert.deepStrictEqual(await reduit.purgeExcess(X), { files: 0, bytes: 0 });
});

test('rapprochement : objets sans fichier en base supprimés après deux jours', async () => {
  stockage.objets.set('u/inconnu/vieux/00001', 5);
  stockage.ages.set('u/inconnu/vieux/00001', new Date(Date.now() - 3 * 86_400_000));
  stockage.objets.set('u/inconnu/jeune/00001', 5);
  await assert.rejects(reconcile(pool, stockage, { alertFloor: 0, trigger: 'auto' }), /seuil/);
  assert.ok(stockage.objets.has('u/inconnu/vieux/00001'), 'rien supprimé au-delà du seuil');
  assert.strictEqual(await reconcile(pool, stockage, { alertFloor: 0, trigger: 'manual' }), 1);
  assert.ok(!stockage.objets.has('u/inconnu/vieux/00001'));
  assert.ok(stockage.objets.has('u/inconnu/jeune/00001'), 'trop récent : gardé');
  stockage.objets.delete('u/inconnu/jeune/00001');
  const avant = stockage.objets.size;
  assert.strictEqual(await reconcile(pool, stockage, { alertFloor: 10, trigger: 'manual' }), 0, 'les vrais blocs ne bougent pas');
  assert.strictEqual(stockage.objets.size, avant);
});

// ── Modération et fichiers perdus (décisions du 18/10/2026, points 7 et 8) ──

test('modération : aperçu, retrait de tous les partages, suppression partout', async () => {
  const Ex = await compte('expediteur-signale');
  const Dx = await compte('destinataire-x');
  const Rx = await compte('troisieme-x');
  const [c] = await pool.query('INSERT INTO conversation () VALUES ()');
  const convX = c.insertId;
  await pool.query('INSERT INTO conv_participants (conversID, alanyaID) VALUES (?, ?), (?, ?), (?, ?)',
    [convX, Ex, convX, Dx, convX, Rx]);
  const racinesEx = Object.fromEntries((await svc.overview(Ex)).roots.map((r) => [r.root, r.id]));
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(200)]);
  const apercuChiffre = encryptPreview(cle, jpeg);
  const r = await svc.reserveUpload(Ex, {
    folderId: racinesEx.photos, name: 'Signalee.jpg', size: 40, plainSize: 40,
    previewSize: apercuChiffre.length, cipherFormat: 'E2C1',
  });
  const prefixe = deposer(r);
  stockage.contenus.set(`${prefixe}apercu`, apercuChiffre);
  const f = await svc.completeUpload(Ex, r.fileId, { key: cle.toString('base64') });
  const p = await svc.createShare(Ex, { fileId: f.id, conversationId: convX });
  // Le destinataire l'enregistre puis le renvoie lui-même dans la discussion.
  const copie = await svc.saveShare(Dx, p.shareId);
  const p2 = await svc.createShare(Dx, { fileId: copie.id, conversationId: convX });

  // A : ce que voit la modération.
  const vu = await svc.moderationView(p.shareId);
  assert.ok(vu.preview.startsWith('data:image/jpeg;base64,'));
  assert.ok(Buffer.from(vu.preview.split(',')[1], 'base64').equals(jpeg), 'aperçu déchiffré par le serveur');
  assert.strictEqual(vu.vaults, 2);
  assert.strictEqual(vu.activeShares, 2);
  assert.strictEqual(vu.fileDeleted, false);
  await refuse(svc.moderationView(999999999), 'SAFEBOX_NOT_FOUND');

  // B : plus personne ne télécharge, d'aucun des deux partages ; les copies restent.
  assert.strictEqual((await svc.moderationRevoke(p.shareId)).revoked, 2);
  const carte = await svc.shareInfo(Rx, p.shareId);
  assert.strictEqual(carte.available, false);
  assert.strictEqual(carte.removedByModeration, true);
  await refuse(svc.shareDownload(Rx, p2.shareId), 'SAFEBOX_SHARE_REVOKED');
  await refuse(svc.saveShare(Rx, p.shareId), 'SAFEBOX_SHARE_REVOKED');
  assert.strictEqual((await svc.downloadFile(Dx, copie.id)).blocks.length, 1, 'la copie enregistrée reste');
  assert.strictEqual((await svc.moderationRevoke(p.shareId)).revoked, 0, 'rejouable');

  // C : supprimé partout, chez MEGA aussi.
  const sup = await svc.moderationDelete(p.shareId);
  assert.deepStrictEqual({ files: sup.files, vaults: sup.vaults, megaDeleted: sup.megaDeleted }, { files: 2, vaults: 2, megaDeleted: true });
  assert.ok(![...stockage.objets.keys()].some((k) => k.startsWith(prefixe)), 'plus rien chez MEGA');
  await refuse(svc.downloadFile(Dx, copie.id), 'SAFEBOX_NOT_FOUND');
  await refuse(svc.downloadFile(Ex, f.id), 'SAFEBOX_NOT_FOUND');
  assert.strictEqual((await svc.usageOf(Dx)).usedBytes, 0, 'l\'espace revient');
  const apres = await svc.moderationView(p.shareId);
  assert.strictEqual(apres.fileDeleted, true);
  assert.strictEqual(apres.preview, null);
});

test('fichiers perdus chez MEGA : marqués, refusés, démarqués s\'ils reviennent (migration 106)', async () => {
  const [[col]] = await pool.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_blob' AND COLUMN_NAME = 'lost_at'`,
  );
  const avec106 = Number(col.n) > 0;
  const P = await compte('proprietaire-perdu');
  const racinesP = Object.fromEntries((await svc.overview(P)).roots.map((r) => [r.root, r.id]));
  const r = await svc.reserveUpload(P, { folderId: racinesP.documents, name: 'Acte.pdf', size: 10, plainSize: 10, cipherFormat: 'E2C1' });
  const prefixe = deposer(r);
  const f = await svc.completeUpload(P, r.fileId, { key: cle.toString('base64') });
  const plusTard = new Date(Date.now() + 5000);
  const bloc = `${prefixe}00001`;
  const taille = stockage.objets.get(bloc);
  stockage.objets.delete(bloc); // disparu chez MEGA

  const r1 = await reconcileFull(pool, stockage, { alertFloor: 10, trigger: 'manual', now: plusTard });
  const lu = async () => (await svc.listFolder(P, racinesP.documents)).files.find((x) => x.id === f.id);
  if (!avec106) {
    assert.strictEqual(r1.perdus, null);
    assert.strictEqual((await lu()).lost, false);
    stockage.objets.set(bloc, taille);
    return;
  }
  assert.ok(r1.perdus >= 1);
  assert.strictEqual((await lu()).lost, true);
  const e = await refuse(svc.downloadFile(P, f.id), 'SAFEBOX_FILE_LOST');
  assert.strictEqual(e.status, 410);

  // Le contenu revient (lecture incomplète la fois d'avant) : démarqué.
  stockage.objets.set(bloc, taille);
  const r2 = await reconcileFull(pool, stockage, { alertFloor: 10, trigger: 'manual', now: plusTard });
  assert.ok(r2.retrouves >= 1);
  assert.strictEqual((await lu()).lost, false);
  assert.strictEqual((await svc.downloadFile(P, f.id)).blocks.length, 1);

  // Lecture du bucket qui revient vide : un passage automatique ne marque rien.
  for (let i = 0; i < 12; i += 1) await deposerFichier(P, racinesP.documents, `lot-${i}.pdf`, 3);
  const vide = { listPage: async () => ({ objects: [], next: undefined }), removeKeys: async () => {} };
  await assert.rejects(reconcileFull(pool, vide, { alertFloor: 10, trigger: 'auto', now: plusTard }), /semblent perdus/);
  assert.strictEqual((await lu()).lost, false, 'rien marqué au-delà du seuil');
});

test('commentaire d\'une photo : texte, audio, privé, compté dans l\'espace (migration 107)', async () => {
  const [[t]] = await pool.query(
    `SELECT COUNT(*) AS n FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_note'`,
  );
  const K = await compte('photographe');
  const racinesK = Object.fromEntries((await svc.overview(K)).roots.map((r) => [r.root, r.id]));
  const photo = await deposerFichier(K, racinesK.photos, 'Plage.jpg', 30);
  const pdf = await deposerFichier(K, racinesK.documents, 'Contrat.pdf', 30);
  const vue = async () => (await svc.listFolder(K, racinesK.photos)).files.find((x) => x.id === photo.id);
  if (!Number(t.n)) {
    assert.strictEqual((await vue()).note, null, 'sans la migration 107 : pas de commentaire, rien ne casse');
    return;
  }
  await refuse(svc.setNoteText(K, pdf.id, { text: 'x' }), 'SAFEBOX_NOTE_UNAVAILABLE');
  await refuse(svc.setNoteText(K, photo.id, { text: 'é'.repeat(201) }), 'SAFEBOX_NOTE_TOO_LONG');
  await refuse(svc.setNoteText(A, photo.id, { text: 'pas à moi' }), 'SAFEBOX_NOT_FOUND');
  assert.strictEqual((await svc.setNoteText(K, photo.id, { text: '  Mariage de Paul  ' })).note.text, 'Mariage de Paul');
  assert.deepStrictEqual((await vue()).note.audio, null);

  // Audio : réservé, compté, vérifié chez MEGA, puis lisible par son propriétaire.
  const avant = (await svc.usageOf(K)).usedBytes;
  await refuse(svc.reserveNoteAudio(K, photo.id, { size: 2000, plainSize: 1984, durationMs: 301_500 }), 'SAFEBOX_NOTE_TOO_LONG');
  const r1 = await svc.reserveNoteAudio(K, photo.id, { size: 2000, plainSize: 1984, durationMs: 60_000 });
  assert.strictEqual((await svc.usageOf(K)).usedBytes, avant + 2000);
  await refuse(svc.completeNoteAudio(K, photo.id, { key: cle.toString('base64') }), 'SAFEBOX_UPLOAD_INCOMPLETE');
  const objet1 = r1.url.replace('https://s4.test/put/', '').replace(/\?size=\d+$/, '');
  stockage.objets.set(objet1, 2000);
  const fin = await svc.completeNoteAudio(K, photo.id, { key: cle.toString('base64') });
  assert.strictEqual(fin.note.text, 'Mariage de Paul');
  assert.strictEqual(fin.note.audio.durationMs, 60_000);
  assert.strictEqual(fin.note.audio.key, cle.toString('base64'));
  assert.ok(fin.note.audio.url.endsWith('00001'));

  // Réenregistré : l'ancien audio part tout de suite de chez MEGA, l'espace ne compte que le nouveau.
  const r2 = await svc.reserveNoteAudio(K, photo.id, { size: 3000, plainSize: 2984, durationMs: 90_000 });
  assert.ok(!stockage.objets.has(objet1));
  assert.strictEqual((await svc.usageOf(K)).usedBytes, avant + 3000);
  const objet2 = r2.url.replace('https://s4.test/put/', '').replace(/\?size=\d+$/, '');
  stockage.objets.set(objet2, 3000);
  await svc.completeNoteAudio(K, photo.id, { key: cle.toString('base64') });

  // Privé : ni le destinataire d'un partage, ni sa copie enregistrée ne le voient.
  const Q = await compte('ami-photo');
  const [c] = await pool.query('INSERT INTO conversation () VALUES ()');
  await pool.query('INSERT INTO conv_participants (conversID, alanyaID) VALUES (?, ?), (?, ?)', [c.insertId, K, c.insertId, Q]);
  const p = await svc.createShare(K, { fileId: photo.id, conversationId: c.insertId });
  const plan = await svc.shareDownload(Q, p.shareId);
  assert.ok(!('note' in plan.file), 'le commentaire ne part pas avec la photo');
  const copie = await svc.saveShare(Q, p.shareId);
  const racinesQ = Object.fromEntries((await svc.overview(Q)).roots.map((r) => [r.root, r.id]));
  assert.strictEqual((await svc.listFolder(Q, racinesQ.photos)).files.find((x) => x.id === copie.id).note, null);

  // Le rapprochement ne prend pas l'audio pour un objet orphelin.
  stockage.ages.set(objet2, new Date(Date.now() - 10 * 86_400_000));
  await reconcileFull(pool, stockage, { alertFloor: 10, trigger: 'manual' });
  assert.ok(stockage.objets.has(objet2));

  // Supprimer l'audio garde le texte ; effacer le texte ensuite efface le commentaire.
  const sansAudio = await svc.deleteNoteAudio(K, photo.id);
  assert.strictEqual(sansAudio.note.audio, null);
  assert.strictEqual(sansAudio.note.text, 'Mariage de Paul');
  assert.ok(!stockage.objets.has(objet2));
  assert.strictEqual((await svc.usageOf(K)).usedBytes, avant);
  assert.strictEqual((await svc.setNoteText(K, photo.id, { text: '' })).note, null);
  const [[reste]] = await pool.query('SELECT COUNT(*) AS n FROM safebox_note WHERE file_id = ?', [photo.id]);
  assert.strictEqual(Number(reste.n), 0);

  // La photo supprimée emporte son commentaire.
  await svc.setNoteText(K, photo.id, { text: 'encore' });
  await svc.trashFile(K, photo.id);
  await svc.emptyTrash(K);
  const [[parti]] = await pool.query('SELECT COUNT(*) AS n FROM safebox_note WHERE file_id = ?', [photo.id]);
  assert.strictEqual(Number(parti.n), 0);
});

test('commentaire : un seul par photo, dans Photos comme dans ses albums, et il suit la photo (31/10/2026)', async () => {
  const [[t]] = await pool.query(
    `SELECT COUNT(*) AS n FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_note'`,
  );
  if (!Number(t.n)) return;
  const L = await compte('Lina');
  const racines = Object.fromEntries((await svc.overview(L)).roots.map((r) => [r.root, r.id]));
  const photo = await deposerFichier(L, racines.photos, 'Kribi.jpg', 30);
  const album = await svc.createFolder(L, { parentId: racines.albums, name: 'Kribi' });
  const { files: [copie] } = await svc.addToFolder(L, album.id, { fileIds: [photo.id] });
  const noteDans = async (dossier, id) => (await svc.listFolder(L, dossier)).files.find((x) => x.id === id).note;
  const lignes = async () => (await pool.query(
    'SELECT n.file_id FROM safebox_note n JOIN safebox_file f ON f.id = n.file_id WHERE f.alanyaID = ?', [L],
  ))[0].map((r) => Number(r.file_id));

  // Écrit dans Photos, lu dans l'album ; modifié dans l'album, c'est le même.
  await svc.setNoteText(L, photo.id, { text: 'Avant la pluie' });
  assert.strictEqual((await noteDans(album.id, copie.id)).text, 'Avant la pluie');
  await svc.setNoteText(L, copie.id, { text: 'Avant la pluie, avec Paul' });
  assert.strictEqual((await noteDans(racines.photos, photo.id)).text, 'Avant la pluie, avec Paul');
  assert.deepStrictEqual(await lignes(), [photo.id], 'une seule ligne, sur le premier exemplaire');

  // Un audio ajouté depuis l'album rejoint le même commentaire.
  const r = await svc.reserveNoteAudio(L, copie.id, { size: 1000, plainSize: 984, durationMs: 5000 });
  stockage.objets.set(r.url.replace('https://s4.test/put/', '').replace(/\?size=\d+$/, ''), 1000);
  await svc.completeNoteAudio(L, copie.id, { key: cle.toString('base64') });
  assert.strictEqual((await noteDans(racines.photos, photo.id)).audio.durationMs, 5000);

  // La photo de Photos à la corbeille : le commentaire passe sur l'exemplaire de
  // l'album, audio lisible (clé rechiffrée), rien de compté comme corbeille.
  await svc.trashFile(L, photo.id);
  assert.deepStrictEqual(await lignes(), [copie.id]);
  const deplace = await noteDans(album.id, copie.id);
  assert.strictEqual(deplace.text, 'Avant la pluie, avec Paul');
  assert.strictEqual(deplace.audio.key, cle.toString('base64'));
  assert.strictEqual((await svc.usageOf(L)).trashBytes, 0);
  // La corbeille vidée, il reste.
  await svc.emptyTrash(L);
  assert.strictEqual((await noteDans(album.id, copie.id)).text, 'Avant la pluie, avec Paul');

  // Le dernier exemplaire à la corbeille puis restauré : le commentaire revient avec lui.
  await svc.trashFile(L, copie.id);
  await svc.restoreFile(L, copie.id);
  assert.strictEqual((await noteDans(album.id, copie.id)).text, 'Avant la pluie, avec Paul');
});

test('albums récents (30/10/2026) : les derniers remplis, leur nombre, quatre couvertures', async () => {
  const R2 = await compte('Rita');
  const racines = Object.fromEntries((await svc.overview(R2)).roots.map((r) => [r.root, r.id]));
  assert.deepStrictEqual((await svc.recentAlbums(R2)).albums, []);
  const ancien = await svc.createFolder(R2, { parentId: racines.albums, name: 'Ancien' });
  const plein = await svc.createFolder(R2, { parentId: racines.albums, name: 'Plein' });
  const vide = await svc.createFolder(R2, { parentId: racines.albums, name: 'Vide' });
  const sousPhotos = await svc.createFolder(R2, { parentId: racines.photos, name: 'Pas un album' });
  await deposerFichier(R2, ancien.id, 'a.jpg');
  const docs = [];
  for (let i = 0; i < 3; i += 1) docs.push(await deposerFichier(R2, plein.id, `doc${i}.pdf`));
  const photos = [];
  for (let i = 0; i < 3; i += 1) photos.push(await deposerFichier(R2, plein.id, `p${i}.jpg`));
  await deposerFichier(R2, sousPhotos.id, 'x.jpg');
  // L'ordre suit le dernier ajout, pas la création : « Ancien » vient d'être rempli.
  await pool.query('UPDATE safebox_folder SET created_at = NOW() - INTERVAL 3 DAY WHERE id IN (?)', [[ancien.id, plein.id]]);
  await pool.query('UPDATE safebox_folder SET created_at = NOW() - INTERVAL 2 DAY WHERE id = ?', [vide.id]);
  await pool.query('UPDATE safebox_file SET created_at = NOW() - INTERVAL 1 DAY WHERE folder_id = ?', [plein.id]);
  const { albums } = await svc.recentAlbums(R2);
  assert.deepStrictEqual(albums.map((a) => a.name), ['Ancien', 'Plein', 'Vide']);
  const [a, p, v] = albums;
  assert.strictEqual(a.fileCount, 1);
  assert.strictEqual(p.fileCount, 6);
  assert.strictEqual(v.fileCount, 0);
  assert.strictEqual(v.lastAddedAt, null);
  assert.deepStrictEqual(v.cover, []);
  // Quatre couvertures, photos d'abord (les plus récentes), puis un document ; clé comprise.
  assert.deepStrictEqual(p.cover.map((f) => f.name), ['p2.jpg', 'p1.jpg', 'p0.jpg', 'doc2.pdf']);
  assert.ok(p.cover.every((f) => f.key && f.folderId === plein.id));
  // Une corbeille et un sous-dossier de Photos n'y sont pas.
  await svc.trashFile(R2, photos[2].id);
  assert.deepStrictEqual((await svc.recentAlbums(R2)).albums[1].cover.map((f) => f.name), ['p1.jpg', 'p0.jpg', 'doc2.pdf', 'doc1.pdf']);
  assert.strictEqual((await svc.recentAlbums(R2)).albums[1].fileCount, 5);
  assert.ok(!(await svc.recentAlbums(R2, { limit: 12 })).albums.some((x) => x.name === 'Pas un album'));
  assert.strictEqual((await svc.recentAlbums(R2, { limit: 1 })).albums.length, 1);
});

test('budget de sortie (13/12/2026) : par fichier, par expéditeur, copie gardée, reprise gratuite', async () => {
  const [[t118]] = await pool.query(
    "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_egress'",
  );
  if (!Number(t118.n)) {
    console.log('  (migration 118 absente : étape sans objet)');
    return;
  }
  const diffuseur = await compte('diffuseur');
  const m = [];
  for (let i = 0; i < 4; i += 1) m.push(await compte(`membre${i}`));
  const [c] = await pool.query('INSERT INTO conversation () VALUES ()');
  await pool.query('INSERT INTO conv_participants (conversID, alanyaID) VALUES ?', [[diffuseur, ...m].map((u) => [c.insertId, u])]);
  const rac = Object.fromEntries((await svc.overview(diffuseur)).roots.map((r) => [r.root, r.id]));
  const film = await deposerFichier(diffuseur, rac.documents, 'Film.pdf', 1000);
  const autre = await deposerFichier(diffuseur, rac.documents, 'Autre.pdf', 1000);
  const [[b]] = await pool.query(
    'SELECT b.id, b.stored_bytes FROM safebox_blob b JOIN safebox_file f ON f.blob_id = b.id WHERE f.id = ?', [film.id],
  );
  const t = Number(b.stored_bytes);
  // Réglages serrés : un fichier sort 2 fois sa taille, un expéditeur 3 fichiers par jour.
  const serres = normalize({
    base_quota_bytes: 50 * Mio, max_folders: 8, max_depth: 5,
    egress_file_factor: 2, egress_file_floor_bytes: 0, egress_sender_daily_bytes: 3 * t,
  });
  const budget = createSafeboxService({
    db: pool, getStorage: () => stockage, env, getSettings: async () => serres, trashDays: async () => 30,
    spaceFor: async (id, r) => ({ quotaBytes: r.baseQuotaBytes, maxFileBytes: r.maxFileBytes, plus: false }),
  });
  const p1 = await budget.createShare(diffuseur, { fileId: film.id, conversationId: c.insertId });
  const p2 = await budget.createShare(diffuseur, { fileId: autre.id, conversationId: c.insertId });
  const sorties = async () => Number((await pool.query(
    'SELECT COUNT(*) AS n FROM safebox_egress WHERE sender_id = ? OR alanyaID IN (?)', [diffuseur, m],
  ))[0][0].n);

  // Par fichier : deux personnes, la troisième attend.
  await budget.shareDownload(m[0], p1.shareId);
  await budget.shareDownload(m[1], p1.shareId);
  await budget.shareDownload(m[0], p1.shareId); // reprise dans les 2 h : gratuite
  assert.strictEqual(await sorties(), 2);
  const e = await refuse(budget.shareDownload(m[2], p1.shareId), 'SAFEBOX_FILE_EGRESS_LIMIT');
  assert.strictEqual(e.status, 429);
  assert.ok(Date.parse(e.extra.retryAt) > Date.now() + 23 * 3600_000, 'demain, à l\'heure du premier téléchargement');
  assert.strictEqual(e.extra.limitBytes, 2 * t);
  // L'expéditeur télécharge toujours, sans compter.
  assert.strictEqual((await budget.shareDownload(diffuseur, p1.shareId)).blocks.length, 1);
  assert.strictEqual(await sorties(), 2);

  // Par expéditeur : un troisième fichier passe, le quatrième non (autre fichier, même expéditeur).
  await budget.shareDownload(m[0], p2.shareId);
  await refuse(budget.shareDownload(m[1], p2.shareId), 'SAFEBOX_SENDER_EGRESS_LIMIT');

  // Garder ne sort rien ; télécharger la copie gardée entre dans le budget du fichier.
  const copie = await budget.saveShare(m[3], p1.shareId);
  await refuse(budget.downloadFile(m[3], copie.id), 'SAFEBOX_FILE_EGRESS_LIMIT');
  // Le propriétaire de l'original n'est jamais compté.
  await budget.downloadFile(diffuseur, film.id);
  assert.strictEqual(await sorties(), 3);

  // 24 heures plus tard, tout repasse.
  await pool.query('UPDATE safebox_egress SET created_at = created_at - INTERVAL 25 HOUR WHERE sender_id = ? OR alanyaID IN (?)', [diffuseur, m]);
  await budget.shareDownload(m[2], p1.shareId);
  await budget.downloadFile(m[3], copie.id);
  const [[g]] = await pool.query('SELECT sender_id FROM safebox_egress WHERE alanyaID = ? ORDER BY id DESC LIMIT 1', [m[3]]);
  assert.strictEqual(g.sender_id, null, 'une copie gardée ne pèse pas sur l\'expéditeur');

  // La purge garde 31 jours.
  await pool.query('UPDATE safebox_egress SET created_at = created_at - INTERVAL 40 DAY WHERE alanyaID = ?', [m[2]]);
  const r = await runSafeboxPurge({ trashDays: 30, abandonHours: 48, alertFloor: 5000 }, { trigger: 'manual', db: pool, storage: stockage });
  assert.ok(r.sorties >= 1);
});

test('budget personnel (13/12/2026, migration 119) : ses propres fichiers comptent, pas dans le budget du fichier', async () => {
  const [[c119]] = await pool.query(
    "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_egress' AND COLUMN_NAME = 'own'",
  );
  if (!Number(c119.n)) {
    console.log('  (migration 119 absente : étape sans objet)');
    return;
  }
  const alice = await compte('alice');
  const bruno = await compte('bruno');
  const [c] = await pool.query('INSERT INTO conversation () VALUES ()');
  await pool.query('INSERT INTO conv_participants (conversID, alanyaID) VALUES (?, ?), (?, ?)', [c.insertId, alice, c.insertId, bruno]);
  const rac = Object.fromEntries((await svc.overview(alice)).roots.map((r) => [r.root, r.id]));
  const fichiers = [];
  for (let i = 0; i < 4; i += 1) fichiers.push(await deposerFichier(alice, rac.documents, `Perso${i}.pdf`, 1000));
  const [[b]] = await pool.query(
    'SELECT b.stored_bytes FROM safebox_blob b JOIN safebox_file f ON f.blob_id = b.id WHERE f.id = ?', [fichiers[0].id],
  );
  const t = Number(b.stored_bytes);
  // Espace de 3 fichiers, budget personnel 1 × l'espace ; un fichier sort au plus 1 fois sa taille.
  const serres = normalize({
    base_quota_bytes: 50 * Mio, max_folders: 8, max_depth: 5,
    egress_file_factor: 1, egress_file_floor_bytes: 0, egress_sender_daily_bytes: 0,
    egress_personal_quota_factor: 1,
  });
  const perso = createSafeboxService({
    db: pool, getStorage: () => stockage, env, getSettings: async () => serres, trashDays: async () => 30,
    spaceFor: async () => ({ quotaBytes: 3 * t, maxFileBytes: 50 * Mio, plus: false }),
  });
  // Alice retélécharge ses fichiers : trois passent, le quatrième attend.
  for (let i = 0; i < 3; i += 1) await perso.downloadFile(alice, fichiers[i].id);
  await perso.downloadFile(alice, fichiers[0].id); // reprise dans les 2 h : gratuite
  const e = await refuse(perso.downloadFile(alice, fichiers[3].id), 'SAFEBOX_PERSONAL_EGRESS_LIMIT');
  assert.strictEqual(e.status, 429);
  assert.strictEqual(e.extra.limitBytes, 3 * t);
  const [[n]] = await pool.query('SELECT COUNT(*) AS n, SUM(own) AS own FROM safebox_egress WHERE alanyaID = ?', [alice]);
  assert.strictEqual(Number(n.n), 3);
  assert.strictEqual(Number(n.own), 3, 'marqués « son propre fichier »');
  // Son partage rouvert par elle-même : budget personnel aussi.
  const p = await perso.createShare(alice, { fileId: fichiers[3].id, conversationId: c.insertId });
  await refuse(perso.shareDownload(alice, p.shareId), 'SAFEBOX_PERSONAL_EGRESS_LIMIT');
  // Ce qu'Alice a retéléchargé n'use pas le budget du fichier : Bruno passe.
  const p0 = await perso.createShare(alice, { fileId: fichiers[0].id, conversationId: c.insertId });
  assert.strictEqual((await perso.shareDownload(bruno, p0.shareId)).blocks.length, 1);
  // Bruno garde la copie et la repartage : en la rouvrant, il use le budget du
  // fichier (déjà plein), pas seulement le sien.
  const copie = await perso.saveShare(bruno, p0.shareId);
  await pool.query('UPDATE safebox_egress SET created_at = created_at - INTERVAL 3 HOUR WHERE alanyaID = ?', [bruno]);
  await refuse(perso.downloadFile(bruno, copie.id), 'SAFEBOX_FILE_EGRESS_LIMIT');
  const pb = await perso.createShare(bruno, { fileId: copie.id, conversationId: c.insertId });
  await refuse(perso.shareDownload(bruno, pb.shareId), 'SAFEBOX_FILE_EGRESS_LIMIT');
});

test('par personne et par jour (21/12/2026) : N téléchargements d\'un même partage, reprise gratuite', async () => {
  const exp = await compte('exp-jour');
  const dest = await compte('dest-jour');
  const [c] = await pool.query('INSERT INTO conversation () VALUES ()');
  await pool.query('INSERT INTO conv_participants (conversID, alanyaID) VALUES (?, ?), (?, ?)', [c.insertId, exp, c.insertId, dest]);
  const rac = Object.fromEntries((await svc.overview(exp)).roots.map((r) => [r.root, r.id]));
  const f = await deposerFichier(exp, rac.documents, 'Trois.pdf', 1000);
  const reg = normalize({
    base_quota_bytes: 50 * Mio, max_folders: 8, max_depth: 5,
    egress_sender_daily_bytes: 0, egress_file_factor: 0, share_downloads_per_day: 3,
  });
  const s3 = createSafeboxService({
    db: pool, getStorage: () => stockage, env, getSettings: async () => reg, trashDays: async () => 30,
    spaceFor: async (id, r) => ({ quotaBytes: r.baseQuotaBytes, maxFileBytes: r.maxFileBytes, plus: false }),
  });
  const p = await s3.createShare(exp, { fileId: f.id, conversationId: c.insertId });
  assert.strictEqual((await s3.shareInfo(dest, p.shareId)).downloadsLeft, 3);
  assert.strictEqual((await s3.shareInfo(exp, p.shareId)).downloadsLeft, undefined, 'pas pour l\'expéditeur');
  await s3.shareDownload(dest, p.shareId);
  await s3.shareDownload(dest, p.shareId); // reprise dans les 2 h : gratuite
  assert.strictEqual((await s3.shareInfo(dest, p.shareId)).downloadsLeft, 2);
  // Deux téléchargements plus anciens que 2 h, mais d'aujourd'hui (Douala) :
  // possible seulement passé 2 h du matin.
  const [[h]] = await pool.query('SELECT TIMESTAMPDIFF(MINUTE, ?, UTC_TIMESTAMP()) AS m', [require('./egress').doualaDay().start]);
  if (Number(h.m) < 130) {
    console.log('  (moins de 2 h depuis minuit à Douala : refus non vérifié)');
    return;
  }
  await pool.query('UPDATE safebox_share_download SET created_at = UTC_TIMESTAMP() - INTERVAL 125 MINUTE WHERE share_id = ? AND alanyaID = ?', [p.shareId, dest]);
  await pool.query('UPDATE safebox_egress SET created_at = UTC_TIMESTAMP() - INTERVAL 125 MINUTE WHERE alanyaID = ?', [dest]);
  await pool.query('INSERT INTO safebox_share_download (share_id, alanyaID, created_at) VALUES (?, ?, UTC_TIMESTAMP() - INTERVAL 125 MINUTE), (?, ?, UTC_TIMESTAMP() - INTERVAL 125 MINUTE)', [p.shareId, dest, p.shareId, dest]);
  assert.strictEqual((await s3.shareInfo(dest, p.shareId)).downloadsLeft, 0);
  const e = await refuse(s3.shareDownload(dest, p.shareId), 'SAFEBOX_DOWNLOAD_LIMIT');
  assert.strictEqual(e.status, 429);
  assert.strictEqual(e.extra.limit, 3);
  assert.strictEqual(e.extra.retryAt, require('./egress').doualaDay().end.toISOString(), 'à minuit');
  // L'expéditeur, lui, n'est jamais compté.
  assert.strictEqual((await s3.shareDownload(exp, p.shareId)).blocks.length, 1);
});

test('limite du mois (21/12/2026, migration 123) : compteurs, refus, ses fichiers libres, alerte, Ma consommation', async () => {
  const [[t123]] = await pool.query(
    "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_egress_month'",
  );
  if (!Number(t123.n)) {
    const r = await svc.overview(comptes[0]);
    assert.strictEqual(r.egress.month, null, 'sans la 123 : pas de mois');
    await refuse(svc.usage(comptes[0]), 'SAFEBOX_UNAVAILABLE');
    console.log('  (migration 123 absente : le reste est sans objet)');
    return;
  }
  const { doualaMonth, doualaDay } = require('./egress');
  const exp = await compte('exp-mois');
  const dest = await compte('dest-mois');
  const [c] = await pool.query('INSERT INTO conversation () VALUES ()');
  await pool.query('INSERT INTO conv_participants (conversID, alanyaID) VALUES (?, ?), (?, ?)', [c.insertId, exp, c.insertId, dest]);
  const rac = Object.fromEntries((await svc.overview(exp)).roots.map((r) => [r.root, r.id]));
  const racD = Object.fromEntries((await svc.overview(dest)).roots.map((r) => [r.root, r.id]));
  const fichiers = [];
  for (let i = 0; i < 4; i += 1) fichiers.push(await deposerFichier(exp, rac.documents, `Mois${i}.pdf`, 1000));
  const sien = await deposerFichier(dest, racD.documents, 'Sien.pdf', 1000);
  const [[b]] = await pool.query(
    'SELECT b.stored_bytes FROM safebox_blob b JOIN safebox_file f ON f.blob_id = b.id WHERE f.id = ?', [fichiers[0].id],
  );
  const t = Number(b.stored_bytes);
  // Espace de 3 fichiers, 1 × l'espace par mois ; ni jour, ni fichier, ni expéditeur, ni compteur par partage.
  const reg = normalize({
    base_quota_bytes: 50 * Mio, max_folders: 8, max_depth: 5,
    egress_file_factor: 0, egress_sender_daily_bytes: 0, egress_personal_quota_factor: 0,
    egress_monthly_factor: 1, share_downloads_per_day: 0,
  });
  const alertes = [];
  const sm = createSafeboxService({
    db: pool, getStorage: () => stockage, env, getSettings: async () => reg, trashDays: async () => 30,
    spaceFor: async () => ({ quotaBytes: 3 * t, maxFileBytes: 50 * Mio, plus: false }),
    notify: async (id, m) => alertes.push({ id, ...m }),
  });
  const partages = [];
  for (const f of fichiers) partages.push(await sm.createShare(exp, { fileId: f.id, conversationId: c.insertId }));
  for (let i = 0; i < 3; i += 1) await sm.shareDownload(dest, partages[i].shareId);
  assert.deepStrictEqual(alertes.map((a) => [a.id, a.level, a.type]), [[dest, 100, 'safebox_egress_alert']],
    'une seule alerte : 33 %, 66 %, puis 100 %');
  const e = await refuse(sm.shareDownload(dest, partages[3].shareId), 'SAFEBOX_MONTHLY_EGRESS_LIMIT');
  assert.strictEqual(e.extra.limitBytes, 3 * t);
  assert.strictEqual(e.extra.usedBytes, 3 * t);
  assert.strictEqual(e.extra.resetsAt, doualaMonth().end.toISOString());
  // Ses propres fichiers passent toujours, et comptent.
  assert.strictEqual((await sm.downloadFile(dest, sien.id)).blocks.length, 1);
  const vue = await sm.overview(dest);
  assert.deepStrictEqual(vue.egress.month, { usedBytes: 4 * t, limitBytes: 3 * t, resetsAt: doualaMonth().end.toISOString() });
  assert.strictEqual(vue.egress.day.usedBytes, 4 * t);
  assert.strictEqual(vue.egress.day.limitBytes, null, 'facteur du jour à 0 : sans limite');
  assert.strictEqual(alertes.length, 1, 'pas de seconde alerte ce mois-ci');

  const u = await sm.usage(dest);
  assert.strictEqual(u.period, doualaMonth().period);
  assert.strictEqual(u.current, true);
  assert.strictEqual(u.factor, 1);
  assert.deepStrictEqual([u.usedBytes, u.ownBytes, u.receivedBytes, u.keptBytes], [4 * t, t, 3 * t, 0]);
  assert.deepStrictEqual(u.days, [{ day: doualaDay().day, ownBytes: t, receivedBytes: 3 * t, keptBytes: 0 }]);
  assert.ok(u.uploadBytes >= t, 'Sien.pdf envoyé ce mois-ci');
  assert.strictEqual(u.readByOthersBytes, 0);
  // Chez l'expéditeur : lus par d'autres, pour information ; rien ne compte pour lui.
  const ue = await sm.usage(exp);
  assert.strictEqual(ue.readByOthersBytes, 3 * t);
  assert.strictEqual(ue.usedBytes, 0);
  assert.ok(ue.uploadBytes >= 4 * t);
  // Un autre mois : vide ; une forme fausse : 400.
  assert.strictEqual((await sm.usage(dest, { period: '2020-01' })).usedBytes, 0);
  await refuse(sm.usage(dest, { period: '2026-13' }), 'VALIDATION_FAILED');

  // Fiche d'un inscrit dans l'admin.
  const { getUserSafebox } = require('../../controllers/admin/safebox');
  let corps = null;
  await getUserSafebox({ params: { id: String(dest) } }, { json: (x) => { corps = x; }, status() { return this; } });
  assert.strictEqual(corps.vault, true);
  assert.strictEqual(corps.egress.month.usedBytes, 4 * t);

  // La purge garde les mois, et les jours 400 jours.
  await pool.query('UPDATE safebox_egress_day SET day = day - INTERVAL 401 DAY WHERE alanyaID = ?', [dest]);
  const r = await runSafeboxPurge({ trashDays: 30, abandonHours: 48, alertFloor: 5000 }, { trigger: 'manual', db: pool, storage: stockage });
  assert.ok(r.joursSorties >= 1);
  assert.strictEqual((await sm.usage(dest)).usedBytes, 4 * t, 'le mois reste');
});

test('code PIN (21/12/2026, migration 124) : activer, déverrouiller, essais, changer, e-mail, retirer', async () => {
  const [[t124]] = await pool.query(
    "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_pin'",
  );
  const { createPinService } = require('./pin');
  if (!Number(t124.n)) {
    await refuse(createPinService({ db: pool, env }).status({ alanyaID: comptes[0], email: 'a@b.cm' }), 'SAFEBOX_UNAVAILABLE');
    assert.deepStrictEqual(await createPinService({ db: pool, env }).check({ alanyaID: comptes[0] }, undefined), { state: 'open' });
    console.log('  (migration 124 absente : le reste est sans objet)');
    return;
  }
  // La table users de la base jetable n'a pas d'e-mail : l'ajouter (base _test seulement).
  const [[colEmail]] = await pool.query(
    "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'email'",
  );
  if (!Number(colEmail.n)) await pool.query('ALTER TABLE users ADD COLUMN email VARCHAR(190) NULL');
  const [[colTel]] = await pool.query(
    "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'alanyaPhone'",
  );
  if (!Number(colTel.n)) await pool.query('ALTER TABLE users ADD COLUMN alanyaPhone VARCHAR(30) NULL');
  const id = await compte('pin');
  await pool.query('UPDATE users SET email = ? WHERE alanyaID = ?', ['clarisse@exemple.cm', id]);
  const moi = { alanyaID: id, email: 'clarisse@exemple.cm', appareilId: 11 };
  const autreAppareil = { ...moi, appareilId: 12 };
  let horloge = Date.now();
  const courriers = [];
  const notifs = [];
  const ps = createPinService({
    db: pool, env, now: () => new Date(horloge), sendMail: async (m) => courriers.push(m),
    notify: async (qui, m) => notifs.push({ qui, ...m }), supportEmail: 'support@exemple.cm',
  });
  const avance = (min) => { horloge += min * 60_000; };

  assert.strictEqual((await ps.status(moi)).enabled, false);
  assert.deepStrictEqual(await ps.check(moi, undefined), { state: 'open' }, 'sans PIN, tout est ouvert');
  await refuse(ps.enable({ ...moi, email: null }, { pin: '246810' }), 'SAFEBOX_PIN_EMAIL_REQUIRED');
  await refuse(ps.enable(moi, { pin: '12345' }), 'SAFEBOX_PIN_INVALID');
  const active = await ps.enable(moi, { pin: '246810' });
  assert.strictEqual(active.enabled, true);
  assert.strictEqual(active.email, 'cl••••••@exemple.cm');
  await refuse(ps.enable(moi, { pin: '111111' }), 'SAFEBOX_PIN_EXISTS');
  const [[h]] = await pool.query('SELECT pin_hash FROM safebox_pin WHERE alanyaID = ?', [id]);
  assert.ok(!h.pin_hash.includes('246810') && h.pin_hash.startsWith('$2'), 'haché (bcrypt)');

  // Le jeton : cet appareil seulement, renouvelé près de la fin, périmé après 5 min.
  assert.strictEqual((await ps.check(moi, active.unlockToken)).state, 'unlocked');
  assert.strictEqual((await ps.check(autreAppareil, active.unlockToken)).state, 'locked');
  assert.strictEqual((await ps.check(moi, undefined)).state, 'locked');
  assert.strictEqual((await ps.check(moi, active.unlockToken)).renewed, undefined);
  avance(2);
  const proche = await ps.check(moi, active.unlockToken);
  assert.ok(proche.renewed?.unlockToken, 'moins de 4 min : renouvelé');
  avance(4);
  assert.strictEqual((await ps.check(moi, active.unlockToken)).state, 'locked', 'périmé');
  assert.strictEqual((await ps.check(moi, proche.renewed.unlockToken)).state, 'unlocked', 'le renouvelé tient');

  // Essais ratés : 5, puis 15 min d'attente, même avec le bon code.
  for (let i = 1; i <= 4; i += 1) {
    const e = await refuse(ps.unlock(moi, { pin: '000000' }), 'SAFEBOX_PIN_WRONG');
    assert.strictEqual(e.extra.attemptsLeft, 5 - i);
  }
  const cinq = await refuse(ps.unlock(moi, { pin: '000000' }), 'SAFEBOX_PIN_WRONG');
  assert.strictEqual(Math.round((Date.parse(cinq.extra.lockedUntil) - horloge) / 60_000), 15);
  const bloque = await refuse(ps.unlock(moi, { pin: '246810' }), 'SAFEBOX_PIN_BLOCKED');
  assert.strictEqual(bloque.status, 423);
  assert.strictEqual((await ps.status(moi)).lockedUntil, cinq.extra.lockedUntil);
  avance(16);
  const ouvert = await ps.unlock(moi, { pin: '246810' });
  assert.strictEqual((await ps.status(moi)).attemptsLeft, 5, 'remis à zéro');

  // Changer : l'ancien PIN d'abord ; les déverrouillages en cours tombent.
  await refuse(ps.change(moi, { oldPin: '999999', newPin: '135790' }), 'SAFEBOX_PIN_WRONG');
  const change = await ps.change(moi, { oldPin: '246810', newPin: '135790' });
  assert.strictEqual((await ps.check(moi, ouvert.unlockToken)).state, 'locked', 'ancienne version');
  assert.strictEqual((await ps.check(moi, change.unlockToken)).state, 'unlocked');
  await ps.unlock(moi, { pin: '135790' });

  // Dix ratés : seul le code par e-mail débloque.
  for (let i = 0; i < 10; i += 1) {
    await ps.unlock(moi, { pin: '000000' }).catch(() => {});
    avance(300);
  }
  const fin = await refuse(ps.unlock(moi, { pin: '135790' }), 'SAFEBOX_PIN_BLOCKED');
  assert.strictEqual(fin.extra.emailOnly, true);
  assert.strictEqual((await ps.status(moi)).emailOnly, true);

  // PIN oublié : un code par e-mail, haché en base, 5 essais, 3 envois par heure.
  const envoi = await ps.forgot(moi);
  assert.strictEqual(envoi.email, 'cl••••••@exemple.cm');
  assert.strictEqual(courriers.at(-1).to, 'clarisse@exemple.cm');
  const code = /Votre code : (\d{6})/.exec(courriers.at(-1).text)[1];
  const [[c]] = await pool.query('SELECT reset_code_hash FROM safebox_pin WHERE alanyaID = ?', [id]);
  assert.ok(c.reset_code_hash && !c.reset_code_hash.includes(code));
  const faux = code === '000000' ? '000001' : '000000';
  const e1 = await refuse(ps.reset(moi, { code: faux, newPin: '864200' }), 'SAFEBOX_PIN_CODE_WRONG');
  assert.strictEqual(e1.extra.attemptsLeft, 4);
  const remis = await ps.reset(moi, { code, newPin: '864200' });
  assert.strictEqual((await ps.check(moi, remis.unlockToken)).state, 'unlocked');
  assert.match(courriers.at(-1).subject, /a changé/);
  assert.strictEqual((await ps.status(moi)).emailOnly, false, 'débloqué');
  await refuse(ps.reset(moi, { code, newPin: '111111' }), 'SAFEBOX_PIN_CODE_EXPIRED');
  await ps.forgot(moi);
  await ps.forgot(moi);
  const trop = await refuse(ps.forgot(moi), 'SAFEBOX_PIN_CODE_LIMIT');
  assert.ok(Date.parse(trop.extra.retryAt) > horloge);
  avance(11);
  const dernier = /Votre code : (\d{6})/.exec(courriers.at(-1).text)[1];
  await refuse(ps.reset(moi, { code: dernier, newPin: '111111' }), 'SAFEBOX_PIN_CODE_EXPIRED', 'plus de 10 minutes');

  // Retirer avec le PIN ; puis le super-admin pour un inscrit sans e-mail.
  await refuse(ps.disable(moi, { pin: '000000' }), 'SAFEBOX_PIN_WRONG');
  assert.deepStrictEqual(await ps.disable(moi, { pin: '864200' }), { enabled: false });
  assert.deepStrictEqual(await ps.check(moi, undefined), { state: 'open' });
  await ps.enable(moi, { pin: '246810' });

  // L'admin ne voit rien et ne peut rien sans demande d'aide de l'inscrit.
  const [[t125]] = await pool.query(
    "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_pin_help'",
  );
  assert.strictEqual(await ps.adminStatus(id), null, 'sans demande : rien');
  await refuse(ps.adminDisable(id), 'SAFEBOX_PIN_HELP_REQUIRED');
  if (!Number(t125.n)) {
    await refuse(ps.requestHelp(moi, {}), 'SAFEBOX_UNAVAILABLE');
    console.log('  (migration 125 absente : demande d\'aide sans objet)');
    return;
  }
  // La demande : 24 h d'attente, tous les appareils prévenus, le support aussi.
  const aide = await ps.requestHelp(moi, { message: '  Plus accès à mon e-mail  ' });
  assert.strictEqual(Date.parse(aide.availableAt) - Date.parse(aide.createdAt), 24 * 3600_000);
  assert.strictEqual(Date.parse(aide.expiresAt) - Date.parse(aide.createdAt), 7 * 24 * 3600_000);
  assert.deepStrictEqual(notifs.at(-1).qui, id);
  assert.strictEqual(notifs.at(-1).type, 'safebox_pin_help');
  assert.strictEqual(courriers.at(-1).to, 'support@exemple.cm');
  assert.match(courriers.at(-1).text, /Plus accès à mon e-mail/);
  assert.strictEqual((await ps.requestHelp(moi, {})).id, aide.id, 'une seule demande ouverte');
  assert.strictEqual((await ps.status(moi)).help.id, aide.id);
  const vue = await ps.adminStatus(id);
  assert.strictEqual(vue.enabled, true);
  assert.strictEqual(vue.help.message, 'Plus accès à mon e-mail');
  assert.strictEqual((await ps.adminHelpRequests()).filter((h) => h.alanyaID === id).length, 1);
  const tot = await refuse(ps.adminDisable(id), 'SAFEBOX_PIN_HELP_TOO_EARLY');
  assert.strictEqual(tot.extra.availableAt, aide.availableAt);
  // « Ce n'est pas moi » : annulée, l'admin ne voit plus rien.
  assert.deepStrictEqual(await ps.cancelHelp(moi), { cancelled: true });
  assert.strictEqual(await ps.adminStatus(id), null);
  avance(25 * 60);
  await refuse(ps.adminDisable(id), 'SAFEBOX_PIN_HELP_REQUIRED');
  // Nouvelle demande, 24 h plus tard : le retrait passe, l'inscrit est prévenu.
  await ps.requestHelp(moi, {});
  avance(24 * 60 + 1);
  assert.deepStrictEqual(await ps.adminDisable(id, { adminId: 1 }), { disabled: true });
  assert.strictEqual(notifs.at(-1).type, 'safebox_pin_removed');
  assert.match(courriers.at(-1).subject, /retiré/);
  const [[fait]] = await pool.query("SELECT status, handled_by FROM safebox_pin_help WHERE alanyaID = ? ORDER BY id DESC LIMIT 1", [id]);
  assert.deepStrictEqual([fait.status, Number(fait.handled_by)], ['done', 1]);
  assert.strictEqual((await svc.overview(id)).pin.enabled, false);
  await refuse(ps.adminDisable(id), 'SAFEBOX_PIN_HELP_REQUIRED');
  // Une demande ouverte se ferme si l'inscrit s'en sort seul (code e-mail).
  await ps.enable(moi, { pin: '246810' });
  await ps.requestHelp(moi, {});
  avance(2);
  await ps.forgot(moi);
  await ps.reset(moi, { code: /Votre code : (\d{6})/.exec(courriers.at(-1).text)[1], newPin: '975310' });
  assert.strictEqual((await ps.status(moi)).help, null, 'fermée par le code e-mail');
});

test('double envoi (15/12/2026) : même envoi repris, autre envoi du même contenu refusé (migration 122)', async () => {
  const [[c122]] = await pool.query(
    "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_blob' AND COLUMN_NAME = 'client_ref'",
  );
  const avec122 = Number(c122.n) > 0;
  const D = await compte('double');
  const rac = Object.fromEntries((await svc.overview(D)).roots.map((r) => [r.root, r.id]));
  const empreinte = crypto.createHash('sha256').update('double-1').digest('hex');
  const corps = (plus = {}) => ({
    folderId: rac.photos, name: 'Plage.jpg', size: 20, plainSize: 20, cipherFormat: 'SBX1', sourceFp: empreinte, ...plus,
  });
  const usage = async () => (await svc.overview(D)).quota.usedBytes;

  // L'application et la tâche de fond relancent le MÊME envoi (même référence).
  const r1 = await svc.reserveUpload(D, corps({ clientRef: '1734567890123456_-42' }));
  if (avec122) {
    const r2 = await svc.reserveUpload(D, corps({ clientRef: '1734567890123456_-42' }));
    assert.strictEqual(r2.fileId, r1.fileId, 'la même réservation');
    assert.strictEqual(r2.resumed, true);
    assert.strictEqual(r2.blocks.length, 1);
    assert.strictEqual(await usage(), 20, 'comptée une fois');
  }
  // Un AUTRE envoi du même contenu vers le même dossier : refusé…
  const e = await refuse(svc.reserveUpload(D, corps({ clientRef: 'autre' })), 'SAFEBOX_ALREADY_UPLOADING');
  assert.strictEqual(e.extra.fileId, r1.fileId);
  await refuse(svc.reserveUpload(D, corps()), 'SAFEBOX_ALREADY_UPLOADING');
  // … mais un ajout voulu dans un album passe, et sans empreinte rien ne change.
  const album = await svc.createFolder(D, { parentId: rac.albums, name: 'Vacances' });
  await svc.reserveUpload(D, corps({ folderId: album.id, clientRef: 'album' }));
  await svc.reserveUpload(D, corps({ sourceFp: undefined, clientRef: 'sans-empreinte' }));

  // Terminé : le même envoi redemandé est dit terminé (le téléphone demande
  // alors la fin d'envoi, rejouable, pour obtenir le fichier).
  deposer(r1, { apercu: false });
  const fini = await svc.completeUpload(D, r1.fileId, { key: cle.toString('base64') });
  if (avec122) {
    const r3 = await svc.reserveUpload(D, corps({ clientRef: '1734567890123456_-42' }));
    assert.deepStrictEqual(r3, { fileId: fini.id, completed: true });
  }
  // Terminé, le même contenu peut de nouveau être ajouté (rien n'est en cours).
  await svc.reserveUpload(D, corps({ clientRef: 'apres' }));

  // Un envoi en cours oublié depuis plus de 30 minutes ne bloque plus.
  const vieux = crypto.createHash('sha256').update('double-2').digest('hex');
  const r4 = await svc.reserveUpload(D, corps({ sourceFp: vieux, name: 'Vieux.jpg' }));
  await refuse(svc.reserveUpload(D, corps({ sourceFp: vieux, name: 'Vieux.jpg' })), 'SAFEBOX_ALREADY_UPLOADING');
  await pool.query(
    'UPDATE safebox_blob b JOIN safebox_file f ON f.blob_id = b.id SET b.activity_at = DATE_SUB(NOW(), INTERVAL 31 MINUTE) WHERE f.id = ?',
    [r4.fileId],
  );
  await svc.reserveUpload(D, corps({ sourceFp: vieux, name: 'Vieux.jpg' }));
  if (!avec122) console.log('  (migration 122 absente : reprise par référence sans objet, refus du doublon vérifié)');
});

test('deux fournisseurs (21/12/2026) : Cloudflare verrouillé sans clés, choisi avec, chaque ménage au bon endroit', async () => {
  // MEGA = le faux stockage des autres étapes (le rapprochement relit tout le
  // coffre de test) ; Cloudflare = un second faux, à son propre hôte.
  const cf = fauxStockage();
  cf.uploadUrl = async (key, size) => `https://cf.test/put/${key}?size=${size}`;
  cf.downloadUrl = async (key) => `https://cf.test/get/${key}`;
  const routeur = (avecCles) => createRouter({ mega: stockage, r2: avecCles ? cf : null });
  const reg = (extra) => normalize({ base_quota_bytes: 50 * Mio, max_folders: 8, max_depth: 5, ...extra });
  const service = (st, r) => createSafeboxService({
    db: pool, getStorage: () => st, env, getSettings: async () => r, trashDays: async () => 30,
    spaceFor: async (id, x) => ({ quotaBytes: x.baseQuotaBytes, maxFileBytes: x.maxFileBytes, plus: false }),
  });
  const deposerChez = (store, hote, reserve) => {
    const prefix = reserve.blocks[0].url.replace(`https://${hote}/put/`, '').replace(/\d{5}\?size=\d+$/, '');
    for (let n = 1; n <= reserve.blockCount; n += 1) {
      const t = n < reserve.blockCount ? reserve.blockSize : reserve.size - (reserve.blockCount - 1) * reserve.blockSize;
      store.objets.set(`${prefix}${String(n).padStart(5, '0')}`, t);
    }
    return prefix;
  };
  const prefixeEnBase = async (fileId) => (await pool.query(
    'SELECT b.prefix FROM safebox_blob b JOIN safebox_file f ON f.blob_id = b.id WHERE f.id = ?', [fileId],
  ))[0][0].prefix;
  const U = await compte('fournisseurs');
  const sansCles = service(routeur(false), reg({ storage_mode: 'r2' }));
  const racines = Object.fromEntries((await sansCles.overview(U)).roots.map((r) => [r.root, r.id]));
  const envoi = (svcX, name) => svcX.reserveUpload(U, { folderId: racines.documents, name, size: 20, plainSize: 20, cipherFormat: 'E2C1' });

  // 1. Réglé sur Cloudflare mais sans ses clés : tout reste chez MEGA.
  const r1 = await envoi(sansCles, 'mega.pdf');
  assert.ok(r1.blocks[0].url.startsWith('https://s4.test/put/u/'));
  assert.ok((await prefixeEnBase(r1.fileId)).startsWith('u/'));

  // 2. Avec les clés : chez Cloudflare. Le préfixe en base porte la marque,
  //    l'objet chez Cloudflare non.
  const avec = service(routeur(true), reg({ storage_mode: 'r2' }));
  const r2 = await envoi(avec, 'cloudflare.pdf');
  assert.ok(r2.blocks[0].url.startsWith('https://cf.test/put/u/'), r2.blocks[0].url);
  const objet = deposerChez(cf, 'cf.test', r2);
  const fichier = await avec.completeUpload(U, r2.fileId, { key: cle.toString('base64') });
  const prefixe = await prefixeEnBase(fichier.id);
  assert.strictEqual(prefixe, `r2:${objet}`);
  assert.ok((await avec.downloadFile(U, fichier.id)).blocks[0].url.startsWith('https://cf.test/get/u/'));

  // 3. Clés retirées : le fichier ne se lit plus (503), mais le rapprochement
  //    ne le déclare pas perdu (Cloudflare n'a pas été relu).
  await refuse(sansCles.downloadFile(U, fichier.id), 'SAFEBOX_UNAVAILABLE');
  const [[avant]] = await pool.query('SELECT id FROM safebox_blob WHERE prefix = ?', [prefixe]);
  await reconcileFull(pool, routeur(false), { alertFloor: 5000, trigger: 'manual' });
  assert.strictEqual((await pool.query('SELECT lost_at FROM safebox_blob WHERE id = ?', [avant.id]))[0][0].lost_at, null);

  // 4. Avec les clés, le rapprochement relit Cloudflare : le fichier est
  //    entier, un objet orphelin ancien y est supprimé.
  cf.objets.set('u/inconnu/orphelin/00001', 9);
  cf.ages.set('u/inconnu/orphelin/00001', new Date(Date.now() - 5 * 86_400_000));
  const r = await reconcileFull(pool, routeur(true), { alertFloor: 5000, trigger: 'manual' });
  assert.ok(r.supprimes >= 1);
  assert.ok(!cf.objets.has('u/inconnu/orphelin/00001'));
  assert.strictEqual((await pool.query('SELECT lost_at FROM safebox_blob WHERE id = ?', [avant.id]))[0][0].lost_at, null);

  // 5. Corbeille vidée : les blocs partent de chez Cloudflare.
  await avec.trashFile(U, fichier.id);
  await avec.emptyTrash(U);
  assert.ok(![...cf.objets.keys()].some((k) => k.startsWith(objet)), 'blocs supprimés chez Cloudflare');

  // 6. Répartir à 0 % : MEGA ; plafond Cloudflare atteint : MEGA prend la main.
  const zero = service(routeur(true), reg({ storage_mode: 'split', storage_r2_percent: 0 }));
  assert.ok((await envoi(zero, 'zero.pdf')).blocks[0].url.startsWith('https://s4.test/'));
  const plein = service(routeur(true), reg({ storage_mode: 'r2', storage_r2_cap_bytes: 1 }));
  assert.ok((await envoi(plein, 'plein.pdf')).blocks[0].url.startsWith('https://s4.test/'));
});

(async () => {
  try {
    for (const [nom, fn] of etapes) {
      try {
        await fn();
        ok += 1;
      } catch (e) {
        console.error(`✗ ${nom}\n  ${e.stack}`);
        process.exitCode = 1;
        break; // les étapes s'enchaînent : la suite n'a plus de sens
      }
    }
  } finally {
    if (comptes.length) await pool.query('DELETE FROM users WHERE alanyaID IN (?)', [comptes]).catch(() => {});
    await pool.query('DELETE FROM conversation').catch(() => {});
    await pool.query("DELETE FROM safebox_blob WHERE status <> 'ready' OR alanyaID IS NULL").catch(() => {});
    await pool.end();
  }
  console.log(`safebox.db : ${ok}/${etapes.length} étapes passées`);
})();
