/**
 * `node src/services/safebox/plusSpace.test.js` — espace du coffre selon la
 * grille des offres (lot 5, migration 131), sans base : un faux pool.
 */

const assert = require('assert');
const { createPlusSpace, ADMIN_MAX_FILE_BYTES } = require('./plusSpace');

const Gio = 1024 ** 3;
const Mio = 1024 ** 2;
const reglages = { baseQuotaBytes: Gio, maxFileBytes: 300 * Mio, maxFileBytesPlus: 2 * Gio };
const NOW = new Date('2026-12-23T10:00:00Z');

let ok = 0;
const etapes = [];
const test = (nom, fn) => etapes.push([nom, fn]);

/**
 * Faux pool : le compte demandé, et l'offre la plus généreuse en vente.
 * `migration` : 131 (tout), 129 (sans espace donné), 128 (ni taille par offre).
 */
function fauxDb(compte, { maxPlan = 500 * Gio, maxFichier = 10 * Gio, panne = false, migration = 131 } = {}) {
  return {
    async query(sql) {
      if (panne) throw Object.assign(new Error('base injoignable'), { code: 'ECONNREFUSED' });
      const manque = (col) => Object.assign(new Error(`Unknown column ${col}`), { code: 'ER_BAD_FIELD_ERROR' });
      if (sql.includes('FROM users')) {
        if (migration < 131 && sql.includes('quota_override_bytes')) throw manque('quota_override_bytes');
        if (migration < 129 && sql.includes('safebox_max_file_bytes')) throw manque('safebox_max_file_bytes');
        // Sans la colonne, la requête lit NULL à sa place.
        const lu = compte && !sql.includes('quota_override_bytes') ? { ...compte, override_bytes: null } : compte;
        return [[lu].filter(Boolean)];
      }
      if (sql.includes('MAX(safebox_bytes)')) {
        if (migration < 129 && sql.includes('safebox_max_file_bytes')) throw manque('safebox_max_file_bytes');
        return [[{ b: maxPlan, f: sql.includes('MAX(safebox_max_file_bytes)') ? maxFichier : null }]];
      }
      throw new Error(`requête inattendue : ${sql}`);
    },
  };
}

const espace = (compte, opts = {}) => createPlusSpace({ db: fauxDb(compte, opts), clock: () => NOW }).spaceFor(5, reglages);

const gratuit = { quotaBytes: Gio, maxFileBytes: 300 * Mio, plus: false };
const inscrit = { type_compte: 0, account_type: 0, override_bytes: null, covered_until: null, plan_bytes: null, plan_max_file: null };
const abonnePlus = { ...inscrit, covered_until: new Date('2027-03-14'), plan_bytes: 50 * Gio, plan_max_file: 2 * Gio };

test('offre gratuite : 1 Go, fichiers jusqu\'à 300 Mo', async () => {
  assert.deepStrictEqual(await espace(inscrit), gratuit);
});

test('abonné à Plus : 50 Go et 2 Go, quelle que soit la phase de l\'abonnement', async () => {
  assert.deepStrictEqual(await espace(abonnePlus), { quotaBytes: 50 * Gio, maxFileBytes: 2 * Gio, plus: true });
});

test('abonné à Confort : sa taille de fichier propre (5 Go)', async () => {
  const confort = { ...abonnePlus, plan_bytes: 100 * Gio, plan_max_file: 5 * Gio };
  assert.deepStrictEqual(await espace(confort), { quotaBytes: 100 * Gio, maxFileBytes: 5 * Gio, plus: true });
});

test('offre sans taille propre : celle de Plus des réglages ; jamais moins que l\'offre gratuite', async () => {
  assert.strictEqual((await espace({ ...abonnePlus, plan_max_file: null })).maxFileBytes, 2 * Gio);
  assert.strictEqual((await espace({ ...abonnePlus, plan_bytes: null })).quotaBytes, Gio);
});

test('abonnement fini : l\'offre gratuite', async () => {
  assert.deepStrictEqual(await espace({ ...abonnePlus, covered_until: new Date('2026-12-01') }), gratuit);
});

test('compte admin avec un espace donné : cet espace, au-dessus d\'un abonnement, fichiers 10 Go', async () => {
  const admin = { ...abonnePlus, type_compte: 1, override_bytes: 3 * Gio };
  assert.deepStrictEqual(await espace(admin), { quotaBytes: 3 * Gio, maxFileBytes: ADMIN_MAX_FILE_BYTES, plus: true, override: true });
  for (const t of [2, 3, 4]) {
    assert.strictEqual((await espace({ ...admin, type_compte: t })).quotaBytes, 3 * Gio, `type ${t}`);
  }
  // Un inscrit ordinaire n'a jamais d'espace donné, même si la colonne est remplie.
  assert.deepStrictEqual(await espace({ ...inscrit, override_bytes: 3 * Gio }), gratuit);
});

test('admin sans espace donné, compte officiel : l\'offre la plus généreuse en vente', async () => {
  assert.deepStrictEqual(await espace({ ...inscrit, type_compte: 1 }), { quotaBytes: 500 * Gio, maxFileBytes: 10 * Gio, plus: true });
  assert.strictEqual((await espace({ ...inscrit, account_type: 2 }, { maxPlan: 200 * Gio })).quotaBytes, 200 * Gio);
});

test('avant les migrations 131 et 129 : la même règle, sans ce qu\'elles ajoutent', async () => {
  assert.strictEqual((await espace({ ...abonnePlus, type_compte: 1, override_bytes: 3 * Gio }, { migration: 129 })).quotaBytes, 50 * Gio);
  assert.deepStrictEqual(await espace({ ...abonnePlus, plan_max_file: null }, { migration: 128 }),
    { quotaBytes: 50 * Gio, maxFileBytes: 2 * Gio, plus: true });
  assert.strictEqual((await espace({ ...inscrit, type_compte: 1 }, { migration: 128 })).maxFileBytes, 2 * Gio);
});

test('panne : l\'offre gratuite, jamais une erreur', async () => {
  const avant = console.warn;
  console.warn = () => {};
  try {
    assert.deepStrictEqual(await espace(abonnePlus, { panne: true }), gratuit);
  } finally {
    console.warn = avant;
  }
});

(async () => {
  for (const [nom, fn] of etapes) {
    try {
      await fn();
      ok += 1;
    } catch (e) {
      console.error(`✗ ${nom}\n  ${e.stack}`);
      process.exitCode = 1;
    }
  }
  console.log(`safebox/plusSpace : ${ok}/${etapes.length} tests passés`);
})();
