/**
 * Coffre en lecture seule (lot 4, 31/12/2026) — `npm run test:safebox`.
 *
 * Découverte finie (ou abonnement échu), sans abonnement : le coffre se
 * consulte, se télécharge, se range et se vide, mais n'accepte plus de
 * nouveau contenu (CGU §3). La règle est celle de l'envoi de messages : le
 * verrou de l'émission (billing/outgoingGate.js), remplacé ici par un double.
 * Ce test éprouve le BRANCHEMENT — ce qui est refusé, avant toute écriture,
 * avec quel code, et ce qui passe —, pas la règle, qu'outgoingGate.test.js
 * et rules.test.js couvrent. Aucune base : une fausse base répond aux
 * requêtes attendues et refuse les autres. Le même parcours contre une vraie
 * base : lectureSeule.db.test.js.
 */

const assert = require('assert');
const crypto = require('crypto');

// Le verrou de l'émission, avant tout chargement : le service (son `canAdd`
// par défaut) et le middleware des messages le prennent ici.
const verdicts = new Map(); // alanyaID -> allowed
const demandes = [];
const cheminVerrou = require.resolve('../billing/outgoingGate');
require.cache[cheminVerrou] = {
  id: cheminVerrou,
  filename: cheminVerrou,
  loaded: true,
  exports: {
    checkOutgoing: async (id) => { demandes.push(id); return { allowed: verdicts.get(id) !== false }; },
    invalidateOutgoing: () => {},
    OUTGOING_DENIED: {
      code: 'SUBSCRIPTION_REQUIRED', feature: 'outgoing', message: 'Envoyer et appeler sont réservés aux abonnés',
    },
  },
};

const { createSafeboxService } = require('./service');
const { normalize } = require('./settings');
const { SafeboxError } = require('./errors');
const { Mio, BLOCK_BYTES } = require('../../constants/safebox');
const { _sendError } = require('../../controllers/safeboxController');
const requireOutgoing = require('../../middleware/requireOutgoing');
const routeur = require('../../routes/safebox');

const MUET = 41; // Découverte finie, aucun abonnement
const ABONNE = 42; // abonné, ou encore en Découverte, ou pendant la grâce
verdicts.set(MUET, false);

let ok = 0;
const etapes = [];
const test = (nom, fn) => etapes.push([nom, fn]);

const RACINES = ['photos', 'videos', 'audios', 'documents', 'musique', 'albums', 'partager', 'recus'];
const PHOTOS = 100; // le dossier racine Photos de la fausse base

/** Une photo prête du coffre, telle que la lit le service. */
const photo = (id) => ({
  id, folder_id: PHOTOS, name: 'IMG_0001.jpg', ext: 'jpg', mime: 'image/jpeg', family: 'photos',
  original_bytes: null, compressed: 0, trashed_at: null, trashed_by_folder: null,
  created_at: new Date(), updated_at: new Date(), blob_id: 88, prefix: 'u/abc/def/', block_size: BLOCK_BYTES,
  block_count: 1, stored_bytes: 2000, plain_bytes: 1000, preview_bytes: 0, cipher_format: 'E2C1',
  wrapped_key: null, status: 'ready',
});

/**
 * Une base qui ne connaît que les requêtes de ces parcours. `deja` : le même
 * envoi déjà réservé (même clientRef) ; `enCours` : un autre envoi du même
 * contenu ; `partage` : le partage reçu. Avec `sansTransaction`, ouvrir une
 * transaction lève « la garde est passée » : ce qui suit la garde n'est pas
 * l'objet de ce test.
 */
function fausseBase() {
  const base = { journal: [], deja: null, enCours: null, partage: null, sansTransaction: false };
  const reponses = [
    [/COLUMN_TYPE AS t/, () => [[{ t: `enum(${RACINES.map((r) => `'${r}'`).join(',')})` }]]],
    [/information_schema/, () => [[{ n: 1 }]]],
    [/INSERT IGNORE INTO safebox_account/, () => [{ affectedRows: 0 }]],
    [/FROM safebox_folder WHERE alanyaID = \? AND parent_id IS NULL/,
      () => [RACINES.map((root, i) => ({ id: PHOTOS + i, root, path: `/${PHOTOS + i}/` }))]],
    [/FROM safebox_account WHERE alanyaID = \? FOR UPDATE/, ([id]) => [[{ alanyaID: id }]]],
    [/FROM safebox_folder WHERE id = \? AND alanyaID = \?/, ([id]) => [[{
      id, parent_id: null, root: RACINES[id - PHOTOS], name: null, path: `/${id}/`, depth: 0, trashed_at: null,
    }]]],
    [/b\.client_ref = \?/, () => [base.deja ? [base.deja] : []]],
    [/b\.source_fp = \? AND b\.status = 'pending'/, () => [base.enCours ? [base.enCours] : []]],
    [/UPDATE safebox_blob SET (activity_at|source_fp|client_ref|meta)/, () => [{ affectedRows: 1 }]],
    [/SUM\(IF\(en_cours/, () => [[{ used: 0, pending: 0, trash: 0, gain: 0, compresse: 0, gain_pret: 0 }]]],
    [/SUM\(n\.audio_bytes\)/, () => [[{ used: 0, pending: 0, trash: 0 }]]],
    [/INSERT INTO safebox_blob/, () => [{ insertId: 501 }]],
    [/INSERT INTO safebox_file/, () => [{ insertId: 601 }]],
    // Vue d'ensemble.
    [/AS rang/, () => [[]]],
    [/FROM safebox_egress WHERE/, () => [[{ used: 0 }]]],
    [/FROM safebox_egress_month/, () => [[{ used: 0 }]]],
    [/FROM safebox_pin WHERE/, () => [[]]],
    [/SELECT surplus_purge_at/, () => [[{ surplus_purge_at: null }]]],
    // Commentaire d'une photo, partage reçu.
    [/WHERE f\.id = \? AND f\.alanyaID = \? AND f\.trashed_at IS NULL AND b\.status = 'ready'/, ([id]) => [[photo(id)]]],
    [/FROM safebox_share s\s+JOIN conv_participants/, () => [base.partage ? [base.partage] : []]],
  ];
  base.query = async (sql, params = []) => {
    const ligne = sql.replace(/\s+/g, ' ').trim();
    base.journal.push(ligne);
    const r = reponses.find(([re]) => re.test(sql));
    if (!r) throw new Error(`requête inattendue : ${ligne.slice(0, 140)}`);
    return r[1](params);
  };
  base.getConnection = async () => {
    if (base.sansTransaction) throw new Error('fin du test : la garde est passée');
    return {
      query: base.query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {},
    };
  };
  base.ecrit = (re) => base.journal.some((l) => re.test(l));
  return base;
}

const stockage = {
  uploadUrl: async (key, size) => `https://s4.test/put/${key}?size=${size}`,
  downloadUrl: async (key) => `https://s4.test/get/${key}`,
};
const reglages = normalize({});

/** Le service, avec son `canAdd` par défaut : le verrou de l'émission (le double ci-dessus). */
const service = (db) => createSafeboxService({
  db,
  env: { SAFEBOX_KEY: crypto.randomBytes(32).toString('base64') },
  getStorage: () => stockage,
  getSettings: async () => reglages,
  spaceFor: async () => ({ quotaBytes: 1024 * Mio, maxFileBytes: 300 * Mio, plus: false }),
});

const envoi = (extra = {}) => ({
  folderId: PHOTOS, name: 'IMG_0001.jpg', size: 2000, plainSize: 1000, previewSize: 0, cipherFormat: 'E2C1', ...extra,
});

/** Le refus de la lecture seule : 403, le code que les applications connaissent, le coffre pour motif. */
const lectureSeule = (e) => e instanceof SafeboxError && e.code === 'SUBSCRIPTION_REQUIRED' && e.status === 403
  && e.extra && e.extra.feature === 'safebox_write';
const gardePassee = /la garde est passée/;

test('la règle est celle des messages : le verrou de l\'émission est consulté pour ce compte', async () => {
  const db = fausseBase();
  demandes.length = 0;
  await assert.rejects(service(db).reserveUpload(MUET, envoi({ clientRef: 'r1' })), lectureSeule);
  assert.deepStrictEqual(demandes, [MUET]);
});

test('lecture seule : un nouvel envoi est refusé, rien n\'est réservé', async () => {
  const db = fausseBase();
  await assert.rejects(service(db).reserveUpload(MUET, envoi({ clientRef: 'r1' })), lectureSeule);
  await assert.rejects(service(db).reserveUpload(MUET, envoi()), lectureSeule);
  assert.ok(!db.ecrit(/INSERT INTO safebox_(blob|file)/), 'aucune réservation');
  assert.ok(!db.ecrit(/SUM\(IF\(en_cours/), 'refusé avant le calcul de l\'espace');
});

test('lecture seule : le même envoi déjà réservé reprend (même clientRef)', async () => {
  const db = fausseBase();
  db.deja = {
    file_id: 601, blob_id: 501, status: 'pending', prefix: 'u/abc/ghi/', stored_bytes: 2000,
    block_size: BLOCK_BYTES, block_count: 1, preview_bytes: 0,
  };
  const r = await service(db).reserveUpload(MUET, envoi({ clientRef: 'r1' }));
  assert.strictEqual(r.resumed, true);
  assert.strictEqual(r.fileId, 601);
  assert.strictEqual(r.blocks.length, 1);
  assert.ok(!db.ecrit(/INSERT INTO safebox_(blob|file)/));
});

test('lecture seule : un envoi déjà terminé est signalé terminé', async () => {
  const db = fausseBase();
  db.deja = { file_id: 601, blob_id: 501, status: 'ready' };
  const r = await service(db).reserveUpload(MUET, envoi({ clientRef: 'r1' }));
  assert.deepStrictEqual(r, { fileId: 601, completed: true });
});

test('lecture seule : un autre envoi du même contenu en cours reste SAFEBOX_ALREADY_UPLOADING', async () => {
  // L'application abandonne ces doublons sans rien afficher : ce refus garde la priorité.
  const db = fausseBase();
  db.enCours = { id: 602 };
  await assert.rejects(
    service(db).reserveUpload(MUET, envoi({ clientRef: 'r2', sourceFp: 'a'.repeat(64) })),
    (e) => e.code === 'SAFEBOX_ALREADY_UPLOADING' && e.status === 409,
  );
});

test('abonné, Découverte ou grâce : l\'envoi est réservé comme avant', async () => {
  const db = fausseBase();
  const r = await service(db).reserveUpload(ABONNE, envoi({ clientRef: 'r3' }));
  assert.strictEqual(r.fileId, 601);
  assert.strictEqual(r.resumed, undefined);
  assert.ok(db.ecrit(/INSERT INTO safebox_blob/));
});

test('vue d\'ensemble : readOnly dit à l\'application de griser ce qui ajoute', async () => {
  assert.strictEqual((await service(fausseBase()).overview(MUET)).readOnly, true);
  assert.strictEqual((await service(fausseBase()).overview(ABONNE)).readOnly, false);
});

test('commentaire d\'une photo : écrire est refusé, effacer passe', async () => {
  const db = fausseBase();
  db.sansTransaction = true;
  const svc = service(db);
  await assert.rejects(svc.setNoteText(MUET, 77, { text: 'Le mariage de Paul' }), lectureSeule);
  await assert.rejects(svc.setNoteText(MUET, 77, { text: '   ' }), gardePassee);
  await assert.rejects(svc.setNoteText(MUET, 77, { text: null }), gardePassee);
  await assert.rejects(svc.setNoteText(ABONNE, 77, { text: 'Le mariage de Paul' }), gardePassee);
});

test('commentaire audio : un nouvel audio est refusé', async () => {
  const db = fausseBase();
  db.sansTransaction = true;
  const svc = service(db);
  const audio = { size: 2000, plainSize: 1000, durationMs: 3000 };
  await assert.rejects(svc.reserveNoteAudio(MUET, 77, audio), lectureSeule);
  await assert.rejects(svc.reserveNoteAudio(ABONNE, 77, audio), gardePassee);
});

test('« Garder » un partage reçu : refusé, un fichier comme un lot', async () => {
  const db = fausseBase();
  db.sansTransaction = true;
  const svc = service(db);
  db.partage = {
    id: 5, conversation_id: 9, sender_id: 2, file_id: 77, kind: 'file', no_save: 0, revoked_at: null,
  };
  await assert.rejects(svc.saveShare(MUET, 5, {}), lectureSeule);
  await assert.rejects(svc.saveShare(ABONNE, 5, {}), gardePassee);
  db.partage = {
    id: 6, conversation_id: 9, sender_id: 2, file_id: null, kind: 'batch', no_save: 0, revoked_at: null,
  };
  await assert.rejects(svc.saveShare(MUET, 6, {}), lectureSeule);
  await assert.rejects(svc.saveShare(MUET, 6, { itemId: 3 }), lectureSeule);
  assert.ok(!db.ecrit(/INSERT INTO safebox_file/));
});

test('partager dans une discussion, c\'est envoyer : requireOutgoing, sur cette seule route du coffre', () => {
  const avecVerrou = routeur.stack
    .filter((l) => l.route && l.route.stack.some((s) => s.handle === requireOutgoing))
    .map((l) => `${Object.keys(l.route.methods).join(',')} ${l.route.path}`);
  // Le reste (envoi repris, fin d'envoi, corbeille, téléchargement, Garder)
  // n'en dépend pas : le service décide, avec le motif du coffre.
  assert.deepStrictEqual(avecVerrou, ['post /shares']);
});

test('le refus part en 403 SUBSCRIPTION_REQUIRED, feature safebox_write', async () => {
  let refus;
  try {
    await service(fausseBase()).reserveUpload(MUET, envoi());
  } catch (e) {
    refus = e;
  }
  const res = { statut: null, corps: null };
  res.status = (s) => { res.statut = s; return res; };
  res.json = (c) => { res.corps = c; return res; };
  _sendError(res, refus, 'test');
  assert.strictEqual(res.statut, 403);
  assert.strictEqual(res.corps.code, 'SUBSCRIPTION_REQUIRED');
  assert.strictEqual(res.corps.feature, 'safebox_write');
  assert.ok(res.corps.error);
});

(async () => {
  for (const [nom, fn] of etapes) {
    try {
      await fn();
      ok += 1;
    } catch (e) {
      console.error(`✗ ${nom}\n`, e);
      process.exit(1);
    }
  }
  console.log(`safebox/lectureSeule : ${ok}/${etapes.length} tests passés`);
  process.exit(0);
})();
